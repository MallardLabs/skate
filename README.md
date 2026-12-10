# Skate

Leveraged longs on Robinhood Chain by looping Morpho Blue lending markets, in **one transaction**, usually for much less than perp funding.

Skate is a "Multiply" app in the mould of Euler / Kamino / Jupiter / Gearbox Multiply, built to sit on top of the USDG lending markets Mezo plans to launch on Robinhood Chain (cbBTC, NVDA, MSTR, …). It compares what your leverage costs on Skate against live funding on Hyperliquid, Lighter, Arcus, Binance and Bitget. Its Earn tab loops yield-bearing dollars against USDG, one strategy per token: Spark's spUSDG, Maple's syrupUSDG and Midas's mGLO, each like its Morpho market on Robinhood mainnet, and Ethena's sUSDe, which is testnet only.

> **v1 prototype, testnet only.** Mezo on Robinhood isn't live yet, so Skate runs against its own deployment of the audited Morpho stack on Robinhood Chain Testnet, with mock tokens, keeper-fed mock Chainlink feeds that mirror the real mainnet feeds, and Uniswap v4 pools on the official PoolManager / UniversalRouter (the same contracts and addresses as mainnet).

## How leverage works

```
Bundler3.multicall([
  pull equity into GeneralAdapter1
  morphoSupplyCollateral(equity + extra, onBehalf: you, callback: [
      morphoBorrow(USDG → UniversalRouter)      // Morpho already credited the full collateral
      UniversalRouter.execute(V4_SWAP: settle what was sent → swap in the v4 pool → take to adapter;
                              SWEEP any input left back to you, deadline)
  ])                                            // Morpho pulls the collateral after the callback
  morphoSupplyCollateral(surplus)               // skipRevert: re-supply any swap surplus
  sweep leftovers to you
])
```

No loop rounds and no flash loan: Morpho credits collateral before running the callback, so one supply + one borrow + one swap reaches the target leverage. Closing is the mirror image through the `onMorphoRepay` callback. First-time users sign a `setAuthorizationWithSig` message that rides in the same bundle.

**MEV and sandwich protection.** The swap is the only part of a bundle a searcher can trade against. Its limits are anchored to the Morpho (Chainlink) oracle, not to the pool's quote:

- **At planning** (`@skate/sdk`): refuses if the quote is more than 1.5% worse than the oracle value (`PriceDeviationError`), and refuses to add leverage on a stale price (`StalePriceError`; reducing and closing still work).
- **In the router call:** `amountOutMinimum` is the quote less slippage (on opens, the oracle-sized target), raised to the oracle limit on what is sold; `minHopPriceX36` is the same limit per unit; the deadline is 10 minutes. Anything worse, or later, reverts the whole bundle. The SDK refuses pools with hooks, and from account v9 the factory won't guard a hooked or uninitialized pool.
- **The bound:** a sandwich after you sign can take at most your slippage (0.3% by default) below the quote. Nothing, including a pool pushed before you quote, can fill more than deviation + slippage (1.8%) below the oracle value of the swap.
- **Leverage:** the swap is about (L−1)× equity when opening from the asset or closing to it, and L× when opening from USDG or closing to USDG, so in equity terms the worst case is 1.8% times that. `maxEquityLossBps` (e.g. 200 = 2% of equity) tightens the on-chain limit to cap it.

`contracts/test/SkateMev.t.sol` sandwiches real bundles for 6/8/18-decimal collateral on both sides of the pool: an attacker can push a fill exactly to its minimum, and 1% more reverts.

Robinhood Chain sequences first-come, first-served with no public mempool, so a front-run needs the sequencer or your RPC provider; the limits hold either way. They are measured against the oracle at planning time, so they are only as good as that price.

**Cost model.** A loop pays interest only on the borrowed `(L−1)×equity`; a perp pays funding on the full `L×equity`. The loop is cheaper whenever `funding > borrow × (L−1)/L` — e.g. 6.5% borrow at 3x beats anything above 4.3% funding.

## What's audited vs new

