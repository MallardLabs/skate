// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {
    IMorpho,
    MarketParams,
    Id,
    Position,
    Authorization,
    Signature
} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

/// @notice The chunks of a chunk order after the first: what the owner signs once, and the keeper fills within.
struct ChunkParams {
    /// Loan token pulled from the owner now and reserved for the later chunks.
    uint256 depositLoan;
    /// Loan token the later chunks borrow, in total.
    uint256 borrowAssets;
    /// How many chunks after the first.
    uint16 chunks;
    /// Oracle tolerance for the keeper's fills, in bps. Usually tighter than the owner's own.
    uint16 maxOracleDeviationBps;
    /// Least seconds between fills.
    uint32 minInterval;
    /// Unix seconds after which the order can only be ended.
    uint40 deadline;
    /// Highest LTV (WAD) a fill may leave the position at, below the market's LLTV: the owner's ceiling should the
    /// price fall while the order fills.
    uint64 maxLtv;
}

/// @notice What an account needs from its factory: its settings (routers, listed markets, the fee, the keeper, trims,
/// versions) and the checks that read them. The factory's code is as fixed as the account's; only its settings change.
interface ISkateAccountFactory {
    function isListed(Id id) external view returns (bool);
    function feeBps(Id id) external view returns (uint16);
    function feeRecipient() external view returns (address);
    function keeper() external view returns (address);
    function setHasOrders(bool hasOrders) external;
    function isSuccessorAccount(address next, address owner) external view returns (bool);
    function isPredecessorAccount(address source, address owner) external view returns (bool);
    function checkBuy(MarketParams calldata mp, uint256 amountIn, uint256 tolerance, uint256 minOut, uint16 feeCap)
        external
        view
        returns (uint16 maxPremiumBps, uint256 minimum, uint256 fee);
    function checkRoute(address target, address spender, bool prefund, address tokenIn, address tokenOut) external view;
    function swapBounds(MarketParams calldata mp, uint256 amountIn, bool selling, uint256 tolerance, uint256 minOut)
        external
        view
        returns (uint256 fair, uint256 minimum);
    function checkOrder(MarketParams calldata mp, uint256 firstIn, ChunkParams calldata rest) external view;
    function checkOrderFits(MarketParams calldata mp, ChunkParams calldata rest) external view;
    function trimmerFor(MarketParams calldata mp) external view returns (address);
    function health(MarketParams calldata mp, address account) external view returns (uint256 debt, uint256 value);
}

/// @notice Morpho PreLiquidation's parameters (lib/pre-liquidation, audited): trims start at `preLltv` and repay up
/// to preLCF1..preLCF2 of the debt per step, paying the trimmer preLIF1..preLIF2 of what it repays.
struct PreLiquidationParams {
    uint256 preLltv;
    uint256 preLCF1;
    uint256 preLCF2;
    uint256 preLIF1;
    uint256 preLIF2;
    address preLiquidationOracle;
}

interface IPreLiquidationLike {
    function ID() external view returns (Id);
    function preLiquidationParams() external view returns (PreLiquidationParams memory);
}

interface IPreLiquidationFactoryLike {
    function isPreLiquidation(address) external view returns (bool);
}

/// @notice A Morpho authorization signed by its authorizer (setAuthorizationWithSig). An empty one (authorizer zero)
/// is skipped.
struct SignedAuthorization {
    Authorization authorization;
    Signature signature;
}

