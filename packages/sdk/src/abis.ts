import { parseAbi } from "viem";

/** Morpho's MarketParams tuple, as used across Morpho Blue, GeneralAdapter1 and the IRM. */
const MP = "(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)";
const MARKET =
  "(uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)";

export const morphoAbi = parseAbi([
  `function position(bytes32 id, address user) view returns (uint256 supplyShares, uint128 borrowShares, uint128 collateral)`,
  `function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)`,
  `function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)`,
  `function isAuthorized(address authorizer, address authorized) view returns (bool)`,
  `function nonce(address authorizer) view returns (uint256)`,
  `function setAuthorization(address authorized, bool newIsAuthorized)`,
  `function setAuthorizationWithSig((address authorizer, address authorized, bool isAuthorized, uint256 nonce, uint256 deadline) authorization, (uint8 v, bytes32 r, bytes32 s) signature)`,
  `function supply(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`,
  `function withdraw(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, address receiver) returns (uint256, uint256)`,
  `function repay(${MP} marketParams, uint256 assets, uint256 shares, address onBehalf, bytes data) returns (uint256, uint256)`,
  `function liquidate(${MP} marketParams, address borrower, uint256 seizedAssets, uint256 repaidShares, bytes data) returns (uint256, uint256)`,
  "event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)",
  "event Repay(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets, uint256 shares)",
  "event SupplyCollateral(bytes32 indexed id, address indexed caller, address indexed onBehalf, uint256 assets)",
  "event WithdrawCollateral(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets)",
  "event SetAuthorization(address indexed caller, address indexed authorizer, address indexed authorized, bool newIsAuthorized)",
  "event Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets, uint256 badDebtAssets, uint256 badDebtShares)",
]);

export const irmAbi = parseAbi([
  `function borrowRateView(${MP} marketParams, ${MARKET} market) view returns (uint256)`,
  "function rateAtTarget(bytes32 id) view returns (int256)",
]);

export const oracleAbi = parseAbi(["function price() view returns (uint256)"]);

/** MorphoChainlinkOracleV2's immutables: the feeds and scale its price() is computed from. */
export const chainlinkOracleAbi = parseAbi([
  "function BASE_VAULT() view returns (address)",
  "function QUOTE_VAULT() view returns (address)",
  "function BASE_FEED_1() view returns (address)",
  "function BASE_FEED_2() view returns (address)",
  "function QUOTE_FEED_1() view returns (address)",
  "function QUOTE_FEED_2() view returns (address)",
  "function SCALE_FACTOR() view returns (uint256)",
]);

export const bundler3Abi = parseAbi([
  "function multicall((address to, bytes data, uint256 value, bool skipRevert, bytes32 callbackHash)[] bundle) payable",
  "function initiator() view returns (address)",
]);

export const generalAdapter1Abi = parseAbi([
  "function erc20TransferFrom(address token, address receiver, uint256 amount)",
  "function erc20Transfer(address token, address receiver, uint256 amount)",
  `function morphoSupplyCollateral(${MP} marketParams, uint256 assets, address onBehalf, bytes data)`,
  `function morphoBorrow(${MP} marketParams, uint256 assets, uint256 shares, uint256 minSharePriceE27, address receiver)`,
  `function morphoRepay(${MP} marketParams, uint256 assets, uint256 shares, uint256 maxSharePriceE27, address onBehalf, bytes data)`,
  `function morphoWithdrawCollateral(${MP} marketParams, uint256 assets, address receiver)`,
]);

const POOL_KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";

/** Uniswap UniversalRouter 2.1.1 (Robinhood Chain 0x8876…0904), plus the reverts a Skate swap can hit. */
export const universalRouterAbi = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
  "error TransactionDeadlinePassed()",
  "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)",
  "error V4TooLittleReceivedPerHopSingle(uint256 minPrice, uint256 price)",
  "error V4TooMuchRequested(uint256 maxAmountInRequested, uint256 amountRequested)",
]);

/** Uniswap v4 V4Quoter. The quote functions are not `view` (they revert internally), so call them with eth_call. */
export const v4QuoterAbi = parseAbi([
  `function quoteExactInputSingle((${POOL_KEY} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)`,
  `function quoteExactOutputSingle((${POOL_KEY} poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountIn, uint256 gasEstimate)`,
]);

