/** A sent transaction whose receipt is slow says so, with its explorer link, and never reads as failed (B:L-19). */
import { renderToStaticMarkup } from "react-dom/server";
import type { Hash } from "viem";
import { describe, expect, it } from "vitest";
import { TxSteps } from "./TxProgress";

const HASH = `0x${"ab".repeat(32)}` as Hash;

describe("a slow receipt (B:L-19)", () => {
  it("shows Sent, waiting for confirmation, with the explorer link", () => {
    const html = renderToStaticMarkup(
      <TxSteps chainId={46630} steps={[{ id: "submit", label: "Open position", hint: "One transaction", status: "pending", hash: HASH, slow: true }]} />,
    );
    expect(html).toContain("Sent, waiting for confirmation");
    expect(html).toContain(`/tx/${HASH}`);
    expect(html).not.toContain("text-down");
  });
});
