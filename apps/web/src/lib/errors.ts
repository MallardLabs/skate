import {
  accountAbi,
  morphoErrors,
  PriceDeviationError,
  StalePriceError,
  universalRouterAbi,
  VaultLiquidityError,
  vaultRouterAbi,
} from "@skate/sdk";
import { BaseError, decodeErrorResult, parseAbi, type Hex, UserRejectedRequestError } from "viem";
import { CHUNKS_PAUSED } from "./hours";
import { isYieldMarket } from "./skate";

const errorAbi = [
  ...universalRouterAbi,
  ...accountAbi.filter((x) => x.type === "error"),
  // The vault router's own refusals (its TooLittleReceived and NothingToDo are the account's, by signature).
  ...vaultRouterAbi.filter((x) => x.type === "error" && x.name !== "TooLittleReceived" && x.name !== "NothingToDo"),
  // The account's callback and setup guards, and the factory's admin checks: rare, but named when they happen.
  ...parseAbi([
    "error NotMorpho()",
    "error UnexpectedCallback()",
    "error AlreadyInitialized()",
    "error ZeroAddress()",
    "error FeeTooHigh()",
    "error NotPreLiquidation()",
  ]),
  { type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] },
] as const;

function findRevertData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 12 && cur; i++) {
    const c = cur as { data?: unknown; cause?: unknown };
    if (typeof c.data === "string" && c.data.startsWith("0x") && c.data.length >= 10) return c.data as Hex;
    if (c.data && typeof c.data === "object" && typeof (c.data as { data?: unknown }).data === "string") {
      return (c.data as { data: Hex }).data;
    }
    cur = c.cause;
  }
  return undefined;
}

/**
 * Uniswap v4's V4Quoter refusals. It quotes by running the swap and reverting, so a swap the pool can't fill comes back
 * wrapped in UnexpectedRevertBytes (or as NotEnoughLiquidity).
 */
const quoterErrorAbi = parseAbi(["error UnexpectedRevertBytes(bytes revertData)", "error NotEnoughLiquidity(bytes32 poolId)"]);

const POOL_SHORT = "Pool can't fill this size. Try a smaller amount.";
const NO_QUOTE = "Couldn't get a quote for this size. Try a smaller amount.";

/**
 * A failed quote (a V4Quoter or mirror router `quote…` call, nothing sent), and the revert it carries if it reverted.
 * By name rather than class, so a second copy of viem still matches.
 */
function quoteFailure(e: unknown): { reverted: boolean; raw?: Hex } | null {
  let quote = false;
  let reverted = false;
  let raw: Hex | undefined;
  let cur: unknown = e;
  for (let i = 0; i < 12 && cur; i++) {
    const c = cur as { name?: unknown; functionName?: unknown; raw?: unknown; cause?: unknown };
    if (c.name === "ContractFunctionExecutionError" && typeof c.functionName === "string" && c.functionName.startsWith("quote")) quote = true;
    if (c.name === "ContractFunctionRevertedError") {
      reverted = true;
      if (typeof c.raw === "string") raw = c.raw as Hex;
    }
    cur = c.cause;
  }
  return quote ? { reverted, raw } : null;
}

/** A reverted quote in words: never the ABI's names or the raw selector. */
function quoteMessage(raw: Hex | undefined): string {
  if (!raw) return NO_QUOTE;
  try {
    decodeErrorResult({ abi: quoterErrorAbi, data: raw });
    return POOL_SHORT;
  } catch {
    return NO_QUOTE;
  }
}

/** Morpho's own revert strings for a move: its flash loan pays from the USDG it holds idle, and the permission. */
function moveMessage(m: string): string | null {
  if (m.includes("transfer reverted")) return MORPHO_SHORT;
  if (m.includes("unauthorized")) return SIGN_AGAIN;
  return null;
}

/** A move borrows the whole debt from Morpho for a moment, which only the USDG Morpho holds idle can fund. */
const MORPHO_SHORT = "Not enough USDG in Morpho to move this now. Try later.";
/** The signatures a move carries were used (or overtaken) before it landed: v9's NotAuthorized, or v8's Morpho refusal. */
export const SIGN_AGAIN = "Signatures already used. Sign again.";

