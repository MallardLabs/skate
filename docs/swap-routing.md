# Swap routing: aggregators and other liquidity on Robinhood Chain

Researched 2026-10-13. Live quotes and chain reads were taken on Robinhood Chain mainnet between 05:09 and 05:25 UTC that day, which is outside US regular hours. Code references are to this repo on that date. [CHAIN] = read with JSON-RPC, [API] = live API call, [DOC] = official docs, [3P] = third party.

## Summary

1. **All the liquidity is on Robinhood Chain mainnet (4663), live since 2026-07-01.** Robinhood's older "Classic Stock Tokens" on Arbitrum One are derivatives inside the EU app and can't be sent to a wallet, so there is nothing to route to there.
2. **One Uniswap v4 pool is a small part of the chain's depth.** Buying $100k of NVDA lost 1.56% against the oracle in the largest v4 pool, and 0.49% through KyberSwap. At $1M it was 39% against 1.2%. Most depth at size sits in oracle-priced "propAMMs" that aggregators route to.
3. **Several aggregators swap atomically on 4663 and fit the planned design:** KyberSwap, Velora, 0x, Rialto, LI.FI, Enso, Bebop, 1inch Classic and the Uniswap API. All accept a contract as taker and write the recipient into the calldata. All except the Uniswap API pull an exact approval from the caller. Intent systems (1inch Fusion, Velora Delta, UniswapX, LI.FI Intents) can't run inside one transaction. Odos has shut down, CoW isn't on the chain, and none supports testnet.
4. **The design works if the account does four things.** It checks output against the oracle on the full input, keeps approval target and call target separate, enforces its own deadline, and blocks reentry. Aggregators keep positive slippage, and KyberSwap also keeps unused input. So the account's oracle check is what protects users, not the route.
5. **Keep Uniswap as the fallback route.** It gives keyless quotes, exact-output quotes and testnet parity. The per-hop oracle floor moves into the account's check.

## 1. Robinhood Chain mainnet

### Status

