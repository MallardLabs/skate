// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {IMorpho, MarketParams, Id, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

import {
    SkateAccountCore,
    ChunkParams,
    ISkateAccountFactory,
    PreLiquidationParams,
    IPreLiquidationLike,
    IPreLiquidationFactoryLike,
    SignedAuthorization,
    Swap
} from "./SkateAccountCore.sol";

/// @dev What the account checks of its moves module when it's built.
interface IMovesModule {
    function MORPHO() external view returns (IMorpho);
}

/// @notice A skate9 account: one per wallet, deployed by SkateAccountFactory as a minimal clone. The account, not the
/// wallet, is the Morpho borrower, so every change to the position goes through this code.
///
/// What it guarantees:
///   - Only the owner (directly, or through the factory's createAndCall) can open, reduce, repay or withdraw.
///   - Every swap is checked on-chain: at least `minOut`, and at least the oracle value less the caller's tolerance,
///     which can't exceed 5% on a buy or 20% on a sale. A buy that fills far above the oracle value (a price that's
///     behind the market) is refused too. A route that pays this account too little, touches this account's own
///     Morpho position, or isn't on the factory's allowlist reverts the whole action.
///   - A position only grows (an open with a swap, a chunk fill) on a listed market whose oracle feeds are fresh, and
///     an open names the highest LTV it may leave the position at. Exits never need a fresh price, and a full close
///     from the wallet needs no price at all. A sale is still held to the oracle price less its tolerance, so while a
///     frozen oracle sits far above the market a sale can't go through; repaying from the wallet always can.
///   - skate9 takes `feeBps` of each trade, in the same transaction, and nothing is ever left owed: of the loan token
///     a buy puts in (taken before the swap, so an open borrows it with the rest: the "last loop"), of what a sale
///     returns (at least the oracle value of the collateral sold), and, in collateral, of the collateral withdrawn.
///     Moving a position in from the wallet pays it on the collateral, in collateral; moving one from an older skate9
///     account, adding collateral and repaying debt are free. A sale's proceeds must cover its repayment and its fee.
///     An open or a move in names the most it will pay (`maxFeeBps`) and reverts above it; a chunk order's fills pay
///     no more than its first chunk; the factory delays every increase. A fee the recipient can't receive is waived,
///     so a frozen recipient never blocks a trade, a fill or a move, and repaying from the wallet never depends on a
///     price or a sale, so an exit never blocks on the fee.
///   - The account holds nothing between actions except the deposit reserved for a live chunk order, which no other
///     action can spend. Leftovers go back to the owner at the end of each action.
///   - Chunk orders: a large open can be split into chunks. The owner's transaction fills the first chunk and reserves
///     the rest of the deposit; the keeper fills the others, one per call, no sooner than `minInterval` apart and no
///     later than the deadline, each checked against the oracle with the order's own tolerance, held to the price
///     guard the order was placed under as well as the one in force, and leaving the position under the order's
///     `maxLtv` and under the line where trims start. Orders are bounded, and must be able to finish under that
///     ceiling at today's price (the factory's checkOrder). An order ends when the owner cancels, reduces the position,
///     takes collateral out of it or moves a position in, the position loses collateral any other way (a trim or a
///     liquidation), the market is delisted, or its guard no longer names the pool the order was placed under (moved
///     to another pool or dropped); anyone can end an expired one. The unused deposit goes back to the owner.
///   - Gentle trims: when a market has a Morpho PreLiquidation contract listed, the account lets it trim the position a
///     little before Morpho's liquidation line, a slice at a time, for a small fee instead of the liquidation bonus,
///     if the factory's fixed checks find it gentle (trimmerFor). The owner can switch trims off per market.
///   - Moving in and across: `migrate` moves a Morpho position from the owner's wallet (or from the owner's account on
///     an older skate9 version the factory recognizes) into this account in one transaction, with a flash loan and no
///     swap. `migrateMarket` moves a whole position from one market to another with the same collateral and loan token
///     (e.g. from one curator's NVDA/USDG market to another's), from this account, the wallet or an older account,
///     paying the debt down on the way with the owner's loan token, more collateral, or a sale of some collateral, so
///     a position can land under a target with a lower LLTV. Both run in SkateAccountMoves, reached by delegatecall
///     through this account's fallback.
///   - Moving on: `authorizeSuccessor` lets the owner's account on the next skate9 version take positions over, once
///     the factory has named it for its successor delay. The permission stays after a move until the owner takes it
///     back (`revokeSuccessor`); no account version takes it back on its own.
contract SkateAccount is SkateAccountCore {
    using SafeERC20 for IERC20;
    using MarketParamsLib for MarketParams;

    /* TYPES */

    struct OpenParams {
        MarketParams market;
        /// Collateral pulled from the owner and supplied as is.
        uint256 depositCollateral;
        /// Loan token pulled from the owner and swapped into collateral together with the borrow.
        uint256 depositLoan;
        /// Loan token borrowed and swapped into collateral.
        uint256 borrowAssets;
        /// Least collateral the swap must return. Supplied up front (at least the oracle floor), so the borrow is
        /// backed inside the callback.
        uint256 minCollateralOut;
        /// How far below the oracle value the swap may fill, in bps.
        uint16 maxOracleDeviationBps;
        /// Unix seconds after which the action reverts. Some routes (0x, Velora) carry no deadline of their own.
        uint256 deadline;
        /// The highest skate9 fee, in bps, this open accepts: it reverts if the fee in force is higher. Sign the fee
        /// the buy was planned with: the oracle floor supplied up front is on what's left after the fee at this cap,
        /// so a looser one lowers it, and a borrow near Morpho's LLTV can then revert inside the callback.
        uint16 maxFeeBps;
        /// Highest LTV (WAD) a buy may leave the position at, from the leverage the owner chose: an open sized on a
        /// wrong read of the position reverts instead of landing deeper. Ignored when adding collateral alone.
        uint64 maxLtv;
        Swap swap;
    }

    struct ReduceParams {
        MarketParams market;
        /// Borrow shares to burn. type(uint256).max burns them all.
        uint256 repayShares;
        /// Collateral withdrawn and sold for the loan token. type(uint256).max sells all of it. When the oracle can't
        /// price the sale, skate9's fee comes out of it in collateral first and the route gets the rest, so a route
        /// for an exact amount must be sized for that rest (one that spends the whole balance needn't be).
        uint256 collateralToSell;
        /// Least loan token the swap must return. Must cover what the repay owes.
        uint256 minLoanOut;
        /// How far below the oracle value the sale may fill, in bps.
        uint16 maxOracleDeviationBps;
        /// Send the remaining collateral to the owner afterwards (a full close that keeps the asset).
        bool withdrawRest;
        /// Unix seconds after which the action reverts.
        uint256 deadline;
        Swap swap;
    }

    struct RepayParams {
        MarketParams market;
        /// Loan token pulled from the owner. What the repay doesn't use comes back.
        uint256 pull;
        /// Borrow shares to burn: type(uint256).max for all of them, 0 to skip the repay.
        uint256 repayShares;
        /// Collateral sent to the owner afterwards: type(uint256).max for all of it, 0 for none.
        uint256 withdrawCollateral;
    }

    /* IMMUTABLES (shared by every clone through the implementation's code) */

    ISkateAccountFactory public immutable FACTORY;
    /// @notice The fixed module that runs `migrate`, `migrateMarket` and their flash-loan callback, by delegatecall.
    address public immutable MOVES;

    constructor(IMorpho morpho, ISkateAccountFactory factory, address moves) SkateAccountCore(morpho) {
        if (IMovesModule(moves).MORPHO() != morpho) revert MarketMismatch();
        FACTORY = factory;
        MOVES = moves;
        // The implementation itself can never be initialized or used.
        owner = address(0xdead);
    }

    function _factory() internal view override returns (ISkateAccountFactory) {
        return FACTORY;
    }

    /// @notice Called once by the factory right after cloning.
    function initialize(address owner_) external {
        if (msg.sender != address(FACTORY) || owner != address(0)) revert AlreadyInitialized();
        owner = owner_;
    }

    /* ACTIONS */

    /// @notice Open or add to a leveraged position in one call:
    ///   pull deposits -> supplyCollateral(deposit + minOut) { borrow -> swap all but the fee to collateral }
    ///   -> supply surplus -> pay the fee -> refund leftovers.
    function open(OpenParams calldata p) external onlyOwner lock returns (uint256 collateralBought) {
        // An open that buys replaces any chunk order on this market, as reducing does: the order was sized on the
        // position it started from, and its later fills could no longer fit under its ceiling.
        Id id = p.market.id();
        if (_orders[id].chunksLeft != 0) {
            // Adding collateral alone keeps the order; it counts toward the collateral the order's fills build on,
            // so a later trim or liquidation still ends it.
            if (p.depositLoan + p.borrowAssets > 0) _endOrder(id, _orders[id].chunksLeft);
            else _orders[id].collateralAfter += uint128(p.depositCollateral);
        }
        collateralBought = _open(p);
    }

    /// @notice Open in chunks: fill the first chunk now (`first`, exactly like `open`) and leave the rest (`rest`) to
    /// the keeper. One order per market at a time. The order keeps the fee in force now as its most.
    function openChunked(OpenParams calldata first, ChunkParams calldata rest)
        external
        onlyOwner
        lock
        returns (uint256 collateralBought)
    {
        MarketParams memory mp = first.market;
        Id id = mp.id();
        if (_orders[id].chunksLeft != 0) revert OrderExists();
        (uint256 guard, uint256 fee) = FACTORY.checkOrder(mp, first.depositLoan + first.borrowAssets, rest);

        // Reserve the later chunks' deposit first, so the first chunk's refund leaves it alone.
        if (rest.depositLoan > 0) {
            IERC20(mp.loanToken).safeTransferFrom(owner, address(this), rest.depositLoan);
            reserved[mp.loanToken] += rest.depositLoan;
        }
        _orders[id] = ChunkOrder({
            market: mp,
            loanLeft: uint128(rest.depositLoan),
            borrowLeft: uint128(rest.borrowAssets),
            chunksLeft: rest.chunks,
            chunksTotal: rest.chunks + 1,
            maxOracleDeviationBps: rest.maxOracleDeviationBps,
            minInterval: rest.minInterval,
            lastFill: uint40(block.timestamp),
            deadline: rest.deadline,
            maxLtv: rest.maxLtv,
            feeBps: uint16(fee),
            collateralAfter: 0,
            guard: uint32(guard)
        });
        _orderIds.push(id);
        if (_orderIds.length == 1) FACTORY.setHasOrders(true);
        emit OrderPlaced(id, uint256(rest.chunks) + 1, rest.depositLoan, rest.borrowAssets, rest.deadline);

        collateralBought = _open(first);
        emit ChunkFilled(id, 1, first.borrowAssets + first.depositLoan, collateralBought);
        // With the first chunk in, the order must be able to finish under its ceiling (and the trim line).
        _orders[id].collateralAfter = uint128(FACTORY.checkOrderFits(mp, rest, trimmer[id]));
    }

    /// @notice The keeper fills the next chunk of `id`'s order, through a route it picked. The order's tolerance, the
    /// keeper's own minimum, the order's guard and LTV ceiling, and the trim line all apply; the last chunk takes
    /// whatever is left. On a market that's been delisted or whose guard no longer names the pool the order was placed
    /// under, or a position that's lost collateral since the last fill (trimmed, liquidated or closed), it ends the
    /// order instead.
    function fillChunk(Id id, uint256 minCollateralOut, Swap calldata swap)
        external
        lock
        returns (uint256 collateralBought)
    {
        // Only the keeper, with no code; false once the market is delisted or its pool replaced (the factory's
        // checkFill).
        bool live = FACTORY.checkFill(id, msg.sender, _orders[id].guard);
        ChunkOrder storage o = _orders[id];
        uint256 left = o.chunksLeft;
        if (left == 0) revert NoOrder();
        if (block.timestamp > o.deadline) revert Expired();
        if (block.timestamp < uint256(o.lastFill) + o.minInterval) revert TooSoon();
        // While an order is live the owner can only add collateral (taking any out ends it), so less than after the
        // last fill means a trim or a liquidation took some: the position the order was building is gone.
        uint256 held = MORPHO.position(id, address(this)).collateral;
        if (!live || held < o.collateralAfter) {
            _endOrder(id, left);
            return 0;
        }

        uint256 loanIn = left == 1 ? o.loanLeft : o.loanLeft / left;
        uint256 borrow = left == 1 ? o.borrowLeft : o.borrowLeft / left;
        o.loanLeft -= uint128(loanIn);
        o.borrowLeft -= uint128(borrow);
        o.chunksLeft = uint16(left - 1);
        o.lastFill = uint40(block.timestamp);
        uint256 chunk = o.chunksTotal - (left - 1);
        MarketParams memory mp = o.market;
        uint16 tolerance = o.maxOracleDeviationBps;
        uint256 maxLtv = o.maxLtv;
        uint16 feeCap = o.feeBps;
        uint256 guard = o.guard;
        reserved[mp.loanToken] -= loanIn;

        collateralBought = _buy(mp, id, 0, loanIn, borrow, minCollateralOut, tolerance, feeCap, guard, swap);
        o.collateralAfter = uint128(held + collateralBought);
        // Hold the fill to the trim contract skate9 lists now (as anyone's syncTrims would), not one from before.
        _syncTrims(mp, id);
        FACTORY.checkLtv(mp, maxLtv, trimmer[id]);
        emit ChunkFilled(id, chunk, loanIn + borrow, collateralBought);
        if (left == 1) _endOrder(id, 0);
        _finish(mp);
    }

    /// @notice Stop `id`'s order. What's filled stays; the unused deposit goes back to the owner.
    function cancelOrder(Id id) external onlyOwner lock {
        if (_orders[id].chunksLeft == 0) revert NoOrder();
        _endOrder(id, _orders[id].chunksLeft);
    }

    /// @notice End an order past its deadline. Anyone may call it; the unused deposit goes back to the owner.
    function expireOrder(Id id) external lock {
        if (_orders[id].chunksLeft == 0) revert NoOrder();
        if (block.timestamp <= _orders[id].deadline) revert NotExpired();
        _endOrder(id, _orders[id].chunksLeft);
    }

    /// @notice Every live order, for the keeper and the app.
    function liveOrders() external view returns (Id[] memory ids, ChunkOrder[] memory orders) {
        ids = _orderIds;
        orders = new ChunkOrder[](ids.length);
        for (uint256 i; i < ids.length; ++i) {
            orders[i] = _orders[ids[i]];
        }
    }


    function _open(OpenParams calldata p) internal returns (uint256 collateralBought) {
        if (block.timestamp > p.deadline) revert Expired();
        MarketParams memory mp = p.market;
        Id id = mp.id();
        // Only a buy pays the fee (checkBuy refuses one above maxFeeBps) and needs the LTV ceiling; adding collateral
        // alone is free, whatever the cap.
        bool buys = p.depositLoan + p.borrowAssets > 0;

        if (p.depositCollateral > 0) {
            IERC20(mp.collateralToken).safeTransferFrom(owner, address(this), p.depositCollateral);
        }
        if (p.depositLoan > 0) IERC20(mp.loanToken).safeTransferFrom(owner, address(this), p.depositLoan);

        collateralBought = _buy(
            mp,
            id,
            p.depositCollateral,
            p.depositLoan,
            p.borrowAssets,
            p.minCollateralOut,
            p.maxOracleDeviationBps,
            p.maxFeeBps,
            0,
            p.swap
        );
        if (buys) FACTORY.checkLtv(mp, p.maxLtv, address(0));

        _syncTrims(mp, id);
        emit Opened(id, p.depositCollateral, p.depositLoan, p.borrowAssets, collateralBought);
        _finish(mp);
    }

    /// @dev With `depositCollateral` and `loanIn` already in the account: supplyCollateral(deposit + minOut)
    /// { borrow -> swap all but skate9's fee to collateral } -> supply the surplus -> pay the fee. Returns the
    /// collateral bought. The fee is a share of the loan token put in (borrowed plus deposited), so an open that
    /// borrows it on top keeps the whole deposit levered, and Morpho checks the position's health with the fee in its
    /// debt before the open lands. Only buying needs the factory's go-ahead (listed market, the price guard); adding
    /// collateral alone always works. The fee is at most `feeCap` bps. `order` is the factory's order ref for a keeper
    /// fill (zero for the owner's own buy).
    function _buy(
        MarketParams memory mp,
        Id id,
        uint256 depositCollateral,
        uint256 loanIn,
        uint256 borrow,
        uint256 minOut,
        uint16 tolerance,
        uint16 feeCap,
        uint256 order,
        Swap memory swap
    ) internal returns (uint256 collateralBought) {
        uint256 amountIn = borrow + loanIn;
        if (amountIn == 0) {
            if (depositCollateral == 0) revert NothingToDo();
            // A position starts on a listed market; adding to an existing position, even on a delisted market, always
            // works.
            if (!FACTORY.isListed(id) && MORPHO.position(id, address(this)).collateral == 0) revert MarketNotListed();
            _supply(mp, depositCollateral, "");
            return 0;
        }
        // Supply at least the oracle floor up front: the borrow inside the callback then never leaves the position
        // deeper while the route runs than the tolerance allows, whoever picked `minOut`. The floor is on the least
        // the route may swap: the loan token put in, less the fee at the buy's cap. A route swaps what it was planned
        // with, the fee at the cap (the planner's), and hands back the rest when a fee cut since leaves more (_swap).
        if (feeCap > MAX_FEE_BPS) feeCap = MAX_FEE_BPS;
        uint256 fee;
        (minOut, fee) = FACTORY.checkBuy(mp, amountIn, tolerance, minOut, feeCap, order);
        uint256 least = amountIn - _fee(amountIn, feeCap);
        amountIn -= fee;
        IERC20 collateral = IERC20(mp.collateralToken);
        uint256 before = _balance(collateral) - depositCollateral;
        bytes memory data = abi.encode(
            Callback({
                market: mp,
                borrowAssets: borrow,
                amountIn: amountIn,
                minOut: minOut,
                maxOracleDeviationBps: tolerance,
                order: order,
                least: least,
                swap: swap
            })
        );
        _setLock(AWAITING_CALLBACK);
        _supply(mp, depositCollateral + minOut, data);
        // The swap's surplus over the minimum.
        uint256 surplus = _balance(collateral) - before;
        if (surplus > 0) _supply(mp, surplus, "");
        collateralBought = minOut + surplus;
        // A fee the recipient can't receive stays here and goes back to the owner with the leftovers.
        _payFee(id, IERC20(mp.loanToken), fee);
    }

    /// @notice Reduce or close a position in one call:
    ///   repay(shares) { withdraw collateral -> swap to loan token } -> pay the fee on the proceeds
    ///   -> [withdraw the rest, less the fee on it] -> refund.
    function reduce(ReduceParams calldata p) external onlyOwner lock returns (uint256 assetsRepaid) {
        if (block.timestamp > p.deadline) revert Expired();
        MarketParams memory mp = p.market;
        Id id = mp.id();

        Position memory pos = MORPHO.position(id, address(this));
        uint256 shares = p.repayShares == type(uint256).max ? pos.borrowShares : p.repayShares;
        uint256 sold = p.collateralToSell == type(uint256).max ? pos.collateral : p.collateralToSell;
        if (shares == 0 || sold == 0) revert NothingToDo();

        // skate9's fee is on what the sale brings back or the oracle value of the collateral that leaves, whichever is
        // more, so a route can't shrink it by sending part of the proceeds elsewhere or leaving collateral unsold. An
        // oracle that can't price the sale leaves only what the route returns to go by, so then the fee is taken in
        // collateral instead, on all of it, before the route runs. The proceeds must cover the repayment and the fee
        // (repaying from the wallet, with no sale, is `repay`).
        (uint256 fair, uint256 bps) = FACTORY.saleTerms(mp, sold);
        IERC20 loan = IERC20(mp.loanToken);
        uint256 loanBefore = _balance(loan);
        bytes memory data = abi.encode(
            Callback({
                market: mp,
                borrowAssets: fair == 0 ? _fee(sold, bps) : 0,
                amountIn: sold,
                minOut: p.minLoanOut,
                maxOracleDeviationBps: p.maxOracleDeviationBps,
                order: 0,
                least: 0,
                swap: p.swap
            })
        );
        loan.forceApprove(address(MORPHO), type(uint256).max);
        _setLock(AWAITING_CALLBACK);
        (assetsRepaid,) = MORPHO.repay(mp, 0, shares, address(this), data);
        loan.forceApprove(address(MORPHO), 0);

        uint256 received = _balance(loan) + assetsRepaid - loanBefore;
        uint256 fee = fair == 0 ? 0 : _fee(received > fair ? received : fair, bps);
        if (received < assetsRepaid + fee) revert TooLittleReceived(received, assetsRepaid + fee);
        // Reducing stops any chunk order on this market: an order that keeps buying into a position its owner is
        // selling down is one nobody wants, and one the smaller position may no longer back.
        if (_orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
        _payFee(id, loan, fee);
        if (p.withdrawRest) _withdrawAll(mp, id);

        emit Reduced(id, shares, assetsRepaid, sold, received);
        _finish(mp);
    }

    /// @notice Repay from the wallet and/or withdraw collateral, with no swap. Repaying is free; collateral withdrawn
    /// pays skate9's fee in collateral. It needs no price, so a full close works even while the oracle is down.
    function repay(RepayParams calldata p) external onlyOwner lock returns (uint256 assetsRepaid) {
        MarketParams memory mp = p.market;
        Id id = mp.id();

        IERC20 loan = IERC20(mp.loanToken);
        uint256 shares;
        if (p.repayShares > 0) {
            if (p.pull == 0) revert NothingToDo();
            loan.safeTransferFrom(owner, address(this), p.pull);
            shares =
                p.repayShares == type(uint256).max ? MORPHO.position(id, address(this)).borrowShares : p.repayShares;
            if (shares > 0) {
                loan.forceApprove(address(MORPHO), p.pull);
                (assetsRepaid,) = MORPHO.repay(mp, 0, shares, address(this), "");
                loan.forceApprove(address(MORPHO), 0);
            }
        } else if (p.withdrawCollateral == 0) {
            revert NothingToDo();
        }

        bool closing = p.withdrawCollateral == type(uint256).max;
        // Taking collateral out stops any chunk order on this market, as reducing does; repaying alone leaves it.
        if (p.withdrawCollateral > 0 && _orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);

        uint256 withdrawn;
        if (closing) {
            withdrawn = _withdrawAll(mp, id);
        } else if (p.withdrawCollateral > 0) {
            _withdraw(mp, id, p.withdrawCollateral);
            withdrawn = p.withdrawCollateral;
        }

        emit Repaid(id, shares, assetsRepaid, withdrawn);
        _finish(mp);
    }


    /// @notice Let the owner's account on the next skate9 version move this account's positions in (with its
    /// `migrate`). The factory names the next version; the owner decides when. Every live chunk order ends.
    function authorizeSuccessor(address next) external onlyOwner lock {
        if (!FACTORY.isSuccessorAccount(next, owner)) revert NotSuccessor();
        while (_orderIds.length != 0) {
            Id id = _orderIds[_orderIds.length - 1];
            _endOrder(id, _orders[id].chunksLeft);
        }
        address previous = successor;
        if (previous != address(0) && previous != next) _authorize(previous, false);
        successor = next;
        _authorize(next, true);
        emit SuccessorAuthorized(next);
    }

    /// @notice Take the successor's permission back: the owner, before a move (changing their mind) or after one (the
    /// successor's code never calls this, so the permission stays until the owner does), or anyone once the factory no
    /// longer names that version as the successor (the guardian cancelled it), so a cancel reaches permissions already
    /// given. The successor's own address may call it too.
    function revokeSuccessor() external lock {
        address next = successor;
        if (next == address(0)) revert NothingToDo();
        if (msg.sender != owner && msg.sender != address(FACTORY) && msg.sender != next && FACTORY.namesSuccessor(next)) {
            revert NotOwner();
        }
        successor = address(0);
        _authorize(next, false);
        emit SuccessorRevoked(next);
    }

    /* GENTLE TRIMS */

    /// @notice Switch gentle trims on or off for a market. They're on by default wherever skate9 lists them.
    function setTrims(MarketParams calldata mp, bool on) external onlyOwner lock {
        Id id = mp.id();
        trimsOff[id] = !on;
        emit TrimsChosen(id, on);
        _syncTrims(mp, id);
    }

    /// @notice Bring a market's trim permission in line with the trim contract skate9 lists and the owner's choice, e.g.
    /// after the trim contract changes (trims don't follow the market's listing: a delisted market's positions keep
    /// them). Anyone may call it: it only ever applies those two and the factory's fixed checks.
    function syncTrims(MarketParams calldata mp) external lock {
        _syncTrims(mp, mp.id());
    }

    /// @notice Send this account's whole balance of `token` to the owner (anything sent here by mistake).
    function sweep(IERC20 token) external onlyOwner lock {
        _refund(token);
    }

    /* MORPHO CALLBACKS */

    /// @dev Inside open: Morpho has credited the collateral, so the borrow is backed. Borrow, buy the collateral, and
    /// let Morpho pull it when this returns.
    function onMorphoSupplyCollateral(uint256 assets, bytes calldata data) external {
        _enterCallback();
        Callback memory c = abi.decode(data, (Callback));
        if (c.borrowAssets > 0) MORPHO.borrow(c.market, c.borrowAssets, 0, address(this), address(this));
        _swap(c, c.market.loanToken, c.market.collateralToken, c.amountIn, false);
        IERC20(c.market.collateralToken).forceApprove(address(MORPHO), assets);
    }

    /// @dev Inside reduce: Morpho has booked the repayment, so the withdrawal passes its health check. Withdraw, take
    /// the fee in collateral if reduce said to, sell the rest, and let Morpho pull the repayment when this returns.
    function onMorphoRepay(uint256, bytes calldata data) external {
        _enterCallback();
        Callback memory c = abi.decode(data, (Callback));
        MORPHO.withdrawCollateral(c.market, c.amountIn, address(this), address(this));
        if (c.borrowAssets > 0) _payFee(c.market.id(), IERC20(c.market.collateralToken), c.borrowAssets);
        _swap(c, c.market.collateralToken, c.market.loanToken, c.amountIn - c.borrowAssets, true);
    }

    /* INTERNALS */

    /// @dev Send `amount` collateral out of the position: skate9's fee on it to the fee recipient, the rest to the
    /// owner. A fee the recipient can't receive is let go rather than block the withdrawal.
    function _withdraw(MarketParams memory mp, Id id, uint256 amount) internal {
        (uint256 bps, address recipient) = FACTORY.feeTerms(id);
        uint256 fee = _fee(amount, bps);
        if (fee > 0) {
            try MORPHO.withdrawCollateral(mp, fee, address(this), recipient) {
                amount -= fee;
                emit FeeCharged(id, mp.collateralToken, fee);
            } catch {
                emit FeeWaived(id, mp.collateralToken, fee);
            }
        }
        if (amount > 0) MORPHO.withdrawCollateral(mp, amount, address(this), owner);
    }

    function _withdrawAll(MarketParams memory mp, Id id) internal returns (uint256 rest) {
        rest = MORPHO.position(id, address(this)).collateral;
        if (rest > 0) _withdraw(mp, id, rest);
    }

    /* MOVES */

    /// @notice Everything else (`migrate`, `migrateMarket`, Morpho's flash-loan callback) runs in the moves module, in
    /// this account's context: its storage, its balance, its Morpho positions. The module guards each entry itself
    /// (owner and lock, or Morpho and the awaited callback).
    fallback() external {
        address m = MOVES;
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, 0, calldatasize())
            let ok := delegatecall(gas(), m, p, calldatasize(), 0, 0)
            returndatacopy(p, 0, returndatasize())
            if iszero(ok) { revert(p, returndatasize()) }
            return(p, returndatasize())
        }
    }
}