function fromRevertString(msg: string, ctx: ErrorContext = {}): string {
  const m = msg.toLowerCase();
  const move = ctx.move ? moveMessage(m) : null;
  if (move) return move;
  const hit = Object.entries(morphoErrors).find(([k]) => m.includes(k));
  if (hit) return hit[1];
  if (m.includes("sparkvault/insufficient-liquidity")) return VAULT_SHORT;
  if (m.includes("transfer amount exceeds balance")) return "Balance too low.";
  if (m.includes("allowance")) return "Approval too low. Try again.";
  return `Would revert: ${msg}`;
}

/** Spark's vault pays out only the USDG it holds idle; a close that repays from the wallet needs no sale. */
const VAULT_SHORT = "Spark's vault is short of USDG right now. Close with your USDG instead, or wait.";

/**
 * A refused swap, in words. A yield token's oracle is its issuer's exchange rate, so for it the pool is off the rate,
 * not the market; on the way out that means the pool trades below the rate.
 */
function deviationMessage(ctx: ErrorContext): string {
  // A move that sells some collateral to fit its new market: the wallet can pay down instead.
  if (ctx.move) return "Pool price is too far from the oracle. Pay down from your wallet, or wait.";
  if (ctx.symbol && isYieldMarket(ctx.symbol))
    return ctx.exit
      ? `Pool is below ${ctx.symbol}'s rate. Close with your USDG instead, or wait.`
      : `Pool price is too far from ${ctx.symbol}'s rate. Try a smaller amount or wait.`;
  return ctx.exit
    ? "Pool price is too far from the oracle. Close with your USDG instead, or wait."
    : "Pool price is too far from the oracle. Try a smaller amount or wait.";
}

/**
 * The skate9 account's (and its factory's) own refusals, in words. Price refusals only ever block adding: they make
 * no promise about closing, which a sale far under the oracle can't always do.
 */
function accountMessage(name: string, ctx: ErrorContext): string {
  const sym = ctx.symbol ?? "The";
  // A move: nothing moved, rather than nothing traded. v12's move between markets adds its own refusals.
  if (ctx.move) {
    switch (name) {
      case "LtvTooHigh":
        return "Would land too high there. Nothing moved.";
      case "TooLittleReceived":
        return "Sale filled below your limit. Nothing moved.";
      case "MarketMismatch":
        return "Those markets don't match. Nothing moved.";
      case "NotDelegated":
        return "Move refused. Nothing moved.";
      case "MarketNotListed":
        return "That market isn't open to moves.";
      case "Expired":
        return "Took too long. Nothing moved.";
    }
  }
  switch (name) {
    case "TooLittleReceived":
      return "Swap filled below your limit. Nothing was traded.";
    case "PriceBehind":
    case "PoolBelowOracle":
      return "Pool trades far under the oracle, so the price may be stale. Try again later.";
    case "StalePrice":
      return `${sym} price is too old to add leverage. Try again when it updates.`;
    case "PricePaused":
      return `${sym} price is paused by its issuer. Try again when it's back.`;
    case "OracleUnavailable":
      return "Price unavailable. Try again later.";
    case "MarketNotListed":
      return "This market is closed to new positions.";
    case "LtvTooHigh":
      return "Would land above your LTV limit. Nothing was traded.";
    case "PositionMoved":
      return "Route touched your position. Nothing was traded.";
    case "ReservedSpent":
      return "Would spend your open order's deposit. Cancel the order first.";
    case "OrderExists":
      return "This market already has an order filling.";
    case "BadOrder":
      return "Order isn't allowed. Try fewer chunks or a larger amount.";
    case "BadDeviation":
      return "Price limit is too wide.";
    case "NotSuccessor":
      return "Move isn't ready yet. Try again later.";
    case "FeeAboveMax":
      return "skate9's fee went up. Check the new preview.";
    case "Expired":
      return "Took too long. Nothing was traded.";
    case "NotOwner":
      return "This account belongs to another wallet. Switch wallets and try again.";
    case "NoOrder":
      return "No order is filling here.";
    case "TooSoon":
      return "Too soon for the next chunk.";
    case "NotExpired":
      return "This order hasn't run out yet.";
    case "NotKeeper":
      return "Only skate9's keeper fills chunks.";
    case "RevokeFailed":
      return "Permission wasn't handed back. Nothing moved.";
    case "RouterNotAllowed":
      return "Route isn't allowed. Nothing was traded.";
    case "NotAuthorized":
      return SIGN_AGAIN;
    case "SessionClosed":
      // v11: placing an order on a stock market once the holiday calendar has run out (checkOrder, S-12). Fills
      // stop then too; a single trade still goes through.
      return ctx.chunks
        ? `${CHUNKS_PAUSED} Trade now instead.`
        : "Market is closed. Fills resume when it opens.";
    case "BadDelay":
      return "Too soon for this change.";
    case "BadGuard":
      return "This market's price guard isn't set.";
    case "BadMarket":
      return "This market can't be listed.";
    case "Reentrancy":
      return "Refused a nested call. Nothing was traded.";
    // The account's, and the vault router's (same selector): nothing to deposit, sell, repay or move.
    case "NothingToDo":
      return ctx.move ? "Nothing left to move here." : "Nothing to change here.";
    case "LeftoverBalance":
    case "NotPaid":
    case "NoMinimum":
    case "InvalidReceiver":
      return "Vault refused the deposit or redeem. Nothing was traded.";
    default:
      return `Refused (${name}). Nothing was traded.`;
  }
}

