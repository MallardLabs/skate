import {
  accountAbi,
  morphoErrors,
  PriceDeviationError,
  StalePriceError,
  universalRouterAbi,
  VaultLiquidityError,
  vaultRouterAbi,
} from "@skate/sdk";
import { BaseError, decodeErrorResult, type Hex, UserRejectedRequestError } from "viem";
import { isYieldMarket } from "./skate";

const errorAbi = [
  ...universalRouterAbi,
  ...accountAbi.filter((x) => x.type === "error"),
  // The vault router's own refusals (its TooLittleReceived is the account's, by signature).
  ...vaultRouterAbi.filter((x) => x.type === "error" && x.name !== "TooLittleReceived"),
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

function fromRevertString(msg: string): string {
  const m = msg.toLowerCase();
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
  if (ctx.symbol && isYieldMarket(ctx.symbol))
    return ctx.exit
      ? `Pool is below ${ctx.symbol}'s rate. Close with your USDG instead, or wait.`
      : `Pool price is too far from ${ctx.symbol}'s rate. Try a smaller amount or wait.`;
  return "Pool price is too far from the oracle. Try a smaller amount or wait.";
}

/** The skate9 account's (and its factory's) own refusals, in words. */
function accountMessage(name: string, ctx: ErrorContext): string | null {
  const sym = ctx.symbol ?? "The";
  switch (name) {
    case "TooLittleReceived":
      return "Swap filled below your limit. Nothing was traded.";
    case "PriceBehind":
    case "PoolBelowOracle":
      return "Pool trades far under the oracle, so the price may be stale. Try again later.";
    case "StalePrice":
      return `${sym} price is too old to add leverage. Closing still works.`;
    case "PricePaused":
      return `${sym} price is paused by its issuer. Closing still works.`;
    case "OracleUnavailable":
      return "Price unavailable. Closing still works.";
    case "MarketNotListed":
      return "This market is closed to new positions.";
    case "LtvTooHigh":
      return "Would go past the order's LTV limit.";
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
    case "LeftoverBalance":
    case "NotPaid":
    case "NothingToDo":
    case "NoMinimum":
    case "InvalidReceiver":
      return "Vault refused the deposit or redeem. Nothing was traded.";
    default:
      return null;
  }
}

/** Which market an action is on, and whether it reduces the position. */
export interface ErrorContext {
  symbol?: string;
  exit?: boolean;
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
      if (decoded.errorName === "Error") return fromRevertString(String(decoded.args[0]));
      const account = accountMessage(decoded.errorName, ctx);
      if (account) return account;
    } catch {
      /* not an error we know how to decode */
    }
  }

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
  // Some reverts carry no reason at all; never return an empty message.
  const raw = (e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : "").trim();
  return raw || "Something went wrong. Try again.";
}
