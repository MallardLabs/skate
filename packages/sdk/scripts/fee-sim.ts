/**
 * Fee routes side by side: a cut of interest (live) against an upfront fee on each side, taken on the first or the
 * last loop. Assumptions follow docs/fees.md. Run with `pnpm --filter @skate/sdk fee-sim`.
 */
import {
  bookRevenue,
  cheaperThanPerp,
  crossoverDays,
  FEE_ROUTES,
  matchingFeeBps,
  simulateFees,
  upfrontRoute,
  type FeeRoute,
  type FeeScenario,
} from "../src/feeRoutes";

const hl = { fundingApr: 0.0578, takerFeeBps: 4.5 };
const nvda: FeeScenario = { equityUsd: 1000, leverage: 3, holdDays: 60, borrowApr: 0.06, swapCostBps: 5, lltv: 0.77 };
const thesis: FeeScenario = { equityUsd: 1000, leverage: 1.5, holdDays: 60, borrowApr: 0.04, swapCostBps: 5, lltv: 0.385 };

const routes: [string, FeeRoute][] = [
  ["No fee", FEE_ROUTES.none],
  ["10% of interest (live)", FEE_ROUTES.interestCut],
  ["3 bps a side", upfrontRoute(3)],
  ["5 bps a side", upfrontRoute(5)],
  ["10 bps a side", upfrontRoute(10)],
  ["10 bps on open only", upfrontRoute(10, "last", 0)],
];
const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

function perPosition(title: string, s: FeeScenario, holds: number[]) {
  console.log(`\n## ${title}: skate9 revenue / edge over Hyperliquid, by hold\n`);
  console.log(["Route", ...holds.map((d) => `${d}d`)].join(" | "));
  for (const [name, r] of routes) {
    const cells = holds.map((d) => {
      const x = { ...s, holdDays: d };
      return `${usd(simulateFees(x, r).revenue)} / ${pct(cheaperThanPerp(x, r, hl))}`;
    });
    console.log([name, ...cells].join(" | "));
  }
  console.log(
    ["Fee a side matching 10% of interest", ...holds.map((d) => `${matchingFeeBps({ ...s, holdDays: d }, 1000).toFixed(1)} bps`)].join(" | "),
  );
  console.log(`Crossover vs 5 bps a side: ${crossoverDays(s.leverage, s.borrowApr, 1000, 5).toFixed(0)} days`);
}

function placement(title: string, s: FeeScenario, feeBps: number) {
  console.log(`\n## ${title}: ${feeBps} bps upfront, first loop vs last loop\n`);
  console.log("Placement | Exposure | Debt | Equity | Leverage | LTV | Drop to liq | Cost (flat) | PnL +10% | PnL -10%");
  for (const p of ["first", "last"] as const) {
    const r = upfrontRoute(feeBps, p);
    const o = simulateFees(s, r);
    const up = simulateFees({ ...s, assetMove: 0.1 }, r).pnl;
    const down = simulateFees({ ...s, assetMove: -0.1 }, r).pnl;
    console.log(
      [p, usd(o.exposureUsd), usd(o.debtUsd), usd(o.equityUsd), `${o.leverage.toFixed(4)}×`, pct(o.ltv), pct(o.liquidationDrop!), usd(o.cost), usd(up), usd(down)].join(" | "),
    );
  }
}

function book(debt: number) {
  console.log(`\n## Book of $${debt / 1e6}M average debt, 3×, 6% borrow: yearly revenue by average hold\n`);
  const holds = [14, 30, 60, 120, 365];
  console.log(["Route", ...holds.map((d) => `${d}d`)].join(" | "));
  for (const [name, r] of routes.slice(1)) {
    const cells = holds.map((d) => `$${(bookRevenue({ avgDebtUsd: debt, leverage: 3, holdDays: d, borrowApr: 0.06, modifyShare: 0.25 }, r).total / 1000).toFixed(0)}k`);
    console.log([name, ...cells].join(" | "));
  }
}

perPosition("Testnet NVDA, $1,000 at 3×, 6% borrow", nvda, [7, 30, 60, 180, 365]);
perPosition("Mainnet NVDA (Thesis), $1,000 at 1.5×, 4% borrow", thesis, [7, 30, 60, 180, 365]);
placement("Testnet NVDA 3×, 60 days", nvda, 10);
placement("Testnet NVDA 3×, 60 days", nvda, 25);
book(10e6);
book(100e6);
