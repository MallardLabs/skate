import { deployments, leverageLimits, type SkateMarket } from "@skate/sdk";
import { createFileRoute } from "@tanstack/react-router";
import { useId, useState } from "react";
import { AmountInput } from "../components/AmountInput";
import { LeverageSlider } from "../components/LeverageSlider";
import { CostChart, HoldPicker, PerpPanel } from "../components/perps";
import { Panel, Segmented, Skeleton } from "../components/ui";
import { compareVenues, defaultFees, snapBorrowApr } from "../lib/compare";
import { cleanDecimal, fmtLev, fmtPct, fmtUsd } from "../lib/format";
import { useFunding } from "../lib/funding";
import { FUNDING_ASSET, MARKET_ORDER, useNetwork, useSnapshots } from "../lib/skate";
import { useTitle } from "../lib/useTitle";

export const Route = createFileRoute("/compare")({ component: Compare });

/** Market params for limits: the read chain's deployment, else any known one (LLTVs are the same everywhere). */
function useMarkets(): SkateMarket[] {
  const { deployment } = useNetwork();
  const d = deployment ?? Object.values(deployments)[0];
  return d ? MARKET_ORDER.map((s) => d.markets.find((m) => m.symbol === s)).filter((m): m is SkateMarket => !!m) : [];
}

