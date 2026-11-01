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
    function setHasOrders(bool hasOrders) external;
    function isSuccessorAccount(address next, address owner) external view returns (bool);
    function namesSuccessor(address next) external view returns (bool);
    function checkBuy(
        MarketParams calldata mp,
        uint256 amountIn,
        uint256 tolerance,
        uint256 minOut,
        uint16 feeCap,
        uint256 order
    ) external view returns (uint256 minimum, uint256 fee);
    function checkBought(MarketParams calldata mp, uint256 out, uint256 fair, uint256 order) external view;
    function checkRoute(address target, address spender, bool prefund, address tokenIn, address tokenOut) external view;
    function swapBounds(MarketParams calldata mp, uint256 amountIn, bool selling, uint256 tolerance, uint256 minOut)
        external
        view
        returns (uint256 fair, uint256 minimum);
    function checkOrder(MarketParams calldata mp, uint256 firstIn, ChunkParams calldata rest)
        external
        view
        returns (uint256 order, uint256 fee);
    function checkFill(Id id, address filler, uint256 order) external view returns (bool live);
    function moveTerms(MarketParams calldata mp, address source, address owner)
        external
        view
        returns (uint256 fee, bool trimsOff);
    function saleTerms(MarketParams calldata mp, uint256 amount) external view returns (uint256 fair, uint256 bps);
    function feeTerms(Id id) external view returns (uint256 bps, address recipient);
    function checkOrderFits(MarketParams calldata mp, ChunkParams calldata rest, address trim)
        external
        view
        returns (uint256 collateral);
    function checkLtv(MarketParams calldata mp, uint256 maxLtv, address trim) external;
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
    function MORPHO() external view returns (address);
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
///   - Moving in: `migrate` moves a Morpho position from the owner's wallet (or from the owner's account on an older
///     skate9 version the factory recognizes) into this account in one transaction, with a flash loan and no swap.
///   - Moving on: `authorizeSuccessor` lets the owner's account on the next skate9 version take positions over, once
///     the factory has named it for its successor delay. The permission stays after a move until the owner takes it
///     back (`revokeSuccessor`); no account version takes it back on its own.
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
        /// The position's collateral after the last fill: less at the next fill means a trim or a liquidation took
        /// some, and the order ends.
        uint128 collateralAfter;
        /// The price guard the order was placed under, as the factory's checkOrder named it: its fills must pass it too.
        uint32 guard;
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
        uint256 borrowAssets; // open: borrowed inside the callback; reduce: skate9's fee taken in collateral first
        uint256 amountIn; // open: loan token to swap; reduce: collateral to withdraw and sell
        uint256 minOut;
        uint16 maxOracleDeviationBps;
        uint256 order; // buy: the factory's order ref for a keeper fill (zero: the owner's own buy)
        uint256 least; // buy: the least of amountIn its route may swap (what's left after the fee at the buy's cap)
        Swap swap;
    }

    /* CONSTANTS AND IMMUTABLES (shared by every clone through the implementation's code) */

    uint256 internal constant BPS = 10_000;
    /// @dev The factory's MAX_FEE_BPS: no fee in force is ever higher, so no buy's cap needs to be.
    uint16 internal constant MAX_FEE_BPS = 100;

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
    /// @notice Leftovers the owner can't receive (a frozen address) stay here, free for the next action or a sweep.
    event RefundHeld(address indexed token, uint256 amount);
    event Migrated(Id indexed id, address indexed source, uint256 collateral, uint256 debt);
    event TrimsSet(Id indexed id, address trimmer);
    /// @notice The owner switched trims on or off for a market (TrimsSet follows if the trim contract changes).
    event TrimsChosen(Id indexed id, bool on);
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
    error NotAuthorized();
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

    function _endOrder(Id id, uint256 chunksLeft) internal {
        uint256 refund = _orders[id].loanLeft;
        IERC20 loan = IERC20(_orders[id].market.loanToken);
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
            reserved[address(loan)] -= refund;
            // A refund the owner can't receive (a frozen address) stays here, free for the next action or a sweep;
            // the event then reports none.
            if (!_tryTransfer(loan, owner, refund)) refund = 0;
        }
        emit OrderEnded(id, chunksLeft, refund);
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

    /* MOVING IN */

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
    ) external onlyOwner lock {
        Id id = mp.id();
        bool fromWallet = source == owner;
        (uint256 feeBps, bool off) = FACTORY.moveTerms(mp, source, owner);
        if (feeBps > maxFeeBps) revert FeeAboveMax(feeBps, maxFeeBps);
        if (off) trimsOff[id] = true;
        if (_orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
        _applySignature(allow, source);
        // Anyone can submit the signatures first, the revoke too, which leaves this account without permission: stop
        // here with a clear error, so the app can ask for fresh signatures.
        if (!MORPHO.isAuthorized(source, address(this))) revert NotAuthorized();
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
        _applySignature(revoke, source);
        if (fromWallet) {
            // A revoke that didn't land (one at a stale nonce is skipped), or none, would leave this account free to
            // act for a key-held wallet (an EIP-7702 one too: its key still signs). A contract wallet revokes in its
            // own batch, after this call.
            if (_keyHeld(source) && MORPHO.isAuthorized(source, address(this))) revert RevokeFailed();

            // A position from the wallet pays skate9's fee once, in the asset, as if it had been opened here. It comes
            // out of the position here, so a move the fee would tip past liquidation reverts, and is waived only if the
            // recipient can't receive it. One from an older skate9 account already paid it.
            uint256 fee = _fee(src.collateral, feeBps);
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

    /// @dev Authorize the trim contract the factory vets for this market (and revoke a previous one), unless the owner
    /// switched trims off. Through _authorize, so a Morpho bit that ever differs from `trimmer` can't block opens,
    /// fills or moves.
    function _syncTrims(MarketParams memory mp, Id id) internal {
        address want = trimsOff[id] ? address(0) : FACTORY.trimmerFor(mp);
        address current = trimmer[id];
        if (want == current) return;
        if (current != address(0)) _authorize(current, false);
        if (want != address(0)) _authorize(want, true);
        trimmer[id] = want;
        emit TrimsSet(id, want);
    }

    /// @dev Set this account's Morpho permission for `who` to `on`, unless it already is: Morpho reverts setting a
    /// permission to what it is.
    function _authorize(address who, bool on) internal {
        if (MORPHO.isAuthorized(address(this), who) != on) MORPHO.setAuthorization(who, on);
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

    /// @dev Inside reduce: Morpho has booked the repayment, so the withdrawal passes its health check. Withdraw, take
    /// the fee in collateral if reduce said to, sell the rest, and let Morpho pull the repayment when this returns.
    function onMorphoRepay(uint256, bytes calldata data) external {
        _enterCallback();
        Callback memory c = abi.decode(data, (Callback));
        MORPHO.withdrawCollateral(c.market, c.amountIn, address(this), address(this));
        if (c.borrowAssets > 0) _payFee(c.market.id(), IERC20(c.market.collateralToken), c.borrowAssets);
        _swap(c, c.market.collateralToken, c.market.loanToken, c.amountIn - c.borrowAssets, true);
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

    /// @dev skate9's fee of `bps` on `amount`, rounded up, so no trade is too small to pay it.
    function _fee(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return (amount * bps + BPS - 1) / BPS;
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
    /// the tolerance (both from the factory, read before the route runs), and on a buy, once the route has run, no
    /// more than the premium above it with the market's pool still in line (the factory's checkBought). A buy's input
    /// is what its route kept: what it was sent less what came back. The route may not touch this account's own
    /// Morpho position, e.g. by running a trim while the borrow is in flight.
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
        uint256 before = _balance(IERC20(tokenOut));
        uint256 held = _balance(IERC20(tokenIn));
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

        out = _balance(IERC20(tokenOut)) - before;
        if (!selling) {
            // A buy's route settles the amount it was planned with and hands back the rest (more than planned when a
            // fee cut landed first), so hold what arrived to what it kept, with the oracle value read before it ran.
            // Never to less than `least`: anything else handed back with it (a donation parked in the router) mustn't
            // shrink the input and so trip the premium check.
            // The clamp has a cost for a route planned below the buy's cap (on a lower fee in force): loan token
            // parked in the router and swept back with the route's leftover sets `kept` to `least` though the route
            // swapped more, so the premium ceiling (checkBought) tightens by up to the fee delta, the cap less the fee
            // planned with. A buy at the edge of the max premium then reverts, and the parked tokens stay in the
            // router for anyone to sweep. So routes are planned at the cap, where the clamp is exact: the keeper plans
            // each fill at the order's fee, and an owner's buy signs its cap at the fee it planned with.
            uint256 back = _balance(IERC20(tokenIn)) + amountIn - held;
            uint256 kept = amountIn - c.least > back ? amountIn - back : c.least;
            if (kept < amountIn) {
                fair = fair * kept / amountIn;
                minimum = fair * (BPS - c.maxOracleDeviationBps) / BPS;
                if (minimum < c.minOut) minimum = c.minOut;
            }
        }
        if (out < minimum) revert TooLittleReceived(out, minimum);
        if (!selling) FACTORY.checkBought(c.market, out, fair, c.order);
        emit Swapped(s.target, tokenIn, amountIn, tokenOut, out);
    }

    /// @dev Apply a signed Morpho authorization of this account by `source`, unless it's empty or its nonce is already
    /// used (someone else may have submitted it first). Submitting the allow first doesn't stop the move; submitting
    /// the revoke too does, and migrate then reverts NotAuthorized.
    function _applySignature(SignedAuthorization calldata s, address source) internal {
        Authorization calldata a = s.authorization;
        if (a.authorizer == address(0)) return;
        if (a.authorizer != source || a.authorized != address(this)) revert NotAuthorized();
        if (MORPHO.nonce(a.authorizer) == a.nonce) MORPHO.setAuthorizationWithSig(a, s.signature);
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
        uint256 bal = _balance(token);
        uint256 kept = reserved[address(token)];
        if (bal < kept) revert ReservedSpent();
        return bal - kept;
    }

    /// @dev This account's balance of `token`: one function for every read keeps the account under the size limit.
    function _balance(IERC20 token) internal view returns (uint256) {
        return token.balanceOf(address(this));
    }

    function _refund(IERC20 token) internal {
        uint256 bal = _free(token);
        if (bal > 0 && !_tryTransfer(token, owner, bal)) emit RefundHeld(address(token), bal);
    }

    /// @dev A transfer that reports failure instead of reverting (a frozen fee recipient mustn't block an exit), as
    /// OpenZeppelin's _callOptionalReturnBool judges it: success with no return data from a token with code, or
    /// exactly `true`. Odd return data counts as a failure, not a revert, and at most one word of it is copied.
    function _tryTransfer(IERC20 token, address to, uint256 amount) internal returns (bool ok) {
        bytes memory data = abi.encodeCall(IERC20.transfer, (to, amount));
        assembly ("memory-safe") {
            ok := call(gas(), token, 0, add(data, 0x20), mload(data), 0, 0x20)
            let size := returndatasize()
            ok := and(ok, or(and(iszero(size), gt(extcodesize(token), 0)), and(gt(size, 31), eq(mload(0), 1))))
        }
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