/// @notice One swap through an allowlisted router. The route is built off-chain (Uniswap, an aggregator, an RFQ
/// maker) and is untrusted: the account checks what actually arrived against a minimum and the Morpho oracle.
struct Swap {
    /// Allowlisted router to call.
    address target;
    /// Allowlisted approval target, often the router itself (0x approves AllowanceHolder, Rialto names its own).
    /// Ignored when prefunding.
    address spender;
    /// true: transfer the input to `target` before the call (UniversalRouter style). false: approve exactly the
    /// input to `spender`, call `target`, then reset the approval (aggregator style).
    bool prefund;
    /// The router call. Its output must come back to this account.
    bytes data;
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
///   - A position only grows (an open with a swap, a chunk fill) on a listed market whose oracle feeds are fresh.
///     Exits never need a fresh price, and a full close from the wallet needs no price at all.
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
///     later than the deadline, each checked against the oracle with the order's own tolerance and leaving the
///     position under the order's `maxLtv`. Orders are bounded, and must be able to finish under that ceiling at
///     today's price (the factory's checkOrder). An order ends when the owner cancels, reduces the position or takes
///     collateral out of it, the position disappears, or the market is delisted; anyone can end an expired one. The
///     unused deposit goes back to the owner.
///   - Gentle trims: when a market has a Morpho PreLiquidation contract listed, the account lets it trim the position a
///     little before Morpho's liquidation line, a slice at a time, for a small fee instead of the liquidation bonus,
///     if the factory's fixed checks find it gentle (trimmerFor). The owner can switch trims off per market.
///   - Moving in: `migrate` moves a Morpho position from the owner's wallet (or from the owner's account on an older
///     skate9 version the factory recognizes) into this account in one transaction, with a flash loan and no swap.
///   - Moving on: `authorizeSuccessor` lets the owner's account on the next skate9 version take positions over, once
///     the factory has named it for its successor delay. The owner (or that account) can take the permission back.
contract SkateAccount {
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
        /// The highest skate9 fee, in bps, this open accepts: it reverts if the fee in force is higher.
        uint16 maxFeeBps;
        Swap swap;
    }

    struct ReduceParams {
        MarketParams market;
        /// Borrow shares to burn. type(uint256).max burns them all.
        uint256 repayShares;
        /// Collateral withdrawn and sold for the loan token. type(uint256).max sells all of it.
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

    /// @notice A live chunk order: one per market.
    struct ChunkOrder {
        MarketParams market;
        uint128 loanLeft;
        uint128 borrowLeft;
        uint16 chunksLeft;
        uint16 chunksTotal;
        uint16 maxOracleDeviationBps;
        uint32 minInterval;
        uint40 lastFill;
        uint40 deadline;
        uint64 maxLtv;
        /// skate9's fee when the order was placed: no later fill pays more.
        uint16 feeBps;
    }

    /// @dev A position being moved in, handed to Morpho's flash loan and back.
    struct Move {
        MarketParams market;
        address source;
        uint256 shares;
        uint256 collateral;
    }

    /// @dev Context handed to Morpho and back to this account's callbacks.
    struct Callback {
        MarketParams market;
        uint256 borrowAssets; // open: borrowed inside the callback
        uint256 amountIn; // open: loan token to swap; reduce: collateral to withdraw and sell (max = all)
        uint256 minOut;
        uint16 maxOracleDeviationBps;
        uint16 maxPremiumBps; // open: how far above the oracle value the buy may fill (0: no check)
        Swap swap;
    }

    /* CONSTANTS AND IMMUTABLES (shared by every clone through the implementation's code) */

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;

    IMorpho public immutable MORPHO;
    ISkateAccountFactory public immutable FACTORY;

    /// @dev Transient lock states.
    uint256 private constant UNLOCKED = 0;
    uint256 private constant LOCKED = 1;
    uint256 private constant AWAITING_CALLBACK = 2;
    /// @dev keccak256("skate9.account.lock") - 1
    bytes32 private constant LOCK_SLOT = 0xb1e7857f5a5cb7f56292daa2d1b280bbac3c0d69137351e916540bcf59dc5a45;

    /* STORAGE (per clone) */

    address public owner;
    /// @notice Tokens held for live chunk orders: never refunded, swept or spent while an order needs them.
    mapping(address => uint256) public reserved;
    mapping(Id => ChunkOrder) internal _orders;
    /// @dev Markets with a live order.
    Id[] internal _orderIds;
    /// @notice The PreLiquidation contract this account lets trim each market (zero when trims are off).
    mapping(Id => address) public trimmer;
    /// @notice Markets where the owner switched trims off.
    mapping(Id => bool) public trimsOff;
    /// @notice The owner's account on the next skate9 version, while it may take positions over.
    address public successor;

