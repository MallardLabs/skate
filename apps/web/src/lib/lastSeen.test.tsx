/**
 * Values remembered for the next load's first paint come back from localStorage, which anything on this origin can
 * write: each read is shape-checked, and a bad entry is dropped instead of reaching (and crashing) the page
 * (2026-10-29 final F-08).
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Hero, heroEarn, isHeroItems, type HeroItem } from "../components/trade/Hero";
import { isFiniteNumber, useLastSeen } from "./lastSeen";

const stored = new Map<string, string>();
const g = globalThis as { localStorage?: unknown };
const before = g.localStorage;
g.localStorage = {
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => void stored.set(k, v),
  removeItem: (k: string) => void stored.delete(k),
};
afterEach(() => stored.clear());
afterAll(() => void (g.localStorage = before));

function Probe<T>({ k, valid }: { k: string; valid?: (v: unknown) => v is T }) {
  const v = useLastSeen<T>(k, undefined, true, valid);
  return <>{JSON.stringify(v ?? null)}</>;
}

describe("last-seen values are shape-checked (2026-10-29 final F-08)", () => {
  it("hands back a remembered value of the right shape", () => {
    stored.set("skate9:seen:earn-apy:46630:spUSDG", JSON.stringify({ t: Date.now(), v: 0.082 }));
    expect(renderToStaticMarkup(<Probe k="earn-apy:46630:spUSDG" valid={isFiniteNumber} />)).toBe("0.082");
  });

  it("checks the headline's reels with Hero's own check", () => {
    stored.set("skate9:seen:hero:46630", JSON.stringify({ t: Date.now(), v: [{ symbol: "NVDA", lev: 3, save: 0.29 }] }));
    expect(renderToStaticMarkup(<Probe k="hero:46630" valid={isHeroItems} />)).toContain("NVDA");
    stored.set("skate9:seen:hero:46630", JSON.stringify({ t: Date.now(), v: { symbol: "NVDA" } }));
    expect(renderToStaticMarkup(<Probe k="hero:46630" valid={isHeroItems} />)).toBe("null");
  });

  it("drops one of the wrong shape, an old one, or one that isn't JSON", () => {
    for (const raw of [JSON.stringify({ t: Date.now(), v: "8%" }), JSON.stringify({ t: 0, v: 0.08 }), JSON.stringify({ v: 0.08 }), "{", "null"]) {
      stored.set("skate9:seen:earn-apy:46630:spUSDG", raw);
      expect(renderToStaticMarkup(<Probe k="earn-apy:46630:spUSDG" valid={isFiniteNumber} />), raw).toBe("null");
      expect(stored.has("skate9:seen:earn-apy:46630:spUSDG"), raw).toBe(false);
    }
  });
});

describe("the Trade headline renders whatever the remembered reels hold (2026-10-29 final F-08)", () => {
  const good: HeroItem[] = [{ symbol: "NVDA", lev: 3, save: 0.29 }];
  const hero = (items: unknown, earn: unknown = null) =>
    renderToStaticMarkup(<Hero items={items as HeroItem[]} locked={undefined} symbol="NVDA" reserve={false} earn={earn as null} earnRow={false} />);

  it("shows good reels", () => {
    expect(hero(good)).toContain("Save 29% on a 3× NVDA long");
  });

  it("skips reels that aren't the app's own shape instead of throwing", () => {
    for (const items of ["NVDA", {}, null, [{ symbol: "NVDA", lev: "3", save: 0.29 }], [{ symbol: "NVDA" }]]) {
      expect(() => hero(items), JSON.stringify(items)).not.toThrow();
      expect(hero(items), JSON.stringify(items)).not.toContain("Save");
    }
    expect(hero([...good, { symbol: 5, lev: 2, save: 0.1 }])).toContain("Save 29% on a 3× NVDA long");
  });

  it("leaves out an Earn headline that isn't the app's own shape", () => {
    // Its phase only shows once the intro has run, so the check itself is what's tested.
    const earn = { symbol: "spUSDG", apy: 0.08, lev: 5 };
    expect(heroEarn(earn)).toEqual(earn);
    for (const bad of [{ ...earn, lev: "5" }, { ...earn, apy: "8%" }, { apy: 0.08, lev: 5 }, "spUSDG", null]) expect(heroEarn(bad), JSON.stringify(bad)).toBeNull();
  });
});
