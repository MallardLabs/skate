// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {
    IMorpho,
    MarketParams,
    Id,
    Position,
    Market,
    Authorization
} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {SharesMathLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/SharesMathLib.sol";

import {SkateAccountCore, ISkateAccountFactory, SignedAuthorization, Swap} from "./SkateAccountCore.sol";

/// @dev The account this module runs in, read back for its factory.
interface IAccountFactoryOf {
    function FACTORY() external view returns (ISkateAccountFactory);
}

/// @notice A whole-position move from market `from` to market `to` (same collateral, same loan token), for
/// SkateAccount's `migrateMarket`.
struct MigrateParams {
    /// The market the position is on now. It needn't be listed: moving off a delisted market is the point.
    MarketParams from;
    /// The market it moves to: listed, same collateral and loan token as `from`.
    MarketParams to;
    /// Who holds the position on `from`: this account, the owner's wallet, or the owner's account on an older skate9
    /// version the factory recognizes.
    address source;
    /// Morpho authorizations of this account by `source` (empty: skipped). Unused when `source` is this account.
    SignedAuthorization allow;
    SignedAuthorization revoke;
    /// The highest skate9 fee, in bps, the move accepts: the fee on a position from the wallet, and on a sale.
    uint16 maxFeeBps;
    /// Loan token pulled from the owner to pay the debt down.
    uint256 pullLoan;
    /// Collateral pulled from the owner and supplied on `to` with the rest.
    uint256 pullCollateral;
    /// Collateral sold for the loan token on the way, to pay the debt down (zero: no sale).
    uint256 sell;
    /// Least loan token the sale must return.
    uint256 minLoanOut;
    /// How far below the oracle value (on `to`) the sale may fill, in bps.
    uint16 maxOracleDeviationBps;
    /// Highest LTV (WAD) the position may land at on `to`; it must also land under the line where trims start.
    uint64 maxLtv;
    /// Unix seconds after which the move reverts.
    uint256 deadline;
    /// The sale's route (ignored when `sell` is zero).
    Swap swap;
}

/// @notice The moves half of a skate9 account: `migrate`, `migrateMarket` and the flash-loan callback they use. It
/// holds no state and is never called for itself: each account built with it reaches it through its fallback, by
/// delegatecall, so the code runs on the account's own storage, balances and Morpho positions. Its storage layout is
/// SkateAccountCore's, the account's own. It reads the factory from the account it runs in.
///
/// A move, in one transaction: flash-borrow the debt on `from`, repay it for `source`, take its collateral, pull what
/// the owner adds, sell what the move sells (held to the oracle like any sale, and paying skate9's fee like one),
/// supply the rest on `to` and borrow there what the flash loan still needs. Morpho checks the position's health on
/// `to` at the borrow; `migrateMarket` then holds it to the owner's LTV ceiling and the trim line.
contract SkateAccountMoves is SkateAccountCore {
    using SafeERC20 for IERC20;
    using MarketParamsLib for MarketParams;
    using SharesMathLib for uint256;

    /// @dev A move, handed to Morpho's flash loan and back.
    struct Move {
        MarketParams from;
        MarketParams to;
        address source;
        uint256 shares;
        uint256 collateral;
        /// skate9's fee on a position from the wallet, in collateral.
        uint256 walletFee;
        uint256 pullLoan;
        uint256 pullCollateral;
        uint256 sell;
        uint256 minLoanOut;
        uint16 maxOracleDeviationBps;
        uint16 maxFeeBps;
        /// `migrate`'s move (same market, emits Migrated), not `migrateMarket`'s.
        bool legacy;
        Swap swap;
    }

    /// @dev This module's own address: it only ever runs inside an account.
    address private immutable SELF;

    constructor(IMorpho morpho) SkateAccountCore(morpho) {
        SELF = address(this);
    }

    modifier delegated() {
        if (address(this) == SELF) revert NotDelegated();
        _;
    }

    /// @dev The factory of the account this runs in (its implementation's immutable).
    function _factory() internal view override returns (ISkateAccountFactory) {
        return IAccountFactoryOf(address(this)).FACTORY();
    }

    /// @notice Move `source`'s whole position in market `mp` into this account, in one transaction and without a
    /// swap: flash-borrow the debt, repay it for `source`, take its collateral, supply it here and borrow the debt
    /// back. `source` is the owner's wallet, or the owner's account on an older skate9 version the factory recognizes;
    /// it must have authorized this account on Morpho, which `allow` can do by signature (and `revoke` undo in the same
    /// transaction). A move from a key-held wallet must leave this account without permission on it, so it needs the
    /// revoke. A contract wallet can't sign Morpho authorizations (they're ecrecover only), so it authorizes this
    /// account itself and takes the permission back in its own batch. A position from the wallet pays skate9's fee on
    /// its collateral, in collateral, at most `maxFeeBps`; one from an older skate9 account moves free, and keeps trims
    /// off if its owner switched them off there. A live chunk order on the market ends, as it does when an open buys.
    function migrate(
        MarketParams calldata mp,
        address source,
        SignedAuthorization calldata allow,
        SignedAuthorization calldata revoke,
        uint16 maxFeeBps
    ) external delegated onlyOwner lock {
        MigrateParams memory p;
        p.from = mp;
        p.to = mp;
        p.source = source;
        p.allow = allow;
        p.revoke = revoke;
        p.maxFeeBps = maxFeeBps;
        _migrate(p, true);
    }

    /// @notice Move a whole position from market `p.from` to market `p.to` here, in one transaction: e.g. from one
    /// curator's NVDA/USDG market to another's, for a better rate or because `from` is closing. `to` must be listed
    /// and take the same collateral and loan token; `from` needn't be listed. The position may be this account's own,
    /// the owner's wallet's, or the owner's account's on an older skate9 version (authorized as for `migrate`).
    /// To land under a lower LLTV the move can pay the debt down with the owner's loan token (`pullLoan`), add the
    /// owner's collateral (`pullCollateral`), and sell some collateral (`sell`, held to `minLoanOut` and the oracle on
    /// `to` less `maxOracleDeviationBps`). Moving this account's own position, or one from an older skate9 account, is
    /// free; one from the wallet pays skate9's fee on its collateral, as `migrate` does; a sale pays the fee a sale
    /// pays (on the proceeds or the oracle value sold, whichever is more; in collateral when the oracle can't price
    /// it). Each fee is at most `maxFeeBps`. The position must land under `maxLtv` and the trim line on `to`. Live
    /// chunk orders on `to`, and on `from` when the position is this account's, end. Trims switched off on `from`
    /// stay off on `to`.
    function migrateMarket(MigrateParams calldata p) external delegated onlyOwner lock {
        if (block.timestamp > p.deadline) revert Expired();
        if (p.from.loanToken != p.to.loanToken || p.from.collateralToken != p.to.collateralToken) {
            revert MarketMismatch();
        }
        _migrate(p, false);
    }

    function _migrate(MigrateParams memory p, bool legacy) internal {
        ISkateAccountFactory factory = _factory();
        Id fromId = p.from.id();
        Id toId = p.to.id();
        address source = p.source;
        bool self = source == address(this);
        if (self && Id.unwrap(fromId) == Id.unwrap(toId)) revert NothingToDo();
        // Reverts unless `to` is listed and `source` is the wallet, this account or an older skate9 account of the
        // owner's; only the wallet pays.
        (uint256 feeBps, bool off) = factory.moveTerms(p.to, fromId, source, owner);
        if (feeBps > p.maxFeeBps) revert FeeAboveMax(feeBps, p.maxFeeBps);
        // Trims switched off where the position was stay off where it lands, unless the account already owes there:
        // then the choice made for that market stands. Debt, not collateral: anyone can add collateral to any
        // position on Morpho, and a position without debt has nothing for trims to act on.
        if (off && !trimsOff[toId] && MORPHO.position(toId, address(this)).borrowShares == 0) {
            trimsOff[toId] = true;
            emit TrimsChosen(toId, false);
        }
        // A move in replaces an order on `to`, as an open that buys does; moving this account's own position away
        // ends the order building it.
        _endOrderIfLive(toId);
        if (self) {
            _endOrderIfLive(fromId);
        } else {
            _applySignature(p.allow, source);
            // Anyone can submit the signatures first, the revoke too, which leaves this account without permission:
            // stop here with a clear error, so the app can ask for fresh signatures.
            if (!MORPHO.isAuthorized(source, address(this))) revert NotAuthorized();
        }
        // Bring `from`'s interest up to date, so the debt read below is what the repay will take. It's read from
        // Morpho alone, rounded up as Morpho's repay rounds it, never through `from`'s oracle: a market whose oracle
        // broke is one to move off.
        MORPHO.accrueInterest(p.from);
        Position memory src = MORPHO.position(fromId, source);
        if (src.collateral == 0) revert NothingToDo();
        Market memory fromMarket = MORPHO.market(fromId);
        uint256 debt =
            uint256(src.borrowShares).toAssetsUp(fromMarket.totalBorrowAssets, fromMarket.totalBorrowShares);

        IERC20 loan = IERC20(p.to.loanToken);
        if (p.pullLoan > 0) loan.safeTransferFrom(owner, address(this), p.pullLoan);
        if (p.pullCollateral > 0) {
            IERC20(p.to.collateralToken).safeTransferFrom(owner, address(this), p.pullCollateral);
        }

        Move memory mv = Move({
            from: p.from,
            to: p.to,
            source: source,
            shares: src.borrowShares,
            collateral: src.collateral,
            // A position from the wallet pays skate9's fee once, in the asset, as if it had been opened here. It
            // comes out of what's supplied, so a move the fee would tip past liquidation reverts. One from this
            // account or an older skate9 account already paid it (feeBps is zero for them).
            walletFee: _fee(src.collateral, feeBps),
            pullLoan: p.pullLoan,
            pullCollateral: p.pullCollateral,
            sell: p.sell,
            minLoanOut: p.minLoanOut,
            maxOracleDeviationBps: p.maxOracleDeviationBps,
            maxFeeBps: p.maxFeeBps,
            legacy: legacy,
            swap: p.swap
        });
        // Morpho pulls the flash loan back, and repays (the source's, and the account's own on `to`) through this.
        loan.forceApprove(address(MORPHO), type(uint256).max);
        if (debt == 0) {
            _shift(mv, 0);
        } else {
            _setLock(AWAITING_CALLBACK);
            MORPHO.flashLoan(address(loan), debt, abi.encode(mv));
        }
        loan.forceApprove(address(MORPHO), 0);

        if (!self) {
            _applySignature(p.revoke, source);
            // A revoke that didn't land (one at a stale nonce is skipped), or none, would leave this account free to
            // act for a key-held wallet (an EIP-7702 one too: its key still signs). A contract wallet revokes in its
            // own batch, after this call.
            if (source == owner && _keyHeld(source) && MORPHO.isAuthorized(source, address(this))) {
                revert RevokeFailed();
            }
        }
        _syncTrims(p.to, toId);
        if (legacy) emit Migrated(toId, source, src.collateral, debt);
        // The position must land where the owner said, and under the trim line, with `to`'s interest up to date.
        else factory.checkLtv(p.to, p.maxLtv, trimmer[toId]);
        _finish(p.to);
    }

    /// @dev Inside a move: with the flash-borrowed debt, repay the source's position on `from`, take its collateral,
    /// sell what the move sells, supply the rest on `to` and borrow there what Morpho will pull when this returns.
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external delegated {
        _enterCallback();
        _shift(abi.decode(data, (Move)), assets);
    }

    /// @dev Repay `from` for the source and take its collateral; sell, pay the fees, supply on `to`, and borrow on `to`
    /// whatever the account's free loan token falls short of `assets` (the flash loan, zero without one). Tokens held
    /// for live chunk orders on other markets are counted out, so the borrow covers them. A `migrateMarket` that brings
    /// more than that (pulled or sold) pays down the debt the account already has on `to`, and only the rest goes back
    /// to the owner.
    function _shift(Move memory mv, uint256 assets) internal {
        if (mv.shares > 0) MORPHO.repay(mv.from, 0, mv.shares, mv.source, "");
        MORPHO.withdrawCollateral(mv.from, mv.collateral, mv.source, address(this));

        Id toId = mv.to.id();
        IERC20 loan = IERC20(mv.to.loanToken);
        IERC20 collateral = IERC20(mv.to.collateralToken);
        uint256 received;
        if (mv.sell > 0) {
            // As in reduce: the fee is on what the sale returns or the oracle value sold, whichever is more; when the
            // oracle can't price the sale, it's taken in collateral first and the route gets the rest.
            (uint256 fair, uint256 bps) = _factory().saleTerms(mv.to, mv.sell);
            if (bps > mv.maxFeeBps) revert FeeAboveMax(bps, mv.maxFeeBps);
            uint256 feeInCollateral = fair == 0 ? _fee(mv.sell, bps) : 0;
            _payFee(toId, collateral, feeInCollateral);
            received = _swap(
                Callback({
                    market: mv.to,
                    borrowAssets: 0,
                    amountIn: mv.sell - feeInCollateral,
                    minOut: mv.minLoanOut,
                    maxOracleDeviationBps: mv.maxOracleDeviationBps,
                    order: 0,
                    least: 0,
                    swap: mv.swap
                }),
                address(collateral),
                address(loan),
                mv.sell - feeInCollateral,
                true
            );
            if (fair != 0) _payFee(toId, loan, _fee(received > fair ? received : fair, bps));
        }
        // A fee the recipient can't receive stays here and goes back to the owner with the leftovers.
        _payFee(toId, collateral, mv.walletFee);
        uint256 supplied = mv.collateral + mv.pullCollateral - mv.sell - mv.walletFee;
        if (supplied > 0) _supply(mv.to, supplied, "");

        uint256 owed = assets + reserved[address(loan)];
        uint256 held = _balance(loan);
        uint256 borrowed = owed > held ? owed - held : 0;
        if (borrowed > 0) MORPHO.borrow(mv.to, borrowed, 0, address(this), address(this));
        else if (held > owed && !mv.legacy) _payDown(mv.to, toId, held - owed);

        if (!mv.legacy) {
            emit MarketMigrated(
                mv.from.id(),
                toId,
                mv.source,
                mv.collateral,
                assets,
                mv.sell,
                received,
                mv.pullLoan,
                mv.pullCollateral,
                borrowed
            );
        }
    }

    /// @dev Repay up to `extra` loan token of this account's debt on `mp`: all of it (by shares, so no dust is left)
    /// when `extra` covers it.
    function _payDown(MarketParams memory mp, Id id, uint256 extra) internal {
        uint256 shares = MORPHO.position(id, address(this)).borrowShares;
        if (shares == 0) return;
        MORPHO.accrueInterest(mp);
        Market memory m = MORPHO.market(id);
        if (extra >= shares.toAssetsUp(m.totalBorrowAssets, m.totalBorrowShares)) {
            MORPHO.repay(mp, 0, shares, address(this), "");
        } else {
            MORPHO.repay(mp, extra, 0, address(this), "");
        }
    }

    /// @dev Apply a signed Morpho authorization of this account by `source`, unless it's empty or its nonce is already
    /// used (someone else may have submitted it first). Submitting the allow first doesn't stop the move; submitting
    /// the revoke too does, and the move then reverts NotAuthorized.
    function _applySignature(SignedAuthorization memory s, address source) internal {
        Authorization memory a = s.authorization;
        if (a.authorizer == address(0)) return;
        if (a.authorizer != source || a.authorized != address(this)) revert NotAuthorized();
        if (MORPHO.nonce(a.authorizer) == a.nonce) MORPHO.setAuthorizationWithSig(a, s.signature);
    }

    /// @dev No code, or only an EIP-7702 delegation (0xef0100 ++ address): an address whose key signs.
    function _keyHeld(address a) internal view returns (bool) {
        bytes memory code = a.code;
        return code.length == 0 || (code.length == 23 && bytes3(code) == 0xef0100);
    }
}
