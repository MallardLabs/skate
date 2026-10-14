// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {
    IMorpho,
    MarketParams,
    Id,
    Market,
    Position,
    Authorization,
    Signature
} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";

/// @notice What an account needs from its factory: who it may swap through, which markets it may open, and the fee.
interface ISkateAccountFactory {
    function isRouter(address target) external view returns (bool);
    function isSpender(address spender) external view returns (bool);
    function isListed(Id id) external view returns (bool);
    function feeBps(Id id) external view returns (uint16);
    function feeRecipient() external view returns (address);
    function keeper() external view returns (address);
    function setHasOrders(bool hasOrders) external;
    function preLiquidationOf(Id id) external view returns (address);
    function PRE_LIQUIDATION_FACTORY() external view returns (address);
    function isSuccessorAccount(address next, address owner) external view returns (bool);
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

interface IOwned {
    function owner() external view returns (address);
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
///   - Every swap is checked on-chain: at least `minOut`, and at least the oracle value less the caller's tolerance.
///     A route that pays too little, pays someone else, or isn't on the factory's allowlist reverts the whole action.
///   - skate9 takes `feeBps` of the interest the position pays. It accrues against Morpho's borrow share price, and is
///     collected by borrowing it (when the position has headroom) or from USDG proceeds. It never blocks an exit: a
///     full close pays what it can from proceeds and waives the rest.
///   - The account holds nothing between actions except the deposit reserved for a live chunk order. Leftovers go
///     back to the owner at the end of each action.
///   - Chunk orders: a large open can be split into chunks. The owner's transaction fills the first chunk and reserves
///     the rest of the deposit; the keeper fills the others, one per call, no sooner than `minInterval` apart and no
///     later than the deadline, each checked against the oracle with the order's own tolerance. The owner can cancel
///     at any time, and anyone can end an expired order; the unused deposit goes back to the owner.
///   - Gentle trims: when a market has a Morpho PreLiquidation contract listed, the account lets it trim the position a
///     little before Morpho's liquidation line, a slice at a time, for a small fee instead of the liquidation bonus.
///     The account checks the contract itself (made by Morpho's PreLiquidation factory, for this market and oracle,
///     starting at most 10 LTV points early, at most half the debt per step, at most a 3% fee) so a compromised
///     admin can't list a harmful one. The owner can switch trims off per market.
///   - Moving in: `migrate` moves a Morpho position from the owner's wallet (or from the owner's account on an older
///     skate9 version) into this account in one transaction, with a flash loan and no swap.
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
        /// Least collateral the swap must return. Supplied up front, so the borrow is backed inside the callback.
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

    /// @notice The chunks after the first: what the owner signs once, and the keeper fills within.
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
        Swap swap;
    }

    /* CONSTANTS AND IMMUTABLES (shared by every clone through the implementation's code) */

    uint256 internal constant BPS = 10_000;
    uint256 internal constant ORACLE_PRICE_SCALE = 1e36;
    uint256 internal constant WAD = 1e18;
    /// @dev Morpho's virtual shares and assets (SharesMathLib).
    uint256 internal constant VIRTUAL_SHARES = 1e6;
    uint256 internal constant VIRTUAL_ASSETS = 1;
    /// @dev Fee is only collected by borrowing while the debt stays under this share of the position's max borrow, so
    /// collecting it can never be what pushes a position into liquidation.
    uint256 internal constant FEE_BORROW_HEADROOM_BPS = 9_500;
    /// @dev Bounds on a PreLiquidation contract the account will authorize: trims start at most 10 LTV points before
    /// liquidation, repay at most half the debt per step, and pay the trimmer at most 3%.
    uint256 internal constant MAX_TRIM_EARLY = 0.1e18;
    uint256 internal constant MAX_TRIM_CLOSE = 0.5e18;
    uint256 internal constant MAX_TRIM_INCENTIVE = 1.03e18;
    /// @dev Canonical Permit2: never a valid router, since an approval to it would outlive the swap.
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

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
    /// @notice Fee accrued and not yet collected, in loan token units.
    mapping(Id => uint256) public pendingFee;
    /// @notice Tokens held for live chunk orders: never refunded or swept while an order needs them.
    mapping(address => uint256) public reserved;
    mapping(Id => ChunkOrder) internal _orders;
    /// @dev Markets with a live order.
    Id[] internal _orderIds;
    /// @notice The PreLiquidation contract this account lets trim each market (zero when trims are off).
    mapping(Id => address) public trimmer;
    /// @notice Markets where the owner switched trims off.
    mapping(Id => bool) public trimsOff;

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
    event FeeWaived(Id indexed id, uint256 amount);
    event OrderPlaced(Id indexed id, uint256 chunks, uint256 depositLoan, uint256 borrowAssets, uint256 deadline);
    event ChunkFilled(Id indexed id, uint256 chunk, uint256 amountIn, uint256 collateralBought);
    /// @param chunksLeft 0 when every chunk filled; otherwise it was cancelled or expired.
    event OrderEnded(Id indexed id, uint256 chunksLeft, uint256 refunded);
    event Migrated(Id indexed id, address indexed source, uint256 collateral, uint256 debt);
    event TrimsSet(Id indexed id, address trimmer);
    event SuccessorAuthorized(address indexed next);

