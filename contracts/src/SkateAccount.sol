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
    function predecessorFee(MarketParams calldata mp, address source, address owner) external returns (uint256);
    function checkBuy(MarketParams calldata mp, uint256 amountIn, uint256 tolerance, uint256 minOut)
        external
        view
        returns (uint16 maxPremiumBps, uint256 minimum);
    function checkRoute(address target, address spender, bool prefund, address tokenIn, address tokenOut) external view;
    function swapBounds(MarketParams calldata mp, uint256 amountIn, bool selling, uint256 tolerance, uint256 minOut)
        external
        view
        returns (uint256 fair, uint256 minimum);
    function checkOrder(MarketParams calldata mp, ChunkParams calldata rest) external view;
    function trimmerFor(MarketParams calldata mp) external view returns (address);
    function health(MarketParams calldata mp, address account) external view returns (uint256 debt, uint256 value);
    function borrowSharePrice(Id id) external view returns (uint256);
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
///   - skate9 takes `feeBps` of the interest the position pays, at the rate in force while it accrued. It accrues
///     against Morpho's borrow share price, and is collected by borrowing it (when the position has headroom), from
///     USDG proceeds, or, once no debt is left to borrow against, in collateral at the oracle price. Debt repaid
///     straight on Morpho, outside the account, owes the fee until the account's next action. A fee that can't be
///     delivered stays pending rather than blocking an action, and is waived if it can't be taken at a close.
///   - The account holds nothing between actions except the deposit reserved for a live chunk order, which no other
///     action can spend. Leftovers go back to the owner at the end of each action.
///   - Chunk orders: a large open can be split into chunks. The owner's transaction fills the first chunk and reserves
///     the rest of the deposit; the keeper fills the others, one per call, no sooner than `minInterval` apart and no
///     later than the deadline, each checked against the oracle with the order's own tolerance and leaving the
///     position under the order's `maxLtv`. Orders are bounded (the factory's checkOrder). An order ends when the
///     owner cancels, the position closes or disappears, or the market is delisted; anyone can end an expired one.
///     The unused deposit goes back to the owner.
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
    }

    /// @dev The position as the account last left it.
    struct Held {
        uint128 borrowShares;
        uint128 collateral;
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
    uint256 internal constant ORACLE_PRICE_SCALE = 1e36;
    uint256 internal constant WAD = 1e18;
    /// @dev Fee is only collected by borrowing while the debt stays under this share of the position's max borrow
    /// (the factory's FEE_BORROW_HEADROOM_BPS), so collecting it never pushes a position into liquidation or a trim.
    uint256 internal constant FEE_BORROW_HEADROOM_BPS = 9_500;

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
    /// @notice Morpho borrow share price (assets per share, scaled 1e36) when the fee was last brought up to date.
    mapping(Id => uint256) public feeCheckpoint;
    /// @notice skate9's fee rate (bps of interest) in force since the checkpoint: interest accrued until the next one
    /// is charged at it, whatever the factory's rate is by then.
    mapping(Id => uint16) public feeRate;
    /// @notice Fee accrued and not yet collected, in loan token units.
    mapping(Id => uint256) public pendingFee;
    /// @dev Each position as the account's last action left it.
    mapping(Id => Held) public held;
    /// @notice Tokens held for live chunk orders: never refunded, swept or spent while an order needs them.
    mapping(address => uint256) public reserved;
    mapping(Id => ChunkOrder) internal _orders;
    /// @dev Markets with a live order.
    Id[] internal _orderIds;
    /// @dev Every market this account has acted on.
    Id[] internal _markets;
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
    event FeeAccrued(Id indexed id, uint256 amount);
    /// @param borrowed true when collected by borrowing it, false when paid from proceeds.
    event FeeCharged(Id indexed id, uint256 amount, bool borrowed);
    /// @notice A fee owed with no debt left to borrow against, taken as `collateral` at the oracle price.
    event FeeChargedInCollateral(Id indexed id, uint256 amount, uint256 collateral);
    event FeeWaived(Id indexed id, uint256 amount);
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
    ///   pull deposits -> supplyCollateral(deposit + minOut) { borrow -> swap to collateral } -> supply surplus
    ///   -> collect fee -> refund leftovers.
    function open(OpenParams calldata p) external onlyOwner lock returns (uint256 collateralBought) {
        collateralBought = _open(p);
    }

    /// @notice Open in chunks: fill the first chunk now (`first`, exactly like `open`) and leave the rest (`rest`) to
    /// the keeper. One order per market at a time.
    function openChunked(OpenParams calldata first, ChunkParams calldata rest)
        external
        onlyOwner
        lock
        returns (uint256 collateralBought)
    {
        MarketParams memory mp = first.market;
        Id id = mp.id();
        if (_orders[id].chunksLeft != 0) revert OrderExists();
        FACTORY.checkOrder(mp, rest);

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
            maxLtv: rest.maxLtv
        });
        _orderIds.push(id);
        if (_orderIds.length == 1) FACTORY.setHasOrders(true);
        emit OrderPlaced(id, uint256(rest.chunks) + 1, rest.depositLoan, rest.borrowAssets, rest.deadline);

        collateralBought = _open(first);
        emit ChunkFilled(id, 1, first.borrowAssets + first.depositLoan, collateralBought);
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
        reserved[mp.loanToken] -= loanIn;

        _accrueFee(mp, id);
        collateralBought = _buy(mp, 0, loanIn, borrow, minCollateralOut, tolerance, swap);
        _collectFeeByBorrowing(mp, id);
        (uint256 debt, uint256 value) = FACTORY.health(mp, address(this));
        if (debt * WAD > value * maxLtv) revert LtvTooHigh();
        emit ChunkFilled(id, chunk, loanIn + borrow, collateralBought);
        if (left == 1) _endOrder(id, 0);
        _finish(mp, id);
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

    /// @notice Every market this account has acted on.
    function markets() external view returns (Id[] memory) {
        return _markets;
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
        _accrueFee(mp, id);

        if (p.depositCollateral > 0) {
            IERC20(mp.collateralToken).safeTransferFrom(owner, address(this), p.depositCollateral);
        }
        if (p.depositLoan > 0) IERC20(mp.loanToken).safeTransferFrom(owner, address(this), p.depositLoan);

        collateralBought = _buy(
            mp, p.depositCollateral, p.depositLoan, p.borrowAssets, p.minCollateralOut, p.maxOracleDeviationBps, p.swap
        );

        _collectFeeByBorrowing(mp, id);
        _syncTrims(mp, id);
        emit Opened(id, p.depositCollateral, p.depositLoan, p.borrowAssets, collateralBought);
        _finish(mp, id);
    }

    /// @dev With `depositCollateral` and `loanIn` already in the account: supplyCollateral(deposit + minOut)
    /// { borrow -> swap to collateral } -> supply the surplus. Returns the collateral bought. Only buying needs the
    /// factory's go-ahead (listed market, fresh price); adding collateral alone always works.
    function _buy(
        MarketParams memory mp,
        uint256 depositCollateral,
        uint256 loanIn,
        uint256 borrow,
        uint256 minOut,
        uint16 tolerance,
        Swap memory swap
    ) internal returns (uint256 collateralBought) {
        uint256 amountIn = borrow + loanIn;
        if (amountIn == 0) {
            if (depositCollateral == 0) revert NothingToDo();
            _supply(mp, depositCollateral, "");
            return 0;
        }
        // Supply at least the oracle floor up front: the borrow inside the callback then never leaves the position
        // deeper while the route runs than the tolerance allows, whoever picked `minOut`.
        uint16 premium;
        (premium, minOut) = FACTORY.checkBuy(mp, amountIn, tolerance, minOut);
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
    }

    /// @notice Reduce or close a position in one call:
    ///   collect fee -> repay(shares) { withdraw collateral -> swap to loan token } -> pay fee -> [withdraw rest]
    ///   -> refund.
    function reduce(ReduceParams calldata p) external onlyOwner lock returns (uint256 assetsRepaid) {
        if (block.timestamp > p.deadline) revert Expired();
        MarketParams memory mp = p.market;
        Id id = mp.id();
        _accrueFee(mp, id);
        // The fee joins the debt first where there's headroom, so the repay below covers it.
        _collectFeeByBorrowing(mp, id);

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
        // Closing stops any chunk order on this market.
        bool closing = p.withdrawRest || p.collateralToSell == type(uint256).max;
        if (closing && _orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
        _settleFee(mp, id, loan);
        if (p.withdrawRest) _withdrawAll(mp, id);

        emit Reduced(id, shares, assetsRepaid, sold, received);
        _finish(mp, id);
    }

    /// @notice Repay from the wallet and/or withdraw collateral, with no swap. A full close (all collateral) with
    /// enough pulled to cover the fee needs no price, so it works even while the oracle is down.
    function repay(RepayParams calldata p) external onlyOwner lock returns (uint256 assetsRepaid) {
        MarketParams memory mp = p.market;
        Id id = mp.id();
        _accrueFee(mp, id);
        _collectFeeByBorrowing(mp, id);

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
        // Closing stops any chunk order on this market, as in reduce.
        if (closing && _orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
        _settleFee(mp, id, loan);

        uint256 withdrawn;
        if (closing) {
            withdrawn = _withdrawAll(mp, id);
        } else if (p.withdrawCollateral > 0) {
            MORPHO.withdrawCollateral(mp, p.withdrawCollateral, address(this), owner);
            withdrawn = p.withdrawCollateral;
        }

        emit Repaid(id, shares, assetsRepaid, withdrawn);
        _finish(mp, id);
    }

    /* MOVING IN */

    /// @notice Move `source`'s whole position in market `mp` into this account, in one transaction and without a
    /// swap: flash-borrow the debt, repay it for `source`, take its collateral, supply it here and borrow the debt
    /// back. `source` is the owner's wallet, or the owner's account on an older skate9 version the factory recognizes;
    /// it must have authorized this account on Morpho, which `allow` can do by signature (and `revoke` undo in the same
    /// transaction). skate9's fee only applies to interest from now on.
    function migrate(
        MarketParams calldata mp,
        address source,
        SignedAuthorization calldata allow,
        SignedAuthorization calldata revoke
    ) external onlyOwner lock {
        Id id = mp.id();
        if (!FACTORY.isListed(id)) revert MarketNotListed();
        _applySignature(allow);
        _accrueFee(mp, id);
        // From an older account (which the factory checks), skate9's fee there comes along, up to now.
        if (source != owner) pendingFee[id] += FACTORY.predecessorFee(mp, source, owner);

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
        // The older account is empty now: a checkpoint there waives the fee this account just took on, so it can't be
        // charged twice.
        if (source != owner) {
            try SkateAccount(source).checkpoint(mp) {} catch {}
        }
        _collectFeeByBorrowing(mp, id);
        _syncTrims(mp, id);
        emit Migrated(id, source, src.collateral, debt);
        _finish(mp, id);
    }

    /// @notice Let the owner's account on the next skate9 version move this account's positions in (with its
    /// `migrate`). The factory names the next version; the owner decides when. Fees owed on every market are brought
    /// up to date and collected where the position has headroom, and every live chunk order ends.
    function authorizeSuccessor(address next) external onlyOwner lock {
        if (!FACTORY.isSuccessorAccount(next, owner)) revert NotSuccessor();
        for (uint256 i; i < _markets.length; ++i) {
            Id id = _markets[i];
            MarketParams memory mp = MORPHO.idToMarketParams(id);
            _accrueFee(mp, id);
            _collectFeeByBorrowing(mp, id);
            _hold(id);
        }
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

    /* FEE CHECKPOINT */

    /// @notice Bring skate9's fee on a market this account has used up to date, and record the position as it stands.
    /// Anyone may call it: skate9's keeper does as soon as it sees the debt repaid outside the account, so the fee
    /// stops counting the repaid debt then. It only ever moves the checkpoint; nothing is transferred.
    function checkpoint(MarketParams calldata mp) external lock {
        Id id = mp.id();
        if (feeCheckpoint[id] == 0) revert NothingToDo();
        _accrueFee(mp, id);
        _hold(id);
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

    /// @dev Accrue Morpho interest, then add the checkpoint's fee rate of the interest the position paid since the
    /// checkpoint, and start a new one at the factory's current rate. Without the account acting, debt only falls
    /// through a trim or liquidation (which take collateral too: interest is charged on the debt left) or a repayment
    /// made straight on Morpho (collateral untouched: interest is charged on the debt the account last left, as if the
    /// repayment had come through it now). A position that's gone entirely has its pending fee waived.
    function _accrueFee(MarketParams memory mp, Id id) internal {
        MORPHO.accrueInterest(mp);
        uint256 price = FACTORY.borrowSharePrice(id);
        uint256 last = feeCheckpoint[id];
        Position memory pos = MORPHO.position(id, address(this));
        if (pos.borrowShares == 0 && pos.collateral == 0) {
            // The position is gone (a liquidation took it all, bad debt included): nothing is left to charge.
            uint256 waived = pendingFee[id];
            if (waived > 0) {
                pendingFee[id] = 0;
                emit FeeWaived(id, waived);
            }
        }
        if (last == 0) {
            _markets.push(id);
        } else if (price > last) {
            Held memory h = held[id];
            uint256 shares =
                pos.collateral >= h.collateral && h.borrowShares > pos.borrowShares ? h.borrowShares : pos.borrowShares;
            uint256 fee = shares * (price - last) / ORACLE_PRICE_SCALE * feeRate[id] / BPS;
            if (fee > 0) {
                pendingFee[id] += fee;
                emit FeeAccrued(id, fee);
            }
        }
        feeCheckpoint[id] = price;
        feeRate[id] = FACTORY.feeBps(id);
    }

    /// @dev Borrow the pending fee straight to the fee recipient, but only while the position has debt and stays
    /// under FEE_BORROW_HEADROOM_BPS of its max borrow, and only if the borrow goes through (an oracle that can't price
    /// the position, or a recipient that can't receive, leaves it pending rather than blocking the action).
    function _collectFeeByBorrowing(MarketParams memory mp, Id id) internal {
        uint256 fee = pendingFee[id];
        if (fee == 0) return;
        (uint256 debt, uint256 value) = FACTORY.health(mp, address(this));
        if (debt == 0 || (debt + fee) * BPS * WAD >= value * mp.lltv * FEE_BORROW_HEADROOM_BPS) return;
        try MORPHO.borrow(mp, fee, 0, address(this), FACTORY.feeRecipient()) {
            pendingFee[id] = 0;
            emit FeeCharged(id, fee, true);
        } catch {}
    }

    /// @dev After a repay: pay the pending fee from loan token in hand, then borrow what's left of it. With no debt
    /// left to borrow against, take it in collateral at the oracle price instead, or waive it if that can't be done
    /// (no price, a recipient that can't receive) rather than block the exit.
    function _settleFee(MarketParams memory mp, Id id, IERC20 loan) internal {
        uint256 fee = pendingFee[id];
        if (fee == 0) return;
        uint256 pay = _free(loan);
        if (pay > fee) pay = fee;
        if (pay > 0 && _tryTransfer(loan, FACTORY.feeRecipient(), pay)) {
            fee -= pay;
            pendingFee[id] = fee;
            emit FeeCharged(id, pay, false);
        }
        if (fee == 0) return;
        (uint256 debt, uint256 value) = FACTORY.health(mp, address(this));
        if (debt > 0) {
            _collectFeeByBorrowing(mp, id);
            return;
        }
        pendingFee[id] = 0;
        if (value > 0) {
            uint256 collateral = MORPHO.position(id, address(this)).collateral;
            uint256 take = fee >= value ? collateral : (collateral * fee + value - 1) / value;
            try MORPHO.withdrawCollateral(mp, take, address(this), FACTORY.feeRecipient()) {
                emit FeeChargedInCollateral(id, fee, take);
                return;
            } catch {}
        }
        emit FeeWaived(id, fee);
    }

    /* INTERNALS */

    function _supply(MarketParams memory mp, uint256 assets, bytes memory data) internal {
        if (data.length == 0) IERC20(mp.collateralToken).forceApprove(address(MORPHO), assets);
        MORPHO.supplyCollateral(mp, assets, address(this), data);
        IERC20(mp.collateralToken).forceApprove(address(MORPHO), 0);
    }

    function _withdrawAll(MarketParams memory mp, Id id) internal returns (uint256 rest) {
        rest = MORPHO.position(id, address(this)).collateral;
        if (rest > 0) MORPHO.withdrawCollateral(mp, rest, address(this), owner);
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

    /// @dev Record the position as this action leaves it (for the fee), and refund what's left in the account.
    function _finish(MarketParams memory mp, Id id) internal {
        _hold(id);
        _refund(IERC20(mp.loanToken));
        _refund(IERC20(mp.collateralToken));
    }

    function _hold(Id id) internal {
        Position memory pos = MORPHO.position(id, address(this));
        held[id] = Held(pos.borrowShares, pos.collateral);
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
