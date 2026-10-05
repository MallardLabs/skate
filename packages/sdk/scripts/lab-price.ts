/**
 * Drive the LAB feed during a browser session (the deployer is its only updater).
 *
 *   set -a; . contracts/.env; set +a
 *   pnpm --filter @skate/sdk lab:price                   # print the current LAB price
 *   pnpm --filter @skate/sdk lab:price 72.5              # set LAB to $72.50
 *   pnpm --filter @skate/sdk lab:price liq <borrower> 50 # 0.5% (50 bps) below <borrower>'s liquidation price
 *   pnpm --filter @skate/sdk lab:price reset             # back to $100
 */
import { isAddress } from "viem";
import { market, readFeedPrice, report, setPrice, usd } from "./lab";

const RESET_PRICE = 100;
const [arg, borrower, bps] = process.argv.slice(2);

console.log(`${market.symbol} feed: ${usd(await readFeedPrice())}`);
if (arg === "liq") {
  if (!borrower || !isAddress(borrower)) throw new Error("Usage: lab:price liq <borrower> [bps below, default 50]");
  const { m } = await report("borrower", borrower);
  if (!m.liquidationPrice) throw new Error(`${borrower} has no ${market.symbol} debt`);
  await setPrice(m.liquidationPrice * (1 - Number(bps ?? "50") / 10_000));
  await report("borrower now", borrower);
} else if (arg !== undefined) {
  const price = arg === "reset" ? RESET_PRICE : Number(arg);
  if (!(price > 0)) throw new Error(`Not a price: ${arg}`);
  await setPrice(price);
}