function Compare() {
  useTitle("Leverage cost calculator");
  const markets = useMarkets();
  const snaps = useSnapshots();
  const funding = useFunding();
  const [symbol, setSymbol] = useState("NVDA");
  const [equity, setEquity] = useState("10000");
  const [lev, setLev] = useState(3);
  const [hold, setHold] = useState(30);
  const [fees, setFees] = useState(defaultFees);
  const [aprInput, setAprInput] = useState<string | null>(null);
  const aprId = useId();

  const market = markets.find((m) => m.symbol === symbol);
  const limits = market ? leverageLimits(market.params.lltv) : { max: 4, recommendedMax: 3.5 };
  const levClamped = Math.min(lev, limits.recommendedMax);
  const snap = snaps.data?.[symbol];
  const liveApr = snap ? snapBorrowApr(snap) : null;
  const borrowApr = aprInput !== null && aprInput !== "" ? Number(aprInput) / 100 : (liveApr ?? 0.065);
  // Planning ahead, so assume market-hours swap fees; the closed-market surcharge is called out below instead.
  const swapBps = snap ? snap.swapFeeBps : 10;
  const equityUsd = Number(equity) || 0;
  const rows = funding.data?.assets[FUNDING_ASSET[symbol] ?? ""];
  const result = rows ? compareVenues(rows, { equityUsd, leverage: levClamped, holdDays: hold, borrowApr, swapCostBps: swapBps, fees }) : null;

  return (
    <div>
      <h1 className="display text-4xl text-balance sm:text-5xl">What does leverage cost?</h1>
      <p className="mt-3 max-w-[62ch] text-ink-2 text-pretty">
        A Skate loop pays interest only on the part you borrow. A perp pays funding on the whole position. Pick an asset
        and a plan to see who charges less, and for how long. No wallet needed.
      </p>

      <div className="mt-8 grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.25fr)]">
        <Panel className="space-y-6 p-5 sm:p-6 lg:sticky lg:top-24">
          <h2 className="sr-only">Inputs</h2>
          <div>
            <p className="mb-2 text-sm font-medium text-ink-2">Asset</p>
            <Segmented
              label="Asset"
              value={symbol}
              onChange={(s) => setSymbol(s)}
              className="w-full"
              options={MARKET_ORDER.map((s) => ({ value: s, label: s }))}
            />
          </div>
          <AmountInput label="Your money in" value={equity} onChange={setEquity} symbol="USD" usdText="Equity before leverage" />
          <LeverageSlider value={levClamped} onChange={(v) => setLev(Math.round(v * 100) / 100)} min={1.1} max={limits.recommendedMax} hardMax={limits.max} />
          <div>
            <p className="mb-2 text-sm font-medium text-ink-2">Holding period</p>
            <HoldPicker value={hold} onChange={setHold} className="w-full" />
          </div>
          <div>
            <div className="flex items-baseline justify-between gap-3">
              <label htmlFor={aprId} className="text-sm font-medium text-ink-2">
                Skate borrow rate
              </label>
              {aprInput !== null && liveApr !== null && (
                <button type="button" className="text-xs font-semibold text-blue hover:underline" onClick={() => setAprInput(null)}>
                  Use live rate
                </button>
              )}
            </div>
            <div className="mt-1.5 flex items-center gap-2 rounded-control border border-line bg-ice px-3.5 py-2.5 focus-within:outline-2 focus-within:outline-blue">
              <input
                id={aprId}
                inputMode="decimal"
                value={aprInput ?? (borrowApr * 100).toFixed(2)}
                onChange={(e) => {
                  const v = cleanDecimal(e.target.value);
                  if (v !== "" || e.target.value === "") setAprInput(v);
                }}
                className="num min-w-0 flex-1 bg-transparent text-lg outline-none"
              />
              <span className="text-sm text-ink-2">% a year</span>
            </div>
            <p className="mt-1 text-xs text-ink-3">
              {aprInput !== null
                ? "Your own rate. Morpho rates float with utilization."
                : liveApr !== null
                  ? `Live ${symbol} market rate on Morpho Blue. Floats with utilization.`
                  : "Typical rate. Skate's live rate isn't readable on this network."}
            </p>
          </div>
          {snap?.priceStale && (
            <p className="rounded-control bg-amber-wash px-3.5 py-2.5 text-xs text-ink text-pretty">
              {symbol}'s price is frozen right now (US market closed). Opening before it reopens adds a{" "}
              {(snap.staleSwapFeeBps / 100).toFixed(2)}% swap surcharge, which isn't included here.
            </p>
          )}
        </Panel>

        <div className="space-y-6">
          <Panel className="p-5 sm:p-6" aria-labelledby="chart-h">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="chart-h" className="text-lg font-bold wide">
                Cost over time
              </h2>
              <p className="num text-sm text-ink-2">
                {fmtLev(levClamped)} {symbol} on {fmtUsd(equityUsd)}
              </p>
            </div>
            {result && result.cheapest && equityUsd > 0 ? (
              <>
                <p className="mt-2 text-sm text-ink-2 text-pretty">
                  {result.cheapest.savings! >= 0 ? (
                    <>
                      Over {hold === 365 ? "a year" : `${hold} days`}, Skate costs{" "}
                      <span className="num font-semibold text-blue">{fmtUsd(result.loop.total, { cents: true })}</span>. The cheapest
                      perp, {result.cheapest.name}, costs <span className="num font-semibold text-ink">{fmtUsd(result.cheapest.perp!.total, { cents: true })}</span>.
                    </>
                  ) : (
                    <>
                      Over {hold === 365 ? "a year" : `${hold} days`}, {result.cheapest.name} is cheaper by{" "}
                      <span className="num font-semibold text-amber">{fmtUsd(-result.cheapest.savings!, { cents: true })}</span>. Skate
                      wins once funding is above {fmtPct(result.breakEvenApr)} a year.
                    </>
                  )}
                </p>
                <div className="mt-4">
                  <CostChart
                    equityUsd={equityUsd}
                    leverage={levClamped}
                    holdDays={hold}
                    borrowApr={borrowApr}
                    swapCostBps={swapBps}
                    best={result.cheapest}
                    worst={result.priciest}
                    fees={fees}
                  />
                </div>
              </>
            ) : funding.isPending ? (
              <Skeleton className="mt-4 aspect-[64/26] w-full" />
            ) : (
              <p className="mt-4 rounded-control bg-sunk px-4 py-6 text-sm text-ink-2">
                {equityUsd <= 0
                  ? "Enter an amount to draw the chart."
                  : "The chart needs live perp funding, which isn't available right now."}
              </p>
            )}
          </Panel>

          <PerpPanel
            symbol={symbol}
            rows={rows}
            fundingState={funding.isError ? "error" : funding.isPending ? "loading" : "ok"}
            equityUsd={equityUsd}
            leverage={levClamped}
            holdDays={hold}
            onHoldDays={setHold}
            hideHoldPicker
            borrowApr={borrowApr}
            swapCostBps={swapBps}
            fees={fees}
            onFees={setFees}
          />
        </div>
      </div>
    </div>
  );
}