    /* EVENTS */

    event Opened(
        Id indexed id, uint256 depositCollateral, uint256 depositLoan, uint256 borrowed, uint256 collateralBought
    );
    event Reduced(
        Id indexed id, uint256 sharesRepaid, uint256 assetsRepaid, uint256 collateralSold, uint256 loanReceived
    );
    event Repaid(Id indexed id, uint256 sharesRepaid, uint256 assetsRepaid, uint256 collateralWithdrawn);
    event Swapped(address indexed target, address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut);
    /// @notice skate9's fee on a trade, in `token`: the loan token on a buy or a sale, the collateral on a withdrawal.
    event FeeCharged(Id indexed id, address indexed token, uint256 amount);
    /// @notice A fee with nothing left to take it from, let go so the exit goes through.
    event FeeWaived(Id indexed id, address indexed token, uint256 amount);
    event OrderPlaced(Id indexed id, uint256 chunks, uint256 depositLoan, uint256 borrowAssets, uint256 deadline);
    event ChunkFilled(Id indexed id, uint256 chunk, uint256 amountIn, uint256 collateralBought);
    /// @param chunksLeft 0 when every chunk filled; otherwise it was cancelled, expired, closed or delisted.
    event OrderEnded(Id indexed id, uint256 chunksLeft, uint256 refunded);
    event Migrated(Id indexed id, address indexed source, uint256 collateral, uint256 debt);
    event TrimsSet(Id indexed id, address trimmer);
    event SuccessorAuthorized(address indexed next);
    event SuccessorRevoked(address indexed next);

    /* ERRORS */

    error NotOwner();
    error NotMorpho();
    error AlreadyInitialized();
    error Reentrancy();
    error UnexpectedCallback();
    error MarketNotListed();
    error NothingToDo();
    error TooLittleReceived(uint256 received, uint256 minimum);
    error PriceBehind(uint256 received, uint256 oracleValue);
    error Expired();
    error NotKeeper();
    error OrderExists();
    error NoOrder();
    error TooSoon();
    error NotExpired();
    error NotSuccessor();
    error LtvTooHigh();
    error PositionMoved();
    error ReservedSpent();
    error RevokeFailed();
    error FeeAboveMax(uint256 feeBps, uint256 maxFeeBps);

    constructor(IMorpho morpho, ISkateAccountFactory factory) {
        MORPHO = morpho;
        FACTORY = factory;
        // The implementation itself can never be initialized or used.
        owner = address(0xdead);
    }

    /// @notice Called once by the factory right after cloning.
    function initialize(address owner_) external {
        if (msg.sender != address(FACTORY) || owner != address(0)) revert AlreadyInitialized();
        owner = owner_;
    }

    /* MODIFIERS */

    /// @dev The factory only calls an account on behalf of its owner (createAndCall uses msg.sender's account).
    modifier onlyOwner() {
        _onlyOwner();
        _;
    }

    modifier lock() {
        _lock();
        _;
        _setLock(UNLOCKED);
    }

    function _onlyOwner() internal view {
        if (msg.sender != owner && msg.sender != address(FACTORY)) revert NotOwner();
    }

    function _lock() internal {
        if (_lockState() != UNLOCKED) revert Reentrancy();
        _setLock(LOCKED);
    }

    /* ACTIONS */

    /// @notice Open or add to a leveraged position in one call:
    ///   pull deposits -> supplyCollateral(deposit + minOut) { borrow -> swap all but the fee to collateral }
    ///   -> supply surplus -> pay the fee -> refund leftovers.
    function open(OpenParams calldata p) external onlyOwner lock returns (uint256 collateralBought) {
        // An open that buys replaces any chunk order on this market, as reducing does: the order was sized on the
        // position it started from, and its later fills could no longer fit under its ceiling.
        Id id = p.market.id();
        if (p.depositLoan + p.borrowAssets > 0 && _orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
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
        FACTORY.checkOrder(mp, first.depositLoan + first.borrowAssets, rest);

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
            feeBps: FACTORY.feeBps(id)
        });
        _orderIds.push(id);
        if (_orderIds.length == 1) FACTORY.setHasOrders(true);
        emit OrderPlaced(id, uint256(rest.chunks) + 1, rest.depositLoan, rest.borrowAssets, rest.deadline);

