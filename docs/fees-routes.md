# Fees: every route except an interest share

Researched 2026-10-12. Code references are to this repo on that date. Not legal advice. Taking a share of borrowers' interest is covered in [fees-interest.md](fees-interest.md).

## Summary

1. **skate9's edge over the cheapest perp is thin on short holds, and per-trade fees spend it.** On a 3× NVDA long held 60 days, a 10 bps fee on each side cuts skate9's lead over Hyperliquid from 27% to 8%. A 25 bps fee (Contango's and DeFi Saver's level) makes skate9 21% more expensive.
2. **A small trade fee is the best single route.** At 5 bps of notional per side it earns about $91k a year at $10M of average debt, or $913k at $100M. It needs only SDK changes, and a 60-day NVDA hold stays 18% cheaper than Hyperliquid.
3. **Split orders and keepers add a little.** A share of what a split order saves earns about $36k at $10M of debt. Keeper work (gentle trims, liquidations) should be priced at cost: profiting from your own users' liquidations is a conflict of interest.
4. **Liquidity provision and hook fees lose money.** At a 0.05% pool fee and 50% volatility, a full-range LP needs yearly volume of about 62× its liquidity just to cover arbitrage losses. Deeper pools are worth funding for execution quality, not for revenue.
5. **Every fee must flow into "% cheaper".** Today the headline compares yearly interest with yearly funding only, so a trade fee wouldn't appear in it at all. The fix is to compare total cost over a stated hold (see [Keeping "% cheaper" accurate](#keeping--cheaper-accurate)).

**Ranked recommendation**

1. A trade fee of 5 bps of the change in position size on stock and BTC markets, and 1 bp on Earn. Taken in the bundle's swap through UniversalRouter, shown as its own line, and included in every comparison.
2. A split-order fee of 20% of the measured saving, with keeper gas passed through at cost. Enforced by the split-order contract.
3. Keeper trims and liquidations priced to cover costs only, with published parameters and anyone allowed to run them.
4. Later, if wanted: Hyperliquid builder fees when a perp is the cheaper choice (short holds).
5. Not recommended: skate9 as an LP, a hook fee, performance fees on an Earn vault, and premium alerts.

## Shared assumptions

These match [fees-interest.md](fees-interest.md).

| | D = $10M | D = $100M |
|---|---|---|
| Average outstanding debt (D) | $10M | $100M |
| Average leverage | 3× | 3× |
| Equity (D ÷ (L − 1)) | $5M | $50M |
| Notional (L × equity) | $15M | $150M |
| Average hold | 60 days | 60 days |
| Positions turned over per year (365 ÷ 60) | 6.08 | 6.08 |
| Notional opened per year (closed is the same) | $91M | $913M |
| Notional changed per year (opens + closes) | $183M | $1.83B |
| Swap volume per year: open from the asset and close to it (swaps only the debt) | $122M | $1.22B |
| Swap volume per year: open from USDG and close to USDG (swaps the whole notional) | $183M | $1.83B |
| Swap volume per year, midpoint used below | $152M | $1.52B |
| Interest borrowers pay per year at 6% (context only) | $600k | $6M |

Extra assumptions:
- Interest is simple, as in fees-interest.md and `packages/sdk/src/feeRoutes.ts`. The app's own comparison (`compare.ts`) compounds it as Morpho's debt does, which adds about 0.5% to 60 days of interest at 6%.
- Adjustments between open and close are ignored, which understates volume a little.
- All debt is in the stock and BTC markets. Earn is modelled on its own.
- Gas on Robinhood Chain is about 0.01–0.02 gwei. A whole open costs well under $0.10, so gas is ignored except where a fee exists to cover it.

## The constraint: how much fee the edge can carry

$1,000 of equity at 3× on NVDA, held 60 days, opened from USDG and closed to USDG. Borrow is 6% (shared assumption). The perp is Hyperliquid's xyz:NVDA at its 30-day average funding of 5.78% (skate9's funding worker, 2026-10-12) with a 4.5 bps taker fee (`VENUES` in `packages/sdk/src/compare.ts`). The pool fee is 5 bps.