/**
 * Which market an action is on, whether it reduces the position, whether it's a move into the account, and whether it
 * places a chunk order.
 */
export interface ErrorContext {
  symbol?: string;
  exit?: boolean;
  move?: boolean;
  chunks?: boolean;
}

/** Turn wallet / RPC / revert errors into one plain sentence that says what happened and what to do. */
export function friendlyError(e: unknown, ctx: ErrorContext = {}): string {
  const text = [
    e instanceof BaseError ? e.details : "",
    e instanceof BaseError ? e.shortMessage : "",
    e instanceof Error ? e.message : String(e),
  ]
    .join(" ")
    .toLowerCase();

  if (
    (e instanceof BaseError && e.walk((x) => x instanceof UserRejectedRequestError)) ||
    text.includes("user rejected") ||
    text.includes("user denied")
  ) {
    return "Declined in wallet. Nothing was sent.";
  }

  // Raised while planning, before anything is signed: the pool is too far from the oracle to trade safely, or the
  // price is too old to add leverage on. The SDK's other planning errors are already plain and pass through.
  if (e instanceof PriceDeviationError) return deviationMessage(ctx);
  if (e instanceof VaultLiquidityError) return VAULT_SHORT;
  if (e instanceof StalePriceError) return e.message;

  // A quote is only ever the pool's answer: it says whether the pool can fill the size, in words.
  const quote = quoteFailure(e);
  if (quote?.reverted) return quoteMessage(quote.raw);

  const data = findRevertData(e);
  if (data) {
    try {
      const decoded = decodeErrorResult({ abi: errorAbi, data });
      if (decoded.errorName === "V4TooLittleReceived") {
        const [min, out] = decoded.args as readonly [bigint, bigint];
        const short = min > 0n ? Number(((min - out) * 10_000n) / min) / 100 : 0;
        return `Price moved ${short.toFixed(2)}% past your limit. Nothing was traded.`;
      }
      if (decoded.errorName === "V4TooLittleReceivedPerHopSingle") {
        return "Swap would fill too far below the oracle. Nothing was traded.";
      }
      if (decoded.errorName === "TransactionDeadlinePassed") {
        return "Transaction expired. Nothing was traded.";
      }
      if (decoded.errorName === "Error") return fromRevertString(String(decoded.args[0]), ctx);
      return accountMessage(decoded.errorName, ctx);
    } catch {
      /* not an error we know how to decode */
    }
  }

  const move = ctx.move ? moveMessage(text) : null;
  if (move) return move;
  const hit = Object.entries(morphoErrors).find(([k]) => text.includes(k));
  if (hit) return hit[1];
  if (text.includes("sparkvault/insufficient-liquidity")) return VAULT_SHORT;
  if (text.includes("slippage") || text.includes("v4toolittlereceived")) {
    return "Price moved past your limit. Nothing was traded.";
  }
  if (text.includes("transactiondeadlinepassed")) return "Transaction expired. Nothing was traded.";
  if (text.includes("insufficient funds")) return "Not enough ETH for gas.";
  if (text.includes("exceeds balance")) return "Balance too low.";
  if (text.includes("allowance")) return "Approval too low. Try again.";
  if (text.includes("chain mismatch") || text.includes("does not match the target chain")) return "Wrong network. Switch and try again.";
  if (text.includes("failed to fetch") || text.includes("timed out") || text.includes("http request failed")) {
    return "Network didn't respond. Try again.";
  }
  if (quote) return NO_QUOTE;
  // Some reverts carry no reason at all; never return an empty message.
  const raw = (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : "").trim();
  return raw || "Something went wrong. Try again.";
}
