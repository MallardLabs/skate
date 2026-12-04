import { describe, expect, it } from "vitest";
import { nextStop, tabbables } from "./focusTrap";

/** A control as tabbables() sees it: whether it renders, and whether it sits under an inert subtree. */
const el = (name: string, { shown = true, inert = false } = {}) => ({
  name,
  closest: (s: string) => (s === "[inert]" && inert ? {} : null),
  getClientRects: () => ({ length: shown ? 1 : 0 }),
});

describe("a modal's Tab stops", () => {
  it("skips controls that aren't rendered or are inert", () => {
    const close = el("close (phone only)", { shown: false });
    const skip = el("skip");
    const behind = el("behind", { inert: true });
    const next = el("next");
    expect(tabbables<ReturnType<typeof el>>({ querySelectorAll: () => [close, skip, behind, next] })).toEqual([skip, next]);
    expect(tabbables(null)).toEqual([]);
  });

  it("wraps at both ends", () => {
    const stops = ["a", "b", "c"];
    expect(nextStop(stops, "a", false)).toBe("b");
    expect(nextStop(stops, "c", false)).toBe("a");
    expect(nextStop(stops, "a", true)).toBe("c");
    expect(nextStop(stops, "b", true)).toBe("a");
  });

  it("brings focus back in from anywhere else", () => {
    const stops = ["a", "b", "c"];
    expect(nextStop(stops, "page behind", false)).toBe("a");
    expect(nextStop(stops, "page behind", true)).toBe("c");
    expect(nextStop([], "a", false)).toBeUndefined();
  });
});
