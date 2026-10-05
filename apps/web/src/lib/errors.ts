import { morphoErrors, swapperAbi } from "@skate/sdk";
import { BaseError, decodeErrorResult, type Hex, UserRejectedRequestError } from "viem";

const errorAbi = [
  ...swapperAbi,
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
  if (m.includes("transfer amount exceeds balance")) return "Your wallet balance is too low for this amount.";
  if (m.includes("allowance")) return "The token approval is too low. Approve again and retry.";
  return `The transaction would revert: ${msg}`;
}

/** Turn wallet / RPC / revert errors into one plain sentence that says what happened and what to do. */
export function friendlyError(e: unknown): string {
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
    return "You declined the request in your wallet. Nothing was sent.";
  }

  const data = findRevertData(e);
  if (data) {
    try {
      const decoded = decodeErrorResult({ abi: errorAbi, data });
      if (decoded.errorName === "Slippage") {
        const [out, min] = decoded.args as readonly [bigint, bigint];
        const short = min > 0n ? Number(((min - out) * 10_000n) / min) / 100 : 0;
        return `The price moved ${short.toFixed(2)}% past your slippage limit before the transaction landed. Try again, or raise slippage.`;
      }
      if (decoded.errorName === "UnknownAsset") return "The swap venue doesn't support this token.";
      if (decoded.errorName === "Error") return fromRevertString(String(decoded.args[0]));
    } catch {
      /* not an error we know how to decode */
    }
  }

  const hit = Object.entries(morphoErrors).find(([k]) => text.includes(k));
  if (hit) return hit[1];
  if (text.includes("slippage")) return "The price moved past your slippage limit. Try again, or raise slippage.";
  if (text.includes("insufficient funds")) return "Not enough ETH to pay gas on this network. Grab some from a faucet.";
  if (text.includes("exceeds balance")) return "Your wallet balance is too low for this amount.";
  if (text.includes("allowance")) return "The token approval is too low. Approve again and retry.";
  if (text.includes("chain mismatch") || text.includes("does not match the target chain")) {
    return "Your wallet is on a different network. Switch networks and try again.";
  }
  if (text.includes("failed to fetch") || text.includes("timed out") || text.includes("http request failed")) {
    return "The network RPC didn't respond. Check your connection and try again.";
  }
  if (e instanceof BaseError) return e.shortMessage;
  return e instanceof Error ? e.message : "Something went wrong.";
}
