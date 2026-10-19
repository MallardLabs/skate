# Mainnet-realistic borrow and supply rates for the testnet

Last researched: 2026-10-12, 05:00–05:40 UTC. Live API calls and on-chain reads; every query is listed under [Refreshing the numbers](#refreshing-the-numbers).

**Summary.** Robinhood Chain already has one large lending venue: Morpho Blue, with about $623M TVL and $487M borrowed. Almost all of it is stablecoin loops funded by Robinhood Earn (the Steakhouse USDG vault, $552M). No other lender of size is live there: Aave, Euler, Dolomite and Fluid aren't on the chain, Mezo isn't live, and Longbow is built on Morpho and has $0.9M borrowed. **syrupUSDG exists on Robinhood Chain.** Its syrupUSDG/USDG 91.5% market is the second-largest on the chain, with $118M borrowed at 4.2% (30-day) against a native yield of 5.0%. That market is the source for the testnet's syrupUSDG targets. Stock-collateral borrowing is tiny everywhere: $1.7M on Robinhood (all of it 100% utilized, NVDA now at 43%), about $9.5M on Solana (Kamino, Jupiter), and about $23k on Morpho elsewhere. For cbBTC, the reference is the $2.1B of BTC-collateral USDC/USDT borrowing on Morpho Ethereum/Base/Arbitrum, which averaged 4.9% over 30 days. No Morpho Blue market anywhere charges a market fee. All four testnet markets should sit at the IRM's 90% equilibrium, which makes supply APY ≈ 0.9 × borrow APY.

## Recommended testnet targets

| Market (→ USDG) | Borrow APY | Utilization | Supply APY | Native yield | LLTV now → recommended | Confidence |
|---|---|---|---|---|---|---|
| cbBTC | **4.9%** | 90% | **4.4%** | – | 86% → **86%** | Medium-high |
| NVDA | **6.3%** | 90% | **5.7%** | – | 77% → **62.5%** | Medium-low |
| MSTR | **7.5%** | 90% | **6.7%** | – | 62.5% → **62.5%** | Low |
| syrupUSDG | **4.2%** | 90% | **3.8%** | **5.0%** (7d 4.9–5.0%, 30d 5.0%) | new → **91.5%** | High |
| spUSDG (2026-10-19) | **3.1%** | 90% | **2.8%** | **3.8%** (Spark's savings rate) | new → **91.5%** | High |

- Supply APY = borrow × utilization × (1 − fee) with fee = 0. The exact Morpho form is `(1 + B)^(u·(1−fee)) − 1`. It gives 4.40 / 5.65 / 6.73 / 3.77%, within 0.02 points of the simple form.
- Morpho market fee: **0** on all four. This matches mainnet: a `fee_gte: 0.0001` query over every Morpho market on every chain returns nothing. Curators charge their fees at the vault level instead (Steakhouse USDG 0%; Ethereum/Base USDC vaults 0–25%).
- `rateAtTarget` to aim for (APR = ln(1 + APY), and the WAD-per-second value the IRM stores):

  | Market | APR | WAD/s |
  |---|---|---|
  | cbBTC | 4.784% | 1516911764 |
  | NVDA | 6.110% | 1937312891 |
  | MSTR | 7.232% | 2293273134 |
  | syrupUSDG | 4.114% | 1304602464 |
  | spUSDG | 3.053% | 968074741 |

  The IRM's initial value (4%) is 1268391679.
- syrupUSDG market details that mirror mainnet:
  - **Oracle:** an exchange-rate feed "syrupUSDG / USDG Exchange Rate", 18 decimals, updated once a day (~19:10 UTC), with USDG = 1 as quote. The keeper should copy Robinhood mainnet `0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3`, the feed Morpho's oracle uses. Maple's docs list `0xDd194C66aDcb422F188a04434e4824D70c151cF0`, which returns the same answer.
  - **Uniswap v4 pool:** LP fee **800 (0.08%)**, **tickSpacing 5**, no hooks. Both mainnet syrupUSDG/USDG v4 pools (Robinhood $1.8M, Ethereum $2.0M) use 800, read from slot0. The Robinhood Initialize event also gives tickSpacing 5 and no hooks.
- spUSDG market details that mirror mainnet (read 2026-10-19; it replaced syrupUSDG on Earn, see [G. spUSDG](#g-spusdg)):
  - **Oracle:** mainnet's MorphoChainlinkOracleV2 `0xe694c531F65c4BaBc88A52d7178476e095e51574` reads the vault itself (`BASE_VAULT` = spUSDG, sample 1e8, no feeds, `SCALE_FACTOR` 1e28), so spUSDG is priced at NAV. The testnet's oracle has the same shape over a mock SparkVault V2 at Spark's `vsr`, which the keeper keeps equal to mainnet's.
  - **No pool:** mainnet's three USDG/spUSDG v4 pools hold about $100 in all: loops deposit into and redeem from the vault, at NAV with no fee. The testnet does the same through `SkateVaultRouter`.
- USDG lender APY to display: **3.8%** base on Robinhood (Steakhouse USDG, Spark Savings). It is **~7%** including the ~3.2% reward the Steakhouse vault currently pays in steakUSDG.

## Sources

Timestamps are UTC on 2026-10-12 unless noted. Morpho "now/7d/30d" values are Morpho API `borrowApy` / `weeklyBorrowApy` / `monthlyBorrowApy`, which are realized averages. Aave 7d/30d values are means of its 4-hourly `borrowAPYHistory`, and Kamino's are means of hourly history.

### A. What lends on Robinhood Chain (mainnet, chain 4663)

| Protocol | Chain | Market | Borrow APY now / 7d / 30d | Supply APY now / 30d | Util | Size | Time | Query |
|---|---|---|---|---|---|---|---|---|
| Morpho Blue (all) | Robinhood | 4663 total | – | – | – | TVL $623M, borrowed $487M | 05:25 | DefiLlama `api.llama.fi/protocols` |
| Morpho | Robinhood | USDe/USDG 91.5% `0xc845da65…cddd6` | 4.42 / 4.44 / 4.25% | 3.98 / 3.82% | 90.2% | $365M sup, $329M bor | 05:16 | Morpho Q1 |
| Morpho | Robinhood | **syrupUSDG/USDG 91.5%** `0x919a9b6b…b61c7` | 4.04 / 4.25 / **4.22%** | 3.56 / 3.77% | 88.3% (30d mean 90.0%) | $133M sup, $118M bor, $132M collateral | 05:05 | Morpho Q1, Q2 |
| Morpho | Robinhood | mGLO/USDG 91.5% `0x1efd13a2…f404d` | 5.50 / 5.51 / 5.51% | 4.95 / 4.98% | 90.2% | $29.2M bor | 05:05 | Morpho Q1 |
| Morpho | Robinhood | spUSDG/USDG 91.5% `0x0309c02d…e4114` | 3.03 / 3.03 / 3.10% | 2.72 / 2.78% | 90.1% | $8.3M bor | 05:05 | Morpho Q1 |
| Morpho | Robinhood | **NVDA/USDG 62.5%** `0x8b16891f…89c3e` (unlisted) | **43.38 / 28.10 / 10.67%** | 43.38 / 10.25% | 100% | $0.69M bor | 05:05 | Morpho Q1, Q2 |
| Morpho | Robinhood | SPCX/USDG 62.5% `0x9b4b47cd…2b297b` | 29.63 / 21.66 / 8.79% | – | 100% | $0.52M bor | 05:05 | Morpho Q1 |
| Morpho | Robinhood | GOOGL/USDG 62.5% `0x7fa81b10…40d0ba` | 25.23 / 18.63 / 8.03% | – | 100% | $0.26M bor | 05:05 | Morpho Q1 |
| Morpho | Robinhood | AAPL/USDG 62.5% `0xdeb4782d…c28d45` | 25.79 / 19.04 / 7.02% | – | 100% | $0.20M bor | 05:05 | Morpho Q1 |
| Morpho | Robinhood | NVDA/USDG 62.5% `0xf5ff7d54…db6e4c` (listed, Galaxy vault) | 0.66% | 0% | 0% | $100k sup, $0 bor | 05:05 | Morpho Q1, Q3 |
| Morpho | Robinhood | cbBTC/USDG 62.5% `0x26f3bd59…35103b` | 0.53% | 0% | 0% | $837 sup, $0 bor | 05:05 | Morpho Q1 |
| Morpho | Robinhood | MSTR/USDG 62.5% `0x01baec96…d3bc80` | 0.08% | – | 66% | $100 sup, $66 bor | 05:05 | Morpho Q1 |
| Longbow (built on Morpho) | Robinhood | RWA/stock lending | – | – | – | TVL $2.85M, borrowed $0.93M | 05:25 | DefiLlama protocols |
| Others (Native, Kaskad, Flock, Ripe, Zona, Gage, TermMax…) | Robinhood | – | – | – | – | each < $0.4M TVL | 05:25 | DefiLlama protocols |

Not on Robinhood Chain (per DefiLlama's protocol chain lists): Aave, Euler, Dolomite, Fluid, Compound, Mezo (Mezo's lending products are on its own chain). Spark is there only as Spark Savings (no borrowing).

NVDA/USDG `0x8b16…` daily borrow APY: about 10% at 93–94% utilization (09-13 to 09-17). It then decayed to 0.4% while utilization was 0% (09-18 to 09-27). From 09-28 utilization has been 98–100%, and the rate has compounded at +14.7%/day: 5.9% → 43.4% in 14 days. Borrowed USDG grew from $0.22M to $0.69M over 30 days.

### B. USDG lenders elsewhere

| Protocol | Chain | Market | Borrow APY now / 7d / 30d | Supply APY now / 30d | Util | Size | Time | Query |
|---|---|---|---|---|---|---|---|---|
| Aave v3 | Ethereum | USDG reserve | 4.93 / 6.65 / 4.82% | 3.01 / 2.74% | 77% | $4.5M sup, $3.5M bor, RF 20% | 05:00 | Aave A1, A2 |
| Aave v4 | Ethereum | USDG Core / Global Dollar spokes | – | 2.81% + 3.33% reward / 3.57% + reward | – | $8.6M / $3.7M | 05:20 | DefiLlama pools |
| Kamino | Solana | Main (SOL/BTC) market USDG | 5.84 / 5.96 / 6.39% | 4.25 / 4.66% | 89% (30d 88%) | $42.5M sup, $37.9M bor | 04:00 | Kamino K2 |
| Kamino | Solana | OnRe market USDG | 8.81% | 7.47 / 7.70% | 95% | $22.9M bor | 05:20 | DefiLlama pools |
| Jupiter Lend | Solana | xBTC→USDG / cbBTC→USDG vaults | 6.53% APY (6.33% APR) | – | – | $818k / $6k bor | 05:25 | Jupiter J1 |
| Jupiter Lend | Solana | USDG Earn | – | 5.28 / 4.71% | – | $2.7M | 05:20 | DefiLlama pools |
| Morpho | Arbitrum | syrupUSDG/USDG 91.5% `0xfc2a80cb…9dda7c` | 2.63 / 2.97% / – (new) | 2.33% | 88.4% | $14.4M bor | 05:05 | Morpho Q1 |
| Morpho vaults | Arbitrum | gtUSDGp, bbqUSDG | – | 8.0% (≈2.0% base + ≈6% reward) | – | $11.1M, $5.6M | 05:20 | DefiLlama pools |

### C. Borrowing stables against BTC

| Protocol | Chain | Market | Borrow APY now / 7d / 30d | Supply now / 30d | Util | Borrows | LLTV / LT | Time | Query |
|---|---|---|---|---|---|---|---|---|---|
| Morpho | Base | cbBTC/USDC `0x9103c3b4…191836` | 5.13 / 5.04 / **4.91%** | 4.61 / 4.41% | 90.15% | **$1,561M** | 86% | 05:18 | Morpho Q1, Q2 |
| Morpho | Ethereum | cbBTC/USDC `0x64d65c9a…3fcc64` | 5.01 / 4.92 / **4.93%** | 4.50 / 4.42% | 90.13% | $304M | 86% | 05:15 | Morpho Q1 |
| Morpho | Ethereum | WBTC/USDC `0x3a85e619…ccfee49` | 5.02 / 5.02 / **5.05%** | 4.51 / 4.52% | 90.09% | $116M | 86% | 05:05 | Morpho Q1 |
| Morpho | Ethereum | WBTC/USDT `0xa921ef34…ac4df99` | 3.07 / 3.31 / 3.98% | 2.50 / 3.42% | 81.6% | $78M | 86% | 05:05 | Morpho Q1 |
| Morpho | Ethereum | cbBTC/USDT `0x4fe72543…5811d0d3` | 3.32 / 3.33 / 3.94% | 2.94 / 3.41% | 88.8% | $18.6M | 86% | 05:05 | Morpho Q1 |
| Morpho | Arbitrum | WBTC/USDC `0xe6392ff1…fe99169` | 4.66 / 4.16 / 3.79% | 4.24 / 3.18% | 91.2% | $1.6M | 86% | 05:15 | Morpho Q1 |
| Morpho (9 smaller) | Eth/Arb | BTC → USDC/USDT/USDS/PYUSD | 2.9–5.0% (30d) | – | – | $15M total | 86% | 05:05 | Morpho Q1 |
| **Morpho, size-weighted** | Eth/Base/Arb | 15 BTC → USD-stable markets | **4.87%** (30d); USDC-only 4.92% | – | ~90% | $2,095M | 86% | – | computed |
| Aave v3 | Ethereum | USDC reserve (cbBTC/WBTC LTV 73%, LT 78%) | 6.53 (4h) / 5.37 / **4.91%** | 4.52 / 4.13% | 94.5% | $2,279M | LT 78% | 05:00 | Aave A1, A2 |
| Aave v3 | Ethereum | USDT reserve | 4.25 / 5.50 / 4.76% | 3.50 / 3.92% | 90.4% | $2,460M | LT 78% | 05:00 | Aave A1, A2 |
| Aave v3 | Base | USDC reserve (cbBTC LT 78%) | 5.14 / 5.09 / **4.90%** | 4.37 / 3.92% | 90.5% | $164M | LT 78% | 05:00 | Aave A1, A2 |
| Aave v3 | Arbitrum | USDC reserve | 4.16 / 4.19 / 4.08% | 3.17% (30d) | – | $160M | – | 05:00 | Aave A1 |
| SparkLend | Ethereum | USDC / USDS / USDT | 4.37 / 4.32 / 3.97% | 3.56 / 2.70 / 3.40% | – | $44M / $824M / $312M | – | 05:20 | DefiLlama lendBorrow |
| Compound v3 | Ethereum | USDC | 5.16% | 4.27 / 4.53% | 90% | $346M | – | 05:20 | DefiLlama lendBorrow |
| Fluid | Ethereum | WBTC→USDC (21), cbBTC→USDC (29) | **12.24% APR (spike)** | – | – | $8.9M, $3.6M | CF 85%, LT 90% | 05:25 | Fluid F1 |
| Fluid | Ethereum / Base | WBTC→USDT (22) / cbBTC→USDC (7) | 5.55% / 5.86% APR | – | – | $9.0M / $1.6M | LT 90% / 85% | 05:25 | Fluid F1 |
| Jupiter Lend | Solana | cbBTC→USDC vault | 6.16% APY (5.98% APR) | – | – | $8.1M | CF 85%, LT 90% | 05:25 | Jupiter J1 |
| Kamino | Solana | Main market USDC | 6.12 / 6.34 / 7.03% | 4.69 / 5.29% | 94% (30d 89%) | $113M | cbBTC LTV 79% | 04:00 | Kamino K2 |
| Dolomite | Ethereum | USDC | 5.37% | 3.45 / 7.36% (incl. rewards) | 80% | $108M | – | 05:20 | DefiLlama lendBorrow |

### D. Borrowing stables against tokenized stocks

| Protocol | Chain | Market | Borrow APY now / 7d / 30d | Supply now / 30d | Util | Borrows | LTV / LT | Time | Query |
|---|---|---|---|---|---|---|---|---|---|
| Morpho | Robinhood | NVDA, SPCX, GOOGL, AAPL (all 62.5%) | see table A; 30d 10.67 / 8.79 / 8.03 / 7.02% | – | 100% | $1.67M | LLTV 62.5% | 05:05 | Morpho Q1, Q2 |
| **Robinhood, size-weighted** | | 4 stock markets | **9.24%** (30d) | | | $1.67M | | – | computed |
| Kamino | Solana | xStocks market, USDC reserve `97zoyw…yj7E` | 5.33 / 5.67 / **5.57%** | 4.30 / 4.46% | 90.1% (30d 89.3%) | $5.11M | NVDAx 55/65%, TSLAx 55/65%, SPYx 73/75%, **MSTRx 30/40%** | 04:00 | Kamino K1, K2 |
| Kamino | Solana | xStocks collateral posted | – | – | – | $22M deposited (SPYx 4.5, MSTRx 4.0, GOOGLx 3.5, QQQx 3.0, TSLAx 3.0, NVDAx 2.5…) | – | 05:25 | Kamino K1 |
| Jupiter Lend | Solana | SPYx / QQQx / TSLAx / NVDAx → USDC | **6.16%** APY now (5.98% APR, shared USDC rate) | – | – | $2.31M / $0.48M / $0.34M / $0.31M = $3.45M | NVDAx, TSLAx: CF 65%, LT 75%; SPYx, QQQx: 75/85% | 05:25 | Jupiter J1 |
| Jupiter Lend | Solana | same → JupUSD | 5.40% APY | – | – | $0.99M | same | 05:25 | Jupiter J1 |
| **Solana, size-weighted** | | | **5.77%** | | | $9.55M | | – | computed |
| Morpho | Eth/Base/HyperEVM/… | xStocks, Ondo `…on`, Backed `b…`, `…c` tokens | mostly 5–6% on the few with any borrows | – | – | **$23k total** (largest wSPYx/AUSD $8k) | 62.5–86% | 05:30 | Morpho Q1 (all chains ≠ 4663, `borrowAssetsUsd_gte:100`) |

### E. syrupUSDG and syrup proxies

| Source | Chain | Item | Value | Time | Query |
|---|---|---|---|---|---|
| Maple docs | – | syrupUSDG addresses | Ethereum `0x87b65C4aAFFA76881f9E96F3e7ED945ddFC3Cd7A` (ERC-4626, asset USDG, 6 dec). Crosschain via Chainlink CCIP to Robinhood `0x40858070814a57FdF33a613ae84fE0a8b4a874f7`, Arbitrum `0xE1B0dC5A21b10f1634fBfbE9976fBA2Ee2e1c762`, Ink, Solana | – | docs.maple.finance/integrate/ethereum-mainnet/asset-integration, …/crosschain/syrupusd-crosschain |
| Maple API | Ethereum | syrupUSDG APY | weekly 5.01%, monthly **5.01%**, spot 5.09%; totalAssets 208.6M USDG | 05:30 | Maple M1 |
| Maple API | Ethereum | syrupUSDC / syrupUSDT APY | USDC: weekly 5.28%, monthly 5.15% ($1.06B). USDT: weekly 5.34%, monthly 5.13% ($292M) | 05:30 | Maple M1 |
| On-chain `convertToAssets(1e12)` | Ethereum | syrupUSDG 7d / 30d APY | 1.013598 → 1.014552: **5.01%** (7.0d). 1.010485 → 1.014552: **4.99%** (30.1d) | 05:23 | E1 |
| On-chain `convertToAssets(1e12)` | Ethereum | syrupUSDC / syrupUSDT 7d / 30d | USDC 5.31 / 5.17%; USDT 5.44 / 5.18% | 05:23 | E1 |
| Chainlink feed `0x3bEdEA9C…dBa3` | Robinhood | syrupUSDG/USDG exchange rate | 1.014482851852 (round 130, 2026-10-11 19:11). 7d **4.92%**, 30d **4.98%** APY, 1d 4.41% | 05:10 | R1 |
| On-chain | Robinhood | syrupUSDG supply | 132.04M tokens; $132.26M of it (~99%) is Morpho collateral | 05:10 | R1 |
| Morpho | Robinhood | syrupUSDG/USDG loop | Aggregate LTV = 117.72 / 132.26 = 89.0% → ~9.1x average leverage | 05:05 | Morpho Q1 |
| Morpho | Ethereum | syrupUSDC/PYUSD 91.5% `0xc9629945…aeb8501` | borrow 4.40 / 4.44 / 4.81%, util 87.5%, $52.0M bor | 05:05 | Morpho Q1 |
| Morpho | Ethereum | syrupUSDC/RLUSD 91.5% `0xc0ae375f…c3040394` | 4.40 / 4.42 / 4.73%, $4.2M | 05:05 | Morpho Q1 |
| Morpho | Ethereum | syrupUSDC/USDC 91.5% `0x729badf2…258cf44`, syrupUSDT/USDT `0xa4774e3e…c4818a` | 5.24% / 3.48%; only $20k / $80k | 05:05 | Morpho Q1 |
| Aave v4 | Ethereum | syrupUSDG as collateral (Global Dollar spoke) | $51.4M deposited | 05:20 | DefiLlama pools |
| Uniswap v4 | Robinhood | syrupUSDG/USDG pool `0xeda151c7…19ae2` | liquidity $1.81M, LP fee 800, tickSpacing 5, no hooks; price 1.01351 (≈0.1% under the feed) | 05:35 | DexScreener D1, R2 |
| Uniswap v4 | Ethereum | syrupUSDG/USDG pool `0x7a52ba90…1f2d` | $1.98M, LP fee 800, 24h volume $50k | 05:35 | DexScreener D1, E2 |

How the exchange rate is exposed:
- **Ethereum:** ERC-4626 `convertToAssets(shares)`. `convertToExitAssets` also nets unrealized losses; both returned 1.014551 per share.
- **Robinhood, Arbitrum, Ink:** Chainlink "syrupUSDG / USDG Exchange Rate" feeds, plus a Chainlink Data Stream (ID `0x0007f1bf…cc44d91`). Morpho's Robinhood oracle `0x152c638f…Ca91` is a MorphoChainlinkOracleV2 with `baseFeedOne` = that feed and no quote feed, so it prices syrupUSDG at NAV, not at the DEX price.
- **Pyth** has feeds for syrupUSDC and syrupUSDT, not for syrupUSDG.

### F. Supply side (what lenders earn)

| Vault / market | Chain | Supply APY | Notes | Query |
|---|---|---|---|---|
| Steakhouse USDG (Robinhood Earn) `0xBeEff033…09dd` | Robinhood | 3.82% net (Morpho avg 3.91%). With steakUSDG reward: 6.92%, 30d 7.00% (DefiLlama) | $552M; 0% performance and management fee; reward token `0x4377416E…0786` "Steakhouse USDG (wrapped)", ~3.2%. Allocates to the USDe, syrupUSDG, mGLO, spUSDG and WETH markets | Morpho Q3, DefiLlama pools |
| Spark Savings USDG | Robinhood | 3.80% (30d 3.53%) | $10.1M | DefiLlama pools |
| Galaxy USDG RH Stock Tokens `0xd0dACE70…30FE` | Robinhood | 4.03% net | $2.1M; has put ~$100k into each of five new listed 62.5% stock markets (NVDA, AAPL, GOOGL, TSLA, SPCX), none borrowed yet | Morpho Q3 |
| Gauntlet USDC Prime / Spark USDC / Steakhouse USDC | Base, Ethereum | 4.60% / 4.13% / 3.43–4.37% net | Mostly cbBTC markets; vault fees 0% / 10% / 5–25% | Morpho vaults query |
| Aave v3 USDC | Eth / Base | 30d 4.13% / 3.92% | RF 10% | Aave A1 |
| Kamino xStocks USDC | Solana | 30d 4.46% | take rate 10% | Kamino K2 |
| Morpho market fee | all chains | **0 on every Morpho Blue market** | `markets(where:{fee_gte:0.0001})` returns nothing | Morpho Q1 |

### G. spUSDG

Read 2026-10-19 (Robinhood Chain mainnet, `cast` against `rpc.mainnet.chain.robinhood.com`, and Morpho Q1 with `collateralAssetAddress_in: ["0xde770c84FE66E063336b31737cFE9790f18c4087"]`).

| Source | What | Value |
|---|---|---|
| [Spark address registry](https://github.com/sparkdotfi/spark-address-registry/blob/master/src/Robinhood.sol) | `SPARK_VAULT_V2_SPUSDG` | `0xde770c84FE66E063336b31737cFE9790f18c4087` (ERC1967 proxy of SparkVault v1.0.1), USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| On-chain | name, symbol, decimals, asset | "Spark Savings USDG", spUSDG, 6, USDG (6 decimals) |
| On-chain | `vsr()` (per second, ray) | 1000000001182641576793209935 → **3.80%** APY. `chi` accrues every second; `convertToAssets(1e18)` = 1.011447 USDG |
| On-chain | supply | 9.99M spUSDG, 10.10M USDG of assets |
| Morpho | spUSDG/USDG 91.5% `0x0309c02d…e4114` (listed) | borrow 3.03% now, 30d **3.12%**, supply 30d 2.81%, utilization 90.0%, $9.1M supplied, $8.2M borrowed |
| Morpho | spUSDG/USDG 91.5% `0x6c023a68…1fbc0` (unlisted) | empty |
| On-chain | Uniswap v4 USDG/spUSDG pools | 0.05%/10 and a hooked 0/10 pool: no liquidity; 90%/18000: ~$100 |
| [DeFiLlama](https://defillama.com/yields/pool/a1371c8f-592f-56d4-a506-7f1530f35a00) | spUSDG 30d APY | ~3.6% (the rate was lower earlier in the month) |

Target: **3.1%** borrow, the mainnet market's 30-day average. Native yield: Spark's current savings rate, 3.8%. At Earn's 5x that nets about 3.8% + 4 × 0.7% = 6.6%.

## Justification

**cbBTC → USDG: 4.9% borrow, 90%, 4.4% supply, LLTV 86%.**
- There is no live cbBTC/USDG market with borrows on Robinhood (the 62.5% one holds $837). The deepest comparable is Morpho BTC-collateral stablecoin borrowing on Ethereum, Base and Arbitrum. Weighting 15 markets' 30-day borrow APY by their borrows gives (1561.3×4.91 + 304.1×4.93 + 116.1×5.05 + 78.3×3.98 + … ) / 2095 = **4.87%**, or 4.92% for USDC only.
- Aave v3 USDC agrees: 4.91% (Ethereum) and 4.90% (Base) over 30 days.
- USDG trades at roughly the same cost as USDC, so no adjustment is applied. Aave Ethereum USDG ran 4.82% vs USDC 4.91%; Kamino USDG ran 0.6 points under USDC; Jupiter USDG runs 0.35 points over.
- Bounds: Robinhood's curated USDG markets (stable collateral) average 4.30% over 30 days; Solana USDG against BTC runs 6.3–6.5%.
- Target **4.9%**. Supply = 4.9 × 0.90 × (1 − 0) = **4.41%**.
- LLTV 86% is what every large Morpho BTC→USDC market uses. Aave is stricter (LT 78%); Jupiter and Fluid are looser (LT 90%).

**NVDA → USDG: 6.3% borrow, 90%, 5.7% supply, LLTV 62.5%.**
- Every live stock-collateral market with real borrows, 30-day borrow APY weighted by borrows:
  - Robinhood Morpho, 4 markets: $1.67M at 9.24%
  - Kamino xStocks: $5.11M at 5.57%
  - Jupiter → USDC: $3.45M at 6.16%
  - Jupiter → JupUSD: $0.99M at 5.40%
  - Result: 70.5 / 11.22 = **6.28%**
- The Robinhood figure is high because nobody supplies those markets: they sit at 100% utilization and the IRM ratchets the rate up. It is not risk pricing. The NVDA spot rate of 43% is a runaway, not a price anyone should model.
- Sanity checks:
  - 6.3% is 2.0 points over Robinhood's USDG cost of funds (4.3%), a plausible long-tail-collateral premium.
  - It sits inside the 5.5–8.5% band in `viability-and-compliance.md`.
  - It stays under the 8.6% break-even at 3x against Hyperliquid funding.
- Target **6.3%**. Supply = 6.3 × 0.9 = **5.67%**.
- LLTV: every Robinhood stock market with borrows is 62.5%, and so are Galaxy's new curated ones. Kamino uses LT 65% and Jupiter LT 75%. The testnet's 77% has no mainnet counterpart with borrows, so 62.5% is the realistic setting. The trade-off is that max leverage falls from 4.3x to 2.7x, so this is a product decision.

**MSTR → USDG: 7.5% borrow, 90%, 6.7% supply, LLTV 62.5%.**
- No MSTR-specific borrowing exists anywhere:
  - Robinhood's MSTR markets have $66 borrowed.
  - Kamino holds $4.0M of MSTRx but caps it at LTV 30% / LT 40%, and its USDC rate is shared across all collateral.
  - Jupiter has no MSTRx vault.
- Proxy: start from NVDA's 6.3% and add the extra leverage demand MSTR shows in perps. Its 30-day funding averages 11.1% across five venues against 9.8% for NVDA (`perp-funding-apis.md`).
  - Additive: 6.3 + 1.3 = 7.6%.
  - Multiplicative: 6.3 × 1.135 = 7.2%.
  - Midpoint: **7.5%**.
- Supply = 7.5 × 0.9 = **6.75%**.
- Keep LLTV 62.5%, which matches the existing Robinhood MSTR markets. Kamino's 40% LT shows how much stricter a risk-led curator can be.

**syrupUSDG → USDG: 4.2% borrow, 90%, 3.8% supply, 5.0% native, LLTV 91.5%.**
- The same market exists on Robinhood mainnet with $118M borrowed: 30-day borrow 4.22%, 7-day 4.25%, 30-day utilization 90.0%, realized 30-day supply 3.77%. Use it directly.
- The wider syrup-collateral set (Robinhood plus Ethereum syrupUSDC/PYUSD and /RLUSD) weights to 4.41%, so 4.2% is not an outlier. Arbitrum's 2.6% shows that carry depends on each chain's USDG supply.
- Native yield **5.0%**. Three independent reads agree:
  - Ethereum ERC-4626: 30d 4.99%, 7d 5.01%
  - Robinhood Chainlink feed: 30d 4.98%, 7d 4.92%
  - Maple API: monthly 5.01%
- Loop math: spread = 5.0 − 4.2 = 0.8 points, net APY = y + (L − 1)(y − b).
  - At the observed aggregate ~9.1x (89% LTV): 5.0 + 8.1 × 0.8 = **11.5%**.
  - At a safer 5x: 8.2%.
  - At the 11.8x LLTV maximum: 13.6%, with zero buffer.
- LLTV 91.5% is what every syrupUSDG and syrupUSDC Morpho market uses. Pool fee 800 / tickSpacing 5 matches both mainnet v4 pools.
- Because the oracle prices at NAV, liquidation comes only from borrow interest outrunning the native yield, never from a DEX discount. The testnet should behave the same way.

## Steering the IRM

AdaptiveCurveIrm (`contracts/lib/morpho-blue-irm/src/AdaptiveCurveIrm.sol`, constants in `ConstantsLib.sol`):
- `err = (u − 0.9) / 0.9` when u ≤ 90%, and `(u − 0.9) / 0.1` when u > 90%.
- Borrow rate = `rateAtTarget × (1 + 0.75·err)` when err < 0, and `rateAtTarget × (1 + 3·err)` when err ≥ 0. So the rate is ¼ of `rateAtTarget` at 0%, equal to it at 90%, and 4× at 100%.
- `rateAtTarget` compounds at `50/yr × err` and is bounded to 0.1–200%. It starts at 4% when `createMarket` initializes the IRM.
- Borrow APY = e^(rate·1yr) − 1.

How fast `rateAtTarget` moves at a given utilization:

| u | 0% | 80% | 85% | 89% | 90% | 90.2% | 91% | 92% | 95% | 100% |
|---|---|---|---|---|---|---|---|---|---|---|
| change per day | −12.8% | −1.51% | −0.76% | −0.15% | 0 | +0.27% | +1.38% | +2.78% | +7.09% | +14.7% |

Convergence time from r₀ at a constant ramp utilization u: **T = ln(r*/r₀) / (50 × (u − 0.9)/0.1) years**.

Current testnet state, read on-chain 05:32 UTC:

| Market | Supplied | Borrowed | Utilization | `rateAtTarget` |
|---|---|---|---|---|
| cbBTC | 5.00M | 4.50M | 90.07% | 3.998% |
| NVDA | 3.00M | 2.70M | 90.08% | 4.001% |
| MSTR | 2.00M | 1.80M | 90.08% | 3.999% |

All three are still at the 4% default.

**Plan: hold utilization at the ramp level until `rateAtTarget` reaches the target, then return to 90%.**

| Market | Target `rateAtTarget` (APR / WAD/s) | Ramp at 95% | Ramp at 92% | Borrow APY shown during the 95% ramp | To enter 95% | To exit to 90% |
|---|---|---|---|---|---|---|
| cbBTC | 4.784% / 1516911764 | **2.6 days** | 6.5 days | 10.5% → 12.7% | borrow +246k USDG (or withdraw 259k supply) | repay ~250k |
| NVDA | 6.110% / 1937312891 | **6.2 days** | 15.5 days | 10.5% → 16.5% | borrow +148k (or withdraw 155k) | repay ~150k |
| MSTR | 7.232% / 2293273134 | **8.7 days** | 21.6 days | 10.5% → 19.8% | borrow +98k (or withdraw 103k) | repay ~100k |
| syrupUSDG (new) | 4.114% / 1304602464 | 0.4 days | **1.0 day** (shown 6.6–6.8%) | – | seed to 92% in the same broadcast as `createMarket` | – |

- Ramp all markets in parallel. With the 95% ramp everything is done in about 9 days, limited by MSTR. Ramp outside demo hours: during the ramp, the displayed borrow APY is 2.5× the target `rateAtTarget`. The 92% ramp shows only 1.6× but takes 2.5× longer.
- At 95%, `rateAtTarget` moves about 0.005% per minute, so a once-a-minute keeper doesn't overshoot.
- There is no faster path without changing the audited IRM. The 4% start, the 50/yr speed and the 90% target are constants, and a new market always starts at 4%.

**Steady state.**
- Keep utilization in **[89.5%, 90.2%]**. At the band edges, `rateAtTarget` drifts −0.08%/day and +0.27%/day, which is negligible. Above-target drift is 9× faster than below-target drift, so lean low.
- If `rateAtTarget` leaves ±0.5% of target (about ±0.03 points of APY):
  - too low: hold 91% (+1.38%/day)
  - too high: hold 85% (−0.76%/day)
- A user loop pushes utilization up. For example, 3x on $10k of NVDA equity borrows $20k, +0.67 points on a $3M market. Re-supply at the next run.

**Keeper loop (per market, every cron run):**
```
r_live = rateAtTarget(id) × exp(50/yr × err(u) × (now − market.lastUpdate))   // stored value is only written on Morpho interactions
r*     = ln(1 + targetBorrowApy) / 31_536_000 × 1e18
u_cmd  = 0.95 if r_live < 0.995 r*  (ramp up; 0.92 for a gentler ramp)
         0.85 if r_live > 1.005 r*  (ramp down)
         0.90 otherwise
if |u − u_cmd| > 0.3%:
   supply side:  ΔS = B / u_cmd − S   (keeper supplies or withdraws USDG)
   borrow side:  ΔB = u_cmd × S − B   (keeper borrows or repays against its own collateral)
```

Operational notes (no code changed here):
- **Keeper roles.** The worker's keeper key currently holds only the feed-updater role. Steering needs a USDG float (or mint rights on the mock USDG) and a Morpho position, or else runs from the deployer key, which already holds the seed positions.
- **Reading `rateAtTarget`.** `rateAtTarget(id)` returns the value stored at the last interaction. Either compute `r_live` as above, or call `morpho.accrueInterest(params)` first.
- **Seed new markets immediately.** `createMarket` stores 4% at creation, and at 0% utilization it decays 12.8%/day. Seed syrupUSDG (and any market from `AddMarkets`) in the same broadcast, or run `SeedUtilization` right away.
- **Changing LLTV means a new market.** LLTV is part of the market id. Moving NVDA to 62.5% means creating a new market (62.5% is already enabled) and migrating; the 77% market stays as it is.
- **syrupUSDG native yield.** On testnet, the native yield is the mock exchange-rate feed rising. The keeper should copy mainnet `0x3bEdEA9C…dBa3` once a day (18 decimals) so the yield path is real. The app can show native APY from the feed's 7d/30d growth, computed the same way as here.

## Refreshing the numbers

Morpho GraphQL: `POST https://api.morpho.org/graphql` (the same schema is served at `blue-api.morpho.org`; the id field is `marketId`).

```graphql
# Q1 – markets (swap the where clause)
{ markets(first: 100, orderBy: BorrowAssetsUsd, orderDirection: Desc, where: { chainId_in: [4663] }) {
  items { marketId lltv listed chain { id } loanAsset { symbol address } collateralAsset { symbol address }
    oracle { address data { ... on MorphoChainlinkOracleV2Data { baseFeedOne { address } quoteFeedOne { address } } } }
    state { supplyAssetsUsd borrowAssetsUsd collateralAssetsUsd utilization fee borrowApy supplyApy apyAtTarget
            weeklyBorrowApy monthlyBorrowApy weeklySupplyApy monthlySupplyApy timestamp } } } }
# where variants used:
#  {chainId_in:[1], collateralAssetAddress_in:["0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf","0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599"],
#   loanAssetAddress_in:["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48","0xdAC17F958D2ee523a2206206994597C13D831ec7"]}
#  {chainId_in:[8453], collateralAssetAddress_in:["0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf"], loanAssetAddress_in:["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"]}
#  {chainId_in:[42161], collateralAssetAddress_in:["0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f"]}
#  {search:"syrupUSDG"}  {search:"syrupUSDC"}  {search:"syrupUSDT"}
#  {chainId_in:[1,8453,42161,10,130,137,999,747474,143,988,4217,5042,480], borrowAssetsUsd_gte:100}  (first:1000, then filter stock tickers)
#  {fee_gte:0.0001}   → empty: no market charges a fee

# Q2 – daily history (Morpho returns newest first)
{ marketById(marketId: "0x8b16891f032a93b771347c9cb470a780e6699dd701553d3402aa3cdba6189c3e", chainId: 4663) {
  historicalState {
    borrowApy(options: { startTimestamp: 1789190000, endTimestamp: 1791800000, interval: DAY }) { x y }
    utilization(options: { startTimestamp: 1789190000, endTimestamp: 1791800000, interval: DAY }) { x y }
    borrowAssetsUsd(options: { startTimestamp: 1789190000, endTimestamp: 1791800000, interval: DAY }) { x y } } } }

# Q3 – vaults and who supplies the listed markets
{ vaultV2s(first: 40, orderBy: TotalAssetsUsd, orderDirection: Desc, where: { chainId_in: [4663] }) {
  items { address name asset { symbol } totalAssetsUsd apy netApy avgNetApy performanceFee managementFee } } }
{ markets(first: 20, where: { chainId_in: [4663], listed: true }) { items { marketId supplyingVaultV2s { name } } } }
```

Aave: `POST https://api.v3.aave.com/graphql`. Pool addresses: Ethereum `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2`, Base `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5`, Arbitrum `0x794a61358D6845594F94dc1DB02A252b5b4814aD`.
```graphql
# A1 (also supplyAPYHistory; window LAST_WEEK | LAST_MONTH)
{ borrowAPYHistory(request: { market: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    underlyingToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", window: LAST_MONTH, chainId: 1 }) { date avgRate { value } } }
# A2
{ reserve(request: { market: "0x87870Bca…", underlyingToken: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", chainId: 1 }) {
  size { usd } supplyInfo { apy { value } maxLTV { value } liquidationThreshold { value } }
  borrowInfo { apy { value } total { usd } utilizationRate { value } reserveFactor { value } } } }
```
USDG on Ethereum is `0xe343167631d89B6Ffc58B88d6b7fB0228795491D`.

Kamino (free, no key):
- K1: `GET https://api.kamino.finance/kamino-market/5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua/reserves/metrics?env=mainnet-beta` (xStocks market). The main market is `7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF`.
- K2: `GET https://api.kamino.finance/kamino-market/{market}/reserves/{reserve}/metrics/history?env=mainnet-beta&start=2026-09-12T05:00Z&end=2026-10-12T05:00Z&frequency=hour`
  - Reserves: xStocks USDC `97zoywd8mPZsGTg8q1wdD2Wgkdrs2tqusp1Qqcxbyj7E`; main USDG `ESCkPWKHmgNE7Msf77n9yzqJd5kQVWWGy3o5Mgxhvavp`; main USDC `D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59`.
  - Fields: `borrowInterestAPY`, `supplyInterestAPY`, `loanToValue`, `liquidationThreshold`, `borrowCurve`, `protocolTakeRate`.

Others:
- J1 (Jupiter Lend): `GET https://lite-api.jup.ag/lend/v1/borrow/vaults`. `borrowRate` is APR in bps; `collateralFactor` and `liquidationThreshold` are per mille.
- F1 (Fluid): `GET https://api.fluid.instadapp.io/v2/1/vaults` (and `/8453/vaults`). `borrowRate.vault.rate` is APR in bps; CF/LT are also in bps (8500 = 85%).
- M1 (Maple): `POST https://api.maple.finance/v2/graphql` with `{ poolV2S(where: { syrupRouter_not: null }) { id name monthlyApy weeklyApy spotApy totalAssets } }`. APYs are scaled so 1e30 = 100% (`50103877560000000000000000000` = 5.01%).
- DefiLlama:
  - `GET https://yields.llama.fi/pools` joined on `pool` with `GET https://yields.llama.fi/lendBorrow`
  - `GET https://api.llama.fi/protocols` (`chainTvls["Robinhood Chain"]`)
  - `chartLendBorrow` now returns HTTP 402 (paid plan); `/chart/{pool}` is free but covers the supply side only.
- D1 (DexScreener): `GET https://api.dexscreener.com/token-pairs/v1/robinhood/0x40858070814a57FdF33a613ae84fE0a8b4a874f7` (and `/ethereum/0x87b65C4a…`).

On-chain (Foundry `cast`):
```bash
RH=https://rpc.mainnet.chain.robinhood.com; ETH=https://eth.drpc.org   # drpc serves archive state; publicnode does not
# R1 syrupUSDG/USDG exchange-rate feed (Chainlink, 18 dec, ~daily); walk getRoundData(phase<<64 | n) backwards for 7d/30d growth
cast call 0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3 "latestRoundData()(uint80,int256,uint256,uint256,uint80)" --rpc-url $RH
cast call 0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3 "getRoundData(uint80)(uint80,int256,uint256,uint256,uint80)" 36893488147419103352 --rpc-url $RH
cast call 0x40858070814a57FdF33a613ae84fE0a8b4a874f7 "totalSupply()(uint256)" --rpc-url $RH
# E1 ERC-4626 rate now and N blocks back (7200 blocks/day)
cast call 0x87b65C4aAFFA76881f9E96F3e7ED945ddFC3Cd7A "convertToAssets(uint256)(uint256)" 1000000000000 --block <N> --rpc-url $ETH
# R2/E2 Uniswap v4 slot0 (lpFee = bits 208..231): slot = keccak256(abi.encode(poolId, 6))
cast call 0x8366a39cc670b4001a1121b8f6a443a643e40951 "extsload(bytes32)(bytes32)" \
  $(cast keccak $(cast abi-encode "f(bytes32,uint256)" 0xeda151c73fd1d6c93c1c53e86f1104f1e0edc1f758dcf549903b9e8470e19ae2 6)) --rpc-url $RH
# Initialize event (fee 800, tickSpacing 5, hooks 0) is in blocks 30M–40M (block 38886864); the RPC caps getLogs at 10M blocks
# Testnet IRM state
TN=https://rpc.testnet.chain.robinhood.com
cast call 0xfe4d487C871A725C94f9684979c34cf026456d30 "rateAtTarget(bytes32)(int256)" <marketId> --rpc-url $TN
cast call 0x75150280a26Fda23697E4B06fe9DB46A4ce1D2A2 "market(bytes32)(uint128,uint128,uint128,uint128,uint128,uint128)" <marketId> --rpc-url $TN
```

## Caveats

- **Freshness.** This is one snapshot, taken 2026-10-12 05:00–05:40 UTC. Ethereum USDC was spiking at the time:
  - Aave USDC at 94.5% utilization, its last 4-hour sample at 6.5%, and DefiLlama's snapshot at 14.3%
  - Fluid USDC at 12.2%
  - Morpho cbBTC/USDC at 5.0%, barely moved

  The targets use 30-day averages to avoid this.
- **Averages differ by source:**
  - Morpho: realized 30-day APY (`monthlyBorrowApy`)
  - Aave: mean of 4-hourly samples
  - Kamino: mean of hourly samples
  - Jupiter and Fluid: current only (no free history)

  Weights are current borrows, not 30-day average borrows.
- **Thin markets.** Stock-collateral borrowing is about $11M worldwide:
  - Robinhood's $1.67M is 100% utilized and priced by missing supply.
  - Kamino's xStocks USDC rate is shared by all collateral in that market (including $0.56M cbBTC), and Jupiter uses one USDC rate for every vault.

  Neither is NVDA-specific. MSTR has no borrowing data at all; its 7.5% is a proxy and the weakest number here.
- **What to watch next.** Galaxy's curated 62.5% stock markets on Robinhood (about $100k each, no borrowers yet) are the closest analog to the curated stock markets Mezo plans. Re-run Q1 once they have borrows. It is odd that $100k sits idle there at about 0.7% while the uncurated NVDA market charges 43%: the borrowers in `0x8b16…` aren't moving.
- **Rewards.** The ~3.2% Steakhouse USDG reward is paid in steakUSDG; who funds it was not verified. Arbitrum USDG vaults show about 6% in rewards. Base yields are used everywhere above.
- **Mezo** isn't live on Robinhood Chain. If its vault adds supply to stock markets, rates there will fall toward the curated stablecoin markets' ~4.3–5.5%. If it doesn't, they stay at 100% utilization and keep ratcheting.
- **Other testnet markets** (TSLA, AAPL, AMZN, META, COIN, HOOD, WETH) were not researched separately. The same method suggests NVDA's 6.3% for large-cap stocks and MSTR's 7.5% for COIN and HOOD. WETH would need its own Morpho WETH→USDC lookup.
- **APY vs APR.** All APYs here are compounded. The IRM stores APR per second: APR = ln(1 + APY). Jupiter and Fluid publish APR; they were converted where compared.
