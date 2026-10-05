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

/** Testnet oracle-priced swap venue (contracts/src/mocks/SkateOracleSwapper.sol). */
export const swapperAbi = parseAbi([
  "function swapExactBalance(address tokenIn, address tokenOut, uint256 minAmountOut, address receiver) returns (uint256 amountOut)",
  "function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, address receiver) returns (uint256 amountOut)",
  "function quote(address tokenIn, address tokenOut, uint256 amountIn) view returns (uint256 amountOut, uint256 appliedFeeBps)",
  "function quoteIn(address tokenIn, address tokenOut, uint256 amountOut) view returns (uint256 amountIn)",
  "function isStale(address token) view returns (bool)",
  "function feeBps() view returns (uint16)",
  "function staleFeeBps() view returns (uint16)",
  "function staleAfter() view returns (uint32)",
  "error Slippage(uint256 amountOut, uint256 minAmountOut)",
  "error UnknownAsset(address token)",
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
export const feedAbi = parseAbi([
  "function decimals() view returns (uint8)",
  "function description() view returns (string)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
]);

/** Morpho Blue custom revert strings, mapped to friendly messages. */
export const morphoErrors: Record<string, string> = {
  "insufficient collateral": "Position would exceed the market's liquidation LTV.",
  "insufficient liquidity": "Not enough USDG available to borrow in this market.",
  unauthorized: "Skate's adapter isn't authorized on Morpho for this wallet.",
  "signature expired": "The authorization signature expired. Try again.",
  "invalid signature": "The authorization signature was invalid.",
};
