# Base Sepolia: a mirror of Base mainnet's stock markets

Researched and built 2026-10-26. Base mainnet has Morpho markets that lend USDC against Coinbase's tokenized stocks and Centrifuge's tokenized S&P 500 fund. skate9 copies them onto Base Sepolia, so the app behaves on testnet as it would on mainnet: the same tokens, prices, LLTVs, supply, borrowing and rates, kept in step every minute.

Code: `contracts/script/BaseMirror.sol` (the deploy), `contracts/src/mocks/SkateMirrorIrm.sol`, `SkateMirrorRouter.sol` and `SkateFaucet.sol`, `apps/worker/src/mirror` (the keeper), and in the app the network picker (`NetworkSwitch.tsx`) with the "base" view.

## What's on mainnet

The markets the mirror copies: on each asset, Base mainnet's largest Morpho market with a Chainlink oracle.

| Market | LLTV | Mainnet market | Feed |
|---|---|---|---|
| NVDAc / USDC | 62.5% | `0xb4b42dd6…3d13` | Coinbase NVDA `0x0468…8513` |
| SPCXc / USDC | 62.5% | `0xce983b9e…ecf6` | Coinbase SPCX `0x6A63…Fa68` |
| AAPLc / USDC | 62.5% | `0xae1a3048…3c28` | Coinbase AAPL `0x787f…F988` |
| METAc / USDC | 62.5% | `0x44b343b5…7ca5` | Coinbase META `0x6526…b27D` |
| AMZNc / USDC | 62.5% | `0xcca091ad…cd42` | Coinbase AMZN `0x06A8…B295` |
| TSLAc / USDC | 62.5% | `0xc819df16…d5d5` | Coinbase TSLA `0xFaf8…DCb4` |
| MSFTc / USDC | 62.5% | `0x4f9329a8…7318` | Coinbase MSFT `0xeB10…b18c` |
| deSPXA / USDC | 77% | `0x4440abd9…3206` | deSPXA NAV `0x9716…752b` (18 decimals) |

- **The tokens.** The "c" tokens are Coinbase's, issued under B20, Base's built-in token standard. They have 8 decimals. Every transfer scope points to one blocklist (policy 5): anyone can hold them, Coinbase can freeze and seize. A `multiplier()` carries corporate actions; NVDAc's and METAc's are a little over 1. deSPXA is an ordinary 18-decimal ERC-20.
- **The feeds.** They are Chainlink OCR2 aggregators. They publish 24/5 and stop from Friday about 20:00 UTC to Monday 00:00 UTC. In session they can go 4.5 hours without an update. The oracles read the feed alone and take USDC as $1.
- **The deSPXA feed is "tolled".** It answers its Morpho oracle and plain `eth_call`s, but not Multicall3. The keeper reads it with a direct call.
- **The markets are small.** On 2026-10-26 they held $3.5k to $24.5k each, about $25k borrowable in all. Swap depth is better than Robinhood Chain's: through KyberSwap, a $100k NVDAc buy cost about 0.2% against the oracle, routed over Aerodrome and market-maker pools. The one Uniswap v4 NVDAc pool holds about $212k.

## What the mirror copies