/** Uniswap v4 PoolManager: raw storage reads (StateLibrary) for a pool's slot0. */
export const poolManagerAbi = parseAbi(["function extsload(bytes32 slot) view returns (bytes32 value)"]);

/** Testnet market maker (contracts/src/mocks/SkateMarketMaker.sol): seeds pools and aligns them to the oracle. */
export const marketMakerAbi = parseAbi([
  "function alignAll()",
  "function align(uint256 index)",
  "function misaligned() view returns (uint256[])",
  "function deviationBps(uint256 index) view returns (uint256)",
  "function poolCount() view returns (uint256)",
  "function alignThresholdBps() view returns (uint16)",
]);

/** Testnet mock token (contracts/src/mocks/SkateMockToken.sol); a superset of ERC-20. */
export const tokenAbi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function faucet()",
  "function faucetAmount() view returns (uint256)",
]);

/** Chainlink AggregatorV3 (real feeds on mainnet, SkateMockFeed on testnet). */
/** SkateMirrorRouter: an aggregator stand-in on a mirror deployment, quoting mainnet's aggregator prices. */
export const mirrorRouterAbi = parseAbi([
  "function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256)",
  "function quoteIn(address tokenIn, address tokenOut, uint256 amountOut) view returns (uint256)",
  "function quoteOf(address collateral) view returns ((uint256 mid, uint64 buySpread, uint64 sellSpread, uint64 buySlope, uint64 sellSlope, uint40 updatedAt))",
  "function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, uint256 minPriceX36, address recipient, uint256 deadline) returns (uint256)",
  "function setQuotes(address[] collaterals, (uint256 mid, uint64 buySpread, uint64 sellSpread, uint64 buySlope, uint64 sellSlope, uint40 updatedAt)[] quotes)",
]);

/** SkateFaucet: mints a fixed amount of each token it lists (the Base mirror's B20 stocks, which have no faucet()). */
export const skateFaucetAbi = parseAbi([
  "function faucet(address token)",
  "function amountOf(address token) view returns (uint256)",
]);

export const feedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  // Emitted on every update by SkateMockFeed, and on mainnet by the aggregator behind a Chainlink proxy (not the proxy).
  "event AnswerUpdated(int256 indexed current, uint256 indexed roundId, uint256 updatedAt)",
]);

/**
 * Morpho Vault V2 (morpho-org/vault-v2), read only. An ERC-4626 vault whose adapters supply its asset to Morpho
 * markets; caps are kept per id (see vaultCapIds). Fees are WAD: performance on interest, management per second.
 */
export const vaultV2Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function asset() view returns (address)",
  "function owner() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function adaptersLength() view returns (uint256)",
  "function adapters(uint256 index) view returns (address)",
  "function allocation(bytes32 id) view returns (uint256)",
  "function absoluteCap(bytes32 id) view returns (uint256)",
  "function relativeCap(bytes32 id) view returns (uint256)",
  "function performanceFee() view returns (uint96)",
  "function managementFee() view returns (uint96)",
]);

/** Vault V2's MorphoMarketV1AdapterV2: supplies the vault's asset to Morpho Blue markets, read only. */
export const morphoMarketV1AdapterV2Abi = parseAbi([
  "function morpho() view returns (address)",
  "function parentVault() view returns (address)",
  "function adapterId() view returns (bytes32)",
  "function marketIdsLength() view returns (uint256)",
  "function marketIds(uint256 index) view returns (bytes32)",
  "function supplyShares(bytes32 marketId) view returns (uint256)",
  "function expectedSupplyAssets(bytes32 marketId) view returns (uint256)",
  "function realAssets() view returns (uint256)",
]);

/**
 * An ERC-4626 vault, as skate9 quotes and prices it, plus the savings rate of Spark's vaults (SparkVault V2, and the
 * testnet's SkateMockSparkVault): `vsr` is chi's growth per second, scaled 1e27.
 */
export const vaultAbi = parseAbi([
  "function asset() view returns (address)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function convertToShares(uint256 assets) view returns (uint256)",
  "function previewDeposit(uint256 assets) view returns (uint256)",
  "function previewMint(uint256 shares) view returns (uint256)",
  "function previewRedeem(uint256 shares) view returns (uint256)",
  "function previewWithdraw(uint256 assets) view returns (uint256)",
  "function vsr() view returns (uint256)",
]);