    /* ERRORS */

    error NotOwner();
    error NotMorpho();
    error AlreadyInitialized();
    error Reentrancy();
    error UnexpectedCallback();
    error MarketNotListed();
    error RouterNotAllowed();
    error NothingToDo();
    error TooLittleReceived(uint256 received, uint256 minimum);
    error BadDeviation();
    error Expired();
    error NotKeeper();
    error OrderExists();
    error NoOrder();
    error TooSoon();
    error NotExpired();
    error NotSuccessor();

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
        if (msg.sender != owner && msg.sender != address(FACTORY)) revert NotOwner();
        _;
    }

    modifier lock() {
        if (_lockState() != UNLOCKED) revert Reentrancy();
        _setLock(LOCKED);
        _;
        _setLock(UNLOCKED);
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
        if (rest.chunks == 0 || rest.borrowAssets + rest.depositLoan == 0) revert NothingToDo();
        if (rest.maxOracleDeviationBps > BPS) revert BadDeviation();
        if (rest.deadline <= block.timestamp) revert Expired();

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
            deadline: rest.deadline
        });
        _orderIds.push(id);
        if (_orderIds.length == 1) FACTORY.setHasOrders(true);
        emit OrderPlaced(id, rest.chunks + 1, rest.depositLoan, rest.borrowAssets, rest.deadline);

        collateralBought = _open(first);
        emit ChunkFilled(id, 1, first.borrowAssets + first.depositLoan, collateralBought);
    }

    /// @notice The keeper fills the next chunk of `id`'s order, through a route it picked. The order's tolerance and
    /// the keeper's own minimum both apply; the last chunk takes whatever is left.
    function fillChunk(Id id, uint256 minCollateralOut, Swap calldata swap)
        external
        lock
        returns (uint256 collateralBought)
    {
        if (msg.sender != FACTORY.keeper()) revert NotKeeper();
        ChunkOrder storage o = _orders[id];
        if (o.chunksLeft == 0) revert NoOrder();
        if (block.timestamp > o.deadline) revert Expired();
        if (block.timestamp < uint256(o.lastFill) + o.minInterval) revert TooSoon();

        uint256 loanIn = o.chunksLeft == 1 ? o.loanLeft : o.loanLeft / o.chunksLeft;
        uint256 borrow = o.chunksLeft == 1 ? o.borrowLeft : o.borrowLeft / o.chunksLeft;
        o.loanLeft -= uint128(loanIn);
        o.borrowLeft -= uint128(borrow);
        o.chunksLeft -= 1;
        o.lastFill = uint40(block.timestamp);
        uint256 chunk = o.chunksTotal - o.chunksLeft;
        MarketParams memory mp = o.market;
        uint16 tolerance = o.maxOracleDeviationBps;
        reserved[mp.loanToken] -= loanIn;

        _accrueFee(mp, id);
        collateralBought = _buy(mp, 0, loanIn, borrow, minCollateralOut, tolerance, swap);
        _collectFeeByBorrowing(mp, id);
        emit ChunkFilled(id, chunk, loanIn + borrow, collateralBought);
        if (o.chunksLeft == 0) _endOrder(id, 0);
        _refund(IERC20(mp.loanToken));
        _refund(IERC20(mp.collateralToken));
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

    function orderOf(Id id) external view returns (ChunkOrder memory) {
        return _orders[id];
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
            IERC20(o.market.loanToken).safeTransfer(owner, refund);
        }
        emit OrderEnded(id, chunksLeft, refund);
    }

    function _open(OpenParams calldata p) internal returns (uint256 collateralBought) {
        if (block.timestamp > p.deadline) revert Expired();
        MarketParams memory mp = p.market;
        Id id = mp.id();
        if (!FACTORY.isListed(id)) revert MarketNotListed();
        _accrueFee(mp, id);

        IERC20 collateral = IERC20(mp.collateralToken);
        IERC20 loan = IERC20(mp.loanToken);
        if (p.depositCollateral > 0) collateral.safeTransferFrom(owner, address(this), p.depositCollateral);
        if (p.depositLoan > 0) loan.safeTransferFrom(owner, address(this), p.depositLoan);

        collateralBought = _buy(
            mp, p.depositCollateral, p.depositLoan, p.borrowAssets, p.minCollateralOut, p.maxOracleDeviationBps, p.swap
        );

        _collectFeeByBorrowing(mp, id);
        _syncTrims(mp, id);
        emit Opened(id, p.depositCollateral, p.depositLoan, p.borrowAssets, collateralBought);
        _refund(loan);
        _refund(collateral);
    }

    /// @dev With `depositCollateral` and `loanIn` already in the account: supplyCollateral(deposit + minOut)
    /// { borrow -> swap to collateral } -> supply the surplus. Returns the collateral bought.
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
        IERC20 collateral = IERC20(mp.collateralToken);
        uint256 before = collateral.balanceOf(address(this)) - depositCollateral;
        bytes memory data = abi.encode(
            Callback({
                market: mp,
                borrowAssets: borrow,
                amountIn: amountIn,
                minOut: minOut,
                maxOracleDeviationBps: tolerance,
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
    ///   repay(shares) { withdraw collateral -> swap to loan token } -> pay fee -> [withdraw rest] -> refund.
    function reduce(ReduceParams calldata p) external onlyOwner lock returns (uint256 assetsRepaid) {
        if (block.timestamp > p.deadline) revert Expired();
        MarketParams memory mp = p.market;
        Id id = mp.id();
        _accrueFee(mp, id);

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
        _settleFee(mp, id, loan, p.withdrawRest);
        if (p.withdrawRest) _withdrawAll(mp, id);

        emit Reduced(id, shares, assetsRepaid, sold, received);
        _refund(loan);
        _refund(IERC20(mp.collateralToken));
    }

    /// @notice Repay from the wallet and/or withdraw collateral, with no swap.
    function repay(RepayParams calldata p) external onlyOwner lock returns (uint256 assetsRepaid) {
        MarketParams memory mp = p.market;
        Id id = mp.id();
        _accrueFee(mp, id);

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
        _settleFee(mp, id, loan, closing);

        uint256 withdrawn;
        if (closing) {
            withdrawn = _withdrawAll(mp, id);
        } else if (p.withdrawCollateral > 0) {
            MORPHO.withdrawCollateral(mp, p.withdrawCollateral, address(this), owner);
            withdrawn = p.withdrawCollateral;
        }

        emit Repaid(id, shares, assetsRepaid, withdrawn);
        _refund(loan);
    }

    /* MOVING IN */

    /// @notice Move `source`'s whole position in market `mp` into this account, in one transaction and without a
    /// swap: flash-borrow the debt, repay it for `source`, take its collateral, supply it here and borrow the debt
    /// back. `source` is the owner's wallet, or the owner's account on an older skate9 version; it must have authorized
    /// this account on Morpho, which `allow` can do by signature (and `revoke` undo in the same transaction).
    /// skate9's fee only applies to interest from now on.
    function migrate(
        MarketParams calldata mp,
        address source,
        SignedAuthorization calldata allow,
        SignedAuthorization calldata revoke
    ) external onlyOwner lock {
        if (source != owner && IOwned(source).owner() != owner) revert NotOwner();
        if (allow.authorization.authorizer != address(0)) {
            MORPHO.setAuthorizationWithSig(allow.authorization, allow.signature);
        }
        Id id = mp.id();
        _accrueFee(mp, id);

        Position memory src = MORPHO.position(id, source);
        if (src.collateral == 0 && src.borrowShares == 0) revert NothingToDo();
        uint256 debt;
        if (src.borrowShares == 0) {
            MORPHO.withdrawCollateral(mp, src.collateral, source, address(this));
            _supply(mp, src.collateral, "");
        } else {
            Market memory m = MORPHO.market(id);
            debt = uint256(src.borrowShares) * (uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS)
                / (uint256(m.totalBorrowShares) + VIRTUAL_SHARES) + 1;
            IERC20(mp.loanToken).forceApprove(address(MORPHO), type(uint256).max);
            _setLock(AWAITING_CALLBACK);
            MORPHO.flashLoan(
                mp.loanToken,
                debt,
                abi.encode(Move({market: mp, source: source, shares: src.borrowShares, collateral: src.collateral}))
            );
            IERC20(mp.loanToken).forceApprove(address(MORPHO), 0);
        }
        if (revoke.authorization.authorizer != address(0)) {
            MORPHO.setAuthorizationWithSig(revoke.authorization, revoke.signature);
        }
        _syncTrims(mp, id);
        emit Migrated(id, source, src.collateral, debt);
        _refund(IERC20(mp.loanToken));
        _refund(IERC20(mp.collateralToken));
    }

    /// @notice Let the owner's account on the next skate9 version move this account's positions in (with its
    /// `migrate`). The factory names the next version; the owner decides when. Fees owed are settled first where the
    /// position has headroom, and live chunk orders end.
    function authorizeSuccessor(address next, MarketParams[] calldata markets) external onlyOwner lock {
        if (!FACTORY.isSuccessorAccount(next, owner)) revert NotSuccessor();
        for (uint256 i; i < markets.length; ++i) {
            Id id = markets[i].id();
            _accrueFee(markets[i], id);
            _collectFeeByBorrowing(markets[i], id);
            if (_orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
        }
        MORPHO.setAuthorization(next, true);
        emit SuccessorAuthorized(next);
    }

    /* GENTLE TRIMS */

    /// @notice Switch gentle trims on or off for a market. They're on by default wherever skate9 lists them.
    function setTrims(MarketParams calldata mp, bool on) external onlyOwner lock {
        Id id = mp.id();
        trimsOff[id] = !on;
        _syncTrims(mp, id);
    }

    /// @dev Authorize the market's listed PreLiquidation contract (and revoke a previous one), unless the owner
    /// switched trims off or the contract fails the account's own checks.
    function _syncTrims(MarketParams memory mp, Id id) internal {
        address want = trimsOff[id] ? address(0) : FACTORY.preLiquidationOf(id);
        if (want != address(0) && !_safeTrimmer(want, mp, id)) want = address(0);
        address current = trimmer[id];
        if (want == current) return;
        if (current != address(0)) MORPHO.setAuthorization(current, false);
        if (want != address(0)) MORPHO.setAuthorization(want, true);
        trimmer[id] = want;
        emit TrimsSet(id, want);
    }

    function _safeTrimmer(address pl, MarketParams memory mp, Id id) internal view returns (bool) {
        address plFactory = FACTORY.PRE_LIQUIDATION_FACTORY();
        if (plFactory == address(0) || !IPreLiquidationFactoryLike(plFactory).isPreLiquidation(pl)) return false;
        if (Id.unwrap(IPreLiquidationLike(pl).ID()) != Id.unwrap(id)) return false;
        PreLiquidationParams memory p = IPreLiquidationLike(pl).preLiquidationParams();
        return p.preLltv + MAX_TRIM_EARLY >= mp.lltv && p.preLCF2 <= MAX_TRIM_CLOSE && p.preLIF2 <= MAX_TRIM_INCENTIVE
            && p.preLiquidationOracle == mp.oracle;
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

    /// @notice Assets per borrow share, scaled 1e36: what one share of debt is worth now. Only ever rises with
    /// interest.
    function borrowSharePrice(Id id) public view returns (uint256) {
        Market memory m = MORPHO.market(id);
        return (uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS) * ORACLE_PRICE_SCALE
            / (uint256(m.totalBorrowShares) + VIRTUAL_SHARES);
    }

    /// @dev Accrue Morpho interest, then add feeBps of the interest this position paid since the last checkpoint.
    /// Shares only change inside this account's own actions (which checkpoint first) or through liquidations and third
    /// party repayments, which only lower them, so shares × price change never overcharges.
    function _accrueFee(MarketParams memory mp, Id id) internal {
        MORPHO.accrueInterest(mp);
        uint256 price = borrowSharePrice(id);
        uint256 last = feeCheckpoint[id];
        if (last != 0 && price > last) {
            uint256 shares = MORPHO.position(id, address(this)).borrowShares;
            uint256 interest = shares * (price - last) / ORACLE_PRICE_SCALE;
            uint256 fee = interest * FACTORY.feeBps(id) / BPS;
            if (fee > 0) {
                pendingFee[id] += fee;
                emit FeeAccrued(id, fee);
            }
        }
        feeCheckpoint[id] = price;
    }

    /// @dev Borrow the pending fee straight to the fee recipient, but only while the position stays under
    /// FEE_BORROW_HEADROOM_BPS of its max borrow. Otherwise it stays pending.
    function _collectFeeByBorrowing(MarketParams memory mp, Id id) internal {
        uint256 fee = pendingFee[id];
        if (fee == 0) return;
        Position memory pos = MORPHO.position(id, address(this));
        Market memory m = MORPHO.market(id);
        uint256 debt = uint256(pos.borrowShares) * (uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS)
            / (uint256(m.totalBorrowShares) + VIRTUAL_SHARES) + 1;
        uint256 maxBorrow = uint256(pos.collateral) * IOracle(mp.oracle).price() / ORACLE_PRICE_SCALE * mp.lltv / WAD;
        if ((debt + fee) * BPS > maxBorrow * FEE_BORROW_HEADROOM_BPS) return;
        if (uint256(m.totalSupplyAssets) - uint256(m.totalBorrowAssets) < fee) return;
        pendingFee[id] = 0;
        MORPHO.borrow(mp, fee, 0, address(this), FACTORY.feeRecipient());
        emit FeeCharged(id, fee, true);
    }

    /// @dev After a repay: pay the pending fee from loan token in hand, then borrow what's left of it. On a full close
    /// there is nothing to borrow against, so the remainder is waived rather than blocking the exit.
    function _settleFee(MarketParams memory mp, Id id, IERC20 loan, bool closing) internal {
        uint256 fee = pendingFee[id];
        if (fee == 0) return;
        uint256 pay = _free(loan);
        if (pay > fee) pay = fee;
        if (pay > 0) {
            pendingFee[id] = fee - pay;
            loan.safeTransfer(FACTORY.feeRecipient(), pay);
            emit FeeCharged(id, pay, false);
        }
        if (pendingFee[id] == 0) return;
        if (closing) {
            emit FeeWaived(id, pendingFee[id]);
            pendingFee[id] = 0;
        } else {
            _collectFeeByBorrowing(mp, id);
        }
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

    /// @dev Run the route, then check what arrived: at least `minOut`, and at least the oracle value of the input less
    /// the tolerance. `sellingCollateral` gives the direction for the oracle check.
    function _swap(Callback memory c, address tokenIn, address tokenOut, uint256 amountIn, bool sellingCollateral)
        internal
        returns (uint256 out)
    {
        Swap memory s = c.swap;
        if (!FACTORY.isRouter(s.target) || _dangerous(s.target, tokenIn, tokenOut)) revert RouterNotAllowed();
        if (!s.prefund && (!FACTORY.isSpender(s.spender) || _dangerous(s.spender, tokenIn, tokenOut))) {
            revert RouterNotAllowed();
        }
        if (c.maxOracleDeviationBps > BPS) revert BadDeviation();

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

        out = IERC20(tokenOut).balanceOf(address(this)) - before;
        uint256 price = IOracle(c.market.oracle).price();
        uint256 fair = sellingCollateral ? amountIn * price / ORACLE_PRICE_SCALE : amountIn * ORACLE_PRICE_SCALE / price;
        uint256 floor = fair * (BPS - c.maxOracleDeviationBps) / BPS;
        uint256 minimum = c.minOut > floor ? c.minOut : floor;
        if (out < minimum) revert TooLittleReceived(out, minimum);
        emit Swapped(s.target, tokenIn, amountIn, tokenOut, out);
    }

    /// @dev Addresses a route may never call or be approved: this account, Morpho, the factory, Permit2, the tokens.
    function _dangerous(address a, address tokenIn, address tokenOut) internal view returns (bool) {
        return a == address(this) || a == address(MORPHO) || a == address(FACTORY) || a == PERMIT2 || a == tokenIn
            || a == tokenOut;
    }

    /// @dev This account's balance of `token` that no live order has reserved.
    function _free(IERC20 token) internal view returns (uint256) {
        uint256 bal = token.balanceOf(address(this));
        uint256 held = reserved[address(token)];
        return bal > held ? bal - held : 0;
    }

    function _refund(IERC20 token) internal {
        uint256 bal = _free(token);
        if (bal > 0) token.safeTransfer(owner, bal);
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
