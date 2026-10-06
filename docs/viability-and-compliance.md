# Skate: viability and compliance

Prepared 2026-10-06 for the Skate demo. Market data is live as of that date (Morpho API, Skate funding worker). Not legal advice: the compliance section summarizes primary sources and lists questions for counsel.

## Summary

- **Product: viable, with a condition.** Looping is genuinely cheaper than perps for multi-week 2–4x longs, *but only while the borrow rate stays below roughly funding × L/(L−1)*. On today's one sizeable NVDA market (17.8% borrow) it isn't. The edge exists if Mezo's vault keeps USDG plentiful and borrow in the ~4–8% band.
- **Business: not a standalone business at today's market size; strategic for Mezo.** Stock-collateral borrowing on Robinhood Chain is ~$0.9M in total today. Skate's fees would be tens of thousands a year even at 5x that. Its real value is as Mezo's demand engine: borrowers create the vault's yield and the fees veMEZO voters earn.
- **Compliance: your read is right, with more exclusions.** Robinhood Stock Tokens are not available in the US or to US persons, *and* are restricted in Canada, the UK, Switzerland, the UAE and sanctioned jurisdictions. The chain itself is permissionless, so enforcement falls on applications like Skate. Geofence, screen wallets, and get a legal read before mainnet. cbBTC markets are unaffected.

## 1. Product viability

### The cost edge is real but conditional

A loop pays interest on the borrowed `(L−1)` part; a perp pays funding on the full `L`. The loop wins while

```
borrow APR < funding APR × L / (L − 1)
```

Break-even borrow rate for NVDA, from 30-day average funding:

| Venue | 30d funding | Break-even borrow at 2x | at 3x |
|---|---|---|---|
| Hyperliquid (xyz:NVDA) | 5.7% | 11.4% | **8.6%** |
| Bitget | 8.0% | 16.0% | 12.0% |
| Lighter | 8.7% | 17.4% | 13.0% |
| Binance | 10.1% | 20.2% | 15.2% |
| Arcus | 18.4% | 36.8% | 27.6% |

Two borrow rates to hold against that:

| Market | Borrow APY | 3x loop cost on equity | Verdict |
|---|---|---|---|
| Skate testnet / Mezo's planned vault (90% util) | ~4.2% | ~8.4% / yr | Cheaper than every venue |
| Existing mainnet NVDA/USDG market `0x8b16891f…` ($692k supplied, 99% utilized) | **17.8%** | ~35.5% / yr | More expensive than every venue except Arcus |

The same market structure gives very different answers depending on liquidity. **Skate's pitch only holds if someone keeps USDG supply ahead of borrow demand.** That someone is Mezo's vault plus MEZO emissions.

### The band where both sides are happy

Depositors need a competitive yield: Mezo's notes put the bar at ~5% (the MGLO market), and Robinhood Earn advertises ~7% with incentives. At 90% utilization and no fee, supply APY ≈ 0.9 × borrow APY, so:

- 5% supply needs ~5.6% borrow; 7% supply needs ~7.8% borrow.
- Loopers at 3x stay cheaper than the *cheapest* perp up to ~8.6% borrow, and than the others up to 12–15%.

So there is a window, **roughly 5.5–8.5% borrow**, where depositors beat their alternatives and loopers beat Hyperliquid. It's narrow against Hyperliquid and comfortable against the other four. MEZO emissions paid to depositors widen it: every point of emissions APY lets the borrow rate sit a point lower.

### Who it's for

- **Fits:** holders who want 1.5–4x on NVDA/MSTR/BTC for weeks to months, care about carry cost, and like owning the actual token.
- **Doesn't fit:** short-term traders (the loop pays swap costs on entry and exit; perps are cheaper for holds of a few days, which the app's break-even-days figure shows) and anyone wanting 10x+ (LLTV caps leverage at 2.7x for 62.5% markets, 4.3x at 77%, 7.1x for cbBTC at 86%).

### Product risks

