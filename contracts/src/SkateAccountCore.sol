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
    function moveTerms(MarketParams calldata to, Id from, address source, address owner)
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

/// @notice What a skate9 account and its moves module share: storage, events, errors, the lock and the internals both
/// run. SkateAccount runs the trading paths; SkateAccountMoves (reached through the account's fallback, by
/// delegatecall) runs the moves. Both inherit this contract and declare no storage of their own, so they read and
/// write the same slots.
abstract contract SkateAccountCore {
    using SafeERC20 for IERC20;
    using MarketParamsLib for MarketParams;

    /* TYPES */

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

    /// @dev Transient lock states.
    uint256 internal constant UNLOCKED = 0;
    uint256 internal constant LOCKED = 1;
    uint256 internal constant AWAITING_CALLBACK = 2;
    /// @dev keccak256("skate9.account.lock") - 1
    bytes32 private constant LOCK_SLOT = 0xb1e7857f5a5cb7f56292daa2d1b280bbac3c0d69137351e916540bcf59dc5a45;

    /* STORAGE (per clone). Declared here only: SkateAccount and SkateAccountMoves must add none. */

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
    /// @notice A whole position moved from market `from` (held by `source`) to market `to` here. `collateralSold` was
    /// sold for `loanReceived` on the way, `loanPulled` and `collateralPulled` came from the owner's wallet, and
    /// `borrowed` is the debt taken on `to`.
    event MarketMigrated(
        Id indexed from,
        Id indexed to,
        address indexed source,
        uint256 collateral,
        uint256 debt,
        uint256 collateralSold,
        uint256 loanReceived,
        uint256 loanPulled,
        uint256 collateralPulled,
        uint256 borrowed
    );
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
    error MarketMismatch();
    error NotDelegated();

    constructor(IMorpho morpho) {
        MORPHO = morpho;
    }

    /// @dev The factory: SkateAccount's immutable; SkateAccountMoves reads it from the account it runs in.
    function _factory() internal view virtual returns (ISkateAccountFactory);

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
        if (msg.sender != owner && msg.sender != address(_factory())) revert NotOwner();
    }

    function _lock() internal {
        if (_lockState() != UNLOCKED) revert Reentrancy();
        _setLock(LOCKED);
    }

    /* CHUNK ORDERS */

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
        if (_orderIds.length == 0) _factory().setHasOrders(false);
        if (refund > 0) {
            reserved[address(loan)] -= refund;
            // A refund the owner can't receive (a frozen address) stays here, free for the next action or a sweep;
            // the event then reports none.
            if (!_tryTransfer(loan, owner, refund)) refund = 0;
        }
        emit OrderEnded(id, chunksLeft, refund);
    }

    /// @dev End `id`'s chunk order, if it has one.
    function _endOrderIfLive(Id id) internal {
        if (_orders[id].chunksLeft != 0) _endOrder(id, _orders[id].chunksLeft);
    }

    /* GENTLE TRIMS */

    /// @dev Authorize the trim contract the factory vets for this market (and revoke a previous one), unless the owner
    /// switched trims off. Through _authorize, so a Morpho bit that ever differs from `trimmer` can't block opens,
    /// fills or moves.
    function _syncTrims(MarketParams memory mp, Id id) internal {
        address want = trimsOff[id] ? address(0) : _factory().trimmerFor(mp);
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

    /* FEE */

    /// @dev Pay `fee` of `token`, held here, to the fee recipient, or let it go if the recipient can't receive it (a
    /// frozen address), so the action goes through; the owner then gets it back with the leftovers.
    function _payFee(Id id, IERC20 token, uint256 fee) internal {
        if (fee == 0) return;
        if (_tryTransfer(token, _factory().feeRecipient(), fee)) emit FeeCharged(id, address(token), fee);
        else emit FeeWaived(id, address(token), fee);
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

    /// @dev Run the route, then check what arrived: at least `minOut`, at least the oracle value of the input less
    /// the tolerance (both from the factory, read before the route runs), and on a buy, once the route has run, no
    /// more than the premium above it with the market's pool still in line (the factory's checkBought). A buy's input
    /// is what its route kept: what it was sent less what came back. The route may not touch this account's own
    /// Morpho position, e.g. by running a trim while the borrow is in flight.
    function _swap(Callback memory c, address tokenIn, address tokenOut, uint256 amountIn, bool selling)
        internal
        returns (uint256 out)
    {
        ISkateAccountFactory factory = _factory();
        Swap memory s = c.swap;
        factory.checkRoute(s.target, s.spender, s.prefund, tokenIn, tokenOut);
        (uint256 fair, uint256 minimum) =
            factory.swapBounds(c.market, amountIn, selling, c.maxOracleDeviationBps, c.minOut);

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
        if (!selling) factory.checkBought(c.market, out, fair, c.order);
        emit Swapped(s.target, tokenIn, amountIn, tokenOut, out);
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

    function _lockState() internal view returns (uint256 s) {
        bytes32 slot = LOCK_SLOT;
        assembly ("memory-safe") {
            s := tload(slot)
        }
    }

    function _setLock(uint256 s) internal {
        bytes32 slot = LOCK_SLOT;
        assembly ("memory-safe") {
            tstore(slot, s)
        }
    }
}
