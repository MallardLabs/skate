# Skate

Leveraged longs on Robinhood Chain by looping Morpho Blue lending markets, in **one transaction**, usually for much less than perp funding.

Skate is a "Multiply" app in the mould of Euler / Kamino / Jupiter / Gearbox Multiply, built to sit on top of the USDG lending markets Mezo plans to launch on Robinhood Chain (cbBTC, NVDA, MSTR, …). It compares what your leverage costs on Skate against live funding on Hyperliquid, Lighter, Arcus, Binance and Bitget.

> **v1 prototype, testnet only.** Mezo on Robinhood isn't live yet, so Skate runs against its own deployment of the audited Morpho stack on Robinhood Chain Testnet, with mock tokens, keeper-fed mock Chainlink feeds that mirror the real mainnet feeds, and an oracle-priced swap venue.

## How leverage works

```
Bundler3.multicall([
  pull equity into GeneralAdapter1
  morphoSupplyCollateral(equity + extra, onBehalf: you, callback: [
      morphoBorrow(USDG → swapper)              // Morpho already credited the full collateral
      swapper.swapExactBalance(USDG → collateral → adapter)
  ])                                            // Morpho pulls the collateral after the callback
  morphoSupplyCollateral(surplus)               // skipRevert: re-supply any swap surplus
  sweep leftovers to you
])
```

No loop rounds and no flash loan: Morpho credits collateral before running the callback, so one supply + one borrow + one swap reaches the target leverage. Closing is the mirror image through the `onMorphoRepay` callback. First-time users sign a `setAuthorizationWithSig` message that rides in the same bundle.

**Cost model.** A loop pays interest only on the borrowed `(L−1)×equity`; a perp pays funding on the full `L×equity`. The loop is cheaper whenever `funding > borrow × (L−1)/L` — e.g. 6.5% borrow at 3x beats anything above 4.3% funding.

## What's audited vs new

| Component | Source | Status |
|---|---|---|
| Morpho Blue | `morpho-org/morpho-blue` v1.0.0 | audited, unmodified |
| AdaptiveCurveIrm | `morpho-org/morpho-blue-irm` v1.0.0 | audited, unmodified |
| MorphoChainlinkOracleV2 (+Factory) | `morpho-org/morpho-blue-oracles` v2.0.0 | audited, unmodified |
| Bundler3 + GeneralAdapter1 | `morpho-org/bundler3` (src unchanged since Spearbit/OZ audits) | audited, unmodified |
| `SkateMockToken`, `SkateMockFeed`, `SkateOracleSwapper` | `contracts/src/mocks` | **testnet-only mocks** |

Skate itself adds no on-chain logic: the bundles are built client-side by `@skate/sdk`.

## Repo layout

```
contracts/        Foundry: deploy script, mocks, end-to-end tests against the real Morpho stack
packages/sdk/     @skate/sdk: deployments, Morpho math, leverage planning, Bundler3 encoding, perp cost comparison
apps/worker/      Cloudflare Worker: GET /v1/funding (5 venues) + cron keeper mirroring mainnet Chainlink → testnet feeds
apps/web/         Vite + React + TanStack Router/Query + wagmi
docs/             perp-funding-apis.md, robinhood-chain.md
```

## Run it locally

```bash
pnpm install
(cd contracts && ./install-deps.sh && forge test)

# Local chain with Skate deployed
anvil --block-time 1 &
(cd contracts && forge script script/DeploySkate.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80)
pnpm --filter @skate/sdk sync-deployments
pnpm --filter @skate/sdk test          # unit + anvil end-to-end

pnpm --filter @skate/worker dev        # funding API on :8787
VITE_ENABLE_ANVIL=1 pnpm dev           # web on :5173
```

## Deployments

| | URL / address |
|---|---|
| Web app | https://skate.mallard.workers.dev (Cloudflare Workers static assets, Mallard Labs) |
| Funding API + keeper | https://skate-worker.mallard.workers.dev (`/v1/funding`, `/v1/keeper/status`, cron every minute) |
| Contracts | Robinhood Chain Testnet (46630), addresses in `contracts/deployments/46630.json` |

Redeploy: `pnpm --filter @skate/worker exec wrangler deploy` and `pnpm --filter @skate/web run deploy`.

## Keys and roles

| Key | Holds | Stored |
|---|---|---|
| Deployer `0x48b8dEC6329b6514a56BF98aC2188602D4709cF7` | Owner of Morpho, mock tokens, swapper and feeds | Foundry encrypted keystore `skate-deployer` (`~/.foundry/keystores`) |
| Keeper `0xed2F6344889DcFeCd9E56cA536035C300c8F00eb` | Only the updater role on the four mock feeds | Cloudflare secret `KEEPER_PK` on `skate-worker`; local copy in gitignored `apps/worker/.dev.vars` |

The deployer is no longer a feed updater; it can re-grant or rotate the keeper with `setUpdater(address,bool)` on each feed.
Top up the keeper with testnet ETH when it runs low (~0.0004 ETH/day).

## Deploy to Robinhood Chain Testnet

```bash
cd contracts
forge script script/DeploySkate.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7 [KEEPER=0x...]
forge script script/SeedUtilization.s.sol --rpc-url https://rpc.testnet.chain.robinhood.com --broadcast   --account skate-deployer --sender 0x48b8dEC6329b6514a56BF98aC2188602D4709cF7
pnpm --filter @skate/sdk sync-deployments
```

Then point the worker's `FEED_*` vars at the new mock feeds and redeploy it. `SeedUtilization` borrows each market to 90% utilization so AdaptiveCurveIrm sits at its ~4% target rate, matching Mezo's planned vault.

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

When Mezo's markets go live, the swap step changes from the testnet swapper to Uniswap (UniversalRouter, paying from contract balance) on the deep USDG pools (NVDA/USDG ~$3M, MSTR/USDG ~$1–2M, cbBTC/USDG ~$0.7M), and the deployment config points at Morpho's official Robinhood addresses (see `docs/robinhood-chain.md`). Stock tokens' ERC-8056 `uiMultiplier` is already reflected in the Chainlink stock feeds.