/**
 * SkateVaultRouter: deposits or redeems exactly the amount it is given for the receiver, sending any more it holds back
 * to the caller. Accounts before v11 prefund it like UniversalRouter; a v11 account approves it, and the pull router
 * (the deployment's `vaultRouterPull`) takes exactly that (maxUint256: the whole approval).
 */
export const vaultRouterAbi = parseAbi([
  "function deposit(address vault, address receiver, uint256 assets, uint256 minShares) returns (uint256 shares)",
  "function redeem(address vault, address receiver, uint256 shares, uint256 minAssets) returns (uint256 assets)",
  "error InvalidReceiver()",
  "error NoMinimum()",
  "error NothingToDo()",
  "error NotPaid(uint256 held, uint256 needed)",
  "error TooLittleReceived(uint256 received, uint256 minimum)",
  "error LeftoverBalance(address token, uint256 amount)",
]);

/** Morpho Blue custom revert strings, mapped to friendly messages. */
export const morphoErrors: Record<string, string> = {
  "insufficient collateral": "Position would exceed the market's liquidation LTV.",
  "insufficient liquidity": "Not enough USDG available to borrow in this market.",
  unauthorized: "Skate's adapter isn't authorized on Morpho for this wallet.",
  "signature expired": "The authorization signature expired. Try again.",
  "invalid signature": "The authorization signature was invalid.",
};

/** SkateAccount's route step: an allowlisted router, whether it's paid up front, and the call. */
const SWAP = "(address target, address spender, bool prefund, bytes data)";

/**
 * A skate9 account version, as the deployment names it: 11, 10, 9, 8, 7.1, 7 and so on. Each version's accounts keep
 * their own ABI for as long as they hold positions, so anything that encodes or decodes an account call picks it by
 * the holder's version (accountAbiFor). Every gate is "this version or later": v10 and v11 keep v9's account ABI,
 * v11 pays a pulling vault router by approval (vaultRouterPulls), and v12 adds migrateMarket (a move between markets).
 */
export type AccountVersion = number;

/** Errors the account factory's checks raise inside account calls (they reach the app through the account). */
const FACTORY_ERRORS = [
  "error MarketNotListed()",
  "error StalePrice(address feed)",
  "error PricePaused()",
  "error RouterNotAllowed()",
  "error BadDeviation()",
  "error OracleUnavailable()",
  "error BadOrder()",
  "error BadGuard()",
  "error PoolBelowOracle()",
  "error LtvTooHigh()",
  "error PriceBehind(uint256 received, uint256 oracleValue)",
  // v9: keeper fills only from an EOA keeper, and none on a session market while its exchange is shut.
  "error NotKeeper()",
  "error SessionClosed()",
  "error BadDelay()",
  // v11: a market whose loan and collateral token are the same can't be listed.
  "error BadMarket()",
] as const;

/** A chunk order's later chunks (SkateAccount ChunkParams). */
const CHUNK_PARAMS =
  "(uint256 depositLoan, uint256 borrowAssets, uint16 chunks, uint16 maxOracleDeviationBps, uint32 minInterval, uint40 deadline, uint64 maxLtv)";

/** SkateAccount OpenParams: v7.1 has no fee cap, v8 adds maxFeeBps, v9 the LTV ceiling (maxLtv) a buy may land at. */
const OPEN_PARAMS_V71 = `(${MP} market, uint256 depositCollateral, uint256 depositLoan, uint256 borrowAssets, uint256 minCollateralOut, uint16 maxOracleDeviationBps, uint256 deadline, ${SWAP} swap)`;
const OPEN_PARAMS_V8 = `(${MP} market, uint256 depositCollateral, uint256 depositLoan, uint256 borrowAssets, uint256 minCollateralOut, uint16 maxOracleDeviationBps, uint256 deadline, uint16 maxFeeBps, ${SWAP} swap)`;
const OPEN_PARAMS = `(${MP} market, uint256 depositCollateral, uint256 depositLoan, uint256 borrowAssets, uint256 minCollateralOut, uint16 maxOracleDeviationBps, uint256 deadline, uint16 maxFeeBps, uint64 maxLtv, ${SWAP} swap)`;

/**
 * A live chunk order (SkateAccount ChunkOrder): v8 adds the fee the order was placed at, v9 the collateral after the
 * last fill (less at the next one ends the order) and the price guard it was placed under.
 */
