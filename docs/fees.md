# Fees: how skate9 could earn

## Current model (decided 2026-10-19): a fee on each trade

skate9 charges **10 bps (0.1%) on longs and 1 bp on Earn** each time a position changes size. It replaces the 10% cut of interest from account v7 on. Positions left in accounts v1 to v6 still pay that cut until those factories are retired: on testnet, v1 to v5 still list their markets at 10% (1% on Earn) as of 2026-10-21, and the retirement calls are being prepared.

| Action | What the fee is on | How it's paid |
|---|---|---|
| Open, add, each chunk of a chunk order | The USDG put in (deposit plus borrow) | Taken before the swap and borrowed with the rest: the "last loop". The swap still buys the whole size the user picked, and the fee joins the debt, so leverage ends a touch above the target (about leverage × fee: 3× lands near 3.009×). |
| Reduce or close by selling | What the sale brings back, or the oracle value of the collateral sold if that's more (so a swap route can't shrink it) | From the proceeds, which must cover the repayment and the fee. It is waived only if skate9's address can't receive it. Repaying from the wallet never needs a sale, so an exit never blocks on the fee. When the oracle can't price the sale, the fee is taken in the asset instead, on all the collateral sold, before the route runs (account v9; v8 charged only what the route returned). |
| Withdraw the asset (closing to the asset, repaying from the wallet and withdrawing) | The asset withdrawn | In the asset. |
| Move a position in from the wallet | The position's collateral | In the asset, as if it had been opened here. A move the fee would tip past liquidation reverts. |
| Move a position in from an older skate9 account, add collateral, repay from the wallet | Nothing | Free (a position from an older skate9 account already paid to open) |

One thing the fee doesn't cover, by design: collateral bought elsewhere and deposited pays none on the deposit (it pays on the way out). A position opened elsewhere on Morpho pays when it moves in (decided 2026-10-19), so opening elsewhere doesn't skip the fee.

Trims and liquidations pay no fee either, including a trim the owner runs on their own position. The trim contract takes collateral straight from Morpho, so the account never sees it. For the owner it's a wash at the oracle price (they pay the trim bonus to themselves); skate9 forgoes the fee on the trimmed slice. Charging it in the account would let trims be blocked, so they stay free.

Every fee is rounded up to the token's smallest unit (account v9; v8 and older round down), so splitting a trade into dust can't skip it.

If skate9's fee address can't receive a token (for example if it were frozen), the fee is waived and goes back to the user, on every action: opens, chunk fills, moves and exits (account v8; v7 opens failed instead). Change the recipient with `setFeeRecipient` if that ever happens, since nothing is collected meanwhile.

