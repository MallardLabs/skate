import { SparkLogo } from "./SparkLogo";

/** A yield market's issuer in a hero line: Spark as its wordmark, any other issuer as bold text. */
export function IssuerName({ name }: { name: string }) {
  // Sized so its letters match thesis* on mainnet's Earn.
  if (name === "Spark") return <SparkLogo height="1.16em" className="text-ink" />;
  return <span className="font-semibold text-ink">{name}</span>;
}