const ORDER_V71 = `(${MP} market, uint128 loanLeft, uint128 borrowLeft, uint16 chunksLeft, uint16 chunksTotal, uint16 maxOracleDeviationBps, uint32 minInterval, uint40 lastFill, uint40 deadline, uint64 maxLtv)`;
const ORDER_V8 = `(${MP} market, uint128 loanLeft, uint128 borrowLeft, uint16 chunksLeft, uint16 chunksTotal, uint16 maxOracleDeviationBps, uint32 minInterval, uint40 lastFill, uint40 deadline, uint64 maxLtv, uint16 feeBps)`;
const ORDER = `(${MP} market, uint128 loanLeft, uint128 borrowLeft, uint16 chunksLeft, uint16 chunksTotal, uint16 maxOracleDeviationBps, uint32 minInterval, uint40 lastFill, uint40 deadline, uint64 maxLtv, uint16 feeBps, uint128 collateralAfter, uint32 guard)`;

const SIGNED_AUTHORIZATION = [
  "struct MorphoAuthorization { address authorizer; address authorized; bool isAuthorized; uint256 nonce; uint256 deadline; }",
  "struct MorphoSignature { uint8 v; bytes32 r; bytes32 s; }",
  "struct SignedAuthorization { MorphoAuthorization authorization; MorphoSignature signature; }",
] as const;

/** What every account version from v7 on shares: same signatures, same selectors. */
const ACCOUNT_SHARED = [
  `function reduce((${MP} market, uint256 repayShares, uint256 collateralToSell, uint256 minLoanOut, uint16 maxOracleDeviationBps, bool withdrawRest, uint256 deadline, ${SWAP} swap) p) returns (uint256 assetsRepaid)`,
  `function repay((${MP} market, uint256 pull, uint256 repayShares, uint256 withdrawCollateral) p) returns (uint256 assetsRepaid)`,
  "function authorizeSuccessor(address next)",
  "function revokeSuccessor()",
  "function successor() view returns (address)",
  `function setTrims(${MP} mp, bool on)`,
  `function syncTrims(${MP} mp)`,
  "function trimmer(bytes32 id) view returns (address)",
  "function trimsOff(bytes32 id) view returns (bool)",
  `function fillChunk(bytes32 id, uint256 minCollateralOut, ${SWAP} swap) returns (uint256 collateralBought)`,
  "function cancelOrder(bytes32 id)",
  "function expireOrder(bytes32 id)",
  "function reserved(address token) view returns (uint256)",
  "function sweep(address token)",
  "function owner() view returns (address)",
  "function FACTORY() view returns (address)",
  "event Opened(bytes32 indexed id, uint256 depositCollateral, uint256 depositLoan, uint256 borrowed, uint256 collateralBought)",
  "event Reduced(bytes32 indexed id, uint256 sharesRepaid, uint256 assetsRepaid, uint256 collateralSold, uint256 loanReceived)",
  "event Repaid(bytes32 indexed id, uint256 sharesRepaid, uint256 assetsRepaid, uint256 collateralWithdrawn)",
  "event Swapped(address indexed target, address tokenIn, uint256 amountIn, address tokenOut, uint256 amountOut)",
  "event FeeCharged(bytes32 indexed id, address indexed token, uint256 amount)",
  "event FeeWaived(bytes32 indexed id, address indexed token, uint256 amount)",
  "event OrderPlaced(bytes32 indexed id, uint256 chunks, uint256 depositLoan, uint256 borrowAssets, uint256 deadline)",
  "event ChunkFilled(bytes32 indexed id, uint256 chunk, uint256 amountIn, uint256 collateralBought)",
  "event OrderEnded(bytes32 indexed id, uint256 chunksLeft, uint256 refunded)",
  "event Migrated(bytes32 indexed id, address indexed source, uint256 collateral, uint256 debt)",
  "event TrimsSet(bytes32 indexed id, address trimmer)",
  "event SuccessorAuthorized(address indexed next)",
  "event SuccessorRevoked(address indexed next)",
  "error NotSuccessor()",
  "error OrderExists()",
  "error NoOrder()",
  "error TooSoon()",
  "error NotExpired()",
  "error NotOwner()",
  "error NothingToDo()",
  "error TooLittleReceived(uint256 received, uint256 minimum)",
  "error PositionMoved()",
  "error ReservedSpent()",
  "error RevokeFailed()",
  "error FeeAboveMax(uint256 feeBps, uint256 maxFeeBps)",
  "error Expired()",
  "error Reentrancy()",
  // v9 migrate: the allow signature was already used (ask for fresh ones), or names the wrong authorizer or account.
  "error NotAuthorized()",
  ...FACTORY_ERRORS,
] as const;