        collateralBought = _open(first);
        emit ChunkFilled(id, 1, first.borrowAssets + first.depositLoan, collateralBought);
        // With the first chunk in, the order must be able to finish under its ceiling.
        FACTORY.checkOrderFits(mp, rest);
    }

    /// @notice The keeper fills the next chunk of `id`'s order, through a route it picked. The order's tolerance, the
    /// keeper's own minimum and the order's LTV ceiling all apply; the last chunk takes whatever is left. On a market
    /// that's been delisted, or a position that's gone (closed or liquidated), it ends the order instead.
    function fillChunk(Id id, uint256 minCollateralOut, Swap calldata swap)
        external
        lock
        returns (uint256 collateralBought)
    {
        if (msg.sender != FACTORY.keeper()) revert NotKeeper();
        ChunkOrder storage o = _orders[id];
        uint256 left = o.chunksLeft;
        if (left == 0) revert NoOrder();
        if (block.timestamp > o.deadline) revert Expired();
        if (block.timestamp < uint256(o.lastFill) + o.minInterval) revert TooSoon();
        Position memory pos = MORPHO.position(id, address(this));
        if (!FACTORY.isListed(id) || (pos.collateral == 0 && pos.borrowShares == 0)) {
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
        reserved[mp.loanToken] -= loanIn;

        collateralBought = _buy(mp, id, 0, loanIn, borrow, minCollateralOut, tolerance, feeCap, swap);
        (uint256 debt, uint256 value) = FACTORY.health(mp, address(this));
        if (debt * WAD > value * maxLtv) revert LtvTooHigh();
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

    function _endOrder(Id id, uint256 chunksLeft) internal {
        ChunkOrder memory o = _orders[id];
        uint256 refund = o.loanLeft;
        delete _orders[id];
        for (uint256 i; i < _orderIds.length; ++i) {
            if (Id.unwrap(_orderIds[i]) == Id.unwrap(id)) {
                _orderIds[i] = _orderIds[_orderIds.length - 1];
                _orderIds.pop();
                break;
            }
        }
        if (_orderIds.length == 0) FACTORY.setHasOrders(false);
        if (refund > 0) {
            reserved[o.market.loanToken] -= refund;
            _tryTransfer(IERC20(o.market.loanToken), owner, refund);
        }
        emit OrderEnded(id, chunksLeft, refund);
    }

    function _open(OpenParams calldata p) internal returns (uint256 collateralBought) {
        if (block.timestamp > p.deadline) revert Expired();
        MarketParams memory mp = p.market;
        Id id = mp.id();
        // Only a buy pays the fee; adding collateral alone is free, whatever the cap.
        if (p.depositLoan + p.borrowAssets > 0) {
            uint256 fee = FACTORY.feeBps(id);
            if (fee > p.maxFeeBps) revert FeeAboveMax(fee, p.maxFeeBps);
        }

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
            p.swap
        );

        _syncTrims(mp, id);
        emit Opened(id, p.depositCollateral, p.depositLoan, p.borrowAssets, collateralBought);
        _finish(mp);
    }

    /// @dev With `depositCollateral` and `loanIn` already in the account: supplyCollateral(deposit + minOut)
    /// { borrow -> swap all but skate9's fee to collateral } -> supply the surplus -> pay the fee. Returns the
    /// collateral bought. The fee is a share of the loan token put in (borrowed plus deposited), so an open that
    /// borrows it on top keeps the whole deposit levered, and Morpho checks the position's health with the fee in its
    /// debt before the open lands. Only buying needs the factory's go-ahead (listed market, fresh price); adding
    /// collateral alone always works. The fee is at most `feeCap` bps.
    function _buy(
        MarketParams memory mp,
        Id id,
        uint256 depositCollateral,
        uint256 loanIn,
        uint256 borrow,
        uint256 minOut,
        uint16 tolerance,
        uint16 feeCap,
        Swap memory swap
    ) internal returns (uint256 collateralBought) {
        uint256 amountIn = borrow + loanIn;
        if (amountIn == 0) {
            if (depositCollateral == 0) revert NothingToDo();
            // A position starts on a listed market, so the factory's first fee on a market can't meet one (it applies
            // at once); adding to an existing position, even on a delisted market, always works.
            if (!FACTORY.isListed(id) && MORPHO.position(id, address(this)).collateral == 0) revert MarketNotListed();
            _supply(mp, depositCollateral, "");
            return 0;
        }
        // Supply at least the oracle floor up front: the borrow inside the callback then never leaves the position
        // deeper while the route runs than the tolerance allows, whoever picked `minOut`. The floor is on what's
        // swapped: the loan token put in, less the fee.
        uint16 premium;
        uint256 fee;
        (premium, minOut, fee) = FACTORY.checkBuy(mp, amountIn, tolerance, minOut, feeCap);
        amountIn -= fee;
        IERC20 collateral = IERC20(mp.collateralToken);
        uint256 before = collateral.balanceOf(address(this)) - depositCollateral;
        bytes memory data = abi.encode(
            Callback({
                market: mp,
                borrowAssets: borrow,
                amountIn: amountIn,
                minOut: minOut,
                maxOracleDeviationBps: tolerance,
                maxPremiumBps: premium,
                swap: swap
            })
        );
        _setLock(AWAITING_CALLBACK);
        _supply(mp, depositCollateral + minOut, data);
        // The swap's surplus over the minimum.
        uint256 surplus = collateral.balanceOf(address(this)) - before;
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
        if (shares == 0 || p.collateralToSell == 0) revert NothingToDo();

        IERC20 loan = IERC20(mp.loanToken);
        uint256 loanBefore = loan.balanceOf(address(this));
        bytes memory data = abi.encode(
            Callback({
                market: mp,
                borrowAssets: 0,
                amountIn: p.collateralToSell,
                minOut: p.minLoanOut,
                maxOracleDeviationBps: p.maxOracleDeviationBps,
                maxPremiumBps: 0,
                swap: p.swap
            })
        );
        loan.forceApprove(address(MORPHO), type(uint256).max);
        _setLock(AWAITING_CALLBACK);
        (assetsRepaid,) = MORPHO.repay(mp, 0, shares, address(this), data);
        loan.forceApprove(address(MORPHO), 0);

        uint256 received = loan.balanceOf(address(this)) + assetsRepaid - loanBefore;
        uint256 sold = pos.collateral - MORPHO.position(id, address(this)).collateral;
        // skate9's fee is on what the sale brought back or the oracle value of the collateral that left, whichever is
        // more, so a route can't shrink it by sending part of the proceeds elsewhere or leaving collateral unsold. The
        // proceeds must cover the repayment and the fee (repaying from the wallet, with no sale, is `repay`).
        (uint256 fair,) = FACTORY.swapBounds(mp, sold, true, 0, 0);
        uint256 fee = (received > fair ? received : fair) * FACTORY.feeBps(id) / BPS;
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

    /* MOVING IN */

    /// @notice Move `source`'s whole position in market `mp` into this account, in one transaction and without a
    /// swap: flash-borrow the debt, repay it for `source`, take its collateral, supply it here and borrow the debt
    /// back. `source` is the owner's wallet, or the owner's account on an older skate9 version the factory recognizes;
    /// it must have authorized this account on Morpho, which `allow` can do by signature (and `revoke` undo in the same
    /// transaction). A move from a key-held wallet must leave this account without permission on it, so it needs the
    /// revoke. A contract wallet can't sign Morpho authorizations (they're ecrecover only), so it authorizes this
    /// account itself and takes the permission back in its own batch. A position from the wallet pays skate9's fee on
    /// its collateral, in collateral, at most `maxFeeBps`; one from an older skate9 account moves free.
    function migrate(
        MarketParams calldata mp,
        address source,
        SignedAuthorization calldata allow,
        SignedAuthorization calldata revoke,
        uint16 maxFeeBps
    ) external onlyOwner lock {
        Id id = mp.id();
        if (!FACTORY.isListed(id)) revert MarketNotListed();
        bool fromWallet = source == owner;
        if (!fromWallet && !FACTORY.isPredecessorAccount(source, owner)) revert NotOwner();
        uint256 feeBps = fromWallet ? FACTORY.feeBps(id) : 0;
        if (feeBps > maxFeeBps) revert FeeAboveMax(feeBps, maxFeeBps);
        _applySignature(allow);
        // Bring the market's interest up to date, so the debt read below is what the repay will take.
        MORPHO.accrueInterest(mp);

        Position memory src = MORPHO.position(id, source);
        if (src.collateral == 0 && src.borrowShares == 0) revert NothingToDo();
        (uint256 debt,) = FACTORY.health(mp, source);
        if (debt == 0) {
            MORPHO.withdrawCollateral(mp, src.collateral, source, address(this));
            _supply(mp, src.collateral, "");
        } else {
            IERC20(mp.loanToken).forceApprove(address(MORPHO), type(uint256).max);
            _setLock(AWAITING_CALLBACK);
            MORPHO.flashLoan(
                mp.loanToken,
                debt,
                abi.encode(Move({market: mp, source: source, shares: src.borrowShares, collateral: src.collateral}))
            );
            IERC20(mp.loanToken).forceApprove(address(MORPHO), 0);
        }
        _applySignature(revoke);
        if (fromWallet) {
            // A revoke that didn't land (one at a stale nonce is skipped), or none, would leave this account free to
            // act for a key-held wallet (an EIP-7702 one too: its key still signs). A contract wallet revokes in its
            // own batch, after this call.
            if (_keyHeld(source) && MORPHO.isAuthorized(source, address(this))) revert RevokeFailed();

            // A position from the wallet pays skate9's fee once, in the asset, as if it had been opened here. It comes
            // out of the position here, so a move the fee would tip past liquidation reverts, and is waived only if the
            // recipient can't receive it. One from an older skate9 account already paid it.
            uint256 fee = src.collateral * feeBps / BPS;
            if (fee > 0) {
                MORPHO.withdrawCollateral(mp, fee, address(this), address(this));
                _payFee(id, IERC20(mp.collateralToken), fee);
            }
        }
        _syncTrims(mp, id);
        emit Migrated(id, source, src.collateral, debt);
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
        if (previous != address(0) && previous != next) MORPHO.setAuthorization(previous, false);
        successor = next;
        if (!MORPHO.isAuthorized(address(this), next)) MORPHO.setAuthorization(next, true);
        emit SuccessorAuthorized(next);
    }

    /// @notice Take the successor's permission back: the owner changing their mind, or the successor itself once it
    /// has moved the positions in.
    function revokeSuccessor() external lock {
        address next = successor;
        if (msg.sender != owner && msg.sender != address(FACTORY) && msg.sender != next) revert NotOwner();
        if (next == address(0)) revert NothingToDo();
        successor = address(0);
        MORPHO.setAuthorization(next, false);
        emit SuccessorRevoked(next);
    }

    /* GENTLE TRIMS */

    /// @notice Switch gentle trims on or off for a market. They're on by default wherever skate9 lists them.
    function setTrims(MarketParams calldata mp, bool on) external onlyOwner lock {
        Id id = mp.id();
        trimsOff[id] = !on;
        _syncTrims(mp, id);
    }

    /// @notice Bring a market's trim permission in line with skate9's listing and the owner's choice, e.g. after a
    /// delist. Anyone may call it: it only ever applies those two and the factory's fixed checks.
    function syncTrims(MarketParams calldata mp) external lock {
        _syncTrims(mp, mp.id());
    }

    /// @dev Authorize the trim contract the factory vets for this market (and revoke a previous one), unless the owner
    /// switched trims off.
    function _syncTrims(MarketParams memory mp, Id id) internal {
        address want = trimsOff[id] ? address(0) : FACTORY.trimmerFor(mp);
        address current = trimmer[id];
        if (want == current) return;
        if (current != address(0)) MORPHO.setAuthorization(current, false);
        if (want != address(0)) MORPHO.setAuthorization(want, true);
        trimmer[id] = want;
        emit TrimsSet(id, want);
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

    /// @dev Inside migrate: with the flash-borrowed debt, repay the source's position, take its collateral, supply it
    /// here and borrow the same debt back for Morpho to pull when this returns.
    function onMorphoFlashLoan(uint256 assets, bytes calldata data) external {
        _enterCallback();
        Move memory mv = abi.decode(data, (Move));
        MORPHO.repay(mv.market, 0, mv.shares, mv.source, "");
        MORPHO.withdrawCollateral(mv.market, mv.collateral, mv.source, address(this));
        IERC20(mv.market.collateralToken).forceApprove(address(MORPHO), mv.collateral);
        MORPHO.supplyCollateral(mv.market, mv.collateral, address(this), "");
        IERC20(mv.market.collateralToken).forceApprove(address(MORPHO), 0);
        MORPHO.borrow(mv.market, assets, 0, address(this), address(this));
    }

    /// @dev Inside reduce: Morpho has booked the repayment, so the withdrawal passes its health check. Withdraw, sell,
    /// and let Morpho pull the repayment when this returns.
    function onMorphoRepay(uint256, bytes calldata data) external {
        _enterCallback();
        Callback memory c = abi.decode(data, (Callback));
        Id id = c.market.id();
        uint256 sell = c.amountIn == type(uint256).max ? MORPHO.position(id, address(this)).collateral : c.amountIn;
        MORPHO.withdrawCollateral(c.market, sell, address(this), address(this));
        _swap(c, c.market.collateralToken, c.market.loanToken, sell, true);
    }

    /* FEE */

    /// @dev Pay `fee` of `token`, held here, to the fee recipient, or let it go if the recipient can't receive it (a
    /// frozen address), so the action goes through; the owner then gets it back with the leftovers.
    function _payFee(Id id, IERC20 token, uint256 fee) internal {
        if (fee == 0) return;
        if (_tryTransfer(token, FACTORY.feeRecipient(), fee)) emit FeeCharged(id, address(token), fee);
        else emit FeeWaived(id, address(token), fee);
    }

    /// @dev Send `amount` collateral out of the position: skate9's fee on it to the fee recipient, the rest to the
    /// owner. A fee the recipient can't receive is let go rather than block the withdrawal.
    function _withdraw(MarketParams memory mp, Id id, uint256 amount) internal {
        uint256 fee = amount * FACTORY.feeBps(id) / BPS;
        if (fee > 0) {
            try MORPHO.withdrawCollateral(mp, fee, address(this), FACTORY.feeRecipient()) {
                amount -= fee;
                emit FeeCharged(id, mp.collateralToken, fee);
            } catch {
                emit FeeWaived(id, mp.collateralToken, fee);
            }
        }
        MORPHO.withdrawCollateral(mp, amount, address(this), owner);
    }

    /* INTERNALS */

    function _supply(MarketParams memory mp, uint256 assets, bytes memory data) internal {
        if (data.length == 0) IERC20(mp.collateralToken).forceApprove(address(MORPHO), assets);
        MORPHO.supplyCollateral(mp, assets, address(this), data);
        IERC20(mp.collateralToken).forceApprove(address(MORPHO), 0);
    }

    function _withdrawAll(MarketParams memory mp, Id id) internal returns (uint256 rest) {
        rest = MORPHO.position(id, address(this)).collateral;
        if (rest > 0) _withdraw(mp, id, rest);
    }

    /// @dev Run the route, then check what arrived: at least `minOut`, at least the oracle value of the input less
    /// the tolerance (both from the factory, read before the route runs), and on a buy no more than the premium above
    /// it. The route may not touch this account's own Morpho position, e.g. by running a trim while the borrow is in
    /// flight.
    function _swap(Callback memory c, address tokenIn, address tokenOut, uint256 amountIn, bool selling)
        internal
        returns (uint256 out)
    {
        Swap memory s = c.swap;
        FACTORY.checkRoute(s.target, s.spender, s.prefund, tokenIn, tokenOut);
        (uint256 fair, uint256 minimum) =
            FACTORY.swapBounds(c.market, amountIn, selling, c.maxOracleDeviationBps, c.minOut);

        Id id = c.market.id();
        Position memory p0 = MORPHO.position(id, address(this));
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        if (s.prefund) IERC20(tokenIn).safeTransfer(s.target, amountIn);
        else IERC20(tokenIn).forceApprove(s.spender, amountIn);

        (bool ok, bytes memory ret) = s.target.call(s.data);
        if (!ok) {
            assembly ("memory-safe") {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        if (!s.prefund) IERC20(tokenIn).forceApprove(s.spender, 0);
        Position memory p1 = MORPHO.position(id, address(this));
        if (p1.collateral != p0.collateral || p1.borrowShares != p0.borrowShares) revert PositionMoved();

        out = IERC20(tokenOut).balanceOf(address(this)) - before;
        if (out < minimum) revert TooLittleReceived(out, minimum);
        if (c.maxPremiumBps > 0 && out * BPS > fair * (BPS + c.maxPremiumBps)) revert PriceBehind(out, fair);
        emit Swapped(s.target, tokenIn, amountIn, tokenOut, out);
    }

    /// @dev Apply a signed Morpho authorization unless it's empty or already in effect (someone else may have
    /// submitted the signature first), so a front-run can't make the move revert.
    function _applySignature(SignedAuthorization calldata s) internal {
        Authorization calldata a = s.authorization;
        if (a.authorizer != address(0) && MORPHO.nonce(a.authorizer) == a.nonce) {
            MORPHO.setAuthorizationWithSig(a, s.signature);
        }
    }

    /// @dev No code, or only an EIP-7702 delegation (0xef0100 ++ address): an address whose key signs.
    function _keyHeld(address a) internal view returns (bool) {
        bytes memory code = a.code;
        return code.length == 0 || (code.length == 23 && bytes3(code) == 0xef0100);
    }

    /// @dev Refund what's left in the account.

    function _finish(MarketParams memory mp) internal {
        _refund(IERC20(mp.loanToken));
        _refund(IERC20(mp.collateralToken));
    }

    /// @dev This account's balance of `token` that no live order has reserved. Reverts if an action spent reserved
    /// tokens, so no action can.
    function _free(IERC20 token) internal view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        uint256 kept = reserved[address(token)];
        if (bal < kept) revert ReservedSpent();
        return bal - kept;
    }

    function _refund(IERC20 token) internal {
        uint256 bal = _free(token);
        if (bal > 0) _tryTransfer(token, owner, bal);
    }

    /// @dev A transfer that reports failure instead of reverting (a frozen fee recipient mustn't block an exit).
    function _tryTransfer(IERC20 token, address to, uint256 amount) internal returns (bool) {
        (bool ok, bytes memory ret) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        return ok && (ret.length == 0 || abi.decode(ret, (bool)));
    }

    function _enterCallback() internal {
        if (msg.sender != address(MORPHO)) revert NotMorpho();
        if (_lockState() != AWAITING_CALLBACK) revert UnexpectedCallback();
        _setLock(LOCKED);
    }

    function _lockState() private view returns (uint256 s) {
        bytes32 slot = LOCK_SLOT;
        assembly ("memory-safe") {
            s := tload(slot)
        }
    }

    function _setLock(uint256 s) private {
        bytes32 slot = LOCK_SLOT;
        assembly ("memory-safe") {
            tstore(slot, s)
        }
    }
}