| | Base mainnet | Base Sepolia mirror |
|---|---|---|
| Stock tokens | Coinbase's B20 tokens | B20 tokens from Base's own factory: the same symbols and decimals, names ending "(skate9 testnet)", one shared blocklist, mainnet's multiplier |
| deSPXA | ERC-20, 18 decimals | `SkateMockToken`, 18 decimals |
| Loan token | USDC | `SkateMockToken` "USDC", 6 decimals |
| Prices | The Chainlink feeds above | `SkateMockFeed`s the keeper copies round by round, with mainnet's publish times, so they go stale when mainnet's do |
| Oracle | MorphoChainlinkOracleV2, one feed, USDC = $1 | The same, from the canonical oracle factory |
| LLTV | 62.5% (deSPXA 77%) | Read from mainnet at deploy |
| Supply | The market's USDC | The keeper's own supply, following mainnet up and down |
| Borrowing | Mainnet's borrowers | The keeper's own borrow, equal to mainnet's. Testers borrow on top, out of what mainnet has free |
| Borrow rate | AdaptiveCurveIrm | `SkateMirrorIrm`, a rate the keeper copies from mainnet every minute |
| Swaps | Aggregators over Aerodrome, Uniswap and market makers | `SkateMirrorRouter`, an aggregator stand-in: the account approves exactly what it sells, as it would KyberSwap's router. It fills at mainnet's aggregator prices, which the keeper copies every ten minutes: the mid (mainnet's market price, which keeps moving while the feeds are frozen), and each side's spread and cost per dollar, fitted to Velora's quotes at $10k and $100k |
| Pools | Uniswap and Aerodrome pools | Uniswap v4 full-range pools on the official PoolManager, held at the oracle by `SkateMarketMaker`, for the account factory's pool check. Trades don't go through them |
| skate9 | Not deployed | Account factory v12, gentle-trim contracts, the 10 bps fee, chunk fills, trims and Telegram alerts |

Notes:
- **The mirror runs its own Morpho.** Morpho is open to any market, but only its owner can enable an IRM. AdaptiveCurveIrm can't be told a rate, and a new market's rate at target starts far from an old one's. So matching mainnet's supply and its rate at once needs `SkateMirrorIrm`, which needs a Morpho the deployer owns. It is the same audited code, at a different address from mainnet's.
- **Rate changes.** Each one accrues interest at the old rate first. A rate is capped at 800% a year, the most AdaptiveCurveIrm can charge.
- **UniversalRouter.** The SDK encodes UniversalRouter 2.1.1's v4 calls (per-hop price floors). The mirror deploys that build from source on top of Base Sepolia's official PoolManager. It stays allowlisted, but trades go to the mirror router.
- **The mirror router's limits.** A quote older than an hour is refused, so trading stops if the keeper does. A trade that would lose over 50% to spread and size is refused rather than filled (mainnet's aggregators would fill an AAPLc buy of $500k at about a 64% loss).

## What it doesn't copy

- **Real routes.** The mirror router fills at mainnet's prices but holds no liquidity: it mints what it pays out. Mainnet's depth can change between the keeper's copies (every ten minutes).
- **B20 pauses.** The account factory's issuer-pause probe (`oraclePaused()`) is Robinhood's. B20 tokens pause transfers instead, which fails a trade outright.

## Deploy

The deployer needs about 0.005 Base Sepolia ETH; the deploy simulates at about 86M gas. The keeper needs a little more for its first run, which mints collateral and borrows on every market.

```bash
cd contracts
# 1. The blocklist, on its own: policy ids come from a chain-wide counter, so one created inside the deploy could get a
#    different id on chain than in the simulation the token calls were built from.
forge script script/DeployBaseTestnet.s.sol --sig "createPolicy()" --rpc-url https://sepolia.base.org \
  --network base --hardfork base:beryl --broadcast --non-interactive --account skate-deployer --sender <deployer>
# 2. Everything else. It reads Base mainnet (BASE_RPC_URL, default https://mainnet.base.org) for params, prices, supply,
#    rates and multipliers, and writes deployments/84532.json.
B20_POLICY_ID=<id> KEEPER=0xed2F6344889DcFeCd9E56cA536035C300c8F00eb forge script script/DeployBaseTestnet.s.sol \
  --rpc-url https://sepolia.base.org --network base --hardfork base:beryl --broadcast --slow --non-interactive \
  --account skate-deployer --sender <deployer>
pnpm --filter @skate/sdk sync-deployments
```

A deployment made before the mirror router existed gets it with `script/AddMirrorRouter.s.sol` (the same flags), which records it in the deployment file.

- **Base precompiles.** `--network base --hardfork base:beryl` gives Foundry Base's precompiles (the B20 factory and the policy registry). Without them the simulation fails.
- **The prompt.** `--non-interactive` skips Foundry's question about calls to the B20 factory, which has no code.
- **After the deploy.** Redeploy the worker; the mirror keeper starts once `@skate/sdk` lists the deployment.

### Rehearse on a fork

```bash
anvil --fork-url https://base-sepolia.gateway.tenderly.co --network base --hardfork base:beryl --port 8546 --block-time 2
```

Impersonate the deployer (`anvil_impersonateAccount`, then `--unlocked --sender <deployer>`) and run the two steps against it.

