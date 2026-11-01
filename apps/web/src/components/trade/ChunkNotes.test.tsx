/**
 * When chunks aren't offered on a trade, the form says why in a few words, whatever holds them: the calendar run out,
 * a closure too long, the hours or the guard unread (2026-10-29 final F-05, F-06; the follow-up review's N-5).
 */
import { ChunksHeldError } from "@skate/sdk";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CHUNKS_PAUSED } from "../../lib/hours";
import { ChunkNotes } from "./TradeForm";

type Notes = Parameters<typeof ChunkNotes>[0]["t"];
const base: Notes = {
  chunk: null,
  route: "single",
  gate: { fills: null, opens: null, chunksHeld: false, held: null },
  problem: null,
  orderLive: false,
  amountRaw: 10n ** 9n,
  chunksHeld: null,
} as unknown as Notes;
const notes = (t: Partial<Notes>) => renderToStaticMarkup(<ChunkNotes t={{ ...base, ...t }} />).replace(/&#x27;/g, "'");

describe("why a trade offers no chunks (N-5)", () => {
  it("says each hold's reason, not only the calendar's", () => {
    for (const reason of ["closure", "unread", "calendar"] as const) {
      const why = new ChunksHeldError(reason).message;
      expect(notes({ chunksHeld: why }), reason).toContain(why);
    }
    expect(notes({ chunksHeld: CHUNKS_PAUSED })).toContain(CHUNKS_PAUSED);
  });

  it("says nothing when nothing holds them, or an order is already filling", () => {
    expect(notes({})).toBe("");
    expect(notes({ orderLive: true })).toContain("An order is already filling");
  });
});
