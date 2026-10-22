# Skate demo script

About 8 minutes plus Q&A. Live on **https://skate.mallard.workers.dev** (Robinhood Chain Testnet).

## Before the demo

**The night before**

- [ ] Make a **fresh demo wallet** (MetaMask or Rabby). Never demo from the deployer `0x48b8…9cF7`: it holds the giant positions that keep utilization at 90%, so "2x" on it tries to borrow millions.
- [ ] Fund it with ~0.002 testnet ETH (ask Claude to send it from the deployer, or use the Chainlink / Alchemy faucets).
- [ ] Connect on the site; let the wallet add Robinhood Chain Testnet (chain 46630). **This flow has never been tested with a real extension, so do it once tonight.**
- [ ] `/faucet`: claim NVDA and USDG.
- [ ] Pre-stage a position: open **NVDA at 3x from 10 NVDA**, so Positions and Activity have content on stage.
- [ ] Do one full dry run of the live part below (open cbBTC from USDG, then close it).

**Ten minutes before**

- [ ] https://skate-worker.mallard.workers.dev/v1/keeper/status → every feed `inSync: true`, `testnetStale: false`. Wednesday is inside Robinhood's 24/5 window, so NVDA/MSTR should show **Market open**.
- [ ] Wallet on Robinhood Chain Testnet, ETH balance > 0.001.
- [ ] Tabs open: Markets, Multiply → cbBTC, Positions, the testnet explorer.
- [ ] Browser zoom 110–125% for the room; light theme reads better on projectors.
- [ ] Backup: screenshots in `apps/web/screenshots/` (or a recording) in case testnet or the wallet misbehaves.

## The script

### 1. Hook (30s)

> "If you're a Robinhood user and want 3x NVDA today, you go to a perp. You pay funding on the **whole** position, 5 to 18% a year depending on the venue. Skate gets you the same exposure by borrowing against your own NVDA, and you only pay interest on the part you borrowed."

### 2. Why this exists (45s)

> "In the Robinhood planning sessions, Mezo landed on lending: USDG markets for cbBTC plus an attention market like NVDA or MSTR. Looping and the 'Robinhood mode' were cut from Mezo's own scope, and the product plan says a Matchbox-style looping app could be built off Mezo by SNF. This is that app. It's the demand side for Mezo's markets: loopers are borrowers, and borrowers are what make the vault's yield real."

### 3. Markets page (1 min)

