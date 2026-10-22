/**
 * Where fills or opens are offered, the app says when the keeper holds chunk fills: a session market (v9 NVDA, MSTR)
 * outside its exchange session, or the sequencer behind or just back (B:I-6).
 */
import { describe, expect, it } from "vitest";
import { chainLag, fillPause, readSequencer } from "./hours";

describe("why chunk fills wait (B:I-6)", () => {
  it("waits for the market on a session market while the session is closed", () => {
    expect(fillPause({ session: true, sessionClosed: true, sequencer: null })).toBe("Fills resume when the market opens.");
    // A market without exchange hours, or the session open: nothing to say.
    expect(fillPause({ session: false, sessionClosed: true, sequencer: null })).toBeNull();
    expect(fillPause({ session: true, sessionClosed: false, sequencer: null })).toBeNull();
  });

  it("waits for the chain while the sequencer is behind, and for an hour after it's back", () => {
    expect(fillPause({ session: false, sessionClosed: null, sequencer: { fill: false, down: true } })).toBe("Fills resume when the chain catches up.");
    expect(fillPause({ session: false, sessionClosed: null, sequencer: { fill: false, down: false } })).toBe("Fills resume within the hour.");
    expect(fillPause({ session: false, sessionClosed: null, sequencer: { fill: true, down: false } })).toBeNull();
  });

  it("warns opens while the chain is behind or just back", () => {
    expect(chainLag({ fill: false, down: true })).toBe("Chain is behind. Prices may lag.");
    expect(chainLag({ fill: false, down: false })).toBe("Chain just caught up. Prices may lag.");
    expect(chainLag({ fill: true, down: false })).toBeNull();
    expect(chainLag(null)).toBeNull();
  });

  it("reads the sequencer from the keeper's status, when it reports one", () => {
    expect(readSequencer({ sequencer: { fill: false, down: true, reason: "sequencer 7 min behind" } })).toEqual({ fill: false, down: true });
    expect(readSequencer({ feeds: [] })).toBeNull();
    expect(readSequencer({ sequencer: { fill: "yes" } })).toBeNull();
    expect(readSequencer(null)).toBeNull();
  });
});
