# Base mainnet: skate9 accounts on Base's own Morpho markets

Researched and run on a fork on 2026-12-09, at Base block 67,985,000 (03:4x UTC, a Wednesday). No transaction was sent to Base.

Code: `contracts/script/BaseMainnet.sol` (the launch markets and every address, in one place), `contracts/script/DeployBaseMainnet.s.sol` (the deploy) and `contracts/test/SkateBaseMainnetFork.t.sol` (the deploy on a fork, then trades through it).

## Summary

- **The account system works on Base unchanged, with one costly exception, fixed in the next account version.** The v12 factory, account implementation and moves module deploy against Base's Morpho, Morpho's PreLiquidationFactory and Uniswap's PoolManager. Opens from USDC and from the asset, reductions, closes to the asset and to USDC, a chunk order filled by the keeper, skate9's fees and the oracle limits all behave as on Robinhood Chain, for 6-, 8- and 18-decimal collateral against 6-decimal USDC, and for two B20 stock tokens (all 14 fork tests pass).
- **WETH opens burned gas.** The factory probed every collateral for `oraclePaused()` with all the gas it had. Base's WETH is WETH9, whose fallback deposits, which a static call can't, so the probe burned 63/64 of the gas it was handed. A $10k open needed a 16.05M gas limit on WETH against 0.85M on cbBTC, and spent all of it, just under the 16.78M per-transaction cap of EIP-7825. Every keeper fill and `checkOpen` paid it too. The next account version caps the probe at 100k gas (#29): a WETH open then needs 0.85M, as cbBTC does.
- **6 of the 11 launch markets can be listed today:** cbBTC, WETH, cbXRP, cbETH, NVDAc and GOOGLc. SOL, AAPLc, METAc and SPCXc can't, because off the test chains the factory only lists a market whose price guard names a hookless Uniswap v4 pool of its collateral and USDC, and Base has none for them. deSPXA can't, because its NAV feed only answers callers Centrifuge allows, and the factory isn't one.
- **Uniswap is not where Base's liquidity is.** Through UniversalRouter, only cbBTC (about $320k) and WETH (about $4M) trade sizeable amounts within the SDK's 1.5%. The stocks manage $1k to $5k, cbXRP about $180. Most stock depth is on Aerodrome Slipstream, which UniversalRouter can't reach. The planned aggregator (0x or KyberSwap) is needed for anything beyond small trades.
- **The stock markets are tiny.** On the fork block NVDAc had $786 supplied and $75 borrowable, METAc $391 and $38, GOOGLc $5.5k and $589. The NVDAc test lends its own USDC first.

## Base contracts

Each was checked for code on Base on 2026-12-09.

| Contract | Address | Source |
|---|---|---|
| Morpho Blue | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` | Morpho docs, addresses |
| AdaptiveCurveIrm | `0x46415998764C29aB2a25CbeA6254146D50D22687` | Morpho docs; every launch market uses it |
| PreLiquidationFactory | `0x8cd16b62E170Ee0bA83D80e1F80E6085367e2aef` | `@morpho-org/morpho-ts` addresses (Morpho's docs page doesn't list it; `MORPHO()` returns Morpho Blue). The package marks pre-liquidation support deprecated in its SDK, not on chain |
| MorphoChainlinkOracleV2Factory | `0x2DC205F24BCb6B311E5cdf0745B0741648Aebd3d` | Morpho docs (the Base mirror already uses it) |
| Uniswap v4 PoolManager | `0x498581fF718922c3f8e6A244956aF099B2652b2b` | Uniswap v4 deployments |
| UniversalRouter 2.1.1 | `0xFdf682F51FE81Aa4898F0AE2163d8A55c127fbC7` | Uniswap v4 deployments |
| V4Quoter | `0xE1A6C5803e3c44368b171BD680c7D32dfc92CA47` | Uniswap v4 deployments |
| v3 QuoterV2 | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` | Uniswap v3 Base deployments |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | 6 decimals |

- **Use UniversalRouter 2.1.1, not the router most docs name.** Base has three: 2.0 at `0x6fF5…9b43` (the one Uniswap's v3 page and `deploy-addresses/base.json` list), 2.1.1 and 2.1.2 (`0xd614…9c40`). The SDK encodes 2.1.1's v4 swap, whose `ExactInputSingleParams` carries `minHopPriceX36`; 2.0 decodes the same bytes without it and would misread every v4 swap. 2.1.1 is also what Robinhood Chain runs. 2.1.2 is untested here.
- **v3 routes work through the same router.** `V3_SWAP_EXACT_IN` in 2.1.1 takes the same arguments as before plus a per-hop price array (empty here), and 2.1.1 on Base knows Uniswap's v3 factory.

## Launch markets

The deepest Morpho market on each collateral, from Morpho's API, each checked on chain with `idToMarketParams` against the config (USDC, the collateral, the oracle, AdaptiveCurveIrm, the LLTV) and the collateral's `decimals()`. The deploy refuses a market whose params differ.

| Market | LLTV | Supplied | Borrowable | Oracle reads | Guard pool (hookless v4) | Route | Listed |
|---|---|---|---|---|---|---|---|
| cbBTC `0x9103…1836` | 86% | $1.09B | $112M | BTC / USD | 0.05%, $523k | v3 0.05% ($4.4M) | yes |
| WETH `0x8793…1bda` | 86% | $81.8M | $14.2M | ETH / USD ÷ USDC / USD | 0.3%, $196k | v3 0.3% ($71M) | yes |
| cbXRP `0xd4a9…4109` | 62.5% | $43.1M | $4.9M | XRP / USD | 0.3%, $10k | the guard pool | yes |
| cbETH `0x0ca1…bf0d` | 77% | $16.0M | $1.7M | CBETH / USD | 0.01%, about $80 | v3 cbETH→WETH 0.01%, WETH→USDC 0.3% | yes |
| SOL `0x7dc0…782b` | 62.5% | $6.0M | $569k | SOL / USD | none | v3 0.3% ($71k) | no |
| NVDAc `0xb4b4…3d13` | 62.5% | $786 | $75 | Coinbase NVDA | 0.99%, $50k | v3 0.3% ($64k) | yes |
| AAPLc `0xae1a…3c28` | 62.5% | $3.5k | $351 | Coinbase AAPL | none | v3 0.3% ($22k) | no |
| METAc `0x44b3…7ca5` | 62.5% | $391 | $38 | Coinbase META | none | v3 0.3% ($6k) | no |
| SPCXc `0xce98…ecf6` | 62.5% | $15.0k | $1.6k | Coinbase SPCX | none | v3 1% ($14k) | no |
| GOOGLc `0xa391…84cc` | 77% | $5.5k | $589 | Coinbase GOOGL | 0.25%, $24k | v3 1% ($46k) | yes |
| deSPXA `0x4440…6604` | 77% | $26.0k | $2.8k | deSPXA NAV (tolled) | none | v3 0.05% ($1.6M) | no |

Supply and borrowable USDC are Morpho's API on 2026-12-09; pool sizes are DexScreener's. Full ids are in `BaseMainnet.sol`.

Other markets on the same collateral, not used: cbBTC has three more under $20 each (one at 38.5% LLTV). WETH has a dozen under $1k. cbXRP has a 77% market ($1.08M, same oracle) and an 86% one ($375k, an oracle that also divides by USDC / USD). cbETH has two 86% markets ($446k and $355k, each priced through ETH / USD). GOOGLc has a 62.5% market with $1, NVDAc and METAc have 77% and 86% ones with under $100.

## The price guard on Base

Off the test chains `setGuard` refuses a market priced by feeds unless it names an initialized, hookless Uniswap v4 pool of exactly its collateral and its loan token, and `listAccountMarket` refuses one without a pool. On Base that rule decides which markets can launch.

- **Most v4 stock liquidity is hooked.** The deeper NVDAc, AAPLc, METAc, SPCXc and GOOGLc v4 pools ($27k to $84k) were all created on 2026-11-02 with the same dynamic-fee hook (`0x81f9…00c4`); SPCXc's other pool has another hook. The factory refuses hooked pools, as it should: a hook can steer the price the guard reads.
- **Native ETH.** Most v4 ETH/USDC liquidity is in pools of native ETH, which can't name a WETH market. A $196k WETH/USDC pool exists.
- **Thin and stale guard pools.** cbETH's only hookless USDC pool holds about $80: anyone can push it under the oracle for almost nothing and stop every cbETH open. NVDAc's sits at a 0.99% fee, trades a few dollars a day and was 0.98% over the oracle on the fork block. Neither can make a trade fill worse (the account checks every fill against the oracle), but either can stop opens, and a stale one stops being a check on the oracle.
- **The guard reads a different pool from the route.** On Robinhood Chain the guard's pool and the route's are the same v4 pool. On Base the routes go through v3 pools (and later an aggregator), while the guard reads a v4 pool. The guard still does its job (a pool well under the oracle says the oracle is behind the market) only while its pool is arbitraged; cbBTC's and WETH's are, the others less so.

All six guard pools were within 1% of their oracles on the fork block (cbBTC +0.01%, WETH −0.09%, cbXRP −0.12%, cbETH −0.73%, NVDAc +0.98%, GOOGLc +0.18%), so every listed market passes `checkOpen`.

## Route depth

The largest buy and sale each market's route fills within the SDK's 1.5% of the oracle value, from `test_routeDepth` (Uniswap's QuoterV2 and V4Quoter at the fork block). "Over" means the route paid more than the oracle value.

| Market | Route | Buy within 1.5% | Sale within 1.5% | $1k buy | $1k sale |
|---|---|---|---|---|---|
| cbBTC | v3 0.05% | $300k | $389k | 0.16% under | 0.05% over |
| WETH | v3 0.3% | $6.18M | $3.65M | 0.16% under | 0.43% under |
| cbXRP | v4 0.3% (the guard pool) | $203 | $165 | 6.2% under | 8.6% under |
| cbETH | v3 cbETH→WETH 0.01%, WETH→USDC 0.3% | $13.9k | $15.3k | 0.30% under | 0.31% under |
| SOL | v3 0.3% | $2.9k | $4.3k | 0.89% under | 0.34% under |
| NVDAc | v3 0.3% | $2.1k | $2.7k | 1.04% under | 0.53% under |
| AAPLc | v3 0.3% | $4.9k | $9.2k | 0.65% under | 0.24% under |
| METAc | v3 0.3% | $1.2k | $1.2k | 1.22% under | 1.23% under |
| SPCXc | v3 1% | none | $867 | 3.07% under | 1.69% under |
| GOOGLc | v3 1% | $2.4k | $2.5k | 1.25% under | 1.17% under |
| deSPXA | v3 0.05% | none | $500k | 1.54% under | 1.45% over |

- **In leverage terms.** An open from USDC swaps the whole position (3x: three times the equity), an open from the asset swaps the borrow (twice the equity at 3x), and a close to USDC sells the whole position. So at 3x from USDC, cbBTC takes about $100k of equity within 1.5%, WETH about $2M, cbETH about $4.6k, and the stocks a few hundred dollars to $1.6k.
- **The other pools are thinner.** Measured the same way a few minutes after the fork block: cbBTC's v4 0.05% pool $11k buy and $3.4k sale, WETH's v4 0.3% pool $7.9k and $3.8k, cbXRP's v3 1% pool no buy at all (it sits 0.6% over the oracle) and a $173 sale, NVDAc's v4 0.99% pool nothing either way, GOOGLc's v4 0.25% pool $728 and $975.
- **deSPXA's pool sits 1.5% over the NAV,** so buys fail the SDK's check at any size while sales fill over the oracle value.
- **Aerodrome isn't in these numbers.** DexScreener on 2026-12-09: NVDAc's Slipstream pool $4.2M (about $33M a day), GOOGLc $1.8M, METAc $1.2M, SPCXc $1.0M, AAPLc $330k. An aggregator route would reach them.

## Decimals

USDC has 6 decimals; the collateral has 6 (cbXRP), 8 (cbBTC and the B20 stocks), 9 (SOL) or 18 (WETH, cbETH, deSPXA).

- **The contracts assume none.** The factory and account price everything through the Morpho oracle's 1e36-scaled price, which already folds in both tokens' decimals (`swapBounds`, `health`, `checkOrderFits`, `poolPrice`). `MIN_CHUNK_USDG` is 100e6, 100 USDC. The fork test trades 6-, 8- and 18-decimal collateral and checks fees, LTVs and leftovers exactly.
- **The SDK reads them from the deployment file** (`loanDecimals`, default 6, and each market's `collateralDecimals`); its WAD constants are for LLTVs and rates, which are WAD on every chain.
- **The deploy checks them.** `baseMarketDeployment` refuses a market whose collateral's `decimals()` differs from the config.

## Feeds against the price guard

The factory checks each feed's age on every open and chunk fill: 26 hours for crypto and USDC / USD (`DAILY_PRICE_AGE`), and for stocks 100 hours (`STOCK_PRICE_AGE`), capped at 26 hours while the US session is open (`SESSION_PRICE_AGE`). The last 40 rounds of each feed on 2026-12-09:

| Feed | Address | Decimals | Updates | Against the guard |
|---|---|---|---|---|
| BTC / USD (cbBTC) | `0x64c9…848F` | 8 | every 2 to 8 minutes | fine |
| ETH / USD (WETH) | `0x7104…Bb70` | 8 | every 3 to 18 minutes | fine |
| USDC / USD (WETH's quote) | `0x7e86…c6B` | 8 | once a day, gaps up to 24.02 h | fine, 2 hours to spare |
| XRP / USD (cbXRP) | `0x9f0C…6D34` | 8 | median 29 min, gaps up to 5.8 h | fine |
| CBETH / USD | `0xd781…817d` | 8 | every 4 to 20 minutes | fine |
| SOL / USD | `0x9750…462D` | 8 | median 22 min, gaps up to 2.3 h | fine |
| Coinbase NVDA, META, SPCX | `0x0468…8513` and others | 8 | 24/5, median 20 to 25 min, gaps up to 6.6 h in session | fine |
| Coinbase AAPL, GOOGL | `0x787f…F988`, `0x5bF4…34F2` | 8 | 24/5, median 45 min to 2 h, weekend gaps of 50 to 54 h | fine (the weekend allowance covers them) |
| deSPXA NAV | `0x9716…752b` | 18 | reports the current block's time as `updatedAt` | the age check can't see staleness, and it reverts `NotTolled` for the factory |

- **Stocks on Monday morning.** The Coinbase feeds stop from Friday about 20:00 UTC to Monday about 00:00 UTC. The factory's closed stretch ends Monday 02:00 UTC, after which a stock feed must be under 26 hours old. One whose first Monday round comes after 02:00 (they can go 4 to 6 hours between rounds) stops opens until it does. Exits are never affected.
- **Crypto now trades all week.** `isStock` (SkateSystem.sol) treated anything but cbBTC and WETH as a stock, which would have put cbXRP, cbETH and SOL on the stock session: chunk fills stopped at weekends and on US holidays. It now names them as crypto.

## B20 stock tokens

Coinbase's tokenized stocks are B20 tokens, Base precompiles at `0xb200…` addresses with one byte of code (`0xef`). On a fork they need Foundry's `--network base --hardfork base:beryl` (the network alone leaves the hardfork at `evm_version`, and the precompiles off); without them every call to them reverts. The deploy script reads their `symbol()` and `decimals()`, so its dry run needs the flags too.

- **Transfer policies.** GOOGLc points all four scopes (sender, receiver, executor, mint receiver) at policy 5, Coinbase's shared blocklist (the fork test reads them; NVDAc's and METAc's receiver scope is policy 5 too), so anyone not on it can hold and move them. A skate9 account does: in the fork test, GOOGLc and NVDAc come out of a v3 pool into the account, go into Morpho and back out, to the owner and, as skate9's withdrawal fee, to the fee recipient. Coinbase can blocklist an account, Morpho or a pool, which stops transfers to or from it: a blocklisted account's exits then fail until it is taken off.
- **Multipliers.** NVDAc's `multiplier()` is 1.00054, METAc's 1.00031, GOOGLc's 1.00038 (corporate actions). Whether the Coinbase feeds include it moves a price by at most 0.05%, inside what this test could see against the pools.
- **`oraclePaused()`.** B20 tokens revert it (with the message "oraclePaused"), so the factory's issuer-pause probe reads them as not paused, and their guards set `pauseProbe` false. A paused B20 token fails the transfer itself, so an open or exit reverts outright rather than at the guard.
- **No faucet on a fork.** `deal` can't set a precompile's balance; the test buys GOOGLc and NVDAc through their routes instead.

## Gas

Gas used per action in the fork test at block 67,985,000, with the probe's gas cap (#29). Each call was sent with a 30M gas limit.

| Market | Size | Open from USDC (creates the account) | Reduce | Close to the asset | Open from the asset | Close to USDC |
|---|---|---|---|---|---|---|
| cbBTC | $10k, 3x | 870k | 439k | 544k | 584k | 469k |
| WETH | $10k, 3x | 862k | 385k | 487k | 599k | 369k |
| cbXRP | $40, 2x | 787k | 415k | 523k | 531k | 397k |
| cbETH | $2k, 3x | 853k | 477k | 576k | 593k | 459k |
| GOOGLc | $100, 3x | 825k | 423k | 494k | 534k | 375k |
| NVDAc | $500, 2x | 825k | 423k | 494k | 533k | 405k |

- **WETH opens before the cap:** 28.69M from USDC and 29.04M from the asset, sent with 30M. The probe burned most of whatever limit they were sent with, and the smallest that went through was 16.05M. With the cap it is 0.85M, against 0.85M on cbBTC (`test_WETH_pauseProbeCapped`). Reduces and closes don't run the probe.
- **A keeper chunk fill** on cbBTC: 578k and 597k.
- **`checkOpen`:** 82k on cbBTC, 179k on WETH (the probe fails at its 100k cap). Before the cap, WETH's used all of the 1M it was handed.
- **The deploy:** 22.62M gas in all for the factory, the account implementation, the moves module, six guards and six trim contracts. The test runs it as one call. A real deploy sends it as several transactions.

## The deploy

`DeployBaseMainnet` takes every role from the environment, with no defaults: `FINAL_OWNER` (a TimelockController with at least a 7-day delay, the same check DeployAccounts makes, now shared in SkateSystem), `GUARDIAN`, `KEEPER` (a key-held address with no code) and `FEE_RECIPIENT`. It refuses `--broadcast` unless `BASE_MAINNET_CONFIRM=1`.

1. The broadcaster deploys the factory (the account implementation with it) and the moves module, on Base's Morpho, Morpho's PreLiquidationFactory and Uniswap's PoolManager, with the 7-day successor and fee delays mainnet requires.
2. It sets the keeper and the NYSE closure calendar, and for each listable market the price guard, the 10 bps fee and a gentle-trim contract from Morpho's PreLiquidationFactory. Markets are set up unlisted (`LIST_NOW=true` lists them at once, fee-free for 7 days).
3. It allows UniversalRouter 2.1.1, names the guardian, and starts the ownership handover to the timelock.
4. The timelock accepts and lists the markets in one batch, scheduled at deploy time and run 7 days later, when the fees are in force. The fork test runs exactly that batch through a real TimelockController.

Not done by the script:
- **No deployment file.** `writeDeployment` writes each market's `poolIndex` for the testnet market maker, which `loadMarketAt` then reads before the `poolTickSpacing` fields a market maker-free chain uses. A `deployments/8453.json` for the SDK needs that branch fixed first. No SDK entry for Base mainnet was added.
- **The aggregator.** Only UniversalRouter is allowed. 0x's AllowanceHolder or KyberSwap's router is a `setRouter` and `setSpender` through the timelock.

Two things to know before running it:
- **A front-run trim contract stops the deploy.** PreLiquidation contracts are CREATE2-deployed per market and parameter set, and anyone can call `createPreLiquidation`. Someone who creates skate9's exact trim contract for a market first makes `listAccountMarket`'s create revert. Reusing an existing contract at that address (it would be identical) would fix it.
- **The dry run needs a real timelock.** `FINAL_OWNER` must already have code and answer `getMinDelay()`, so deploy the TimelockController first, or point a dry run at an existing one.

## Needs a change

These are in `contracts/src`. The first is done (#29); the others are open.

1. **Cap the gas of the `oraclePaused()` probe** (`SkateAccountFactory._checkGuard`). Done in #29, for the next account version. The probe forwarded all the gas it had; on Base's WETH (WETH9, fallback `deposit()`) the static call halts and burns 63/64 of it. Now it gets at most `PAUSE_PROBE_GAS`, 100k: ten times what a Robinhood stock token's answer costs. The probe's answers are as they were: a token that answers still answers, and one that fails still counts as paused only when `pauseProbe` is set. `test_WETH_pauseProbeCapped` shows a WETH open needing what cbBTC's does. The deploy script's own probe has the same cap.
2. **Let the price guard read the pool where the market is.** Off the test chains `setGuard` only takes a hookless Uniswap v4 pool of exactly the market's two tokens. On Base that keeps SOL, AAPLc, METAc and SPCXc off (no such pool), leaves cbETH guarded by an $80 pool anyone can push to stop opens, and has every other market guarded by a different pool from the one it trades through. Reading a Uniswap v3 or Aerodrome Slipstream pool's `slot0()` (the same first word, `sqrtPriceX96`) as well would let each market name its deepest pool: NVDAc's Slipstream pool holds $4.2M against $50k in its hookless v4 one. `test_marketsTheFactoryRefuses` shows SOL refused.
3. **deSPXA needs Centrifuge's allowlist, not code.** Its NAV feed reverts `NotTolled(caller)` for anyone Centrifuge hasn't allowed, so every guard read from the factory reverts. The factory's address would have to be tolled (it is known before the deploy: the broadcaster's address and nonce). Its feed also reports the current block's time as `updatedAt`, so the age check can't tell a stale NAV, and its only Uniswap pool sits 1.5% over the NAV.

Smaller points, not code changes:
- **Monday mornings on stock markets** (see Feeds): opens wait for the first Monday round if it comes after 02:00 UTC.
- **The SDK and the app** have no Base mainnet entry; the web app doesn't show it. A deployment file needs the `writeDeployment` fix above first.

## Decided (9 Dec 2026)

- **The probe's gas cap (1)** ships with the next account version: the factory's probe gets at most 100k gas (#29, done).
- **Base launches with its crypto markets only:** cbBTC, WETH, cbXRP and cbETH. NVDAc and GOOGLc are set up unlisted. They list once the price guard can read the pool where they trade (2), the Friday feed stop is handled, and their Morpho markets have USDC to lend. Change 2 is decided before then, not now.
- **The route is UniversalRouter 2.1.1** until an aggregator is allowed.
- **The launch runs through the timelock:** the deploy sets the markets up unlisted, and one timelock batch accepts ownership and lists the launch markets 7 days later ([runbooks/deploy.md](runbooks/deploy.md), steps 6 and 7).

## Run it

```bash
cd contracts
BASE_RPC_URL=https://base-rpc.publicnode.com forge test --network base --hardfork base:beryl --match-contract SkateBaseMainnetFork -vv
# dry run of the deploy (no transaction is sent without --broadcast, and --broadcast needs BASE_MAINNET_CONFIRM=1):
FINAL_OWNER=<timelock> GUARDIAN=<address> KEEPER=<address> FEE_RECIPIENT=<address> \
  forge script script/DeployBaseMainnet.s.sol --rpc-url https://base-rpc.publicnode.com --network base --hardfork base:beryl
```

The test pins block 67,985,000 (`BASE_FORK_BLOCK` overrides it), so Foundry's RPC cache makes reruns cheap. It warps 7 days to put the fees in force and redates the feeds' last rounds to the new time with their answers unchanged, since a fork's feeds don't move.

## Sources

- Morpho: API `https://api.morpho.org/graphql` (`markets`, chain 8453), docs `docs.morpho.org/developers/contracts/addresses.md`, `@morpho-org/morpho-ts` `lib/cjs/addresses.js` (PreLiquidationFactory).
- Uniswap: `developers.uniswap.org` v4 deployments and v3 Base deployments; `lib/universal-router/deploy-addresses/base.json`.
- Pools: DexScreener `token-pairs/v1/base/<token>`, GeckoTerminal for pool creation times, PoolManager `Initialize` logs for hooked pools' keys, StateView and the v3 pools' `slot0` for prices.
- Feeds and markets: `eth_call` on Base through `base-rpc.publicnode.com`.