| skate9 fee per side, on notional | Loop: interest + pool fees + skate9 fee | Perp: funding + taker fees | skate9 vs perp | Hold needed to beat the perp |
|---|---|---|---|---|
| None | $19.73 + $3.00 = $22.73 | $28.50 + $2.70 = $31.20 | 27% cheaper | 2 days |
| 5 bps | $25.73 | $31.20 | 18% cheaper | 23 days |
| 10 bps | $28.73 | $31.20 | 8% cheaper | 43 days |
| 25 bps | $37.73 | $31.20 | 21% more expensive | 105 days |

Two things follow.
- **A trade fee hits short holds. An interest share hits long ones.** Over a full year, a 10 bps fee only cuts the lead over Hyperliquid from 30% to 27%. The two routes can be sized together so neither hold length loses the edge.
- **Against the other venues there is lots of room.** At Lighter's 8.53% or Arcus's 16.75% 30-day NVDA funding, even a 25 bps fee keeps skate9 well ahead. The cheapest venue is the binding case, and it's the one the app quotes.

## 1. A fee on opening, adjusting and closing

### How it works in this codebase

Every action is one Bundler3 multicall built in `packages/sdk/src/bundles.ts`. Swaps go through UniversalRouter 2.1.1 with one `V4_SWAP` command: `SETTLE` → `SWAP_EXACT_IN_SINGLE` → `TAKE` (to GeneralAdapter1). A buy, and a sale of a set amount, settle exactly the amount sent and sweep any unused input back to the payer, so tokens someone else left on the router can't join them. Parked collateral wouldn't just add to a sale's proceeds: the router holds the swap's average price to `minHopPriceX36`, and enough of it drags that under the floor and reverts the sale. Only a whole account close settles the router's whole balance, since the account fixes its size when it lands, so the app sweeps the router's collateral to the wallet first (`sweepRouterTx`). This is `encodeRouterSwap` in `packages/sdk/src/swap.ts`. The router has built-in fee commands, so the fee can ride in the same call:

