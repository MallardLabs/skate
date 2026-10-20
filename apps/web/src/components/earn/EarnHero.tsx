import { AnimatePresence } from "motion/react";
import { memo } from "react";
import { marketMeta } from "../../lib/skate";
import { EarnLine } from "../trade/Hero";
import { fmtLevShort } from "../trade/lib";
import { fmtApy } from "./fmt";
import { SparkLogo } from "./SparkLogo";

/**
 * "Earn 8.2% on USDG at 5×", in Trade's slot-machine reels: they roll whenever the rate or the leverage changes. The
 * line hides while the loop wouldn't earn anything; `reserve` holds its space while rates load.
 */
export const EarnHero = memo(function EarnHero({
  symbol,
  apy,
  lev,
  reserve,
}: {
  symbol: string;
  /** Net APY at `lev`, null while loading. */
  apy: number | null;
  lev: number;
  reserve: boolean;
}) {
  const meta = marketMeta(symbol);
  return (
    <section aria-labelledby="earn-h" className="flex w-full flex-col items-center gap-2.5 text-center sm:gap-4">
      <h1 id="earn-h" className="text-[13px] font-medium text-ink-2 sm:text-lg">
        Loop a yield-bearing dollar from{" "}
        {/* Sized so its letters match thesis* on mainnet's Earn. */}
        {meta.issuer === "Spark" ? (
          <SparkLogo height="1.16em" className="text-ink" />
        ) : (
          <span className="font-semibold text-ink">{meta.issuer ?? meta.name}</span>
        )}
      </h1>
      {apy !== null && apy > 0 ? (
        <>
          <p className="sr-only">
            Earn {fmtApy(apy)} on USDG at {fmtLevShort(lev)}
          </p>
          {/* Present from the first render (a remembered rate): no entrance, it's simply there with the page. */}
          <AnimatePresence initial={false}>
            <EarnLine apy={apy} lev={lev} />
          </AnimatePresence>
        </>
      ) : (
        reserve && <div aria-hidden className="h-[106px] sm:h-[72px]" />
      )}
    </section>
  );
});