**When the fee changes** (account v8): a lower fee applies from the next trade. A higher one only applies `FEE_DELAY` after it's set (7 days on mainnet, an hour on testnet), so every user sees it coming; until then the old fee stays in force. From account v9 a market's first fee waits `FEE_DELAY` too: v8 applied it at once, so collateral someone had put on a market before it was configured could pay it with no notice. To open a market at its fee, set it unlisted with the fee and list it once `FEE_DELAY` has passed. On top of that:
- an open, and a move in from the wallet, name the highest fee they accept (`maxFeeBps`, the fee the app sized the trade with) and revert above it; from v9 an open also names the highest LTV it may leave the position at (`maxLtv`);
- from v11 a buy's oracle floor is on what the route swapped: after a cut lands between planning and the trade, the USDG the route didn't use comes back and a tight buy no longer reverts over it (on v10 it could). The floor checked before the route assumes the highest fee the buy accepts, which is why the app signs `maxFeeBps` at the fee it planned with;
- a chunk order's fills never pay more than its first chunk did (the order keeps that fee), and do pay less if it drops. On a v11 account the keeper sizes each fill on the order's own fee, so the route swaps what the order was sized for; when the fee in force is lower, the difference comes back and goes to the owner in the loan token, and a scheduled rise needs nothing special. On older accounts the keeper sizes on the fee in force (never above the order's) and holds a fill while a rise is due, until it's in force, a few minutes at most.

Exits carry no cap: one would either block the exit or let anyone pass 0 and skip the fee. The delay protects them. The app sizes an exit for a rise due before it lands; when it can't read the schedule it uses today's fee and says it couldn't check, rather than refuse the exit.

Nothing is ever left owed. Near the leverage cap the opening fee is still taken in the same transaction: Morpho checks the position's health with the fee in its debt, so an open the fee would tip past liquidation reverts instead. The app's slider stops 5 LTV points short of that.

**"% cheaper"** (decided 2026-10-19) is a year's cost on each side: interest plus the pool's and skate9's fees on opening and closing, against funding plus the perp's taker fees, spread over a year's hold. The cost panel also shows a 30-day hold, where the fees paid once weigh more ("Held 30 days: …").

Code: `SkateAccount._buy`, `_payFee` and `_withdraw` (contracts/src/SkateAccount.sol), the fee in force per market in `SkateAccountFactory.feeBps` (at most `MAX_FEE_BPS`, 1%; `setMarket` schedules increases; v9 adds the `feeTerms` and `saleTerms` views), and the planners in `packages/sdk/src/plan.ts` (`tradeFeeBps`, which also sets `maxFeeBps`).
 The model and simulations are in `packages/sdk/src/feeRoutes.ts` and `pnpm --filter @skate/sdk fee-sim`.

### How the interest cut worked, to bring it back

The interest cut ran in account v3 to v6. The last commit with it is `1ff28dc` on main (the v6 account, `9f917a1`). To revert, restore these from that commit:

- **Contract** (`contracts/src/SkateAccount.sol`): each clone kept `feeCheckpoint[id]` (Morpho's borrow share price when the fee was last brought up to date), `feeRate[id]`, `pendingFee[id]` and `held[id]` (the position as the account last left it). `_accrueFee` ran at the start of every action: it added `shares × (sharePrice − checkpoint) × feeRate / 10,000` to `pendingFee`, charging the held shares if debt had been repaid straight on Morpho. `_collectFeeByBorrowing` borrowed the pending fee to the fee recipient while the debt stayed under 95% of the max borrow (`FEE_BORROW_HEADROOM_BPS`); otherwise it stayed pending. `_settleFee` paid it from a sale's proceeds at close, else took it in collateral at the oracle price, else waived it. `checkpoint(mp)` let anyone bring it up to date. `migrate` carried a predecessor's pending fee (`SkateAccountFactory.predecessorFee`).
- **Factory** (`contracts/src/SkateAccountFactory.sol`): `feeBps` was the share of interest (`MAX_FEE_BPS` 2,500), plus `borrowSharePrice`, `predecessorFee`, and the trim check that a trim line sits clear of the fee headroom (`TRIM_HEADROOM_MARGIN_BPS`). Rates: 1,000 on longs, 100 on Earn (`contracts/script/SkateSystem.sol`).
- **SDK**: `feeOwed`, `readAccountFeeState`, `checkpointTx` and `effectiveBorrowRate` in `packages/sdk/src/account.ts`; the planners' `feeOwed` option in `plan.ts`; `skateFeeBps` on the market snapshot.
- **Worker**: `apps/worker/src/fees/`, a keeper that checkpointed accounts after outside repays.
- **Web**: the borrow rate shown with the cut on top ("0.63% to skate9", `lib/compare.ts`), and fee owed in the close and repay previews.
- **Tests**: `contracts/test/SkateAccountV5Fees.t.sol` and the GEN-1, MATH-2 and LEND-2 tests in `SkateAccountV6.t.sol`.

Bringing it back means a new account version: storage and the factory interface both change.

## Research (2026-10-12)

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

## Decided (2026-10-13, replaced 2026-10-19 by the trade fee above)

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
