import { describe, expect, it } from "vitest";
import { netApy } from "./earn";
import { bestStrategy, clampLeverage, compareAt, shownStrategies, sortStrategies, toStrategy, type StrategyInputs } from "./strategies";

const input = (over: Partial<StrategyInputs> & { key: string }): StrategyInputs => ({
  symbol: over.key,
  lltv: 0.915,
  recommendedMax: 9,
  native: 0.05,
  borrowApy: 0.04,
  priceUsd: 1.01,
  roomUsd: 1e6,
  open: true,
  held: false,
  ...over,
});

describe("toStrategy", () => {
  it("quotes net APY and the liquidation buffer at the reference leverage", () => {
    const s = toStrategy(input({ key: "a" }));
    expect(s.lev).toBe(5);
    expect(s.apy).toBeCloseTo(netApy(0.05, 0.04, 5), 12);
    expect(s.liqDrop).toBeCloseTo(1 - 4 / (5 * 0.915), 12);
  });

  it("drops to the market's cap when it is under 5×", () => {
    expect(toStrategy(input({ key: "a", recommendedMax: 3.47 })).lev).toBe(3.4);
  });

  it("has no APY until both rates are known", () => {
    expect(toStrategy(input({ key: "a", native: null })).apy).toBeNull();
    expect(toStrategy(input({ key: "a", borrowApy: null })).apy).toBeNull();
  });
});

describe("shownStrategies", () => {
  it("keeps open strategies and closed ones the wallet still holds", () => {
    const rows = [input({ key: "open" }), input({ key: "closed", open: false }), input({ key: "held", open: false, held: true })];
    expect(shownStrategies(rows).map((r) => r.key)).toEqual(["open", "held"]);
  });
});

describe("sortStrategies", () => {
  const rows = [
    toStrategy(input({ key: "low", native: 0.04, roomUsd: 5e6 })),
    toStrategy(input({ key: "safe", recommendedMax: 3, roomUsd: 1e5 })),
    toStrategy(input({ key: "high", native: 0.06, roomUsd: null })),
    toStrategy(input({ key: "held", native: 0.09, open: false, held: true })),
  ];

  it("Highest APY puts the best net APY first, closed strategies last", () => {
    expect(sortStrategies(rows, "apy").map((r) => r.key)).toEqual(["high", "safe", "low", "held"]);
  });

  it("Lowest risk puts the largest drop before liquidation first", () => {
    expect(sortStrategies(rows, "risk")[0]!.key).toBe("safe");
  });

  it("Most room puts the most USDG to borrow first, unknown room after", () => {
    expect(sortStrategies(rows, "room").map((r) => r.key)).toEqual(["low", "safe", "high", "held"]);
  });

  it("keeps the given order on ties", () => {
    const tied = [toStrategy(input({ key: "x" })), toStrategy(input({ key: "y" }))];
    expect(sortStrategies(tied, "apy").map((r) => r.key)).toEqual(["x", "y"]);
  });
});

describe("bestStrategy", () => {
  it("picks the best open strategy, ignoring closed ones and unknown APYs", () => {
    const rows = [
      toStrategy(input({ key: "a", native: 0.05 })),
      toStrategy(input({ key: "b", native: 0.06 })),
      toStrategy(input({ key: "closed", native: 0.2, open: false, held: true })),
      toStrategy(input({ key: "loading", native: null })),
    ];
    expect(bestStrategy(rows)?.key).toBe("b");
  });

  it("is null until one is known", () => {
    expect(bestStrategy([toStrategy(input({ key: "a", native: null }))])).toBeNull();
    expect(bestStrategy([])).toBeNull();
  });
});

describe("compareAt", () => {
  it("quotes each open strategy at the user's leverage within its cap, best first", () => {
    const rows = [
      toStrategy(input({ key: "capped", native: 0.07, recommendedMax: 3.456 })),
      toStrategy(input({ key: "a", native: 0.05 })),
      toStrategy(input({ key: "closed", open: false, held: true })),
    ];
    const out = compareAt(rows, 4);
    expect(out.map((r) => r.key)).toEqual(["capped", "a"]);
    expect(out[0]!.lev).toBe(3.45);
    expect(out[0]!.apy).toBeCloseTo(netApy(0.07, 0.04, 3.45), 12);
    expect(out[1]!.lev).toBe(4);
  });

  it("clamps to two decimals of the cap, like the slider", () => {
    expect(clampLeverage(6, 5.678)).toBe(5.67);
    expect(clampLeverage(2, 5.678)).toBe(2);
  });
});