| Risk | Why it matters | Mitigation |
|---|---|---|
| Borrow-rate spikes | AdaptiveCurveIrm ratchets up above 90% utilization (the live NVDA market reached 17.8%) and erases the edge. | Liquidity commitment from Mezo; rate alerts; one-click deleverage; show $/yr cost prominently (done). |
| Weekend / after-hours gaps | Robinhood's Chainlink stock feeds run 24/5 while tokens and perps (Arcus) trade 24/7. Prices freeze, then gap at the reopen. | Conservative stock LLTVs (62.5–77%); warn and allow close-only off-hours (done on testnet); clear disclosure. |
| Liquidation depth | Liquidators must sell seized NVDA into DEX pools of ~$1–4M (NVDA/USDG v3 ~$3.1M, MSTR ~$1–2M, cbBTC/USDG ~$0.7M). Large positions risk bad debt. | Supply caps per market; per-position size limits in the UI; LLTV tuned to pool depth. |
| Entry/exit slippage | Same thin pools. Small loops pay ~fees only; six-figure loops pay noticeable price impact. | Real Uniswap quotes on mainnet; size warnings; slippage control (exists). |
| Rate variability vs fixed perp mental model | Users may not expect variable borrow. | Show live borrow APY, 7d history, and the break-even funding line (done). |

### Competition

| Alternative | On Robinhood Chain? | Skate's angle |
|---|---|---|
| Hyperliquid xyz equity perps | No (separate L1) | Cheaper carry when borrow < ~8.6%; spot token ownership |
| Lighter perps | Yes | Cheaper carry vs 8.7% funding |
| Arcus (ex-dYdX team, 24/7 stocks + perps, invite-only) | Yes | Funding has run 18% (30d) on NVDA; looping beats it comfortably |
| Binance / Bitget stock perps | No (CEX) | Self-custody; cheaper carry |
| Morpho app straight borrow | Yes | One-transaction looping and the cost comparison |
| Morpho / DeFi Saver / Contango "multiply" | Not on Robinhood today | Real threat: the core mechanism is Morpho's open Bundler3. Skate's moat is distribution plus the Mezo liquidity partnership, not technology. |

## 2. Business viability

### What's there to capture today

Stock-collateral borrowing on Robinhood Chain Morpho (2026-10-06, Morpho API):

| Market | Supplied | Borrowed | Utilization | Borrow APY |
|---|---|---|---|---|
| NVDA/USDG 62.5% (`0x8b16891f…`) | $692k | $686k | 99% | 17.8% |
| AAPL/USDG 62.5% | $197k | $197k | 100% | 12.3% |
| Everything else (NVDA, TSLA, MSTR, cbBTC…) | < $10k each | ≈ 0 | — | — |