| Action | Where the fee goes | Router command |
|---|---|---|
| Open or add (`buildOpenBundle`) | Before the swap. The borrowed and deposited USDG is already on the router. | `TRANSFER` (0x05: token, recipient, fixed amount), or `PAY_PORTION` (0x06: bips of the router's balance). The command list becomes `0x05 0x10`. |
| Reduce or close (`buildDeleverageBundle`) | After the swap, in USDG | v4 action `TAKE_PORTION` (0x10: currency, recipient, bips) between `SWAP_EXACT_IN_SINGLE` and `TAKE`, or a fixed `TRANSFER` afterwards |
| Repay from the wallet (`buildRepayBundle`, no swap) | Pulled with the repayment | GeneralAdapter1 `erc20TransferFrom` of the fee to the treasury |

The commands are in the vendored [Commands.sol](https://github.com/Uniswap/universal-router/blob/main/contracts/libraries/Commands.sol), [Payments.sol](https://github.com/Uniswap/universal-router/blob/main/contracts/modules/Payments.sol), [Actions.sol](https://github.com/Uniswap/v4-periphery/blob/main/src/libraries/Actions.sol) and [V4Router.sol](https://github.com/Uniswap/v4-periphery/blob/main/src/V4Router.sol) (`contracts/lib/universal-router`).

Use a fixed `TRANSFER` amount computed by the planner rather than a portion. A portion's base is whatever passes through the router: the whole notional when the user deposits USDG, only the debt when they deposit NVDA. A fixed amount lets one rule apply to both.

### What to charge on

| Base | Fair? | Notes |
|---|---|---|
| **Change in position size (notional)** | Yes. Same fee whatever the deposit asset. | Contango's base. Recommended. |
| Amount swapped | No. A USDG deposit swaps 3× the equity, an NVDA deposit 2×, so users learn to deposit NVDA. | DeFi Saver's base. |
| Deposit | No. It ignores leverage, which is what drives skate9's costs and risk. | |
| Debt (borrowed amount) | Fair, but a confusing number to show | 10 bps of debt ≈ 6.7 bps of notional at 3× |

### What it earns

| Fee per side, on notional | D = $10M | D = $100M |
|---|---|---|
| 5 bps | $91k | $913k |
| 10 bps | $183k | $1.83M |
| 25 bps | $456k | $4.56M |

Earn (syrupUSDG/USDG) is a correlated pair. It should be charged at most 1–5 bps, like Contango's 5 bps and DeFi Saver's 10 bps for correlated pairs.

### Work required

- **SDK planning (`packages/sdk/src/plan.ts`).** `planIncrease` sizes the swap so leverage lands on target net of the LP fee (the `fee` term in its formula). The skate9 fee must enter the same sizing, or every open lands below target. `planDecrease` must raise `minLoanOut` to cover the debt plus the fee.
- **Bundles.** Add the transfer command or step above. Add a treasury address (a Safe) to the deployment config (`packages/sdk/src/deployments.ts` and `contracts/deployments/*.json`).
- **Previews.** Add a `fee` field to `Preview`, and show it in `PositionPanel` next to "Swap fee" and "Price impact".
- **Comparisons.** See [Keeping "% cheaper" accurate](#keeping--cheaper-accurate).
- **Tests.** Extend the bundle tests in `contracts/test` (SkateBundles) and the SDK MEV tests so the fee can't push a swap past its floor.

### Can users avoid it?

Yes. Morpho, Bundler3, GeneralAdapter1 and UniversalRouter are permissionless, and Morpho runs Bundler3 (`0x6478…44a6`) and GeneralAdapter1 (`0xc5E1…65D6`) on Robinhood Chain itself ([Morpho addresses](https://docs.morpho.org/get-started/resources/addresses/)). Anyone can build the same bundle without the fee. Contango says the same about itself: "Using Contango directly via its smart contracts is free" ([Contango fees](https://docs.contango.xyz/basics/key-features/fees.md)). The fee pays for convenience and the comparison. Enforcing it means owning the position, through the per-user account contract in [fees-interest.md](fees-interest.md). If that contract gets built, this fee can move into it.

### UX and price guards

- **Keep the fee out of the 1.5% oracle guard.** The guard measures how far the pool fills from the oracle price: `assertWithinOracle` at planning time, and `minHopPriceX36` and `amountOutMinimum` on chain. If the fee came out of the swap, it would eat the 1.5% budget and large trades would be refused sooner. `TRANSFER` before the swap and `TAKE_PORTION` after it both keep it out. `V4Router` checks the swap's minimum before `TAKE_PORTION` runs.
- **Use the post-fee amount for the swap bounds.** `swapBounds` and `oracleMinOut` take the amount sold. With a fee transferred first, that's the amount after the fee.
- **Show the fee in the worst case, not in the guard.** `maxEquityLossBps` caps what a sandwich can cost. The fee is certain, so show it as a line and add it to the worst-case total. Don't count it against the cap.
- **Slippage is unchanged.**
- **Copy:** one line, "skate9 fee $1.50 (0.05%)". No pills.

### Compliance

A commission on each leveraged trade in tokenized debt securities makes skate9 look more like a broker than a free interface. Put this question to counsel next to the open ones in [viability-and-compliance.md](viability-and-compliance.md#questions-for-counsel): does a per-trade fee on a leverage interface create broker or MiFID II obligations for the operating entity? cbBTC markets carry less of this weight than the stock markets.

### Comparable fees

| Product | Fee | Base | Source |
|---|---|---|---|
| Contango (app) | 0.25% non-correlated, 0.05% correlated; also on TP/SL; free through its contracts | "any change of position size" | [Contango fees](https://docs.contango.xyz/basics/key-features/fees.md) |
| DeFi Saver | 0.25% uncorrelated, 0.10% correlated, 0.01% stablecoins; +0.05% when an automation triggers; plain supply, borrow and repay are free | Amount swapped in Boost, Repay, create or close leverage | [DeFi Saver fees](https://help.defisaver.com/general/what-is-defi-saver/defi-saver-fees) |
| Summer.fi | 0.2% on Multiply, Borrow and Automation; about 0.2% a year on Earn | Per DeFi Saver's comparison. Summer.fi's own fee page redirects to a login. | [DeFi Saver comparison](https://help.defisaver.com/summer.fi/fee-comparison) |
| Uniswap Labs interface | Was 0.15%, raised to 0.25% in April 2024 (not on stablecoins or wrapped tokens). Set to zero under UNIfication. | Swap amount | [The Block](https://www.theblock.co/post/292695/uniswap-frontend-is-feeling-the-pressure-since-fee-hike), [Uniswap blog](https://blog.uniswap.org/unification) |
| 1inch | Integrator sets the fee, collected in the destination token. Legacy docs allowed 0–3%. | Swap amount | [1inch business docs](https://business.1inch.com/portal/documentation/apis/swap/swap), [Fusion SDK](https://www.mintlify.com/1inch/fusion-sdk/guides/integrator-fees) |
| Instadapp Lite | 20% performance fee (ETH vault), 0.05% exit fee | Profits, withdrawals | [Instadapp Lite fees](https://lite.guides.instadapp.io/fees) |

Uniswap's interface share fell from 35.8% to 30% of DEX activity in the month after its fee rise ([The Block](https://www.theblock.co/post/292695/uniswap-frontend-is-feeling-the-pressure-since-fee-hike)). Fees on a convenience layer leak volume to fee-free routes.

## 2. A fee on split orders

### How it works

The split order (being designed now) is one transaction that moves the deposit into a small order contract and authorizes it on Morpho for that order. The keeper then calls `next()` about once a minute. Each call is a mini-loop on the same Morpho position, bounded by the order's limits. The order contract is skate9's own code, so a fee in it is enforced for anyone who uses it. Users can still trade in one go, or split by hand, for free.

### Fee options

| Option | Example | Assessment |
|---|---|---|
| Flat per order | $5 | Simple. Unfair to small orders that only just qualify. |
| Gas at cost | ~$0.05 a part on Robinhood Chain | Cost recovery, not revenue. Do it anyway. |
| **Share of the saving** | 20% of (one-go quote − realized fill) | Aligned: no saving, no fee. Recommended. |

The saving is measured against the single-trade quote taken when the order is placed, which the contract stores. The realized fill is what the parts actually got. The fee is taken from the order's last part, so the user can't be charged on a saving that didn't happen. If the one-go quote would have been refused by the 1.5% guard, measure against the 1.5% limit instead.

Watch one incentive. The keeper picks the timing, and timing moves the saving. Bound it in the contract: a fixed interval and a deadline, both set by the user.

### What it earns

Assume 30% of swap volume is large enough to split, splitting saves 0.4% of it on average (mainnet pools are thinner than testnet's), and skate9 takes 20% of the saving.

| | D = $10M | D = $100M |
|---|---|---|
| Split volume | $46M | $456M |
| Users save | $182k | $1.8M |
| skate9 earns | $36k | $365k |

At $100M of debt, mainnet pools of a few million dollars couldn't take this flow. The real limit is how fast arbitrageurs refill them. Treat the $100M figure as an upper bound.

### Compliance

Executing a user's order over time, on their behalf, is closer to order execution than a one-shot interface. Ask counsel whether it brings best-execution duties. Keep the contract's limits user-set and on chain, and give users a cancel that always works.

## 3. Keeper revenue: gentle trims and liquidations

### Morpho liquidation bonus by market

Morpho pays liquidators a bonus of LIF − 1 on the repaid debt. LIF = min(1.15, 1 ÷ (0.3 × LLTV + 0.7)) ([Morpho liquidation docs](https://docs.morpho.org/learn/concepts/liquidation); `LIQUIDATION_CURSOR` and `MAX_LIQUIDATION_INCENTIVE_FACTOR` in Morpho Blue's `ConstantsLib.sol`). A liquidator may repay all of the debt at once. Bad debt left after a position's collateral runs out comes off the market's suppliers (`Morpho.liquidate`, lines 390–401).

| Market | LLTV | Bonus on repaid debt |
|---|---|---|
| NVDA | 77% | 7.4% |
| cbBTC | 86% | 4.4% |
| MSTR | 62.5% | 12.7% |
| syrupUSDG | 91.5% | 2.6% |

### Gentle trims (Morpho PreLiquidation)

Morpho's [PreLiquidation](https://github.com/morpho-org/pre-liquidation) contracts let a borrower opt in to small, early, partial liquidations ([announcement](https://morpho.org/blog/introducing-pre-liquidations-enhanced-loan-management-on-morpho)):
- A factory deploys one contract per parameter set (CREATE2).
- The borrower opts in by authorizing that contract on Morpho. skate9 already bundles `setAuthorizationWithSig` into the first open, so it adds no extra step.
- Between `preLltv` and LLTV, anyone may call `preLiquidate`. The share that can be closed rises linearly from `preLCF1` to `preLCF2`, and the bonus from `preLIF1` to `preLIF2`. The contract requires 1 ≤ `preLIF1` ≤ `preLIF2` ≤ 1 ÷ LLTV.
- A callback runs after the collateral is withdrawn and before the debt is repaid, so a trimmer could sell the seized collateral and repay from it with no capital. skate9's testnet keeper doesn't: it pays in USDG from a float and keeps the collateral (`apps/worker/src/trims/run.ts`). Whether to build a self-funding trimmer is still open.
- Audited by Spearbit and ABDK, formally verified with Certora.
- The README lists the factory on Ethereum and Base only. Morpho's address page lists none for Robinhood Chain. skate9 would deploy the same audited factory code there and on testnet.

Example for NVDA: `preLltv` 74%, close factor 10% → 25%, bonus 1% → 3%. On $1M of equity at 3×, the first trim repays about $400k for about $6k and takes LTV back to about 70%. A full liquidation of the same position costs about $148k.

### What it earns

| Source | Assumption | D = $10M | D = $100M |
|---|---|---|---|
| Trims | 15% of debt trimmed a year, 2% average bonus, 0.5% sell cost | $22k | $225k |
| Liquidations | 2% of debt a year, ~7% average bonus, 2% sell cost | $10k | $100k |

On mainnet, other liquidation bots compete for the liquidations.

### The conflict of interest

If skate9 sets the trim parameters, runs the keeper and keeps the bonus, it earns more when its users get trimmed. It also picks the default leverage that makes trims likely. Handle it like this:
- **Price trims at cost.** Set `preLIF` to cover the keeper's sell cost and gas, not to make a margin. Publish the parameters per market.
- **Keep it permissionless.** Anyone can call `preLiquidate`, so other bots can undercut skate9's keeper.
- **Prefer self-deleverage where possible.** The split-order contract the user already authorized can sell collateral and repay at no bonus, for gas plus the split-order fee. That beats any liquidation bonus for the user.
- **Never nudge leverage up.** The leverage cap stays 5 LTV points under LLTV (`leverageLimits` in `packages/sdk/src/plan.ts`).
- **Report it.** Show trims in Activity with the bonus paid, and publish keeper revenue.

### Compliance

An operator profiting from its own customers' liquidations is a classic conflict of interest. In the EU, conflicts rules (MiFID II) and consumer protection are the questions. Cost-recovery pricing makes the question much smaller. Ask counsel before keeping any margin.

## 4. Liquidity provision and hook fees

### skate9 as an LP

An LP in the pool skate9 users trade through earns the pool fee on its share of liquidity. It also loses to arbitrageurs on every price move. For a full-range constant-product position, that loss (loss-versus-rebalancing) is σ² ÷ 8 of the position's value a year ([Milionis et al.](https://arxiv.org/abs/2208.06046), Example 3). At NVDA-like volatility of about 50%, that's about 3.1% a year.

Example: skate9 adds $3M full range beside the ~$3.1M in mainnet's NVDA/USDG v3 0.05% pool (`docs/robinhood-chain.md`), so it owns about half the liquidity.

| | D = $10M |
|---|---|
| Fees from skate9 users' $152M of swaps (0.05% × ~49% share) | $37k |
| Arbitrage loss on $3M (3.1%) | −$94k |
| Net, before other traders' flow | −$57k |

A full-range LP at 0.05% and 50% volatility needs yearly volume of about 62× its liquidity just to break even (0.031 ÷ 0.0005). At $100M of debt the flow would need far deeper pools, and the capital scales with them.

The position is also half NVDA, an inventory risk to hedge, and stock tokens gap at the weekend reopen. Dealing in tokenized securities on your own account may need authorization of its own. cbBTC is the exception.

**Use:** deeper pools help skate9's users, with better fills, larger single trades and liquidations that can clear. That's a reason to fund liquidity, or to pay partners to provide it. It isn't revenue.

### A Uniswap v4 hook fee

A v4 hook can take its own fee on every swap in its pool, usually in `beforeSwap` with a returned delta ([Uniswap custom accounting](https://developers.uniswap.org/docs/protocols/v4/guides/custom-accounting)).
- **As revenue, it adds nothing over a router fee.** skate9's bundles always use the market's configured pool, so a hook fee taxes skate9's own users the same way. Everyone else routes around the pool, so liquidity fragments. It also adds hook code that needs an audit.
- **The one useful hook is an oracle-aware dynamic fee.** It charges arbitrageurs more when the pool is off the oracle price, which cuts LP losses. That belongs with funding liquidity, not with revenue.

## 5. Earn, and other routes

### Earn (the syrupUSDG loop)

Earn loops syrupUSDG against USDG: about 5.0% native yield against 4.2% borrow (`docs/rates.md`). At 5×, that's about 8.2% on equity.
- **A trade fee at the correlated rate (1 bp, at most 5).** Same mechanism as route 1. Earn holds are long, so it earns little. At $2.5M of equity (D = $10M at 5×) held 180 days, 1 bp earns about $5k a year.
- **A performance fee** (say 10% of net yield, about $20k at $2.5M of equity) needs the loops to sit in a skate9 vault. That's a pooled product holding leveraged positions for depositors, much closer to a fund. Not recommended.
- **The supply side** (curating a USDG vault, or Morpho's Fee Wrapper) is a share of interest, covered in [fees-interest.md](fees-interest.md). Morpho's [distributor revenue page](https://docs.morpho.org/build/earn/concepts/generate-revenue) lists the options.
- The "Earn 8.2% on USDG at 5×" headline must be shown net of any fee.

### Hyperliquid builder fees for short holds (later)

The compare panel already shows when a perp is the cheaper choice, which is mostly holds of a few days. skate9 could offer "Open on Hyperliquid" with a builder code. Builder fees can be up to 0.1% on perps; the user approves a maximum once with their main wallet; the builder needs 100 USDC in its perps account ([Hyperliquid builder codes](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes)).
- **Earns:** if $50M a year of notional went through it at 5 bps a side, about $50k.
- **Costs:** it's a second product, with Hyperliquid account setup, signing and bridging.
- **Compliance:** equity perps are derivatives under strict EU rules, and the same geofence applies.

### Integrators

If other apps embed skate9's SDK or split-order contract, the order contract can split its fee with them, like 1inch's integrator fee. It's worth adding the field to the contract early, but revenue depends on adoption.

### Not recommended

- **Premium alerts.** The Telegram alerts are a safety feature. Charging for them would earn little and make users less safe.
- **Hidden spread on quotes.** Every fee should be a visible line.

## Revenue model

| Route | Assumption | D = $10M | D = $100M |
|---|---|---|---|
| 1. Trade fee | 5 bps of notional per side | $91k | $913k |
| 1. Trade fee, if raised | 10 bps per side | $183k | $1.83M |
| 2. Split orders | 20% of savings on 30% of volume | $36k | $365k (upper bound) |
| 3. Trims and liquidations | Priced at cost (recommended) | ~$0 net | ~$0 net |
| 3. Trims and liquidations | If kept at full bonus | $32k | $325k |
| 4. LP | $3M full range, 50% volatility | −$57k | Needs far deeper pools |
| 5. Earn trade fee | 1 bp, $2.5M equity at 5× | $5k | $50k |
| 5. Builder fees | $50M a year at 5 bps a side | $50k | $500k (uncertain) |
| **Recommended set (1 at 5 bps, 2, 3 at cost, 5 at 1 bp)** | | **~$132k** | **~$1.3M** |
| For context: interest borrowers pay | 6% of D | $600k | $6M |

## Keeping "% cheaper" accurate

Today the "% cheaper" figure compares yearly interest with yearly funding only. Trading costs are left out on both sides.
- **Where it's computed:** `costCompare` in `apps/web/src/components/trade/lib.ts` (`loopCarryOnEquity` vs `perpCarryOnEquity` from `apps/web/src/lib/compare.ts`). The hero, the market list, the trade form and onboarding all read it.
- **Why that's fine today:** the left-out costs roughly cancel (a 5 bps pool fee against a ~4.5 bps taker fee).
- **Why a skate9 fee breaks it:** the fee wouldn't show in the headline at all.

Changes needed with any trade fee:
1. **Add the fee to the cost model.** Done. `loopCost` in `packages/sdk/src/compare.ts` charges `swapCostBps` on the whole notional (L × equity) each way, since a USDG deposit swaps all of it, not just the debt (D-03). `loopCostWithFee` in `apps/web/src/lib/compare.ts` adds skate9's `tradeFeeBps` on the same base.
   - `compareVenues` nets the fee off the perp's taker fees for `breakEvenDays`, so break-even days include it.
2. **Base "% cheaper" on total cost over a stated hold, not on carry alone.**
   - `compareVenues` already returns `loop.total` and `perp.total`, with taker fees on the perp side.
   - Pick the hold: the headline could say "held 60 days", or keep a year. Over a year a 5 bps fee barely shows; over 60 days it matters (see [the constraint](#the-constraint-how-much-fee-the-edge-can-carry)). This is a product decision.
   - The trade form should keep showing break-even days, which include the fee.
3. **Show the fee in the preview.** Add a `fee` field to `Preview` in `packages/sdk/src/plan.ts`, and a "skate9 fee" line in `PositionPanel` beside "Swap fee" and "Price impact".
4. **Pass the fee to the docs simulator.** `holdingCosts` in `apps/web/src/components/docs/simMath.ts` builds on `compareVenues`.
5. **Net the fee out of Earn's yield headline.**
6. **Add tests.** SDK tests for a fee-inclusive `loopCost` and `breakEvenDays`, and a test that the headline equals the trade form's figure at the same market and leverage.

## Questions for counsel

Add these to the list in [viability-and-compliance.md](viability-and-compliance.md#questions-for-counsel):
- Does a per-trade fee on leveraged trades in tokenized stocks create broker or MiFID II obligations?
- Does executing split orders over time on a user's behalf bring best-execution duties?
- Can the operator keep any margin from trims or liquidations of its own users?
- Would providing liquidity in stock-token pools count as dealing on own account?
- Would a builder-fee integration with Hyperliquid's equity perps change the geofence or licensing picture?

## Sources

- Contango fees: https://docs.contango.xyz/basics/key-features/fees.md
- DeFi Saver fees: https://help.defisaver.com/general/what-is-defi-saver/defi-saver-fees
- DeFi Saver's comparison with Summer.fi: https://help.defisaver.com/summer.fi/fee-comparison
- Uniswap UNIfication (interface fees to zero): https://blog.uniswap.org/unification
- Uniswap interface fee rise to 0.25%: https://www.theblock.co/post/292695/uniswap-frontend-is-feeling-the-pressure-since-fee-hike
- 1inch integrator fees: https://business.1inch.com/portal/documentation/apis/swap/swap and https://www.mintlify.com/1inch/fusion-sdk/guides/integrator-fees
- Instadapp Lite fees: https://lite.guides.instadapp.io/fees
- Hyperliquid builder codes: https://hyperliquid.gitbook.io/hyperliquid-docs/trading/builder-codes
- Morpho liquidation: https://docs.morpho.org/learn/concepts/liquidation
- Morpho PreLiquidation: https://github.com/morpho-org/pre-liquidation and https://morpho.org/blog/introducing-pre-liquidations-enhanced-loan-management-on-morpho
- Morpho contract addresses (Robinhood Chain): https://docs.morpho.org/get-started/resources/addresses/
- Morpho distributor revenue: https://docs.morpho.org/build/earn/concepts/generate-revenue
- Uniswap v4 custom accounting (hook fees): https://developers.uniswap.org/docs/protocols/v4/guides/custom-accounting
- UniversalRouter and v4-periphery source (vendored in `contracts/lib/universal-router`): https://github.com/Uniswap/universal-router and https://github.com/Uniswap/v4-periphery
- Loss-versus-rebalancing: https://arxiv.org/abs/2208.06046
- Live funding: skate9 funding worker `GET /v1/funding`, 2026-10-12