/**
 * SkateAccount v9, v10 and v11: a wallet's own contract that holds its Morpho positions. Opens carry the LTV ceiling
 * the owner chose; chunk orders remember their collateral and price guard.
 */
export const accountAbiV9 = parseAbi([
  ...SIGNED_AUTHORIZATION,
  `function open(${OPEN_PARAMS} p) returns (uint256 collateralBought)`,
  `function openChunked(${OPEN_PARAMS} first, ${CHUNK_PARAMS} rest) returns (uint256 collateralBought)`,
  `function migrate(${MP} mp, address source, SignedAuthorization allow, SignedAuthorization revoke, uint16 maxFeeBps)`,
  `function liveOrders() view returns (bytes32[] ids, ${ORDER}[] orders)`,
  // A refund the owner couldn't receive (a frozen address) stays in the account, free for a sweep.
  "event RefundHeld(address indexed token, uint256 amount)",
  ...ACCOUNT_SHARED,
]);

/**
 * SkateAccountMoves MigrateParams (v12): a whole-position move from market `from` to market `to` (same collateral and
 * loan token), in the Solidity struct's order.
 */
const MIGRATE_PARAMS = [
  "struct MarketParams { address loanToken; address collateralToken; address oracle; address irm; uint256 lltv; }",
  "struct Swap { address target; address spender; bool prefund; bytes data; }",
  "struct MigrateParams { MarketParams from; MarketParams to; address source; SignedAuthorization allow; SignedAuthorization revoke; uint16 maxFeeBps; uint256 pullLoan; uint256 pullCollateral; uint256 sell; uint256 minLoanOut; uint16 maxOracleDeviationBps; uint64 maxLtv; uint256 deadline; Swap swap; }",
] as const;

/**
 * SkateAccount v12 (contracts/src/SkateAccount.sol plus its moves module, SkateAccountMoves.sol, which the account
 * reaches through its fallback): v9's ABI, plus migrateMarket, a whole-position move from one market to another with
 * the same collateral and loan token (a flash loan, an optional pay-down from the wallet, added collateral or a sale on
 * the way), and the module's address. The ABI every current account call is encoded with; older versions keep theirs
 * (accountAbiFor).
 */
export const accountAbi = parseAbi([
  ...SIGNED_AUTHORIZATION,
  ...MIGRATE_PARAMS,
  `function open(${OPEN_PARAMS} p) returns (uint256 collateralBought)`,
  `function openChunked(${OPEN_PARAMS} first, ${CHUNK_PARAMS} rest) returns (uint256 collateralBought)`,
  `function migrate(${MP} mp, address source, SignedAuthorization allow, SignedAuthorization revoke, uint16 maxFeeBps)`,
  "function migrateMarket(MigrateParams p)",
  "function MOVES() view returns (address)",
  `function liveOrders() view returns (bytes32[] ids, ${ORDER}[] orders)`,
  "event RefundHeld(address indexed token, uint256 amount)",
  "event MarketMigrated(bytes32 indexed from, bytes32 indexed to, address indexed source, uint256 collateral, uint256 debt, uint256 collateralSold, uint256 loanReceived, uint256 loanPulled, uint256 collateralPulled, uint256 borrowed)",
  "event TrimsChosen(bytes32 indexed id, bool on)",
  // migrateMarket: `from` and `to` take different tokens; the module was called directly, not through an account.
  "error MarketMismatch()",
  "error NotDelegated()",
  ...ACCOUNT_SHARED,
]);

