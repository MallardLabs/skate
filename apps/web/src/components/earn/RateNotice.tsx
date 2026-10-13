import { TrendingDown } from "lucide-react";
import type { ReactNode } from "react";
import { rateRisk } from "../../lib/earn";
import { Notice } from "../ui";

/** A loop's real risk, said once: the borrow rate at or near break-even. Nothing while the loop earns comfortably. */
export function RateNotice({
  yieldApy,
  borrowApy,
  lev,
  trail,
  className,
}: {
  yieldApy: number;
  borrowApy: number;
  lev: number;
  trail?: ReactNode;
  className?: string;
}) {
  const risk = rateRisk(yieldApy, borrowApy, lev);
  if (!risk) return null;
  return risk === "loses" ? (
    <Notice tone="danger" icon={TrendingDown} lead="Borrow rate is above break-even. This loop loses money." trail={trail} className={className} />
  ) : (
    <Notice icon={TrendingDown} lead="Borrow rate is near break-even. A small rise and this loop loses money." trail={trail} className={className} />
  );
}