Two anvil quirks need working around before the keeper or a wallet sends there:
- **The tip.** anvil suggests a 1 gwei tip (Base Sepolia: 0.001 gwei), which puts the keeper's fee estimate over its cap, and it fills transactions itself through `eth_fillTransaction`, which a wallet may ask for (the keeper signs its own and never does). Put a proxy in front of it that answers the first with a small value and refuses the second.
- **The keeper's key.** To run the keeper without its real key, grant a throwaway key the keeper's roles on the fork.

## Keeper

`runMirrorChain` (`apps/worker/src/mirror/run.ts`) runs every minute, beside the Robinhood keeper chain and under a lease of its own.

- **Mainnet reads.** It reads Base mainnet from every `BASE_RPC_URL` entry on its own, all at one block they have (two blocks under the lower of the two freshest heads; an RPC more than 30 blocks behind is left out). It copies a value only where two of them read it alike, or the one RPC when only one is listed: the bar the Robinhood keeper's feed copy has. A value they don't agree on is skipped that run and logged; the rest is copied. Each RPC gets about three requests a run.
- **Sends.** It signs every transaction in the worker for chain 84532 and sends it through `BASE_SEPOLIA_RPC_URL`'s entries in order, Base's own first. Any of them may carry it, since none can change what is signed.

Each run, in order:

1. **Feeds.** Copies every newer mainnet round, the USDC/USD feed's too. A move over 25% is refused as a bad read.
2. **Rates.** Sets every rate that moved more than 1%, in one call.
3. **Multipliers.** Copies each B20 multiplier that changed.
4. **Pools.** Aligns them to the oracle.
5. **Positions.** Moves the keeper's supply to mainnet's supply (less anyone else's) and its borrow to mainnet's borrow. It mints USDC and collateral as it needs them, and keeps its LTV under half the way to liquidation. Gaps under 10 USDC or 0.5% are left alone.
6. **Router quotes** (`quotes.ts`): one market a run, the one whose quote is oldest, once it's ten minutes old. Velora's quotes on Base mainnet for a $10k and a $100k buy and sale, a second apart, fit into one `setQuotes`. That stays within Velora's public limits (1 a second, 5,000 a day). KyberSwap's API refuses Cloudflare Workers. A market with no route, or a mid over 25% from the oracle, keeps its old quote.
7. **Trims, then chunk fills**, as on Robinhood Chain testnet, from the same key. Their KV keys carry an `84532:` prefix, and the keeper mints USDC for trims when it's short. Telegram alerts read both chains from the Robinhood chain's run.

`/v1/keeper/status` reports the mirror's last run as `mirror`, and Base's trims and sequencer under `chains["84532"]`.

**If `KEEPER_PK` leaks**, on Base Sepolia the holder can:
- set any mirror price;
- set any rate up to 800% a year;
- set any mirror router quote, within its 10% spread cap;
- mint mock USDC, deSPXA and the B20 stocks.

Stop it with the deployer:
- `setUpdater(keeper, false)` on each feed;
- `setSetter(keeper, false)` on the IRM and on the mirror router;
- `setMinter(keeper, false)` on the mocks;
- `revokeRole` of `MINT_ROLE` and `OPERATOR_ROLE` on each B20 token.

## App

- **The picker.** The header's network picker (Robinhood Chain Testnet, Mainnet view only, and Base Sepolia) picks the chain the whole app reads and sends on. A wallet elsewhere is asked to switch, and a wallet that switches on its own moves the app with it.
- **Reads.** On Base Sepolia the app reads through Tenderly's public gateway: Base's own public RPC answers `eth_getLogs` over 200 blocks at most, too few for Activity and P&L.
- **The faucet.** It mints through `SkateFaucet`, since B20 tokens have no faucet of their own.

## Tests

```bash
cd contracts && BASE_SEPOLIA_RPC_URL=https://sepolia.base.org forge test --network base --hardfork base:beryl --match-contract SkateBaseMirrorFork
forge test --match-contract SkateMirrorRouterTest
pnpm --filter @skate/worker test        # test/mirror-decide.test.ts, test/mirror-quotes.test.ts, test/mirror-agree.test.ts
cd apps/web && node e2e/base.mjs --base http://localhost:5173 [--rpc <a fork>]   # faucet, picker, trade, open, Portfolio
```