/** SkateAccount v8 (git 19098a5), live on testnet: opens cap the fee, orders keep the fee they were placed at. */
export const accountAbiV8 = parseAbi([
  ...SIGNED_AUTHORIZATION,
  `function open(${OPEN_PARAMS_V8} p) returns (uint256 collateralBought)`,
  `function openChunked(${OPEN_PARAMS_V8} first, ${CHUNK_PARAMS} rest) returns (uint256 collateralBought)`,
  `function migrate(${MP} mp, address source, SignedAuthorization allow, SignedAuthorization revoke, uint16 maxFeeBps)`,
  `function liveOrders() view returns (bytes32[] ids, ${ORDER_V8}[] orders)`,
  ...ACCOUNT_SHARED,
]);

/**
 * SkateAccount v7.1 (git 2cad18e): no fee cap on opens or moves, orders without a fee. v7 (0xECcC…7C49) has the same
 * ABI, and the deploy scripts, which keep versions as whole numbers, record 7.1 as 7.
 */
export const accountAbiV71 = parseAbi([
  ...SIGNED_AUTHORIZATION,
  `function open(${OPEN_PARAMS_V71} p) returns (uint256 collateralBought)`,
  `function openChunked(${OPEN_PARAMS_V71} first, ${CHUNK_PARAMS} rest) returns (uint256 collateralBought)`,
  `function migrate(${MP} mp, address source, SignedAuthorization allow, SignedAuthorization revoke)`,
  `function liveOrders() view returns (bytes32[] ids, ${ORDER_V71}[] orders)`,
  ...ACCOUNT_SHARED,
]);

/**
 * The ABI of a version's accounts: v12's (accountAbi) from 12, v9's for v9 to v11. Versions before 7 have none here:
 * their positions are only read through Morpho.
 */
export function accountAbiFor(
  version: AccountVersion,
): typeof accountAbi | typeof accountAbiV9 | typeof accountAbiV8 | typeof accountAbiV71 {
  if (version >= 12) return accountAbi;
  if (version >= 9) return accountAbiV9;
  if (version >= 8) return accountAbiV8;
  if (version >= 7) return accountAbiV71;
  throw new Error(`No account ABI for version ${version}`);
}

/** Just a version's liveOrders, for a multicall over many accounts (map the results with chunkOrdersFrom). */
export const liveOrdersAbiFor = (version: AccountVersion) =>
  accountAbiFor(version).filter((x) => x.type === "function" && x.name === "liveOrders");

/** The factory's price guard (Guard): v9 adds whether the market keeps exchange hours and probes its pause flag. */
const GUARD_V8 = "(uint32[4] maxAge, uint16 maxPremiumBps, uint128 minChunk, bytes32 poolId)";
const GUARD = "(uint32[4] maxAge, uint16 maxPremiumBps, uint128 minChunk, bytes32 poolId, bool session, bool pauseProbe)";

/** What every account factory from v8 on shares. */
const FACTORY_SHARED = [
  "function accountOf(address user) view returns (address)",
  "function createAccount(address user) returns (address)",
  "function createAndCall(bytes data) returns (address account, bytes result)",
  "function marketConfig(bytes32 id) view returns (bool listed, uint16 feeBps, uint16 nextFeeBps, uint40 nextFeeFrom, bool known)",
  "function feeBps(bytes32 id) view returns (uint16)",
  "function FEE_DELAY() view returns (uint256)",
  "function IMPLEMENTATION() view returns (address)",
  "function guardian() view returns (address)",
  "function isListed(bytes32 id) view returns (bool)",
  `function poolPrice(${MP} mp, bytes32 poolId) view returns (uint256)`,
  `function checkOpen(${MP} mp) view returns (uint16 maxPremiumBps)`,
  `function trimmerFor(${MP} mp) view returns (address)`,
  "function isRouter(address target) view returns (bool)",
  "function isSpender(address spender) view returns (bool)",
  "function feeRecipient() view returns (address)",
  "function keeper() view returns (address)",
  "function ordersCount() view returns (uint256)",
  "function accountsWithOrdersPage(uint256 start, uint256 count) view returns (address[])",
  "function accountCount() view returns (uint256)",
  "function accountsPage(uint256 start, uint256 count) view returns (address[])",
  "function isAccount(address account) view returns (bool)",
  "function preLiquidationOf(bytes32 id) view returns (address)",
  "function PRE_LIQUIDATION_FACTORY() view returns (address)",
  "function successorFactory() view returns (address)",
  "function successorFrom() view returns (uint256)",
  "function isSuccessorAccount(address next, address owner) view returns (bool)",
  "function isPredecessor(address factory) view returns (bool)",
  "event AccountCreated(address indexed owner, address indexed account)",
  ...FACTORY_ERRORS,
] as const;