**Read:** demand already exceeds supply (both real markets are maxed out and still borrowing at 12–18%). The market is small, though: under $1M of stock-collateral debt in total. For context, Mezo's own case doc ("Option 3: Case") cites over $3B of stock-token volume in the chain's first two months, but on-chain activity has skewed toward memecoins ([CoinDesk](https://www.coindesk.com/tech/2026/07/13/robinhood-built-a-blockchain-for-tokenized-stocks-memecoins-took-over)), and very little of that volume has turned into borrowing.

### Revenue model

Assumptions: 10 bps fee on the borrowed amount at open and at close (20 bps round trip), positions turn over 4x a year, and a 10% curation fee on interest at a 6% borrow rate.

| Average borrow outstanding | Loop fees (0.8%/yr of borrow) | Vault spread (0.6%/yr) | Total / yr |
|---|---|---|---|
| $1M (≈ today's whole market) | $8k | $6k | **$14k** |
| $5M | $40k | $30k | **$70k** |
| $20M | $160k | $120k | **$280k** |

This matches Mezo's own estimate from the Sep 14 session (1M USDG at 8% with a 10% cut ≈ $5.6k/yr). **Skate does not pay for a team on fees at this size.**

### Where the value actually is

1. **Utilization for Mezo's vault.** Mezo's stated cold-start problem is attracting dollars, and dollars only stay if the yield is real. Loopers are the borrow demand that turns 3.6% supply into 5–7%.
2. **Token story.** Fees can be routed to veMEZO voters on the lending gauges, giving "how does lending accrue to MEZO" a concrete answer.
3. **Optionality.** If Robinhood's stock tokens gain US eligibility (see the SEC exemption below) or stock-token DeFi grows, the same app scales without new contracts.

### Recommendation

Position Skate as **Mezo's retail front door for its lending markets**, not as a separate business:

- Ship it alongside Mezo's launch with cbBTC (no compliance gate) and one attention market.
- Make the liquidity commitment explicit: target borrow APY 5.5–8.5% on the attention market via vault allocation and emissions.
- Keep the loop fee small (≤ 10 bps a side) and route it to veMEZO voters.
- Revisit as a standalone business only if stock-collateral borrow on the chain passes ~$20M.

## 3. Compliance check

### Confirmed

- **Not available to US persons.** Robinhood: *"Stock Tokens are not available in the US or to US persons and are subject to restrictions in other jurisdictions, including without limitation Canada, the United Kingdom, Switzerland, UAE, and sanctioned jurisdictions."* Available via Robinhood Wallet in 120+ countries, varying by jurisdiction. ([Robinhood newsroom](https://robinhood.com/us/en/newsroom/robinhood-accelerates-global-expansion-robinhood-chain-mainnet-stock-tokens-agentic-trading/))
- **What they are legally.** *"Tokenised debt securities issued by Robinhood Assets (Jersey) Limited that provide economic exposure to underlying securities but do not grant investors any legal or beneficial rights in, or against the issuer of, those underlying securities."* (same source). No voting or shareholder rights. (The earlier EU product was structured as MiFID II OTC derivatives with Robinhood Europe UAB as counterparty: [KID](https://cdn.robinhood.com/assets/robinhood/legal/stock_tokens_kid_eu.pdf).)
- **The chain doesn't enforce it.** Stock tokens are standard ERC-20s that *"can be held or transferred in any wallet"*; only direct mint/burn requires KYB as an Authorized Participant ([Robinhood Chain docs](https://docs.robinhood.com/chain/building-with-stock-tokens)). Robinhood Chain itself is permissionless and usable from the US for everything except Stock Tokens ([TrustSwap summary](https://trustswap.com/robinhood/us-availability)). **Restrictions are enforced at the application layer, which makes Skate responsible for its own.**
- **No US path yet.** The SEC's 2026-09-17 innovation exemption lets certain US venues trade tokenized stocks, but requires the tokens to carry the same rights as the underlying shares. Robinhood's current derivative-style tokens don't fit; Robinhood says it is working through the exemption and plans in-kind redemption and voting rights ([The Block](https://www.theblock.co/news/regulation/2026-10-02-secs-innovation-exemption-robinhood-417538)).

### What Skate should do before mainnet

1. **Geofence the stock markets.** Block the US, Canada, UK, Switzerland, UAE and sanctioned jurisdictions from NVDA/MSTR (IP plus a self-attestation in the terms). Keep cbBTC open.
2. **Screen wallets** against sanctions lists (TRM / Chainalysis free API) before building a bundle.
3. **Terms of service and risk disclosure** covering leverage, liquidation, oracle freezes and the fact that stock tokens carry no shareholder rights.
4. **Team caution.** If team members are US persons, they shouldn't use the stock markets on mainnet themselves; testnet mocks are fine.

### Questions for counsel

- Does providing a leverage interface over tokenized debt securities create obligations for the operating entity (US: margin lending on securities, security-based swaps; EU: MiFID II appropriateness and leverage rules)?
- Where should the Skate frontend operate from, and does it need to be a separate entity from Thesis/Mezo?
- EU direction of travel: ESMA and the EBA have proposed MiCA changes that would regulate services giving users access to DeFi protocols, including suitability tests and leverage limits for crypto lending ([ESMA](https://www.esma.europa.eu/node/235327), [Cointelegraph](https://cointelegraph.com/news/eu-eba-crypto-lending-defi-mica-rules)).
- **The same questions apply to Mezo's planned NVDA/MSTR markets**, not just Skate.

## Sources

- Robinhood newsroom, mainnet and Stock Tokens announcement: https://robinhood.com/us/en/newsroom/robinhood-accelerates-global-expansion-robinhood-chain-mainnet-stock-tokens-agentic-trading/
- Robinhood Chain docs, building with Stock Tokens: https://docs.robinhood.com/chain/building-with-stock-tokens
- Robinhood Stock Tokens KID (EU): https://cdn.robinhood.com/assets/robinhood/legal/stock_tokens_kid_eu.pdf
- The Block, SEC innovation exemption and Robinhood: https://www.theblock.co/news/regulation/2026-10-02-secs-innovation-exemption-robinhood-417538
- TrustSwap, Robinhood Chain US availability: https://trustswap.com/robinhood/us-availability
- CoinDesk, memecoins on Robinhood Chain: https://www.coindesk.com/tech/2026/07/13/robinhood-built-a-blockchain-for-tokenized-stocks-memecoins-took-over
- ESMA MiCA recommendations: https://www.esma.europa.eu/node/235327
- Cointelegraph, EBA crypto lending proposals: https://cointelegraph.com/news/eu-eba-crypto-lending-defi-mica-rules
- Morpho Blue API (`blue-api.morpho.org/graphql`, chain 4663) for market data; Skate funding worker for funding rates; DexScreener for pool depth (see `docs/robinhood-chain.md`).