| Component | Source | Status |
|---|---|---|
| Morpho Blue | `morpho-org/morpho-blue` v1.0.0 | audited, unmodified |
| AdaptiveCurveIrm | `morpho-org/morpho-blue-irm` v1.0.0 | audited, unmodified |
| MorphoChainlinkOracleV2 (+Factory) | `morpho-org/morpho-blue-oracles` v2.0.0 | audited, unmodified |
| Bundler3 + GeneralAdapter1 | `morpho-org/bundler3` (src unchanged since Spearbit/OZ audits) | audited, unmodified |
| PreLiquidation (+Factory), the gentle-trim contracts | `morpho-org/pre-liquidation` (src only reformatted since Spearbit and ABDK audits) | audited, unmodified |
| Uniswap v4 PoolManager, V4Quoter, UniversalRouter 2.1.1 | official Robinhood Chain deployments (built from `Uniswap/universal-router` 2.1.1 source on local chains) | audited, unmodified |
| `SkateMockToken`, `SkateMockFeed`, `SkateMarketMaker` | `contracts/src/mocks` | **testnet-only mocks** (the market maker seeds the pools and arbitrages them back to the oracle, standing in for mainnet LPs and arbitrageurs) |

skate9's own on-chain code is the account system: `SkateAccountFactory` and `SkateAccount` (`contracts/src`), one small contract per wallet that holds its Morpho positions, takes skate9's fee on each trade (0.1% on longs, 0.01% on Earn), runs chunk orders and lets gentle trims in, plus `SkateVaultRouter` for vault markets. It is unaudited, and not yet verified on the explorer. Everything else above is an audited dependency, used unmodified. Positions opened before accounts use Bundler3 bundles built client-side by `@skate/sdk`.

Every exit works without the app: [docs/exit-without-skate9.md](docs/exit-without-skate9.md) has the direct calls.

## Repo layout

```
contracts/        Foundry: deploy script, mocks, end-to-end tests against the real Morpho stack
packages/sdk/     @skate/sdk: deployments, Morpho math, leverage planning, Bundler3 encoding, perp cost comparison
apps/worker/      Cloudflare Worker: GET /v1/funding (5 venues), GET /v1/yields, cron keepers (mainnet Chainlink → testnet feeds; testnet borrow rates → mainnet-like targets; the Base mirror), Telegram liquidation alerts
apps/web/         Vite + React + TanStack Router/Query + wagmi
docs/             perp-funding-apis.md, robinhood-chain.md, rates.md (mainnet rates the testnet aims for), base-mirror.md (Base Sepolia's copy of Base mainnet's stock markets), base-mainnet.md (skate9 accounts on Base mainnet's own Morpho markets, tried on a fork), exit-without-skate9.md, fees.md, trust-assumptions.md, audit-scope.md (what auditors quote on), runbooks/deploy.md and runbooks/incident.md (mainnet deploy and incident response), legal/
```

## Run it locally

```bash
pnpm install
(cd contracts && ./install-deps.sh && forge test)

# Local chain with Skate deployed
anvil --block-time 1 &
(cd contracts && forge script script/DeploySkate.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80)
pnpm --filter @skate/sdk sync-deployments --local   # adds the anvil chain to the SDK's module
(cd packages/sdk && pnpm exec vitest run test/anvil.integration.test.ts test/v12.test.ts)   # anvil end-to-end

pnpm --filter @skate/worker dev        # funding API on :8787
VITE_ENABLE_ANVIL=1 pnpm dev           # web on :5173

pnpm --filter @skate/sdk sync-deployments           # before committing: the module without the anvil chain
pnpm --filter @skate/sdk test                       # unit tests, and the check that the module is as committed
```

Without `--local` the SDK leaves the anvil chain out, so its anvil tests skip and the app can't trade on it.

CI (`.github/workflows/ci.yml`) runs on every pull request and push to main: the contracts build with a size check, `forge test` (fork tests skipped), the SDK's end-to-end tests against `DeploySkate` on anvil, typecheck and vitest in every package, and the web build.

## Deployments

