# Fees: how skate9 could earn

Researched 2026-10-12. This page compares the routes and recommends a plan. The detail, sources and code references are in [fees-interest.md](fees-interest.md) (a share of borrowers' interest) and [fees-routes.md](fees-routes.md) (everything else). Not legal advice.

## Summary

1. **Taking a cut of borrowers' interest works, but enforcing it needs skate9's own contract.** Each user gets a small account contract that holds their Morpho position. Morpho's built-in fee switch belongs to the Morpho DAO and taxes lenders, so it's out.
2. **Until that contract exists, the cut can be charged when a position is reduced or closed in skate9.** Users who close on Morpho directly, or get liquidated, skip it.
3. **The account contract is needed anyway.** Split orders and gentle trims need the same thing: a contract allowed to act on the user's Morpho position. Build all three together and audit once.
4. **Every fee spends skate9's edge over the cheapest perp.** A 10% cut of interest takes a 3× NVDA long from 27% to 21% cheaper than Hyperliquid over 60 days. Every number in "% cheaper" has to include it.
5. **Recommendation:** start with a 10% cut of interest, charged at close and shown in the borrow rate. Add a fee of 20% of what split orders save. Price trims at cost. Move the interest cut on-chain when the account contract ships.

## Every route at a glance

Shared assumptions: average debt D of $10M or $100M, 3× leverage, 60-day average hold, 6% borrow.

| Route | Who pays | Can users skip it? | Work | Per year, D = $10M | D = $100M |
|---|---|---|---|---|---|
| Cut of interest, charged at close | Borrowers | Yes, by closing elsewhere | SDK and app only | $60k at 10%, $120k at 20% | $600k, $1.2M |
| Cut of interest, in an account contract | Borrowers | No | New contract, audit, app rewrite | $60k at 10%, $120k at 20% | $600k, $1.2M |
| Trade fee on size changes | Borrowers | Yes, by using Morpho's bundler directly | SDK and app only | $91k at 5 bps a side | $913k |
| Split orders | Users who split | No (enforced by the order contract) | Part of the split-order contract | $36k at 20% of the saving | up to $365k |
| Gentle trims and liquidations | Users being trimmed | No | Keeper plus Morpho PreLiquidation | ~$0 net at cost | ~$0 net |
| Vault performance fee | Lenders in skate9's vault | No | Run a Vault V2, find depositors | $15k at 10%, if it supplies 25% | $150k |
| Morpho's fee switch | Lenders | No | Not available: the DAO owns it | $0 | $0 |
| skate9 as an LP | Nobody; skate9 risks capital | n/a | Capital | about −$57k on $3M | n/a |

For scale, borrowers pay $600k of interest a year at D = $10M, and $6M at $100M.

## What each fee does to the edge

$1,000 of equity, 3× NVDA, opened from USDG and closed to USDG. Borrow is 6% and the pool fee is 5 bps. The perp is Hyperliquid at its 5.78% 30-day funding plus taker fees. "Cheaper" here is total cost over the hold, fees included.

| skate9 fees | Held 60 days | Held 1 year |
|---|---|---|
| None | 27% cheaper | 30% cheaper |
| 10% of interest | 21% cheaper | 23% cheaper |
| 20% of interest | 15% cheaper | 17% cheaper |
| 5 bps a side | 18% cheaper | 28% cheaper |
| 10% of interest and 5 bps a side | 11% cheaper | 22% cheaper |

- **A trade fee bites short holds.** An interest cut bites long ones, evenly over time.
- **The cheapest perp is the binding case.** Against Lighter or Arcus there's far more room, but the app quotes the cheapest venue, so that's the number to protect.

## Why lead with the interest cut

- **It fits the promise.** skate9's pitch is the cheapest way to hold leverage. A cut of interest grows with how long and how much users borrow, as you wanted, and it barely touches someone trying a small trade.
- **It earns less than a trade fee at today's 60-day average hold.** That's $60k against $91k at D = $10M. It overtakes a 10 bps-a-side trade fee only on holds over about 4 months. If revenue matters more than the headline, add a 2–5 bps trade fee later and check this table first.
- **It's easy to explain:** "Borrow 6.30% + skate9 0.63%".

## Recommended plan

1. **Now (no new contracts).**
   - Charge 10% of the interest accrued since the last action, in skate9's reduce and close bundles.
   - Show it in the borrow rate, the position's yearly cost and "% cheaper".
   - No trade fee at launch.
2. **With split orders.** Charge 20% of the measured saving, with keeper gas passed through at cost. The order contract enforces it.
3. **With gentle trims.** Charge only what the keeper spends. Publish the settings, and let anyone run trims. Earning from your own users' liquidations is a conflict of interest.
4. **Account contract.** Build split orders, trims and the interest cut into one per-user contract and audit it once. The interest cut then accrues as debt and can't be skipped.
5. **Later, maybe.**
   - A revenue share with whichever vault supplies the markets.
   - Hyperliquid builder fees for short holds, where a perp is the cheaper choice.

## Before any fee ships

- **"% cheaper" must include every fee.** Today it compares yearly interest with yearly funding only, so a trade fee wouldn't show at all. Both detail docs list the code changes: an effective borrow rate that includes the cut, a fee input in `loopCost`, a fee line in the trade preview, the docs simulator and Earn netted, and tests.
- **The Terms must state the fee** (`docs/legal/terms.md`).
- **Questions for counsel** are listed in [fees-routes.md](fees-routes.md#questions-for-counsel) and [viability-and-compliance.md](viability-and-compliance.md).

## Decided (2026-10-13)

- **Interest cut: 10%.** On today's rates and funding it costs a 3× NVDA long about $13 a year per $1,000 deposited. Every long market stays well ahead of the cheapest perp:

  | Market | Ahead of cheapest perp, 60 days, no cut | With 10% cut | Cut at which the perp wins |
  |---|---|---|---|
  | cbBTC 3× | 48% | 44% | about 105% |
  | NVDA 3× | 31% | 25% | about 49% |
  | MSTR 2.3× | 35% | 31% | about 83% |

  For scale, Aave keeps 10–20% of interest, and Morpho's own fee switch is capped at 25%.
- **Earn cut: 1%.** Earn borrows a lot relative to what it nets, so the long rate would take a big share of its yield. syrupUSDG at 5×, 5.0% yield and 4.2% borrow:

  | Cut | Net yield | Loses money above a borrow of | Per year per $10M of Earn debt |
  |---|---|---|---|
  | None | 8.23% | 6.26% | $0 |
  | 1% | 8.06% | 6.20% | $4k |
  | 5% | 7.39% | 5.96% | $21k |
  | 10% | 6.55% | 5.69% | $42k |

- **Trade fee: none.**
- **Chunk fee: none** (decided 2026-10-13). Users keep everything chunks save. This replaces the 20% chunk fee proposed below.

- **"% cheaper" stays per year.** With no trade fee, the cut costs the same share of the edge at any hold, so the basis barely changes the number. The cut goes into the borrow rate it uses. Hold length, swap fees and taker fees stay in the compare panel.
- **The account contract comes next.** It holds positions, enforces the cut and avoids a Morpho permission over the user's whole account. The charge-at-close stopgap is skipped on testnet. Audit before mainnet.

## Caveat: chunks need pools that bounce back

Chunks only save money if something pulls the pool back to the oracle between chunks. On testnet, skate9's keeper does that every minute, which is where savings like "Save $302" come from. On mainnet it would be outside arbitrageurs, who may be slow on thin stock-token pools.

- Build the chunk module after the account core. Before auditing it, measure how fast real pools recover after a large trade.
- Fire each chunk when the pool is back near the oracle, not on a fixed timer. The time shown is an estimate.
- Quote the saving from observed recovery. Don't offer chunks when a pool doesn't recover.