/** What the factories from v9 on share (v12 changes moveTerms). */
const FACTORY_V9 = [
  ...FACTORY_SHARED,
  `function guardOf(bytes32 id) view returns (${GUARD} g)`,
  "function guardCount(bytes32 id) view returns (uint256)",
  `function guardAt(bytes32 id, uint256 i) view returns (${GUARD})`,
  "function sessionClosed() view returns (bool)",
  // The holiday closures keeper fills on stock markets stop for, as unix seconds (session.ts reads them).
  "function closures() view returns ((uint40 from, uint40 until)[])",
  // v10: where the holiday calendar runs out; keeper fills on stock markets stop from then.
  "function calendarEnd() view returns (uint256)",
  "function SESSION_PRICE_AGE() view returns (uint256)",
  "function checkFiller(bytes32 id, address filler) view returns (bool listed)",
  // v11: whether the order on `id` may still fill (checkFiller, and its guard names no other pool than the one it was
  // placed under: a pool change ends older orders at their next fill, deposit refunded), and setClosures' bounds.
  "function checkFill(bytes32 id, address filler, uint256 order) view returns (bool live)",
  "function MAX_CLOSURE_LENGTH() view returns (uint256)",
  "function MAX_CALENDAR_AHEAD() view returns (uint256)",
  `function saleTerms(${MP} mp, uint256 amount) view returns (uint256 fair, uint256 bps)`,
  "function feeTerms(bytes32 id) view returns (uint256 bps, address recipient)",
  "function namesSuccessor(address next) view returns (bool)",
  "function isPredecessorAccount(address source, address owner) view returns (bool)",
  `function checkLtv(${MP} mp, uint256 maxLtv, address trim)`,
  `function checkBought(${MP} mp, uint256 out, uint256 fair, uint256 order) view`,
  `function health(${MP} mp, address account) view returns (uint256 debt, uint256 value)`,
  "function TRIM_LINE_MARGIN() view returns (uint256)",
] as const;

/**
 * SkateAccountFactory v12: deploys accounts and holds the listed markets, fees, price guards and router allowlist. Its
 * guard history lets a chunk order be held to the guard it was placed under. v12's moveTerms takes the market a move
 * leaves (`from`) as well as the one it enters (`to`), and the calling account itself as a source.
 */
export const accountFactoryAbi = parseAbi([
  ...FACTORY_V9,
  `function moveTerms(${MP} to, bytes32 from, address source, address owner) view returns (uint256 fee, bool trimsOff)`,
]);

/** SkateAccountFactory v9 to v11: v12's ABI with the older moveTerms (a move into the same market only). */
export const accountFactoryAbiV9 = parseAbi([
  ...FACTORY_V9,
  `function moveTerms(${MP} mp, address source, address owner) view returns (uint256 fee, bool trimsOff)`,
]);

/** SkateAccountFactory v8 (git 19098a5): one guard per market, without the session and pause-probe flags. */
export const accountFactoryAbiV8 = parseAbi([...FACTORY_SHARED, `function guardOf(bytes32 id) view returns (${GUARD_V8})`]);

/**
 * A version's factory ABI: v12's from 12, v9's for v9 to v11 (moveTerms differs), v8's for v8 and older (guardOf is
 * the only read here that differs).
 */
export const accountFactoryAbiFor = (
  version: AccountVersion,
): typeof accountFactoryAbi | typeof accountFactoryAbiV9 | typeof accountFactoryAbiV8 =>
  version >= 12 ? accountFactoryAbi : version >= 9 ? accountFactoryAbiV9 : accountFactoryAbiV8;

/** Morpho PreLiquidation (lib/pre-liquidation): what skate9's gentle trims run through, one contract per market. */
export const preLiquidationAbi = parseAbi([
  "function preLiquidationParams() view returns ((uint256 preLltv, uint256 preLCF1, uint256 preLCF2, uint256 preLIF1, uint256 preLIF2, address preLiquidationOracle))",
  "function preLiquidate(address borrower, uint256 seizedAssets, uint256 repaidShares, bytes data) returns (uint256, uint256)",
  "event PreLiquidate(bytes32 indexed id, address indexed liquidator, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets)",
]);