- Point at the hero race: **3x NVDA ≈ 8.4%/yr on Skate vs 17.1% on the cheapest perp (Hyperliquid, 30-day avg), up to 55% on Arcus.**
- The rows: live price with the market-open badge, borrow APY (~4.2%, Mezo's planned 4% target), max leverage, available USDG, cheapest perp, "Skate saves X% a year".
- One line: "Rates and funding are live: funding from five venues, prices mirrored from Robinhood mainnet Chainlink every minute."

### 4. Live open, cbBTC from USDG (2 min)

Use cbBTC on stage: it trades 24/7, so there's no market-hours caveat.

1. Multiply → **cbBTC**, deposit toggle **USDG**, amount **1,000**.
2. Drag the puck to **3x**. Narrate the preview: exposure ~$3,000, debt, liquidation price and distance, health "Solid ice / Firm". Point at the hatched **thin ice** past the recommended max.
3. Right panel, **Skate vs perps**: holding period 30d, each venue's funding (now / 7d / 30d), the dollar difference, and **"Skate wins when funding is above X%"** (the break-even).
4. Click through: approve → **sign** (the Morpho authorization rides inside the bundle, no extra transaction) → **one transaction**.
5. Open the explorer link: one Bundler3 `multicall` did deposit, borrow, swap and re-deposit. "No loop rounds and no flash loan: Morpho credits the collateral first and calls us back to borrow and swap."

### 5. Positions (1 min)

- Show the pre-staged **NVDA 3x**: leverage, the ice-thickness health meter, liquidation price, borrow APY in dollars per year.
- Optional live: **Adjust leverage → 2x** (sells some NVDA and repays, one transaction). Close works the same way, back to the asset or to USDG.

### 6. Activity (30s)

- Every open, adjust and close rebuilt from Morpho's on-chain events and grouped per transaction. No indexer or backend.

### 7. Under the hood (1 min)

- **No new contracts for mainnet.** Morpho Blue, AdaptiveCurveIrm, the Chainlink oracle adapter and Bundler3 are Morpho's audited code, deployed unmodified. Skate is a frontend plus an SDK that builds bundles.
- On testnet we also run the mocks: tokens, feeds that a keeper copies from mainnet Chainlink (they go stale when the US market closes, like production), and Uniswap v4 pools of the mock tokens on the official testnet PoolManager, kept at the oracle price by a market-maker contract that plays mainnet's arbitrageurs. Swaps go through the same UniversalRouter as mainnet, with oracle-anchored slippage limits and a deadline.
- Funding API and keeper are a Cloudflare Worker; the site is static. Total infra cost so far: ~0.0005 testnet ETH a day.

### 8. Reality check and asks (1–2 min)

Use the brief in `docs/viability-and-compliance.md`. Three points:

1. **The edge depends on Mezo's liquidity.** The one sizeable NVDA market on mainnet today is 99% utilized at **17.8% borrow**; at that rate a 3x loop costs more than most perps. Skate is cheaper only while borrow stays below roughly **funding × L/(L−1)**, about 8.6% against Hyperliquid at 3x. Mezo's vault plus emissions keeping NVDA borrow in the 4–8% band is what makes the product work.
2. **Compliance gates the stock markets.** Robinhood Stock Tokens aren't available to US persons, or in Canada, the UK, Switzerland, the UAE and sanctioned countries. Skate needs geofencing and a legal read before mainnet. cbBTC isn't affected.
3. **Business model.** A small fee per loop plus Mezo's vault spread. Standalone revenue is small at today's market size; the real value is utilization for Mezo's vault and a reason to hold veMEZO.

**Asks:** which attention market (NVDA vs MSTR) and its LLTV; a USDG liquidity and emissions commitment for it; a fee split; a legal review; go-ahead to wire mainnet (Uniswap swap path) for Mezo's ~Oct 15 launch.

## Likely questions

| Question | Answer |
|---|---|
| Why not just use Morpho's app? | Morpho's app does a straight borrow. Looping by hand is borrow → swap → deposit, repeated, with N approvals. Skate is one signature + one transaction, and shows what it costs versus perps. |
| What if borrow rates spike? | They can: AdaptiveCurveIrm ratchets up when a market sits above 90% utilization (the live NVDA market is at 17.8%). The UI shows borrow APY in $/yr; next step is rate alerts and one-click deleverage. |
| Weekends? | Robinhood's stock feeds run 24/5. Outside that the price freezes: we warn, refuse swaps that fill too far from the frozen oracle price, and pause chunk fills from Saturday to Monday. Repaying from the wallet always works; a sale waits if the frozen price is far from the market. Gap risk at the reopen is real; it's why stock LLTVs stay conservative (62.5–77%). |
| Max leverage? | Set by the market's LLTV: 62.5% → 2.7x, 77% → 4.3x, 86% (cbBTC) → 7.1x, 91.5% (syrupUSDG, a stablecoin loop) → 11.8x. Skate is for cheap multi-week exposure, not 20x degen trades. |
| Is it safe? | Positions sit in Morpho, held by the wallet's own skate9 account, which only that wallet controls. Between trades the account holds nothing but a live chunk order's deposit. Every exit also works without the app (docs/exit-without-skate9.md). |
| Can US people use it? | Not the stock markets: Robinhood doesn't offer Stock Tokens to US persons. cbBTC is open. Geofencing before mainnet. |
| Revenue? | See the brief: fee per loop plus the vault spread. Small alone; strategic for Mezo's utilization. |