| | |
|---|---|
| Live | Mainnet since 2026-07-01; public testnet since February 2026 ([The Block](https://www.theblock.co/news/business/2026-07-01-robinhood-chain-goes-live-mainnet-alongside-24-7-tokenized-stocks-lighter-perps-planned-crypto-agentic-trading-406918)) |
| Chain id | 4663 (`eth_chainId` returned `0x1237` on 2026-10-13) [CHAIN]. Testnet is 46630. |
| Ordering | First come, first served by sequencer arrival. A higher fee doesn't move a transaction ahead ([Robinhood docs](https://docs.robinhood.com/chain/differences-from-ethereum)). |
| Permit2 | Canonical address has code on mainnet [CHAIN] |
| Stock tokens | ERC-20, 18 decimals, issued by Robinhood Assets (Jersey) Limited. Only Authorised Participants mint and burn, Monday 02:00 to Saturday 02:00 CET ([stock tokens](https://docs.robinhood.com/chain/stock-tokens)). |

### Venues

| Venue | Type | Callable inside our transaction | Source |
|---|---|---|---|
| Uniswap v2, v3, v4 | AMM, "the primary public AMM" | Yes | [Uniswap newsletter](https://uniswap.substack.com/p/building-with-rwas) |
| Ramses v3, Up, Giga v3, Alandale, Ekubo v3, PancakeSwap v3 | AMMs, small | Yes | DexScreener [3P], aggregator routes [API] |
| propAMMs: Rialto's Rivo Altus; Metric, Fermi, Tessera, Manta, Kipseli (KyberSwap source names) | On-chain market makers that price from an off-chain fair value, "for Stock Tokens, the primary listing exchange" | Yes | [Rialto](https://docs.rialto.xyz/overview/what-is-a-propamm.md), KyberSwap routes [API] |
| Rialto | Aggregator over propAMMs and DEX pools | Yes | [Rialto docs](https://docs.rialto.xyz/developers/swap-api-overview.md) |
| RFQ via 0x (Tokka Labs), Bebop | Signed maker quotes, settled in one call | Yes | [0x post](https://0x.org/post/robinhood-chain), [Bebop tokens](https://api.bebop.xyz/pmm/robinhood/v3/tokens) |
| 1inch intent swaps (Bitstamp liquidity), UniswapX | Intents filled later | No | [1inch blog](https://1inch.com/blog/post/1inch-lands-on-robinhood-chain), [UniswapX playbook](https://github.com/Uniswap/UniswapX/blob/main/playbook/chains/robinhood.md) |
| Lighter | Order book (spot and perps), API-key signed orders on a funded account | No | [Lighter domains](https://docs.robinhood.com/chain/lighter-domains) |
| Arcus | RFQ plus AMMs, added to Robinhood Wallet on 2026-10-01. No public integration API found (unverified). | Unverified | [The Block](https://theblock.co/news/business/2026-10-01-robinhood-wallet-integrates-arcus-rfq-system-for-stock-token-swaps-417394) |
| Pleiades | "Proprietary AMM" for prop trading. No docs or addresses found (unverified). | Unverified | [The Block](https://www.theblock.co/news/business/2026-07-01-robinhood-chain-goes-live-mainnet-alongside-24-7-tokenized-stocks-lighter-perps-planned-crypto-agentic-trading-406918) |

Robinhood's own docs list the same four kinds of venue: RFQ through "0x RFQ, 1inch Fusion, and LiFi", AMMs such as Uniswap, propAMMs such as Rialto, and Lighter. They add that "Tokenized stocks trade via RFQ at launch" ([building with stock tokens](https://docs.robinhood.com/chain/building-with-stock-tokens)).

### Pool depth by market

TVL from DexScreener on 2026-10-13 [3P]. DexScreener returns at most 30 pairs per token, so totals are lower bounds. TVL in concentrated pools overstates depth near the price.

| Market | Largest X/USDG pool | All X/USDG AMM pools | Other pairs aggregators can hop through |
|---|---|---|---|
| NVDA | Uniswap v3 0.05% $2.57M; largest v4 $0.75M | $5.25M (Uniswap v3 $2.61M, v4 $2.08M, Ramses $0.34M, others $0.22M) | NVDA/WETH $1.38M, NVDA/SPY $1.59M |
| MSTR | Uniswap v4 $1.36M and $1.26M | $3.33M (Uniswap v4 $2.67M, v3 $0.56M) | MSTR/WETH $0.54M, MSTR/cbBTC $0.13M |
| cbBTC | Uniswap v4 0.15% $0.84M | $1.16M | cbBTC/WETH $1.19M, cbBTC/MSTR $0.40M |
| syrupUSDG | Uniswap v4 $1.81M | $1.82M | None |

propAMMs don't show in these numbers. Rialto's token endpoint reports aggregate liquidity of $1.15M for NVDA, $0.39M for MSTR, $0.56M for cbBTC, $1.28M for syrupUSDG and $16.3M for USDG ([tokens/search](https://docs.rialto.xyz/developers/supported-tokens.md)) [API]. Its method isn't documented.

### Live quotes: one pool against aggregators

Buying the asset with USDG, quoted 05:21 to 05:22 UTC. Output is valued at the Chainlink price (NVDA $224.09, MSTR $154.51, cbBTC $83,617.53) and USDG at $1. The pool column is the largest hookless v4 X/USDG pool, with keys read from PoolManager `Initialize` events and quoted through V4Quoter [CHAIN]: NVDA fee 0.01%, MSTR 0.25%, cbBTC 0.15%. KyberSwap and Velora are their public price endpoints [API].

| Buy | Largest v4 pool | KyberSwap | Velora |
|---|---|---|---|
| NVDA $10k | 99.42% | 99.53% | 99.50% |
| NVDA $100k | 98.44% | 99.51% | 99.39% |
| NVDA $1M | 60.98% | 98.76% | 98.11% |
| MSTR $10k | 99.81% | 99.92% | 99.90% |
| MSTR $100k | 98.77% | 99.65% | 99.58% |
| MSTR $1M | 60.39% | 97.21% | 96.70% |
| cbBTC $10k | 99.83% | 99.91% | 99.91% |
| cbBTC $100k | 98.42% | 99.42% | 99.37% |
| cbBTC $1M | Quoter reverted | 75.46% | No route |

Selling NVDA returned 100.41% at $100k and 99.65% at $1M through KyberSwap. Off-hours, NVDA traded about 0.5% above its oracle on chain, so buys look ~0.5% worse and sells ~0.5% better than the depth alone would make them.

What this means for skate9:
- Today's 1.5% oracle guard (`DEFAULT_MAX_ORACLE_DEVIATION_BPS` in `packages/sdk/src/swap.ts`) would refuse a $100k NVDA buy in the single pool, and pass it through either aggregator.
- KyberSwap routed NVDA and MSTR mostly through propAMMs and market-maker pools, plus Uniswap v3 and v4 (including hooked v4 pools), Ramses and Ekubo [API].
- syrupUSDG has one pool, so routing adds nothing for Earn.
- These are off-hours numbers. Re-run the test during US regular hours (13:30 to 20:00 UTC), when RFQ makers quote stock tokens.

### Arbitrum One

- **Classic Stock Tokens can't move.** They "are offered under MiFID II as derivative contracts", and "you cannot send them to other wallets or platforms at this time" ([Classic Stock Tokens FAQ](https://robinhood.com/eu/en/support/articles/stock-tokens-faq/)).
- **No Robinhood stock-token pools on Arbitrum One.** A DexScreener search for NVDA and MSTR found none [3P].
- **No bridge for stock tokens is documented.** Robinhood's bridging page covers ETH and ERC-20s on the canonical bridge, USDG over LayerZero OFT and Stargate, and syrupUSDG over CCIP. It says nothing about stock tokens ([bridging](https://docs.robinhood.com/chain/bridging)). Whether any route exists is unverified.
- So Arbitrum One support in an aggregator doesn't matter to skate9.

### Weekends and token addresses

- **Prices can leave NAV when minting is closed.** In August 2026 a memecoin pool squeezed Robinhood Chain's HIMS token to 93% above Friday's close over a weekend. The premium was gone within two hours of the first Monday mint ([DeFi Prime](https://defiprime.com/tokenized-stock-float-squeeze)) [3P]. The account's oracle check is what stops a loop opening into a dislocation like that.
- **Pin token addresses.** LI.FI lists two tokens called USDG on 4663 ([LI.FI tokens](https://li.quest/v1/tokens?chains=4663)). Robinhood's docs name `0x5fc5…d168` ([token contracts](https://docs.robinhood.com/chain/contracts)). DexScreener also shows a different contract named NVDA, `0xd060F448de…`, whose address starts like the real one (`0xd0601CE157…`) and which reports $4.9M of liquidity [3P].

## 2. Aggregators and RFQ systems

### Support and access

Checked 2026-10-13. None was found to support testnet 46630.

| Candidate | On 4663 | Atomic | Key | Free limits | Own fee | Integrator fee |
|---|---|---|---|---|---|---|
| Uniswap direct (UniversalRouter + V4Quoter) | Yes, and on testnet | Yes | No | RPC only | LP fee only | Router `TRANSFER` commands |
| Uniswap Trading API | Yes, UniversalRouter 2.1.2 ([chains](https://developers.uniswap.org/docs/trading/swapping-api/supported-chains.md)) | Yes (UniswapX no) | Yes | 6 req/s ([FAQ](https://developers.uniswap.org/docs/trading/swapping-api/faqs)) | None | `integratorFees`, up to 500 bips |
| 0x Swap API v2 | Yes ([chains](https://docs.0x.org/docs/introduction/supported-chains.md)) | Yes, including RFQ | Yes | ~5 req/s ([limits](https://docs.0x.org/docs/developer-resources/rate-limits.md)) | `zeroExFee` on some tokens; keeps positive slippage on standard plans ([quote](https://docs.0x.org/api-reference/evm-ap-is/swap/allowanceholder-getquote.md)) | `swapFeeBps` (default max 1000) ([multi-fee](https://docs.0x.org/evm/0x-swap-api/additional-topics/multi-fee-support.md)). RFQ needs a paid tier ([RFQ](https://docs.0x.org/evm/0x-swap-api/additional-topics/about-the-rfq-system.md)). |
| 1inch Classic | Yes ([1inch blog](https://1inch.com/blog/post/1inch-lands-on-robinhood-chain)) | Yes | Yes, with KYC/KYB | 60/min, 100k/month ([business docs](https://business.1inch.com/portal/llms-full.txt)) | Unverified | `fee` 0 to 3%, paid plans only |
| 1inch Fusion and intents | Yes | No | Yes | | | |
| KyberSwap | Yes ([config](https://ks-setting.kyberswap.com/api/v1/configurations/fetch?serviceCode=kyberswap)) | Yes | `x-client-id` header only | Not published | Keeps positive slippage and unused input ([docs](https://docs.kyberswap.com/kyberswap-solutions/kyberswap-aggregator/aggregator-api-specification/evm-swaps)) | `feeAmount`, `chargeFeeBy` |
| Odos | Shut down 2026-07-30 ([The Defiant](https://thedefiant.io/news/defi/odos-to-shut-down-dex-aggregator-on-july-30)) | | | | | |
| Velora Market | Yes ([contracts](https://www.velora.xyz/docs/resources/chains-and-contracts)) | Yes | No, a free `partner` string | 1 req/s, 5,000/day | 1 bp without a partner id | `partnerFeeBps`, Velora keeps 15% ([docs](https://developers.velora.xyz/llms-full.txt)) |
| Velora Delta | Yes | No | | | | |
| LI.FI | Yes ([chains](https://li.quest/v1/chains?chainTypes=EVM)) | Yes, if `denyExchanges=lifiIntentsDex` | Optional | 75 quotes per 2 h; 100/min with a key ([limits](https://docs.li.fi/api-reference/rate-limits)) | 0.25% of input ([fees](https://docs.li.fi/faqs/fees-monetization.md)) | `fee` |
| OpenOcean | Listed as a LI.FI source on 4663; its own docs were unreachable (unverified) | Unverified | Unverified | | | |
| Bebop RFQ | Yes (live API; docs table lists RFQ) ([chains](https://api.bebop.xyz/pmm/chains)) | Yes | Yes for production; keyless quotes are widened ([auth](https://docs.bebop.xyz/core-concepts/authentication.md)) | Heavily limited without a key | | `fee` 0 to 500 bps, paid monthly off chain ([monetization](https://docs.bebop.xyz/core-concepts/monetization.md)) |
| Enso | Yes ([networks](https://docs.enso.build/pages/build/reference/supported-networks.md)) | Yes, `router` strategy only | Yes | 10 req/s | Split 50/50 with integrator ([fees](https://docs.enso.build/pages/build/reference/fees.md)) | Set in portal |
| CoW Protocol | No (API returns 404 for robinhood) | No, batch auctions | | | | Up to 100 bps |
| UniswapX | Reactor deployed 2026-06-12 | No | | | | |
| Rialto | Yes, registry on 4663 only ([registries](https://docs.rialto.xyz/developers/router-registries.md)) | Yes | Yes, via wallet-signed onboarding ([auth](https://docs.rialto.xyz/developers/authentication.md)) | Per key, returned at creation | 5 bps ([fees](https://docs.rialto.xyz/users/fees.md)) | `swap_fee_bps`, cap and payout bound to the key ([integrator fees](https://docs.rialto.xyz/developers/integrator-fees.md)) |

### Contracts and approval model (atomic candidates)

| Candidate | Call target | Approve | Prefund mode | Recipient in calldata | Contract taker | Quote life |
|---|---|---|---|---|---|---|
| Uniswap direct | UniversalRouter 2.1.1 `0x8876…0904` (2.1.2 `0x204F…0498`) | Permit2, or none | Yes: buys and sales of a set amount `SETTLE` the exact amount and sweep the rest back; a whole account close `SETTLE`s the router's balance, after the app sweeps the router | Yes, `TAKE` recipient | Yes | Our own `deadline` |
| Uniswap API | UniversalRouter 2.1.2 | Permit2 by default | Yes, `swapSource=UNIVERSAL_ROUTER` swaps the router's balance ([swap](https://developers.uniswap.org/docs/api-reference/create_swap_transaction)) | Optional `recipient` | Yes | |
| 0x | AllowanceHolder `0x0000000000001fF3684f28c67538d4D072C22734`, which calls Settler (current `0x24a4…0da7`, rotates) | AllowanceHolder, the same as the call target ([Settler README](https://github.com/0xProject/0x-settler/blob/master/README.md)) | No. `sellEntireBalance` sells the taker's balance. | Yes, `AllowedSlippage.recipient` | Yes; send `txOrigin` | No deadline in Settler ([SettlerBase](https://github.com/0xProject/0x-settler/blob/master/src/SettlerBase.sol)). RFQ ~60 s. |
| 1inch Classic | AggregationRouterV6 `0x1111…2A65` | Router, or Permit2 | No | Yes, `receiver` | Yes, `from` is the caller | Unverified |
| KyberSwap | Router `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` | Router | No | Yes | Yes; `sender` isn't encoded, the router pulls from msg.sender | Deadline default 20 min; don't cache routes over 5 to 10 s |
| Velora Market | Augustus v6.2 `0x6a000f20005980200259b80c5102003040001068` | Augustus, the same | No | Yes, `beneficiary` | Yes, `userAddress` = msg.sender | No deadline field (inferred from decoded calldata, unverified); route stale after ~30 s |
| LI.FI | Diamond `0xB477…4Af3` | Diamond, or Permit2Proxy | No | Yes, `receiver` | Yes | Unverified |
| Bebop RFQ | BebopRouter `0xBeb0009A…bf2A` | Router ([contracts](https://docs.bebop.xyz/core-concepts/settlement-smart-contracts.md)) | Yes, `exactAmount == 0` swaps the router's balance ([guide](https://docs.bebop.xyz/rfq-api/guides/router-migration-guide.md)) | Yes, signed `order.receiver` | Yes; send `origin_address` and `origin_target` | ~10 s observed on 4663 |
| Enso | Router V2 `0xCfBA…a3c7` | Router | No | Yes, `receiver` in `safeRouteSingle` | Yes | Unverified |
| Rialto | RialtoRouter from the registry (current `0xb63c…b8b3`) [CHAIN] | `issues.allowance.spender` | Unverified | Yes, `taker` is the recipient | Yes, `settlement=allowance`; Permit2 mode isn't offered to contracts ([settlement modes](https://docs.rialto.xyz/developers/settlement-modes.md)) | "a brief window" ([how it works](https://docs.rialto.xyz/overview/how-rialto-works.md)) |

### Quoting before the account holds the tokens

In a loop, the account only gets the input mid-transaction, from a Morpho borrow or callback. The quote API must build calldata for a taker with no balance or allowance.

| Candidate | Works? | How |
|---|---|---|
| KyberSwap | Yes, tested | Build succeeds with a zero-balance contract as sender |
| Velora | Yes, tested | `ignoreChecks=true`; without it the build fails |
| LI.FI | Yes, tested | Returns calldata; `skipSimulation=true` also exists |
| Uniswap API | Yes, documented | `swapSource=UNIVERSAL_ROUTER` has no `from` |
| 0x | Probably | Returns `issues.balance` and says the trade "may still succeed" ([API issues](https://docs.0x.org/docs/introduction/api-issues.md)). Not tested live. |
| Bebop | Yes in demo mode, tested | Production key unverified |
| Rialto | Unverified | Returns `issues.balance` with "Do not submit". Whether `tx` is still usable needs a test with a key. |
| Enso, 1inch | Unverified | |

The account address is CREATE2-predictable, so quotes can name it before it's deployed.

## 3. Does the account-contract design work with each?

The plan: the account approves or prefunds an allowlisted router with an exact amount, calls it with untrusted calldata, then checks that its output balance rose by at least a minimum and by at least the oracle value less a tolerance.

| Candidate | Works? | Mode | Notes |
|---|---|---|---|
| Uniswap direct | Yes | Prefund | Today's pattern; the SDK builds the calldata itself |
| Uniswap API | Yes | Prefund | Use `swapSource=UNIVERSAL_ROUTER` |
| KyberSwap | Yes | Approve | Unused input is kept by KyberSwap, so check the oracle value on the full input |
| Velora Market | Yes | Approve | Needs `ignoreChecks` and the account's own deadline |
| 0x | Yes | Approve AllowanceHolder, call AllowanceHolder | Allowlist AllowanceHolder, not Settler, which rotates. Needs the account's own deadline. |
| Rialto | Yes | Approve the returned spender | Its liquidator guide describes this exact pattern ([for liquidators](https://docs.rialto.xyz/developers/liquidator-onboarding.md)). The router changes through a registry. |
| LI.FI | Yes | Approve the diamond | Exclude `lifiIntentsDex`. 0.25% fee. |
| Bebop RFQ | Yes | Approve or prefund | ~10 s expiry; stock tokens were unavailable off-hours |
| Enso | Yes | Approve | `router` strategy only. The `delegate` strategy runs Enso code inside the caller by delegatecall ([strategies](https://docs.enso.build/pages/build/reference/routing-strategies.md)). |
| 1inch Classic | Yes | Approve | KYC key; fees need a paid plan |
| 1inch Fusion, Velora Delta, UniswapX, CoW, LI.FI Intents, 0x Gasless | No | | Filled later by others; can't run inside a Morpho callback |
| Odos, OpenOcean | No / unverified | | Odos shut down; OpenOcean unverified |

Rules that keep the route untrusted:
- **Allowlist call target and approval target separately.** For 0x they match (AllowanceHolder). For Rialto the spender comes from the quote. For Uniswap's prefund mode there's no spender.
- **Expect routers to move.** 0x Settler and the Rialto router both rotate through on-chain registries. The allowlist needs a timelocked update path, or should read Rialto's registry (`ownerOf(2)`) directly.
- **Approve exactly, then reset to zero.** No standing approvals to a router or to Permit2 for a router. Morpho's ParaswapAdapter and Rialto's executor sketch both reset to zero after the call.
- **Check both tokens.** Input spent ≤ `amountIn`. Output received ≥ the higher of `minOut` and the oracle value of the whole `amountIn` less the tolerance. Use `amountIn`, not the amount spent, so partial fills and KyberSwap's kept input still count against the floor.
- **Enforce a deadline in the account.** 0x and Velora calldata carry none.
- **Block reentry.** Aggregator routers call arbitrary executor contracts, which can call back into the account. Use a reentrancy guard, and accept Morpho callbacks only from Morpho during an action the account started.
- **Refuse dangerous targets.** The target must not be the account, Morpho, Permit2 or either token.
- **Positive slippage is lost by default.** 0x and KyberSwap keep it, and Velora pays it to the partner only if asked. The oracle check limits the loss either way.

## 4. Morpho ecosystem and other adapters

**Morpho's ParaswapAdapter** (Bundler3, [source](https://github.com/morpho-org/bundler3/blob/main/src/adapters/ParaswapAdapter.sol)):
- Only Bundler3 can call it.
- The target must pass `AUGUSTUS_REGISTRY.isValidAugustus`.
- `receiver` must be non-zero, and the minimum output must be non-zero.
- It approves Augustus for the maximum, calls it, then resets the approval to 0.
- It measures both balance changes. It requires input spent ≤ the limit and output ≥ the minimum, where both limits are read from the route calldata itself at given offsets.
- `sell(sellEntireBalance)` and `buyMorphoDebt` rewrite the amount in the calldata and scale the limits in proportion. This only works with Augustus 6.2.

Its weakness is that the limits come from the same calldata, so the guard is only as good as whoever built the bundle. It has no oracle check. It isn't deployed on Robinhood Chain (`docs/robinhood-chain.md`).

**Morpho has moved on from Bundler3.** Morpho's docs say Bundler3 is deprecated, though its deployments "remain live and immutable" ([Bundles](https://docs.morpho.org/learn/concepts/bundles/)). Its replacement, Bundles, has no swap at all: ParaswapAdapter flows "have no Bundle equivalent today" ([Bundles reference](https://docs.morpho.org/developers/contracts/bundles/)). Nothing in Morpho's current stack does aggregator swaps for us.

| Guard | Morpho ParaswapAdapter | Euler Swapper + SwapVerifier | Contango SpotExecutor | skate9 account (planned) |
|---|---|---|---|---|
| Target | Paraswap's registry | Any; Swapper is "a black box" | Any router and spender | Allowlist |
| Funds | Prefunded adapter, holds nothing between calls | Prefunded Swapper; anyone can sweep leftovers | Prefunded executor, returns all output | The account's own balance |
| Approval | Max, then 0 | Not described | Exact `amountIn` | Exact, then 0 |
| Output check | ≥ minimum read from the calldata | SwapVerifier: minimum out or maximum debt | Minimum out | ≥ max(minimum, oracle less tolerance) |
| Oracle check | No | No | No | Yes |

Sources: [Euler swaps](https://raw.githubusercontent.com/euler-xyz/evk-periphery/master/docs/swaps.md), [Contango SpotExecutor](https://github.com/contango-xyz/core-v2/blob/main/src/utils/SpotExecutor.sol) and [SimpleSpotExecutor](https://github.com/contango-xyz/core-v2/blob/main/src/utils/SimpleSpotExecutor.sol).

Euler and Contango isolate the untrusted call in a separate stateless contract that is prefunded, then check the result in the trusted contract. The account could do the same: send `amountIn` to a shared executor, which approves, calls and returns the output. The account would then never approve a router or be called back by one. The cost is one extra transfer. Calling directly from the account also works under the rules in section 3.

## 5. RFQ and intent liquidity for stock tokens

- **Robinhood expects RFQ.** "Tokenized stocks trade via RFQ at launch" ([Robinhood docs](https://docs.robinhood.com/chain/building-with-stock-tokens)). Their example use case is a widget quoting NVDA against USDG through 0x RFQ.
- **0x RFQ:** Tokka Labs is the main maker on Robinhood Chain, with USDG as base ([0x post](https://0x.org/post/robinhood-chain)). Fills are atomic inside Settler. RFQ needs a paid 0x tier.
- **1inch intents** use Bitstamp liquidity on 4663 ([1inch blog](https://1inch.com/blog/post/1inch-lands-on-robinhood-chain)). They aren't atomic, so they can't serve a loop.
- **Bebop** marked NVDA, MSTR and the other stock tokens unavailable at 05:10 UTC, while USDG and WETH quoted [API]. Whether they quote during US hours is unverified.
- **propAMMs are already where the depth is.** They reprice on chain from the listing exchange, "often every 100ms" ([Rialto](https://docs.rialto.xyz/overview/what-is-a-propamm.md)). Unlike RFQ, they're plain contract calls. In our test they carried most of KyberSwap's NVDA and MSTR routes, at 98.8% of oracle value for $1M of NVDA, even off-hours.

**Could it be much deeper than AMM pools?** Yes, for size. Off-hours, aggregators reaching propAMMs filled $1M of NVDA at a 1.2% loss, where the largest v4 pool lost 39%. The claim that makers hedge on the real exchange during market hours, making RFQ deeper then, is unverified: no primary source describes it. Two limits are documented:
- Only Authorised Participants can mint and burn, and only inside the weekday window.
- Prices can drift far from NAV on weekends (see the HIMS case above).

## 6. What Uniswap v4 gives that we'd lose

| Used today | What it gives | With aggregators | Keep? |
|---|---|---|---|
| V4Quoter (`uniswapQuoter`) | Keyless on-chain quotes, exact-output quotes (`quoteIn` sizes opens and closes in `plan.ts`), works on testnet | API keys, rate limits, off-chain quotes. Most are exact-input only: Rialto, KyberSwap, 0x and the Uniswap API router mode. Velora also supports buys. | Yes, for sizing and as the fallback |
| `minHopPriceX36` | Per-hop oracle floor inside the router | Not available. The account's balance check covers the whole route, which is stronger. | Replaced |
| slot0 reads (`poolDeviationBps` in `reads.ts`) | A free "pool vs oracle" signal for the UI | No single pool to read. Use a small aggregator quote against the oracle, or keep reading the largest pool as a hint. | Change |
| Hookless pool check (`assertSkatePool`) | No hook can take a cut | KyberSwap routed through hooked v4 pools. A hook's cut shows as lower output, which the account's check catches. | Replaced |
| UniversalRouter fee commands | skate9 fee in the same call ([fees-routes.md](fees-routes.md)) | Each aggregator's fee works differently (Velora keeps 15%, Bebop pays monthly, LI.FI may need withdrawal) | Move the fee into the account |
| Same contracts on testnet and mainnet | Testnet parity | No aggregator supports 46630 | Keep for testnet |
| No third party | Users can always close with no API up | Each API can fail or rate-limit | Keep as fallback |

The Uniswap API stops accepting requests pinned to UniversalRouter 2.1.1 on 2026-10-21. Version 2.1.2 has the same calldata, and Uniswap advises adding its address to contract allowlists ([sunset notice](https://developers.uniswap.org/docs/changelog/active-notifications/sunset-of-universal-router-2-0-and-2-1-1)). skate9 builds its own calldata, so the API change doesn't break it. On mainnet, allowlist 2.1.2 (`0x204F…0498`). What 2.1.2 fixes isn't published (unverified).

## Recommendation

**Integrate first, for mainnet:**
1. **KyberSwap and Velora Market.** Both had the best depth in our test, and both need no key. Both build calldata for a contract with no balance, and both use a plain exact approval to one router address.
2. **Uniswap direct as the fallback**, through UniversalRouter 2.1.2 and V4Quoter. It's keyless, exact-output quotes come with it, and it's the only route on testnet.
3. **Next, once keys are in hand: Rialto and 0x.** Rialto is the chain's own propAMM aggregator and documents the contract-executor pattern. 0x brings RFQ (Tokka Labs). Compare all four during US hours before ranking them.
4. **Not now:** LI.FI (0.25% fee), Enso (adds little), Bebop (stock tokens off-hours, ~10 s quotes), 1inch Classic (KYC key, paid fees). Don't use intent systems, Odos or CoW.

**The account's swap step must support:**
- An approve mode (exact approval to a `spender`, reset to 0 afterwards) and a prefund mode (transfer to the `target`) for UniversalRouter and Bebop.
- Separate allowlists for call target and spender, with a timelocked update path for routers that rotate (0x Settler, Rialto).
- The account as the only recipient. The planner asks for quotes with taker and recipient set to the account, and `txOrigin`/`origin` set to the sender. No external recipient field.
- Exact-input swaps. Leftover input stays in the account and is used or returned in the same action.
- Its own deadline, a reentrancy guard and the two-token balance check from section 3.
- A tighter oracle tolerance for keeper-sent swaps, since the keeper picks the route.
- The skate9 fee taken by the account, outside the swap.

A sketch:

```solidity
enum Pay { Approve, Prefund }

struct SwapStep {
    address target;   // allowlisted router to call
    address spender;  // allowlisted approval target (Approve only)
    Pay pay;
    uint256 amountIn; // exact; the quote was built for this amount
    uint256 minOut;   // quote less slippage, from the planner
    uint256 deadline; // checked by the account
    bytes data;       // untrusted route calldata
}
// tokenIn and tokenOut come from the market and the action, never from the step.
```

**SDK:** add a source adapter per aggregator that returns `{target, spender, pay, data, expectedOut}`. Quote sources in parallel, pick the best output, and fall back to Uniswap direct. Proxy keyed APIs through the worker: Rialto says keys must not ship in frontend code.

**Before building, check:**
- Depth during US hours, including 0x RFQ and Bebop.
- Whether Rialto and 0x return usable calldata for an empty taker.
- What changed in UniversalRouter 2.1.2.

## Sources

- Robinhood Chain launch (The Block): https://www.theblock.co/news/business/2026-07-01-robinhood-chain-goes-live-mainnet-alongside-24-7-tokenized-stocks-lighter-perps-planned-crypto-agentic-trading-406918
- Robinhood Chain docs: https://docs.robinhood.com/chain/stock-tokens, https://docs.robinhood.com/chain/building-with-stock-tokens, https://docs.robinhood.com/chain/bridging, https://docs.robinhood.com/chain/contracts, https://docs.robinhood.com/chain/differences-from-ethereum, https://docs.robinhood.com/chain/lighter-domains, https://docs.robinhood.com/chain/stock-token-apis
- Robinhood Classic Stock Tokens FAQ: https://robinhood.com/eu/en/support/articles/stock-tokens-faq/
- Uniswap newsletter on Robinhood Chain: https://uniswap.substack.com/p/building-with-rwas
- Uniswap Trading API: https://developers.uniswap.org/docs/trading/swapping-api/supported-chains.md, https://developers.uniswap.org/docs/trading/swapping-api/faqs, https://developers.uniswap.org/docs/api-reference/create_swap_transaction, https://developers.uniswap.org/docs/trading/swapping-api/concepts/no-permit2-workflow
- UniversalRouter 2.0 and 2.1.1 sunset: https://developers.uniswap.org/docs/changelog/active-notifications/sunset-of-universal-router-2-0-and-2-1-1
- UniswapX on Robinhood Chain: https://github.com/Uniswap/UniswapX/blob/main/playbook/chains/robinhood.md
- Rialto docs: https://docs.rialto.xyz/llms.txt (swap API overview, authentication, router registries, requesting a quote, settlement modes, executing a quote, integrator fees, for liquidators, fees, what is a propAMM, how Rialto works), API reference https://github.com/rialto-plds/rialto-api-docs/blob/main/RIALTO_SWAP_API.md
- 0x: https://docs.0x.org/docs/introduction/supported-chains.md, https://docs.0x.org/docs/developer-resources/rate-limits.md, https://docs.0x.org/docs/introduction/faq.md, https://docs.0x.org/docs/introduction/api-issues.md, https://docs.0x.org/api-reference/evm-ap-is/swap/allowanceholder-getquote.md, https://docs.0x.org/evm/0x-swap-api/additional-topics/multi-fee-support.md, https://docs.0x.org/evm/0x-swap-api/additional-topics/about-the-rfq-system.md, https://github.com/0xProject/0x-settler, https://0x.org/post/robinhood-chain
- 1inch: https://business.1inch.com/portal/llms-full.txt, https://1inch.com/blog/post/1inch-lands-on-robinhood-chain
- KyberSwap: https://docs.kyberswap.com/kyberswap-solutions/kyberswap-aggregator/aggregator-api-specification/evm-swaps, https://ks-setting.kyberswap.com/api/v1/configurations/fetch?serviceCode=kyberswap
- Odos shutdown: https://thedefiant.io/news/defi/odos-to-shut-down-dex-aggregator-on-july-30
- Velora: https://developers.velora.xyz/llms-full.txt, https://www.velora.xyz/docs/resources/chains-and-contracts
- LI.FI: https://li.quest/v1/chains?chainTypes=EVM, https://li.quest/v1/tools?chains=4663, https://li.quest/v1/tokens?chains=4663, https://docs.li.fi/api-reference/rate-limits, https://docs.li.fi/faqs/fees-monetization.md, https://docs.li.fi/lifi-intents/architecture/overview
- Bebop: https://api.bebop.xyz/pmm/chains, https://api.bebop.xyz/pmm/robinhood/v3/tokens, https://docs.bebop.xyz/core-concepts/authentication.md, https://docs.bebop.xyz/core-concepts/settlement-smart-contracts.md, https://docs.bebop.xyz/core-concepts/monetization.md, https://docs.bebop.xyz/rfq-api/guides/router-migration-guide.md, https://github.com/bebop-dex/bebop-rfqa/blob/main/contracts/BebopRouter.sol
- Enso: https://docs.enso.build/pages/build/reference/supported-networks.md, https://docs.enso.build/pages/build/reference/deployments.md, https://docs.enso.build/pages/build/reference/fees.md, https://docs.enso.build/pages/build/reference/routing-strategies.md, https://github.com/EnsoBuild/shortcuts-client-contracts/blob/main/src/router/EnsoRouter.sol
- CoW Protocol: https://docs.cow.fi/governance/fees/partner-fee
- Arcus in Robinhood Wallet: https://theblock.co/news/business/2026-10-01-robinhood-wallet-integrates-arcus-rfq-system-for-stock-token-swaps-417394
- Morpho: https://github.com/morpho-org/bundler3/blob/main/src/adapters/ParaswapAdapter.sol, https://docs.morpho.org/learn/concepts/bundles/, https://docs.morpho.org/developers/contracts/bundles/
- Euler swap periphery: https://raw.githubusercontent.com/euler-xyz/evk-periphery/master/docs/swaps.md
- Contango executors: https://github.com/contango-xyz/core-v2/blob/main/src/utils/SpotExecutor.sol, https://github.com/contango-xyz/core-v2/blob/main/src/utils/SimpleSpotExecutor.sol
- HIMS weekend squeeze: https://defiprime.com/tokenized-stock-float-squeeze
- Pool TVL: DexScreener API `https://api.dexscreener.com/latest/dex/tokens/{address}`, 2026-10-13
- Live quotes: V4Quoter `0x8dc1…8f94` and Chainlink feeds on 4663; KyberSwap `aggregator-api.kyberswap.com/robinhood`; Velora `api.paraswap.io/prices?network=4663`; Rialto `rialto-trade-api.rialto.xyz/tokens/search`; 2026-10-13 05:09 to 05:25 UTC
