// SPDX-License-Identifier: GPL-2.0-or-later
pragma solidity 0.8.28;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

import {IMorpho, MarketParams, Id, Market, Position} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IMorpho.sol";
import {IOracle} from "../lib/bundler3/lib/morpho-blue/src/interfaces/IOracle.sol";
import {MarketParamsLib} from "../lib/bundler3/lib/morpho-blue/src/libraries/MarketParamsLib.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";

import {SkateAccount} from "./SkateAccount.sol";
import {
    ISkateAccountFactory,
    ChunkParams,
    PreLiquidationParams,
    IPreLiquidationFactoryLike,
    IPreLiquidationLike
} from "./SkateAccountCore.sol";

/// @notice The four Chainlink feeds a MorphoChainlinkOracleV2 multiplies together (zero when unused).
interface IChainlinkOracleLike {
    function BASE_FEED_1() external view returns (address);
    function BASE_FEED_2() external view returns (address);
    function QUOTE_FEED_1() external view returns (address);
    function QUOTE_FEED_2() external view returns (address);
}

interface IFeedLike {
    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80);
}

/// @notice Deploys one SkateAccount per wallet (a minimal clone at a CREATE2 address salted by the wallet, so apps can
/// compute it without a lookup) and holds the settings every account reads: listed markets, skate9's fee per market,
/// each market's price guard, the fee recipient and the router allowlist.
///
/// The owner (a timelock on mainnet) can list markets, set trade fees up to MAX_FEE_BPS, set price guards, change the fee
/// recipient and edit the router allowlist. It can't move funds, upgrade accounts, or stop an owner from repaying and
/// withdrawing. A fee increase only applies FEE_DELAY after it is set (a decrease applies at once), a market's first fee
/// too, so no trade pays a fee its owner couldn't see coming. A chunk order keeps the price guard it was placed under:
/// its fills must pass that guard and the one in force, so loosening a guard never reaches a live order, and a guard
/// that no longer names the pool the order was placed under (moved to another pool or dropped) ends it at its next
/// fill (the old pool may be left empty, where anyone can move its price for free). The one setting that can reach a
/// position is the successor factory: its accounts may take positions over once an account's owner allows it, so a
/// new successor only counts SUCCESSOR_DELAY after it is named.
/// The guardian can only stop new risk, at once: delist a market (no opens or fills), stop the keeper, and cancel a
/// successor or a predecessor. It can never add or raise anything, nor touch what existing positions rely on (routers,
/// which exits sell through, and trim contracts), so it can't block an exit or a trim.
contract SkateAccountFactory is ISkateAccountFactory {
    using MarketParamsLib for MarketParams;
    using EnumerableSet for EnumerableSet.AddressSet;

    /// @notice skate9's fee on a trade can never exceed 1%.
    uint16 public constant MAX_FEE_BPS = 100;
    /// @notice Bounds on a feed's max age: under an hour would stop opens between routine updates, and past 5 days a
    /// dead feed would go unnoticed (stock feeds need 100 hours to cover a long weekend).
    uint32 public constant MIN_PRICE_AGE = 1 hours;
    uint32 public constant MAX_PRICE_AGE = 5 days;
    /// @notice A buy may fill at most this far above the oracle value before the price is presumed stale.
    uint16 public constant MAX_PREMIUM_BPS = 1_000;

    /// @notice The most a swap may fill below the oracle value, whatever the caller asks: buying collateral (adding
    /// risk), and selling it (an exit, so wide enough for a weekend price gap).
    uint256 public constant MAX_BUY_TOLERANCE_BPS = 500;
    uint256 public constant MAX_SELL_TOLERANCE_BPS = 2_000;
    /// @notice Chunk order bounds: chunks in all, seconds between fills, and how long an order may live.
    uint256 public constant MAX_CHUNKS = 120;
    uint256 public constant MIN_CHUNK_INTERVAL = 30;
    uint256 public constant MAX_ORDER_LIFETIME = 7 days;
    /// @notice The least oracle tolerance a chunk order's fills may have: any pool charges a fee, so a fill held to the
    /// oracle price itself could never pass. It's the cheapest pool's fee and some impact; an order that can't fill on
    /// its own market's pricier pool still ends at its deadline, and the keeper backs off it meanwhile.
    uint256 public constant MIN_FILL_TOLERANCE_BPS = 10;

    /// @notice Bounds on a PreLiquidation contract accounts will authorize: trims start at most 3 LTV points before
    /// liquidation, repay at most a fifth of the debt per step, and pay the trimmer at most 2%. These are the gentle
    /// trims skate9 lists, so swapping in another trim contract can never make trims harsher than that at once.
    uint256 public constant MAX_TRIM_EARLY = 0.03e18;
    uint256 public constant MAX_TRIM_CLOSE = 0.2e18;
    uint256 public constant MAX_TRIM_INCENTIVE = 1.02e18;
    /// @notice Where trims start: at most 5% of the debt and 1% to the trimmer on the first step.
    uint256 public constant MAX_TRIM_CLOSE_START = 0.05e18;
    uint256 public constant MAX_TRIM_INCENTIVE_START = 1.01e18;
    /// @notice A chunk fill stays at least this far (WAD) under the line where its account's trims start, so a fill
    /// can't leave the position trimmable as soon as interest accrues.
    uint256 public constant TRIM_LINE_MARGIN = 0.005e18;
    /// @notice The most holiday closures the owner can schedule at once.
    uint256 public constant MAX_CLOSURES = 16;
    /// @notice The longest one closure may be: a Monday holiday from the weekend before it (Saturday 00:00 UTC to
    /// Tuesday 02:00 UTC) and a margin. A longer stop is several closures, which count as one closed stretch.
    uint256 public constant MAX_CLOSURE_LENGTH = 4 days;
    /// @notice How far ahead the closure calendar may reach (calendarEnd): two years of exchange holidays, so a typo in
    /// a year can't keep it from running out for decades.
    uint256 public constant MAX_CALENDAR_AHEAD = 730 days;

    /// @notice A stock feed's max age while its market's session is open: a day's heartbeat and a margin. Out of
    /// session the guard's own age applies (long enough for a long weekend).
    uint256 public constant SESSION_PRICE_AGE = 26 hours;
    /// @notice The longest the fee and successor delays may be (so a delay can't overflow `nextFeeFrom`), and the
    /// shortest on every chain but the test chains (_testChain).
    uint256 public constant MAX_DELAY = 30 days;
    uint256 public constant MAINNET_MIN_DELAY = 7 days;
    /// @notice The most gas the collateral's `oraclePaused()` probe gets: ten times what a Robinhood stock token's
    /// answer costs. A token without the function whose fallback writes (WETH9's deposits, Base's WETH) fails the
    /// static call by burning all the gas it is handed, so uncapped it would take nearly all of the transaction's.
    uint256 public constant PAUSE_PROBE_GAS = 100_000;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant WAD = 1e18;
    uint256 internal constant ORACLE_PRICE_SCALE = 1e36;
    uint256 internal constant VIRTUAL_SHARES = 1e6;
    uint256 internal constant VIRTUAL_ASSETS = 1;
    /// @dev Canonical Permit2: never a valid router, since an approval to it would outlive the swap.
    address internal constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    IMorpho public immutable MORPHO;
    address public immutable IMPLEMENTATION;
    /// @notice Morpho's PreLiquidation factory: the only source of trim contracts accounts accept (zero: no trims).
    address public immutable PRE_LIQUIDATION_FACTORY;
    /// @notice How long a newly named successor factory waits before its accounts can be authorized.
    uint256 public immutable SUCCESSOR_DELAY;
    /// @notice How long a fee increase waits before it applies.
    uint256 public immutable FEE_DELAY;
    /// @notice Uniswap v4's PoolManager, read for each market's pool price (zero: no pool check anywhere).
    IPoolManager public immutable POOL_MANAGER;

    address public owner;
    address public pendingOwner;
    address public feeRecipient;
    /// @notice May only stop new risk, at once (see the contract notes). Zero: none.
    address public guardian;

    struct MarketConfig {
        bool listed;
        /// skate9's fee on each trade, in bps: of the loan token a buy puts in, of what a sale returns, and of the
        /// collateral withdrawn. `feeBps(id)` reads the fee in force: `nextFeeBps` once `nextFeeFrom` has passed.
        uint16 feeBps;
        /// A scheduled increase (`nextFeeFrom` zero: none).
        uint16 nextFeeBps;
        uint40 nextFeeFrom;
        /// Set once the market is first configured. History only: every fee increase waits FEE_DELAY, the first too,
        /// since anyone can put collateral in an account's position on any Morpho market before it's configured.
        bool known;
    }

    /// @notice What an open or a chunk fill must clear on a market, checked by `checkOpen` and `checkBuy`.
    struct Guard {
        /// Max age in seconds of each of the market oracle's feeds, in the oracle's order (BASE_FEED_1, BASE_FEED_2,
        /// QUOTE_FEED_1, QUOTE_FEED_2). Zero for a feed the oracle doesn't use; all zero: no age check (only for an
        /// oracle with no feeds, like a vault's).
        uint32[4] maxAge;
        /// How far above the oracle value a buy may fill, in bps (zero: no check). A pool far under a frozen price is
        /// the market saying the oracle is behind.
        uint16 maxPremiumBps;
        /// Least loan token per chunk of a chunk order.
        uint128 minChunk;
        /// The market's Uniswap v4 pool (zero: none). A buy is refused while it trades more than `maxPremiumBps`
        /// under the oracle, before and after its route runs.
        bytes32 poolId;
        /// The market's feeds follow the US stock session (Sunday 20:00 to Friday 20:00 New York time) and freeze
        /// outside it. The keeper may only fill chunk orders in session, when the feed tracks the market, and in
        /// session the feeds may be at most SESSION_PRICE_AGE old.
        bool session;
        /// The collateral reports `oraclePaused()` (Robinhood stock tokens): a missing or malformed answer then counts
        /// as paused, so a token upgrade can't switch the check off unnoticed.
        bool pauseProbe;
    }

    mapping(Id => MarketConfig) public marketConfig;
    /// @dev Every guard each market has had, oldest first; the last is in force. A chunk order keeps how many there
    /// were when it was placed, so its fills can be held to the guard it was placed under as well.
    mapping(Id => Guard[]) internal _guards;
    mapping(address => bool) public isRouter;
    mapping(address => bool) public isSpender;
    /// @notice The only address that may fill chunk orders (skate9's keeper).
    address public keeper;
    mapping(address => bool) public isAccount;
    EnumerableSet.AddressSet private _withOrders;
    EnumerableSet.AddressSet private _accounts;
    /// @notice Each market's PreLiquidation contract for gentle trims (zero: none).
    mapping(Id => address) public preLiquidationOf;
    /// @notice The next skate9 version's factory, whose accounts may take over positions when their owner allows it.
    address public successorFactory;
    /// @notice When the current successor factory starts to count.
    uint256 public successorFrom;
    /// @notice Older skate9 factories whose accounts' positions may move into accounts made here.
    mapping(address => bool) public isPredecessor;

    /// @notice A closed window for session markets beyond the weekend (an exchange holiday), [from, until).
    struct Closure {
        uint40 from;
        uint40 until;
    }

    /// @notice The holiday closures in force or ahead, set by the owner (a timelock on mainnet, so scheduled ahead).
    Closure[] internal _closures;
    /// @notice Where the closure calendar runs out: the latest scheduled closure's end. From then keeper fills on
    /// session markets stop until the owner schedules the next closures, so a calendar nobody refreshed fails closed.
    uint256 public calendarEnd;

    event AccountCreated(address indexed owner, address indexed account);
    event MarketSet(Id indexed id, bool listed, uint16 feeBps);
    /// @notice A fee increase on `id`, in force from `from`.
    event FeeScheduled(Id indexed id, uint16 feeBps, uint256 from);
    event GuardianSet(address indexed guardian);
    event GuardSet(
        Id indexed id,
        uint32[4] maxAge,
        uint16 maxPremiumBps,
        uint128 minChunk,
        bytes32 poolId,
        bool session,
        bool pauseProbe
    );
    event RouterSet(address indexed target, bool allowed);
    event SpenderSet(address indexed spender, bool allowed);
    event KeeperSet(address indexed keeper);
    event PreLiquidationSet(Id indexed id, address preLiquidation);
    event SuccessorSet(address indexed factory, uint256 from);
    event PredecessorSet(address indexed factory, bool allowed);
    event FeeRecipientSet(address indexed recipient);
    event ClosuresSet(Closure[] closures);
    event HasOrdersSet(address indexed account, bool hasOrders);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error ZeroAddress();
    error FeeTooHigh();
    error NotPreLiquidation();
    error BadGuard();
    error MarketNotListed();
    error StalePrice(address feed);
    error PricePaused();
    error RouterNotAllowed();
    error BadDeviation();
    error OracleUnavailable();
    error BadOrder();
    error PoolBelowOracle();
    error PriceBehind(uint256 received, uint256 oracleValue);
    error LtvTooHigh();
    error SessionClosed();
    error BadDelay();
    error NotKeeper();
    error FeeAboveMax(uint256 feeBps, uint256 maxFeeBps);
    error BadMarket();

    constructor(
        IMorpho morpho,
        address owner_,
        address feeRecipient_,
        address preLiquidationFactory,
        uint256 successorDelay,
        uint256 feeDelay,
        IPoolManager poolManager,
        address moves
    ) {
        if (address(morpho) == address(0) || owner_ == address(0) || feeRecipient_ == address(0)) revert ZeroAddress();
        if (
            successorDelay > MAX_DELAY || feeDelay > MAX_DELAY
                || (!_testChain() && (successorDelay < MAINNET_MIN_DELAY || feeDelay < MAINNET_MIN_DELAY))
        ) revert BadDelay();
        MORPHO = morpho;
        PRE_LIQUIDATION_FACTORY = preLiquidationFactory;
        SUCCESSOR_DELAY = successorDelay;
        FEE_DELAY = feeDelay;
        POOL_MANAGER = poolManager;
        IMPLEMENTATION = address(new SkateAccount(morpho, this, moves));
        owner = owner_;
        feeRecipient = feeRecipient_;
        emit OwnershipTransferred(address(0), owner_);
        emit FeeRecipientSet(feeRecipient_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev The owner, or the guardian when `riskOff` (the change only stops new risk).
    function _onlyOwnerOr(bool riskOff) internal view {
        if (msg.sender != owner && !(riskOff && msg.sender == guardian && guardian != address(0))) revert NotOwner();
    }

    /* ACCOUNTS */

    /// @notice The account address for `user`, deployed or not.
    function accountOf(address user) public view returns (address) {
        return Clones.predictDeterministicAddress(IMPLEMENTATION, _salt(user));
    }

    /// @notice Deploy `user`'s account if it doesn't exist yet. Anyone may call it; the account is always `user`'s.
    function createAccount(address user) public returns (address account) {
        if (user == address(0)) revert ZeroAddress();
        account = accountOf(user);
        if (account.code.length > 0) return account;
        Clones.cloneDeterministic(IMPLEMENTATION, _salt(user));
        isAccount[account] = true;
        _accounts.add(account);
        SkateAccount(account).initialize(user);
        emit AccountCreated(user, account);
    }

    /// @notice Deploy the caller's account if needed, then call it with `data` (e.g. an `open`), all in one
    /// transaction. The account treats the factory as its owner here, which is why the factory only ever calls the
    /// caller's own account.
    function createAndCall(bytes calldata data) external returns (address account, bytes memory result) {
        account = createAccount(msg.sender);
        result = Address.functionCall(account, data);
    }

    /* SETTINGS READ BY ACCOUNTS */

    function isListed(Id id) external view returns (bool) {
        return marketConfig[id].listed;
    }

    /// @notice skate9's fee on `id` in force now, in bps.
    function feeBps(Id id) public view returns (uint16) {
        MarketConfig storage c = marketConfig[id];
        return c.nextFeeFrom != 0 && block.timestamp >= c.nextFeeFrom ? c.nextFeeBps : c.feeBps;
    }

    /// @notice The guard in force on `id` (all zero before the first one).
    function guardOf(Id id) public view returns (Guard memory g) {
        uint256 n = _guards[id].length;
        if (n > 0) g = _guards[id][n - 1];
    }

    /// @notice How many guards `id` has had; `guardAt(id, i)` reads each, oldest first.
    function guardCount(Id id) external view returns (uint256) {
        return _guards[id].length;
    }

    function guardAt(Id id, uint256 i) external view returns (Guard memory) {
        return _guards[id][i];
    }

    function minChunk(Id id) external view returns (uint256) {
        return guardOf(id).minChunk;
    }

    /// @notice Whether a position may grow on `mp` by buying with `amountIn` loan token right now, skate9's `fee` on it
    /// (the owner's own buy reverts FeeAboveMax if the fee in force is above `feeCap`, its maxFeeBps; a chunk order's
    /// fills pay the lower of the two, never more than its first chunk did), and the least collateral the buy must get:
    /// swapBounds on what's left after the fee at `feeCap`, the least its route may swap (it swaps what the planner
    /// sized, at that fee; a cut since leaves the account more, which the route hands back, and the account then holds
    /// what arrives to what the route kept). The market must be listed and pass its guard: fresh feeds, no issuer
    /// pause, and its pool no more than the max premium under the oracle.
    /// `order` is zero for the owner's own buy; for a keeper fill it's what checkOrder returned when the order was
    /// placed, and the fill must then also pass the guard the order was placed under, and keep to the session.
    /// @dev The pool check is what makes the premium hold for routes that send part of their output elsewhere: the
    /// account only sees what reaches it, but the pool price shows what the market pays. checkBought checks it again
    /// once the route has run. Neither can stop a filler that moves the pool in its own transactions around a fill:
    /// what bounds that is the session, outside which a stock feed (and so the floor every fill is held to) is frozen.
    function checkBuy(
        MarketParams calldata mp,
        uint256 amountIn,
        uint256 tolerance,
        uint256 minOut,
        uint16 feeCap,
        uint256 order
    ) external view returns (uint256 minimum, uint256 fee) {
        Id id = mp.id();
        if (!marketConfig[id].listed) revert MarketNotListed();
        _checkGuard(mp, guardOf(id), order != 0);
        uint256 then = _orderGuard(id, order);
        if (then != 0) _checkGuard(mp, _guards[id][then - 1], true);
        uint256 bps = feeBps(id);
        // The owner's own buy names the most it pays and reverts above it; a fill pays the lower of the fee in force
        // and its order's.
        if (order == 0 && bps > feeCap) revert FeeAboveMax(bps, feeCap);
        if (feeCap > MAX_FEE_BPS) feeCap = MAX_FEE_BPS;
        fee = _fee(amountIn, bps < feeCap ? bps : feeCap);
        (, minimum) = swapBounds(mp, amountIn - _fee(amountIn, feeCap), false, tolerance, minOut);
    }

    /// @notice Reverts unless a buy on `mp` that turned `fair` (the oracle value of what its route kept) into `out`
    /// collateral is still in line with the market once its route has run: no more than the max premium above the
    /// oracle value, and the pool still within it. `order` as in checkBuy.
    function checkBought(MarketParams calldata mp, uint256 out, uint256 fair, uint256 order) external view {
        Id id = mp.id();
        _checkBought(mp, guardOf(id), out, fair);
        uint256 then = _orderGuard(id, order);
        if (then != 0) _checkBought(mp, _guards[id][then - 1], out, fair);
    }

    /// @notice For a chunk fill on `id`: reverts unless `filler` is the keeper, sending its own transaction, with no
    /// code (a contract, one calling from its constructor, or an EIP-7702 delegation could wrap the fill in its own
    /// trades in one transaction). Returns whether the market is still listed.
    function checkFiller(Id id, address filler) public view returns (bool listed) {
        if (filler != keeper || filler != tx.origin || filler.code.length != 0) revert NotKeeper();
        return marketConfig[id].listed;
    }

    /// @notice checkFiller for a fill of the order on `id` that checkOrder named `order`, and whether that order may
    /// still fill: the market is listed and, if the order was placed under a pool, the guard in force names that pool.
    /// A replaced pool may be left empty, where anyone can move its price for free and so block every fill held to it,
    /// while reading the new pool alone would let a new guard escape the pool the order was placed under. So a move to
    /// another pool ends the order, as a delisting does. So does a guard that drops its pool: the old pool may be the
    /// one being drained. An order placed with no pool stays live when a guard adds one, and its fills are held to that
    /// pool too: it had no pool to escape, and adding a check only tightens its fills.
    function checkFill(Id id, address filler, uint256 order) external view returns (bool live) {
        live = checkFiller(id, filler);
        uint256 then = _orderGuard(id, order);
        if (live && then != 0) {
            bytes32 placed = _guards[id][then - 1].poolId;
            live = placed == bytes32(0) || placed == guardOf(id).poolId;
        }
    }

    /// @notice For a move into the calling account's position on market `to`, from `source`'s position on market
    /// `from`: reverts unless `to` is listed and `source` is `owner_`'s wallet, the calling account itself (a move
    /// between two of its markets) or `owner_`'s account on an older version this factory accepts. Returns the fee on
    /// the move (the fee in force on `to` from the wallet; none from a skate9 account: it already paid) and whether the
    /// source account had trims switched off on `from`, which the move keeps.
    function moveTerms(MarketParams calldata to, Id from, address source, address owner_)
        external
        view
        returns (uint256 fee, bool trimsOff)
    {
        Id id = to.id();
        if (!marketConfig[id].listed) revert MarketNotListed();
        if (source == owner_) return (feeBps(id), false);
        if (source != msg.sender && !isPredecessorAccount(source, owner_)) revert NotOwner();
        try SkateAccount(source).trimsOff(from) returns (bool off) {
            trimsOff = off;
        } catch {}
    }

    /// @notice What a sale of `amount` collateral on `mp` pays its fee on: the oracle value sold (zero when the
    /// oracle can't price it) and the fee in force.
    function saleTerms(MarketParams calldata mp, uint256 amount) external view returns (uint256 fair, uint256 bps) {
        (fair,) = swapBounds(mp, amount, true, 0, 0);
        bps = feeBps(mp.id());
    }

    /// @notice The fee in force on `id` and who receives it.
    function feeTerms(Id id) external view returns (uint256 bps, address recipient) {
        return (feeBps(id), feeRecipient);
    }

    /// @notice Whether keeper fills on session markets are off now: the US stock session is closed from Saturday 00:00
    /// to Monday 02:00 UTC, which covers Friday 20:00 to Sunday 20:00 New York time in summer and in winter plus time
    /// for the week's first price, and during any holiday closure the owner has scheduled (setClosures); fills also
    /// stay off once the closure calendar has run out (calendarEnd).
    function sessionClosed() public view returns (bool closed) {
        (closed,) = _closedSince();
        closed = closed || block.timestamp >= calendarEnd;
    }

    function closures() external view returns (Closure[] memory) {
        return _closures;
    }

    /// @notice The pool's current price in the oracle's terms (loan token raw units per collateral raw unit, scaled
    /// 1e36); zero for a pool that isn't initialized (or whose price rounds to zero).
    function poolPrice(MarketParams calldata mp, bytes32 poolId) public view returns (uint256) {
        (uint160 sqrtPriceX96,,,) = StateLibrary.getSlot0(POOL_MANAGER, PoolId.wrap(poolId));
        if (sqrtPriceX96 == 0) return 0;
        // Uniswap's price is token1 per token0, sqrtPriceX96^2 / 2^192; the collateral is token0 when its address
        // sorts first.
        if (mp.collateralToken < mp.loanToken) {
            return Math.mulDiv(Math.mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64), ORACLE_PRICE_SCALE, 1 << 128);
        }
        return Math.mulDiv(Math.mulDiv(ORACLE_PRICE_SCALE, 1 << 96, sqrtPriceX96), 1 << 96, sqrtPriceX96);
    }

    /// @notice Whether the owner may grow a position on `mp` right now: the market is listed, every oracle feed is
    /// within its max age (in session, at most SESSION_PRICE_AGE on a session market), the collateral's issuer hasn't
    /// paused its price (Robinhood stock tokens during corporate actions), and the market's pool is within the max
    /// premium under the oracle. Reverts if not; returns the max premium. Exits never call it. A market whose guard sets
    /// no ages has no age check. Keeper fills also need the session open (checkBuy).
    function checkOpen(MarketParams calldata mp) public view returns (uint16 maxPremiumBps) {
        Id id = mp.id();
        if (!marketConfig[id].listed) revert MarketNotListed();
        Guard memory g = guardOf(id);
        _checkGuard(mp, g, false);
        maxPremiumBps = g.maxPremiumBps;
    }

    /* CHECKS FOR ACCOUNTS (fixed code: an admin can change the settings they read, never the checks themselves) */

    /// @notice Reverts unless a route calls an allowlisted router and, unless prefunded, approves an allowlisted
    /// spender, neither of which is the calling account, Morpho, this factory, Permit2 or either token.
    function checkRoute(address target, address spender, bool prefund, address tokenIn, address tokenOut)
        external
        view
    {
        if (!isRouter[target] || _dangerous(target, tokenIn, tokenOut)) revert RouterNotAllowed();
        if (!prefund && (!isSpender[spender] || _dangerous(spender, tokenIn, tokenOut))) revert RouterNotAllowed();
    }

    /// @notice What a swap of `amountIn` on `mp` must return: `minOut`, raised to the oracle value less `tolerance`
    /// bps (at most MAX_BUY_TOLERANCE_BPS on a buy, MAX_SELL_TOLERANCE_BPS on a sale). `fair` is that oracle value.
    /// A buy needs the oracle; a sale that it can't price (it reverts or prices zero) gets `fair` zero and just
    /// `minOut`. A sale it does price is held to that price: one more than MAX_SELL_TOLERANCE_BPS under it can't go
    /// through, even when the oracle is stale, so then the owner exits by repaying from the wallet instead.
    function swapBounds(MarketParams calldata mp, uint256 amountIn, bool selling, uint256 tolerance, uint256 minOut)
        public
        view
        returns (uint256 fair, uint256 minimum)
    {
        if (tolerance > (selling ? MAX_SELL_TOLERANCE_BPS : MAX_BUY_TOLERANCE_BPS)) revert BadDeviation();
        try IOracle(mp.oracle).price() returns (uint256 price) {
            if (price == 0 && !selling) revert OracleUnavailable();
            if (price != 0) {
                fair = selling ? amountIn * price / ORACLE_PRICE_SCALE : amountIn * ORACLE_PRICE_SCALE / price;
            }
        } catch {
            if (!selling) revert OracleUnavailable();
        }
        minimum = fair * (BPS - tolerance) / BPS;
        if (minOut > minimum) minimum = minOut;
    }

    /// @notice Reverts unless a chunk order is on a listed market that sets a minimum chunk, and bounded: a first chunk
    /// (`firstIn`, loan token put in) and fewer than MAX_CHUNKS later chunks, each non-zero and at least the market's
    /// minimum (so dust orders can't make the keeper pay for fills), fills at least MIN_CHUNK_INTERVAL apart, a
    /// deadline within MAX_ORDER_LIFETIME, a buy tolerance, and an LTV ceiling under liquidation. On a session market
    /// the closure calendar mustn't have run out, since no keeper fill could land. Returns what the order keeps for its
    /// fills' checkBuy (how many guards the market has had, plus one) and the fee in force, the most its fills will
    /// pay.
    function checkOrder(MarketParams calldata mp, uint256 firstIn, ChunkParams calldata rest)
        external
        view
        returns (uint256 order, uint256 fee)
    {
        uint256 n = rest.chunks;
        Id id = mp.id();
        Guard memory g = guardOf(id);
        uint256 least = g.minChunk;
        if (
            !marketConfig[id].listed || n == 0 || n >= MAX_CHUNKS || least == 0 || firstIn < least
                || rest.minInterval < MIN_CHUNK_INTERVAL
                || rest.deadline <= block.timestamp || rest.deadline > block.timestamp + MAX_ORDER_LIFETIME
                || rest.maxOracleDeviationBps > MAX_BUY_TOLERANCE_BPS
                || rest.maxOracleDeviationBps < MIN_FILL_TOLERANCE_BPS || rest.depositLoan > type(uint128).max
                || rest.borrowAssets > type(uint128).max || (rest.depositLoan < n && rest.borrowAssets < n)
                || (rest.depositLoan + rest.borrowAssets) / n < least || rest.maxLtv == 0 || rest.maxLtv >= mp.lltv
        ) revert BadOrder();
        if (g.session && block.timestamp >= calendarEnd) revert SessionClosed();
        order = _guards[id].length + 1;
        fee = feeBps(id);
    }

    /// @notice Reverts unless the calling account, with an order's first chunk in, sits under the order's LTV ceiling,
    /// and still would with every later chunk bought, less the fee, at the worst price the order's tolerance allows:
    /// an order that couldn't finish is refused, not left for the keeper to fail on. The ceiling is the order's own,
    /// or the line where `trim` (the account's trim contract, zero: none) starts trimming if that's lower. Fills move
    /// the position along the line between the two, so each one passes too unless the price moves or interest piles
    /// up; each chunk's rounding is allowed for. Returns the account's collateral now, which its fills build on.
    function checkOrderFits(MarketParams calldata mp, ChunkParams calldata rest, address trim)
        external
        view
        returns (uint256 collateral)
    {
        (uint256 debt, uint256 value) = health(mp, msg.sender);
        uint256 line = _line(rest.maxLtv, trim);
        uint256 spend = rest.depositLoan + rest.borrowAssets;
        // Each fill rounds its fee up and what it buys down (two collateral units at most): one loan unit and two
        // collateral units' worth per chunk.
        uint256 slack = rest.chunks * (2 * IOracle(mp.oracle).price() / ORACLE_PRICE_SCALE + 3);
        uint256 bought = (spend - _fee(spend, feeBps(mp.id()))) * (BPS - rest.maxOracleDeviationBps) / BPS;
        bought = bought > slack ? bought - slack : 0;

        if (debt * WAD > value * line || (debt + rest.borrowAssets) * WAD > (value + bought) * line) {
            revert LtvTooHigh();
        }
        collateral = MORPHO.position(mp.id(), msg.sender).collateral;
    }

    /// @notice Reverts if the calling account's position on `mp`, with interest brought up to date, is above
    /// `maxLtv`, or above the line where `trim` (a trim contract, zero: none) starts trimming.
    function checkLtv(MarketParams calldata mp, uint256 maxLtv, address trim) external {
        MORPHO.accrueInterest(mp);
        (uint256 debt, uint256 value) = health(mp, msg.sender);
        if (debt * WAD > value * _line(maxLtv, trim)) revert LtvTooHigh();
    }

    /// @notice The PreLiquidation contract accounts on `mp` should let trim: the listed one, if Morpho's
    /// PreLiquidation factory made it for this market, Morpho and oracle and it trims gently (starting at most
    /// MAX_TRIM_EARLY before liquidation with at most MAX_TRIM_CLOSE_START of the debt and MAX_TRIM_INCENTIVE_START,
    /// rising to at most MAX_TRIM_CLOSE and MAX_TRIM_INCENTIVE). Zero otherwise, so a compromised admin can't list a
    /// harmful one.
    function trimmerFor(MarketParams calldata mp) public view returns (address) {
        Id id = mp.id();
        address pl = preLiquidationOf[id];
        if (
            pl == address(0) || PRE_LIQUIDATION_FACTORY == address(0)
                || !IPreLiquidationFactoryLike(PRE_LIQUIDATION_FACTORY).isPreLiquidation(pl)
                || Id.unwrap(IPreLiquidationLike(pl).ID()) != Id.unwrap(id)
                || IPreLiquidationLike(pl).MORPHO() != address(MORPHO)
        ) return address(0);
        PreLiquidationParams memory p = IPreLiquidationLike(pl).preLiquidationParams();
        bool gentle = p.preLltv + MAX_TRIM_EARLY >= mp.lltv && p.preLCF1 <= MAX_TRIM_CLOSE_START
            && p.preLCF2 <= MAX_TRIM_CLOSE && p.preLIF1 <= MAX_TRIM_INCENTIVE_START && p.preLIF2 <= MAX_TRIM_INCENTIVE
            && p.preLiquidationOracle == mp.oracle;
        return gentle ? pl : address(0);
    }

    /// @notice `account`'s debt on `mp` as of Morpho's last interest accrual on it (call accrueInterest first for the
    /// debt now), rounded up exactly as Morpho's toAssetsUp rounds it, and its collateral's oracle value in loan token
    /// (zero when the oracle can't price it).
    function health(MarketParams calldata mp, address account) public view returns (uint256 debt, uint256 value) {
        Id id = mp.id();
        Position memory pos = MORPHO.position(id, account);
        if (pos.borrowShares > 0) {
            Market memory m = MORPHO.market(id);
            uint256 denom = uint256(m.totalBorrowShares) + VIRTUAL_SHARES;
            debt = (uint256(pos.borrowShares) * (uint256(m.totalBorrowAssets) + VIRTUAL_ASSETS) + denom - 1) / denom;
        }
        try IOracle(mp.oracle).price() returns (uint256 price) {
            value = uint256(pos.collateral) * price / ORACLE_PRICE_SCALE;
        } catch {}
    }

    /// @notice Whether `next` is `owner_`'s account on the next skate9 version, named at least SUCCESSOR_DELAY ago.
    function isSuccessorAccount(address next, address owner_) external view returns (bool) {
        address f = successorFactory;
        return f != address(0) && block.timestamp >= successorFrom && SkateAccountFactory(f).isAccount(next)
            && SkateAccount(next).owner() == owner_;
    }

    /// @notice Whether the successor factory named now (delay or not) still counts `next` as one of its accounts:
    /// false once the guardian or owner cancels or replaces it, when anyone may revoke an account's grant to `next`.
    function namesSuccessor(address next) external view returns (bool) {
        address f = successorFactory;
        return f != address(0) && SkateAccountFactory(f).isAccount(next);
    }

    /// @notice Whether `source` is `owner_`'s account on an older skate9 version.
    function isPredecessorAccount(address source, address owner_) public view returns (bool) {
        if (source.code.length == 0) return false;
        try SkateAccount(source).FACTORY() returns (ISkateAccountFactory f) {
            return isPredecessor[address(f)] && SkateAccountFactory(address(f)).isAccount(source)
                && SkateAccount(source).owner() == owner_;
        } catch {
            return false;
        }
    }

    /* CHUNK ORDERS */

    /// @notice Accounts report when they gain their first live order or lose their last, so the keeper can list them.
    function setHasOrders(bool hasOrders) external {
        if (!isAccount[msg.sender]) revert NotOwner();
        if (hasOrders) _withOrders.add(msg.sender);
        else _withOrders.remove(msg.sender);
        emit HasOrdersSet(msg.sender, hasOrders);
    }

    /// @notice How many accounts have a live chunk order.
    function ordersCount() external view returns (uint256) {
        return _withOrders.length();
    }

    /// @notice Up to `count` accounts with a live chunk order, from index `start` (the keeper pages through them).
    function accountsWithOrdersPage(uint256 start, uint256 count) external view returns (address[] memory page) {
        uint256 n = _withOrders.length();
        if (start >= n) return page;
        if (count > n - start) count = n - start;
        page = new address[](count);
        for (uint256 i; i < count; ++i) {
            page[i] = _withOrders.at(start + i);
        }
    }

    /// @notice How many accounts exist (the keeper pages through them for trims).
    function accountCount() external view returns (uint256) {
        return _accounts.length();
    }

    /// @notice Up to `count` accounts from index `start`, in creation order.
    function accountsPage(uint256 start, uint256 count) external view returns (address[] memory page) {
        uint256 n = _accounts.length();
        if (start >= n) return page;
        if (count > n - start) count = n - start;
        page = new address[](count);
        for (uint256 i; i < count; ++i) {
            page[i] = _accounts.at(start + i);
        }
    }

    /* ADMIN */

    /// @notice List or delist a market and set skate9's fee on each trade there. Delisting stops new opens and chunk
    /// fills; existing positions can still be reduced, repaid and withdrawn. A lower fee applies from the next trade, a
    /// higher one FEE_DELAY from now (the fee in force stays until then). That holds for a market's first fee too:
    /// anyone can put collateral in an account's position on any Morpho market, so a market can never be assumed
    /// untouched. To open a market at its fee, set it unlisted first and list it once FEE_DELAY has passed. Setting the
    /// fee again replaces a scheduled increase. Listing needs a price guard set first, and two different tokens (the
    /// account counts what a swap or a repay brings in by balance). The market's IRM can't be checked here: Morpho calls
    /// it on every repay and withdrawal, so listing a market trusts its IRM never to revert.
    function setMarket(MarketParams calldata mp, bool listed, uint16 fee) external onlyOwner {
        if (fee > MAX_FEE_BPS) revert FeeTooHigh();
        Id id = mp.id();
        if (listed && _guards[id].length == 0) revert BadGuard();
        if (listed && mp.loanToken == mp.collateralToken) revert BadMarket();
        MarketConfig storage c = marketConfig[id];
        uint16 current = feeBps(id);
        c.listed = listed;
        if (fee <= current) {
            c.feeBps = fee;
            c.nextFeeBps = 0;
            c.nextFeeFrom = 0;
        } else if (fee == c.nextFeeBps && c.nextFeeFrom > block.timestamp) {
            // The increase already scheduled (e.g. relisting after the guardian delisted): it keeps its date.
            c.feeBps = current;
        } else {
            c.feeBps = current;
            c.nextFeeBps = fee;
            c.nextFeeFrom = uint40(block.timestamp + FEE_DELAY);
            emit FeeScheduled(id, fee, block.timestamp + FEE_DELAY);
        }
        c.known = true;
        emit MarketSet(id, listed, c.feeBps);
    }

    /// @notice Stop new opens and chunk fills on a market at once (owner or guardian). The fee is unchanged.
    function delist(MarketParams calldata mp) external {
        _onlyOwnerOr(true);
        Id id = mp.id();
        marketConfig[id].listed = false;
        emit MarketSet(id, false, feeBps(id));
    }

    /// @notice Replace the scheduled holiday closures (exchange holidays the session calendar doesn't know): keeper
    /// fills on session markets stop in each window, and its feeds must have been fresh when the closed stretch it
    /// belongs to began (a weekend or closure it runs into or on from counts with it). The latest closure's end is
    /// where the calendar runs out (calendarEnd): from then fills on session markets stop until the next list. Each
    /// closure is at most MAX_CLOSURE_LENGTH long and starts after 1970 (the session walk steps back from its start),
    /// and none ends more than MAX_CALENDAR_AHEAD from now, so the calendar always runs out. Owner only, so on mainnet
    /// they go through the timelock, ahead of time.
    function setClosures(Closure[] calldata list) external onlyOwner {
        if (list.length > MAX_CLOSURES) revert BadGuard();
        delete _closures;
        uint256 end;
        for (uint256 i; i < list.length; ++i) {
            uint256 from = list[i].from;
            uint256 until = list[i].until;
            if (
                from == 0 || from >= until || until - from > MAX_CLOSURE_LENGTH
                    || until > block.timestamp + MAX_CALENDAR_AHEAD
            ) revert BadGuard();
            _closures.push(list[i]);
            if (list[i].until > end) end = list[i].until;
        }
        calendarEnd = end;
        emit ClosuresSet(list);
    }

    /// @notice Name the guardian (zero: none).
    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Set a market's price guard. Every feed its oracle uses needs a max age within [MIN_PRICE_AGE,
    /// MAX_PRICE_AGE], and unused feeds none; all zero (no age check) only for an oracle with no feeds, like a vault's.
    /// A pool (`g.poolId`) must be `key`'s: an initialized pool of the market's two tokens with no hooks (a hook could
    /// steer the price the guard reads); with no pool, `key` is ignored. Off the test chains a market priced by feeds
    /// must name its pool (only one with no feeds, like a vault's, has none). Takes effect at once for opens; a live
    /// chunk order's fills must pass this guard and the one the order was placed under. A changed or dropped pool ends
    /// the orders placed under the old one (checkFill); one placed with no pool stays live and is held to the new pool.
    function setGuard(MarketParams calldata mp, Guard calldata g, PoolKey calldata key) external onlyOwner {
        if (g.maxPremiumBps > MAX_PREMIUM_BPS) revert BadGuard();
        if (g.poolId != bytes32(0)) {
            // A pool is only checked against a premium.
            if (g.maxPremiumBps == 0) revert BadGuard();
            (address c0, address c1) = mp.collateralToken < mp.loanToken
                ? (mp.collateralToken, mp.loanToken)
                : (mp.loanToken, mp.collateralToken);
            if (
                PoolId.unwrap(PoolIdLibrary.toId(key)) != g.poolId || Currency.unwrap(key.currency0) != c0
                    || Currency.unwrap(key.currency1) != c1 || address(key.hooks) != address(0)
                    || address(POOL_MANAGER) == address(0)
            ) revert BadGuard();
            (uint160 sqrtPriceX96,,,) = StateLibrary.getSlot0(POOL_MANAGER, PoolId.wrap(g.poolId));
            if (sqrtPriceX96 == 0) revert BadGuard();
        }
        bool any = (g.maxAge[0] | g.maxAge[1] | g.maxAge[2] | g.maxAge[3]) != 0;
        for (uint256 i; i < 4; ++i) {
            bool used = _feedOrZero(mp.oracle, i) != address(0);
            uint32 a = g.maxAge[i];
            if (any ? (used ? a < MIN_PRICE_AGE || a > MAX_PRICE_AGE : a != 0) : used) revert BadGuard();
        }
        if (any && g.poolId == bytes32(0) && !_testChain()) revert BadGuard();
        Id id = mp.id();
        _guards[id].push(g);
        emit GuardSet(id, g.maxAge, g.maxPremiumBps, g.minChunk, g.poolId, g.session, g.pauseProbe);
    }

    /// @notice List a market's PreLiquidation contract for gentle trims (zero to stop new authorizations; anyone's
    /// syncTrims then revokes existing ones). Only one trimmerFor would hand to accounts: anything else is refused
    /// here rather than listed and then ignored. Accounts check it again themselves before authorizing it. Owner only:
    /// trims are what keep a falling position from full liquidation.
    function setPreLiquidation(MarketParams calldata mp, address preLiquidation) external onlyOwner {
        Id id = mp.id();
        preLiquidationOf[id] = preLiquidation;
        if (preLiquidation != address(0) && trimmerFor(mp) != preLiquidation) revert NotPreLiquidation();
        emit PreLiquidationSet(id, preLiquidation);
    }

    /// @notice Name the next skate9 version's factory (zero: none, which the guardian may set too). It counts
    /// SUCCESSOR_DELAY from now, so owners see it coming before any account can hand a position to it.
    function setSuccessor(address factory) external {
        _onlyOwnerOr(factory == address(0));
        successorFactory = factory;
        successorFrom = block.timestamp + SUCCESSOR_DELAY;
        emit SuccessorSet(factory, successorFrom);
    }

    /// @notice Allow or disallow moving positions in from an older skate9 factory's accounts (the guardian may only
    /// disallow).
    function setPredecessor(address factory, bool allowed) external {
        _onlyOwnerOr(!allowed);
        if (factory == address(0)) revert ZeroAddress();
        isPredecessor[factory] = allowed;
        emit PredecessorSet(factory, allowed);
    }

    /// @notice Zero stops chunk fills everywhere (the guardian may set that too); owners can still cancel, and expired
    /// orders still end.
    function setKeeper(address keeper_) external {
        _onlyOwnerOr(keeper_ == address(0));
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @notice Allow or disallow a router (UniversalRouter, an aggregator's router, an RFQ settlement contract). Never
    /// a token, Morpho, or anything else that holds or moves funds on an account's behalf. Owner only: exits sell
    /// through routers, so dropping one must not be quicker than restoring it.
    function setRouter(address target, bool allowed) external onlyOwner {
        if (target == address(0)) revert ZeroAddress();
        isRouter[target] = allowed;
        emit RouterSet(target, allowed);
    }

    /// @notice Allow or disallow an approval target. Usually the router itself; for some aggregators a separate,
    /// stable contract (0x's AllowanceHolder) or one their quote names (Rialto).
    function setSpender(address spender, bool allowed) external onlyOwner {

        if (spender == address(0)) revert ZeroAddress();
        isSpender[spender] = allowed;
        emit SpenderSet(spender, allowed);
    }

    function setFeeRecipient(address recipient) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        feeRecipient = recipient;
        emit FeeRecipientSet(recipient);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    /* INTERNALS */

    /// @dev `order` (as checkOrder returned it) names the guard a chunk order was placed under: its index plus one, or
    /// zero when that's the one in force now, there was none, or this isn't a fill.
    function _orderGuard(Id id, uint256 order) internal view returns (uint256) {
        if (order < 2) return 0;
        uint256 then = order - 1;
        return then < _guards[id].length ? then : 0;
    }

    /// @dev Reverts unless `mp` passes guard `g` now: fresh feeds (in session, a session market's at most
    /// SESSION_PRICE_AGE old), no issuer pause, the pool within the premium, and, for a keeper `fill` on a session
    /// market, the session open.
    function _checkGuard(MarketParams calldata mp, Guard memory g, bool fill) internal view {
        (bool closed, uint256 since) = g.session ? _closedSince() : (false, 0);
        if (fill && g.session && (closed || block.timestamp >= calendarEnd)) revert SessionClosed();
        // In session a session market's feeds may be SESSION_PRICE_AGE old; out of it, they must have been that fresh
        // when the session closed (a feed that died mid-week doesn't pass again at the weekend).
        uint256 cap = closed ? block.timestamp - since + SESSION_PRICE_AGE : SESSION_PRICE_AGE;
        for (uint256 i; i < 4; ++i) {
            uint256 maxAge = g.maxAge[i];
            if (maxAge == 0) continue;
            if (g.session && maxAge > cap) maxAge = cap;
            address feed = _feed(mp.oracle, i);
            (, int256 answer,, uint256 updatedAt,) = IFeedLike(feed).latestRoundData();
            if (answer <= 0 || updatedAt > block.timestamp || block.timestamp - updatedAt > maxAge) {
                revert StalePrice(feed);
            }
        }
        // An answer is one word: anything but false counts as paused. No answer counts as paused only on a market
        // whose collateral must answer (pauseProbe). The probe's gas is capped (PAUSE_PROBE_GAS).
        (bool ok, bytes memory paused) =
            mp.collateralToken.staticcall{gas: PAUSE_PROBE_GAS}(abi.encodeWithSignature("oraclePaused()"));
        if (ok && paused.length == 32 ? uint256(bytes32(paused)) != 0 : g.pauseProbe) revert PricePaused();
        _checkPool(mp, g);
    }

    /// @dev Whether the session is closed now, and since when: the start of the closed stretch that covers now, walked
    /// back through every weekend (Saturday 00:00 to Monday 02:00 UTC) and scheduled closure that covers the second
    /// before it, so a Friday holiday and the weekend after it, or a 13:00 close and the holiday after it, count as
    /// one.
    function _closedSince() internal view returns (bool closed, uint256 since) {
        Closure[] memory list = _closures;
        // Each step moves `since` back to the start of a window that covers the second before it, starting one second
        // after now. Every step moves it earlier, and only a closure leads back into an earlier weekend, so it ends.
        since = block.timestamp + 1;
        for (bool moved = true; moved;) {
            moved = false;
            uint256 at = since - 1;
            // Seconds since Monday 00:00 UTC (1 January 1970 was a Thursday).
            uint256 t = (at + 3 days) % 7 days;
            if (t >= 5 days) (since, moved) = (at - (t - 5 days), true);
            else if (t < 2 hours) (since, moved) = (at - (t + 2 days), true);
            for (uint256 i; i < list.length; ++i) {
                if (list[i].from < since && since <= list[i].until) (since, moved) = (list[i].from, true);
            }
        }
        closed = since <= block.timestamp;
    }

    /// @dev After a buy's route: what it bought within guard `g`'s premium of the oracle value, and the pool too.
    function _checkBought(MarketParams calldata mp, Guard memory g, uint256 out, uint256 fair) internal view {
        if (g.maxPremiumBps > 0 && out * BPS > fair * (BPS + g.maxPremiumBps)) revert PriceBehind(out, fair);
        _checkPool(mp, g);
    }

    /// @dev Reverts while guard `g`'s pool trades more than its premium under the oracle. Only a pool that isn't
    /// initialized counts as no pool; one whose price rounds to zero is far under the oracle.
    function _checkPool(MarketParams calldata mp, Guard memory g) internal view {
        if (g.maxPremiumBps == 0 || g.poolId == bytes32(0) || address(POOL_MANAGER) == address(0)) return;
        (uint160 sqrtPriceX96,,,) = StateLibrary.getSlot0(POOL_MANAGER, PoolId.wrap(g.poolId));
        if (sqrtPriceX96 == 0) return;
        uint256 price;
        try IOracle(mp.oracle).price() returns (uint256 p) {
            price = p;
        } catch {
            revert OracleUnavailable();
        }
        if (poolPrice(mp, g.poolId) < Math.mulDiv(price, BPS, BPS + g.maxPremiumBps, Math.Rounding.Ceil)) {
            revert PoolBelowOracle();
        }
    }

    /// @dev An LTV ceiling, lowered to TRIM_LINE_MARGIN under where `trim` (a PreLiquidation contract, zero: none)
    /// starts trimming: zero when it starts closer to zero than that (only on a market under 3.5% LLTV).
    function _line(uint256 maxLtv, address trim) internal view returns (uint256) {
        if (trim == address(0)) return maxLtv;
        uint256 pre = IPreLiquidationLike(trim).preLiquidationParams().preLltv;
        pre = pre > TRIM_LINE_MARGIN ? pre - TRIM_LINE_MARGIN : 0;
        return pre < maxLtv ? pre : maxLtv;
    }

    /// @dev A local node, Robinhood Chain testnet, Base Sepolia or Sepolia: where the fee and successor delays may be
    /// short and a market priced by feeds may list without a pool. Every other chain, a new production chain too, gets
    /// mainnet's rules.
    function _testChain() internal view returns (bool) {
        uint256 c = block.chainid;
        return c == 31_337 || c == 46_630 || c == 84_532 || c == 11_155_111;
    }

    /// @dev skate9's fee of `bps` on `amount`, rounded up (as the account rounds it).
    function _fee(uint256 amount, uint256 bps) internal pure returns (uint256) {
        return (amount * bps + BPS - 1) / BPS;
    }

    /// @dev Addresses a route may never call or have approved (the caller is the account).
    function _dangerous(address a, address tokenIn, address tokenOut) internal view returns (bool) {
        return
            a == msg.sender || a == address(MORPHO) || a == address(this) || a == PERMIT2 || a == tokenIn
                || a == tokenOut;
    }

    /// @dev The oracle's i-th feed, in MorphoChainlinkOracleV2's order.
    function _feed(address oracle, uint256 i) internal view returns (address) {
        IChainlinkOracleLike o = IChainlinkOracleLike(oracle);
        if (i == 0) return o.BASE_FEED_1();
        if (i == 1) return o.BASE_FEED_2();
        if (i == 2) return o.QUOTE_FEED_1();
        return o.QUOTE_FEED_2();
    }

    /// @dev As _feed, but zero for an oracle that isn't a MorphoChainlinkOracleV2 (a vault's), instead of reverting.
    function _feedOrZero(address oracle, uint256 i) internal view returns (address) {
        bytes4 sel = i == 0
            ? IChainlinkOracleLike.BASE_FEED_1.selector
            : i == 1
                ? IChainlinkOracleLike.BASE_FEED_2.selector
                : i == 2 ? IChainlinkOracleLike.QUOTE_FEED_1.selector : IChainlinkOracleLike.QUOTE_FEED_2.selector;
        (bool ok, bytes memory ret) = oracle.staticcall(abi.encodeWithSelector(sel));
        return ok && ret.length == 32 ? abi.decode(ret, (address)) : address(0);
    }

    function _salt(address user) private pure returns (bytes32) {
        return bytes32(uint256(uint160(user)));
    }
}