| | URL / address |
|---|---|
| Web app | https://skate.mallard.workers.dev (Cloudflare Workers static assets, Mallard Labs) |
| Funding API + keeper | https://skate-worker.mallard.workers.dev (`/v1/funding`, `/v1/keeper/status`, cron every minute) |
| Contracts | Robinhood Chain Testnet (46630), addresses in `contracts/deployments/46630.json`. Not yet verified on the explorer: verify with the build profile in [contracts/README.md](contracts/README.md) |
| Base mirror | Base Sepolia (84532), addresses in `contracts/deployments/84532.json`: Base mainnet's Coinbase stock and deSPXA markets, kept in step every minute ([docs/base-mirror.md](docs/base-mirror.md)) |

Redeploy: `pnpm --filter @skate/worker exec wrangler deploy` and `pnpm --filter @skate/web run deploy`.

## Keys and roles

| Key | Holds | Stored |
|---|---|---|
| Deployer `0x48b8dEC6329b6514a56BF98aC2188602D4709cF7` | Owner of Morpho, the mock tokens, feeds and spUSDG vault, the market maker and every account factory (v1 to v8); fee recipient on every factory | `DEPLOYER_PK` in the gitignored `contracts/.env`, in plain text (see [Deployer key](#deployer-key)) |
| Keeper `0xed2F6344889DcFeCd9E56cA536035C300c8F00eb` | Feed updates, spUSDG's rate, chunk fills, trims and the rate keeper's own Morpho position (below) | Cloudflare secret `KEEPER_PK` on `skate-worker`; local copy in gitignored `apps/worker/.dev.vars` |

Roles on the account factories, read on testnet 2026-10-21:

| Role | Who | Can | Can't |
|---|---|---|---|
| Owner | Deployer, on v1 to v8 | List and delist markets, set fees (v8: at most 1%, a rise waits `FEE_DELAY`; v7 and v7.1: at most 1%, at once; v1 to v6: interest share up to 25%, at once), price guards, routers, trim contracts, the keeper, the guardian, the fee recipient and the successor | Upgrade accounts, stop an owner repaying or withdrawing |
| Guardian | Nobody yet (v8; older factories have no guardian) | Stop new risk at once: delist a market, `setKeeper(address(0))`, cancel a successor or predecessor | Add or raise anything, touch routers or trim contracts |
| Keeper | Keeper key, on v3 to v8 (v1 and v2 have none) | Fill live chunk orders within each order's limits, expire orders | Anything else on the factory |
| Fee recipient | Deployer, on v1 to v8 | Receive skate9's fee | Anything else |

On v8 and older, the owner can also drop a market's price guard and make itself keeper, so live chunk orders fill at their own price limit even on a stale price. From v9, each fill must also pass the guard its order was placed under.

**If `KEEPER_PK` leaks**, the holder can do everything the keeper does:

- **Set any testnet price.** It's an updater on all five mock feeds, so it can liquidate or over-lever any testnet position. Stop it with `setUpdater(keeper,false)` on each feed (deployer).
- **Set spUSDG's rate**, from 0 to about 6% a year (`maxVsr`). The testnet vault mints the USDG that rate pays. Stop it with `setSetter(keeper,false)` on the vault (deployer).
- **Fill chunk orders** on the v3 to v8 factories, each fill within its order's limits: the price limit per chunk, the deadline and the LTV ceiling (v3 and v4 orders have none), and from v9 the order's own price guard and the trim line. It can also expire orders. Stop it with `setKeeper(address(0))` on each factory (owner, or a guardian once one is set).
- **Run trims**, paying from its USDG float (about 63M mock USDG) and keeping the collateral. Anyone can run a trim, so this adds no power.
- **Take its own Morpho position**: the rate keeper's mock collateral and USDG float on every market.

It isn't an owner or guardian anywhere and can't mint USDG. On mainnet only chunk fills and trims would be left. From v9 the factory only takes fills from a keeper with no code (an EOA).

The deployer is no longer a feed updater; it can re-grant or rotate the keeper with `setUpdater(address,bool)` on each feed.
Top up the keeper with testnet ETH when it runs low. It spent about 0.0011 to 0.0017 ETH a day in October 2026 on feeds, rates, trims and chunk fills; a chunk fill costs about 460k gas and a trim about 190k.

### Deployer key

Today the deployer key sits in plain text as `DEPLOYER_PK` in the gitignored `contracts/.env`. The lab commands below load it from there, and scripts take it with `--private-key $DEPLOYER_PK`. The deploy commands in this README use the safer flow, a Foundry keystore, which encrypts the key with a password:

```bash
cast wallet import skate-deployer --interactive   # paste the key once; saved encrypted in ~/.foundry/keystores
# then delete DEPLOYER_PK from contracts/.env, and pass --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
```

A mainnet deploy should use a fresh key that offers ownership to the timelock in the same run (`transferOwnership`); the timelock takes it with `acceptOwnership` once its delay has passed ([docs/runbooks/deploy.md](docs/runbooks/deploy.md), step 7).

## Deploy to Robinhood Chain Testnet

```bash
cd contracts
forge script script/DeploySkate.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7 [KEEPER=0x...]
forge script script/SeedUtilization.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
pnpm --filter @skate/sdk sync-deployments
```

`DeploySkate` deploys cbBTC, NVDA, MSTR, syrupUSDG and spUSDG (a vault, with the vault router). Testnet already has a `deployments/46630.json`, so a redeploy over it needs `REPLACE=true`. Scripts write deployment files only with `--broadcast` (or `--resume`): a dry run leaves them as they are. Then point the worker's `FEED_*` vars at the new mock feeds and `MARKET_MAKER` at the market maker, and redeploy it. `SeedUtilization` borrows each market to 90% utilization so AdaptiveCurveIrm has a borrower; to steer rates toward mainnet's, run `SetupRateKeeper` instead (see [Testnet rates](#testnet-rates)).

### Migrating the existing deployment from the oracle swapper to Uniswap

`MigrateToUniswap` keeps Morpho, the markets, the tokens and every open position. It deploys `SkateMarketMaker`, creates and seeds a USDG pool per market (and for LAB) on the official v4 PoolManager, revokes the old swapper's mint rights, and rewrites `deployments/46630.json` (and the lab file):

```bash
cd contracts
forge script script/MigrateToUniswap.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
pnpm --filter @skate/sdk sync-deployments
```

Then set the worker's `MARKET_MAKER` var to the new `marketMaker` address and redeploy the worker and the web app. Until the migration runs, `sync-deployments` skips the testnet config, because the app can't swap without pools. `RH_TESTNET_RPC_URL=… forge test --match-contract SkateForkTest` runs the bundles against the live testnet router on a fork.

### Adding markets

`AddMarkets` adds the markets in `addedCollaterals` (`script/SkateSystem.sol`; today syrupUSDG, mGLO, sUSDe and spUSDG) to the migrated deployment, skipping any that exist, and lists them on the account factory. A vault market also gets the vault router, allowed on the factory. With `RETIRE=true` it delists retired markets (`isRetired`: none today) there. In the same broadcast it borrows each new market to 92% utilization (`SEED_UTILIZATION_BPS`), because an idle market's rate at target decays ~12.8%/day. It makes `KEEPER` an updater on the new feeds and the rate setter on new vaults. The deployment file still lists the deployer as keeper, so pass the worker's key address:

```bash
cd contracts
KEEPER=0xed2F6344889DcFeCd9E56cA536035C300c8F00eb forge script script/AddMarkets.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast --slow   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
pnpm --filter @skate/sdk sync-deployments
```

Paste a `FEED_<SYMBOL>=0x…` line it logs into the worker's vars (a vault needs none), then run `SetupRateKeeper` (below).

A first testnet spUSDG with a mock feed and a pool (market `0x82d8…17bd`, 2026-10-19) was abandoned for the vault market below: it is delisted on v7 and no longer in `deployments/46630.json`.

**syrupUSDG** copies the mainnet market (docs/rates.md): 6 decimals, 91.5% LLTV (11.8x max), and the same oracle shape. Its feed is a mock "syrupUSDG / USDG Exchange Rate" (18 decimals) with USDG = 1 and no quote feed, so it is priced at NAV, never at a DEX discount. The keeper copies each round of Chainlink's mainnet feed (`0x3bEd…dBa3`, published daily) onto it with mainnet's own time, so the testnet feed is as old as mainnet's, up to a day. If mainnet can't be read, it grows the feed at `SYRUP_APY` (5%) once a day instead. Its Uniswap v4 pool copies mainnet's: 0.08% fee, tick spacing 5, about 0.06% price impact per $100k. `GET /v1/yields` returns its native APY: the mainnet feed's 30-day growth, or `SYRUP_APY` as a fallback. It was retired from Earn from October to 2026-12-04, when Earn began offering several strategies and `ListAccountMarkets` listed it again. A market is retired by naming it in `isRetired` and running `AddMarkets` with `RETIRE=true`, which delists it on the account factory: open loops can then be reduced and closed where they are, but not opened, added to or moved into a newer account, so delist one after its loops have moved to the account version that stays.

**mGLO** (Midas Fasanara Global Open, added 2026-12-04) copies the mainnet market `0x93ed…8cdb`: 18 decimals, 91.5% LLTV, priced in USDG by a mock of mainnet's 8-decimal "mGLO/USD PriceLowered" feed (`0x713b…C2f0`). That feed publishes the fund's NAV about once a month, and the account factory's guard takes a price at most 5 days old (`MAX_PRICE_AGE`), so the testnet feed does not copy mainnet's rounds: it started from mainnet's answer and the keeper publishes a round a day, the last one grown at the rate of mainnet's last two rounds. On mainnet a loop would need either a guard that allows a month, or a fresher price. Mainnet has no mGLO pool of any depth; the testnet's copies syrupUSDG's. `GET /v1/yields` returns that growth rate, or `MGLO_APY`.

**sUSDe** (Ethena's staked USDe, added 2026-12-04) is testnet only. Robinhood Chain's Ethena market is plain USDe (`0xc845…ddd6`), which earns nothing to loop, so this market copies nothing there: 18 decimals, 91.5% LLTV and syrupUSDG's pool, priced by a mock "sUSDe / USDG Exchange Rate" feed (18 decimals) that started from Ethereum's `sUSDe.convertToAssets` and that the keeper grows a round a day at Ethena's published 30-day staking yield (`ethena.fi/api/yields/protocol-and-staking-yield`), or `SUSDE_APY` when that can't be read. `GET /v1/yields` returns the same figure.

**spUSDG** (Spark Savings USDG, Earn's market since 2026-10-19) mirrors mainnet, where it is an ERC-4626 vault on USDG (`0xde77…4087`) with no pool liquidity: loops deposit into it and redeem from it. On testnet it is `SkateMockSparkVault`, a SparkVault V2 stand-in (`chi`, `vsr`, `drip`, Spark's rounding) at Spark's rate, 3.80% a year, which mints the testnet USDG its yield pays out. Its Morpho market copies mainnet's: 6 decimals, 91.5% LLTV, priced by an oracle that reads the vault (`BASE_VAULT`, a 1e8-share sample, no feeds), so the price guard has no feed ages and no pool. skate9 accounts buy and sell it through `SkateVaultRouter` (contracts/src), which deposits or redeems exactly the amount it is paid and sends back anything more it holds; the SDK quotes it with the vault's previews. From v11 an account approves the router for exactly what it buys or sells and the router pulls exactly that, so shares someone parked there go back to the caller instead of joining a close (the SDK does this when the deployment file says `vaultRouterPull`). Older accounts prefund it, and their whole close redeems every share the router holds, so the app clears any parked there first. The mock can act like Spark's vault when it runs short of idle USDG (`setStrictLiquidity`, `take`): sales revert "SparkVault/insufficient-liquidity", and the SDK refuses to plan them (`VaultLiquidityError`), so the app points to closing with USDG from the wallet. The worker copies Spark's mainnet `vsr` onto the testnet vault when it changes, and `GET /v1/yields` returns that rate (or `SPUSDG_APY`).

### Holiday closures

Keeper chunk fills on stock markets stop on weekends, and on the holidays and early closes the account factory lists (`setClosures`). `SetClosures` builds that list from NYSE's calendar (`nyseClosures` in `script/SetClosures.s.sol`) and sends every closure that hasn't ended; run by anyone but the factory's owner, it prints the call for the owner instead. `setClosures` replaces the whole list and holds 16. From v11 it also refuses a closure that starts at 0, lasts over 4 days (chain entries for a longer stop) or ends more than 730 days ahead, and new chunk orders on stock markets are refused once the calendar has run out. From v10 keeper fills on stock markets stop once the last closure ends (`calendarEnd`), and the worker warns the operator daily from 30 days before, so add the next year's dates and run it again in time, on both testnets. A new factory starts with the calendar (`DeployAccounts`):

```bash
cd contracts
forge script script/SetClosures.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
forge script script/SetClosures.s.sol --rpc-url https://sepolia.base.org --broadcast --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
```

## Testnet rates

Testnet borrow rates follow mainnet. The worker's rate keeper runs right after the price keeper on the every-minute cron, with the same key, in its own step. It borrows or repays USDG from its own position so each market's borrow APY sits at its `RATE_TARGETS` entry. The targets come from docs/rates.md: mainnet 30-day averages for comparable markets (cbBTC 4.9%, NVDA 6.3%, MSTR 7.5%, syrupUSDG 4.2%, spUSDG 3.1%), plus mGLO 5.5% (its mainnet market on 2026-12-04) and sUSDe 4.3% (mainnet's USDe market that day).

- **How it steers.** AdaptiveCurveIrm charges its rate at target at 90% utilization, a quarter of it when idle and 4x when full, and moves the rate at target at 50/year × the error. Each run the keeper moves utilization to where the curve gives the target APY *now*. That is above 90% while the rate at target is below target (so it climbs), 90% once they match, and below 90% while it's above (so it decays). Users see the target rate as soon as a move lands. Utilization then glides back to 90% over weeks as the IRM catches up.
- **Bounds.** At most 10% of a market's supply per run. Never above 95% utilization, so at least 5% stays free; when users push past that, it repays first. Its own LTV stays under half the LLTV. It holds while the APY is within 0.05 points of target. One transaction per market per run at most, and it skips a run while any keeper transaction is unconfirmed. Everything is re-read each run.
- **Convergence**, from the testnet's state (4% rate at target): the APY is on target ~10 minutes after `SetupRateKeeper`, at a peak utilization of 90.1% (syrupUSDG) to 92.7% (MSTR). The rate at target is within 1% of the target after ~18 days (syrupUSDG), 54 (cbBTC), 71 (NVDA) and 78 (MSTR). To get there faster at the cost of a higher APY meanwhile, set `RATE_RAMP_UTILIZATION` (e.g. `0.92`: 1.6x the rate while ramping).
- **Status.** `GET /v1/keeper/status` → `rates` lists each market's borrow APY, target, rate at target, utilization, the keeper's debt, and what it does next.

One-time setup, after `RATE_TARGETS` is deployed with the worker:

```bash
cd contracts
KEEPER=0xed2F6344889DcFeCd9E56cA536035C300c8F00eb forge script script/SetupRateKeeper.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast --slow   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
```

It supplies mock collateral on the keeper's behalf (10x each market's supply), repays the deployer's seed borrows so the keeper's borrow sets utilization, and tops the keeper's USDG up to its debt plus a 1M float. Rates sit low for the ~10 minutes the keeper takes to borrow back, so run it outside demo hours. Run it again after adding a market. It is idempotent.

## Liquidation alerts (Telegram)

Opt-in: the app posts `{ address, threshold }` (1.25, 1.15 or 1.05) to `POST /v1/alerts/telegram/link`, which returns a one-time `t.me/<bot>?start=<token>` link valid for 15 minutes. Pressing Start subscribes that chat. Every 5 minutes, on its own cron trigger, the worker reads each subscriber's testnet positions and messages them when a health factor drops below their threshold. It stays quiet until the position recovers (threshold + 0.02) or 4 hours pass. In the chat, `/status` shows current health and `/stop` unsubscribes.

Setup, once:

```bash
cd apps/worker
pnpm exec wrangler kv namespace create skate-alerts    # paste the id into the commented kv_namespaces line in wrangler.jsonc
pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN       # from @BotFather
pnpm exec wrangler secret put TELEGRAM_WEBHOOK_SECRET  # any random string, e.g. `openssl rand -hex 32`
# set "TELEGRAM_BOT_USERNAME" in wrangler.jsonc, deploy, then point Telegram at the worker:
curl "https://api.telegram.org/bot<token>/setWebhook"   -d url=https://skate-worker.mallard.workers.dev/v1/alerts/telegram/webhook   -d secret_token=<webhook secret> -d 'allowed_updates=["message","my_chat_member"]'
```

`GET /v1/alerts/config` returns `{ telegram: false }` until the binding, both secrets and the username are all set.

## Liquidation lab

An isolated `LAB` market (LLTV 77%, $100 start price) whose feed only the deployer updates, so its price can be crashed without touching the real markets. It lives in `contracts/deployments/46630.lab.json`, which `sync-deployments` ignores, so the app only lists it in local dev with `pnpm dev:lab`.

```bash
cd contracts && forge script script/DeployLiquidationLab.s.sol --rpc-url $RH_TESTNET_RPC_URL --broadcast --private-key $DEPLOYER_PK  # once
set -a; . contracts/.env; set +a; pnpm --filter @skate/sdk liquidation-lab
```

The lab funds a fresh borrower and liquidator, opens 3x through the normal bundle, shows Morpho refusing a healthy liquidation, drops the price 0.5% below the liquidation price, liquidates the full debt, prints the `Liquidate` event, and resets the price.

To watch it in the browser, `pnpm dev:lab` (in `apps/web`) lists LAB in the local dev app only; production builds compile it out. To sign on testnet without a browser wallet, put a throwaway key, funded with a little testnet ETH, in the gitignored `apps/web/.env.lab.local` as `SKATE_DEV_WALLET_PK=0x…`, then pick "Dev key" in Connect. Only `vite serve` reads that key. Faucet LAB, open about 3x on `/multiply/LAB`, then drive the price from another terminal and reload `/positions`:

```bash
set -a; . contracts/.env; set +a
pnpm --filter @skate/sdk lab:price liq <your address> 50   # 0.5% below your liquidation price: the meter reads "Liquidatable"
pnpm --filter @skate/sdk lab:liquidate <your address>      # the deployer repays the debt and seizes collateral
pnpm --filter @skate/sdk lab:price reset                   # back to $100 (or lab:price <usd>)
```

`node apps/web/e2e/lab.mjs --liquidate` runs the same flow end to end against `pnpm dev:lab` and saves screenshots to `apps/web/screenshots/`.

## Path to mainnet

The swap path is already mainnet's: the same UniversalRouter 2.1.1, PoolManager and V4Quoter, at the same addresses. When Mezo's markets go live, the deployment config points at Morpho's official Robinhood addresses and the real USDG v4 pools (see `docs/robinhood-chain.md`), and the testnet market maker goes away, since real arbitrageurs keep mainnet pools at the market price. NVDA's deepest pool is still on v3 (0.05%, ~$2.1M USDG); routing there would add a V3_SWAP_EXACT_IN variant of the same router call. Stock tokens' ERC-8056 `uiMultiplier` is already reflected in the Chainlink stock feeds.

spUSDG on mainnet would go through the same `SkateVaultRouter`, deployed there and allowed on the factory with `setRouter` and `setSpender`, against Spark's real vault (`0xde77…4087`). Two mainnet differences: Spark's vault can run short of idle USDG (`previewRedeem` and `redeem` revert with "SparkVault/insufficient-liquidity"), so a sale waits for Spark to refill it while a close that repays from the wallet still works, and Spark can set a deposit cap. Neither touches the router's checks. Reviews covered the prefunded router (no High; their findings are fixed); the pull path is new with v11.
