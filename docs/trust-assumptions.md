# Trust assumptions

What skate9's off-chain code trusts, and what it doesn't. Auditors: findings that only hold when a configured RPC lies are covered here and are accepted, unless the same code also misbehaves with honest RPCs.

## Live versions

Account v12 is live on both testnets since 2026-11-08: Robinhood Chain Testnet (46630) factory `0x2c96372116e6Ce5a88139eCE2E249f44799a65c5` and Base Sepolia (84532) factory `0x086bA23888C612Ab5304AaA5CE0799bf99034Bc3`. v11 and older are retired: positions there can be reduced, closed and moved into v12, but not opened or added to. `contracts/deployments/<chainId>.json` is the record. The contract sources in this repo are the deployed account v12. The v11 sources are at commit `0d62ecb` (`git show 0d62ecb:contracts/src/SkateAccount.sol`). Where this page says "from v11", older accounts work as before.

## RPC providers

An RPC provider is the service the keeper, the worker and the app ask for chain data. Each path trusts them differently.

- **Signing.** The keeper reads nonces, gas, fees and any state it signs over from its first-party RPC only (`KEEPER_RPC_URL`, or the first `TESTNET_RPC_URL` entry). It signs locally with the chain id fixed by its config (`apps/worker/src/keeper/send.ts`), so no RPC can pick the chain a transaction is valid on. The SDK's signing scripts use a transport bound the same way (`packages/sdk/scripts/testnet-rpc.ts`). Base Sepolia is the exception: its own public RPC refuses Cloudflare's traffic about half the time, so the Base keeper reads and sends through every listed RPC in turn. The chain id is still fixed locally, so a provider there can delay or censor the mirror's transactions but can't redirect them. A Base mainnet keeper needs a first-party RPC first.
- **Mainnet values copied into testnet transactions.** Feed rounds, the vault rate and everything the Base mirror copies need two configured readers to agree, and pass plausibility bounds. A value without that agreement isn't copied that run.
- **Authorization decisions.** An alert sign-up's smart-wallet signature (ERC-1271) is checked on the chain's own RPC, or on two other configured RPCs that agree. On Robinhood Chain it is never checked on the keeper's private RPC. On Base Sepolia the read and signing lists are the same public RPCs, so the check can use one the keeper also signs through.
- **Display and public reads.** Public HTTP routes, the alert job's health reads and the browser's reads trust the configured RPC list. The operator chose those providers, and a provider that lies is outside the threat model. The mitigation before mainnet is a private keyed RPC. What is fixed is everything that goes wrong with honest providers: a provider on the wrong chain is refused (the worker asks each one its chain id before reading from it), reads from providers at different heights aren't mixed, values have bounds, a partial read is shown as incomplete, and a safety check that can't be read holds fills and trims instead of passing.
- **The browser's own RPC.** A user-set RPC (`skate9:rpc:<chainId>` in localStorage) is the user's choice, like a wallet's network setting. It is refused when it answers for another chain.

## Roles

- **Owner** of each factory: the deployer on testnet, a timelock on mainnet. It lists markets, sets guards and fees (rises wait `FEE_DELAY`), schedules holiday closures and names successors (they wait `SUCCESSOR_DELAY`). It can't move funds or upgrade accounts. These owner settings take effect at once and reach positions and orders that already exist:
  - `setKeeper`: who fills every live chunk order.
  - `setRouter` and `setSpender`: which contracts accounts send swap inputs to and approve.
  - `setPreLiquidation`: the trim contract for a market. Anyone's `syncTrims` then authorizes it on every account in that market. The factory takes only a contract Morpho's PreLiquidation factory made for that market and oracle, with gentle bounds, so it can't list a harmful one.
  - `setPredecessor`: which older accounts can move positions in.
  - `setGuard`: a market's price guard (feed ages, premium, pool, session).
  - `delist` (or `setMarket` with the market unlisted): stops new opens on a market, and each live chunk order there ends at its next fill, with its deposit refunded. Positions can still be reduced, repaid and closed. The guardian can delist too.
  - `setClosures`: replaces the holiday list. Keeper fills on stock markets stop in each closure and once the list runs out, so an empty list stops them at once.
  - `setGuardian`: who may take risk away at once (below).
  - `setFeeRecipient`: where every fee goes from the next trade, live orders' fills included.
- **Successor**: the owner's account on the next version, once the owner moves on (`authorizeSuccessor` on the old account, after the factory has named that version for `SUCCESSOR_DELAY`). It then holds a Morpho permission over every market of the old account, not only the one being moved, and the old factory takes the new factory's `isAccount` and the new account's `owner()` as proof that it is the same owner's account. A v11 account uses it only in `migrate`, and from v12 also in `migrateMarket`; only the new account's owner can call either. The permission stays after the moves until the owner takes it back with `revokeSuccessor()` on the old account; no account version takes it back on its own. Portfolio offers it once the old account is empty, and anyone can send it once the factory stops naming that version.
- **Owner and keeper together** can take up to an order's tolerance on each chunk fill, plus however far the oracle sits above the market (a feed that stops in session). That is the bound on what a compromised keeper costs a live order.
- **Keeper**: a key-held address with no code. It fills chunk orders within each order's guard, runs trims within the trim contract's bounds, and copies feeds and rates on testnet.
- **Guardian**: may only take risk away at once (delist, stop the keeper, cancel a successor or a predecessor). None is named on testnet yet.

## Issuers and bridges

Listed collateral carries its issuer's powers, which skate9 can't limit:

- **Stock tokens**: the issuer can pause, blocklist and seize. A seizure burns from Morpho, which leaves the last holders of that collateral short.
- **spUSDG**: Spark's vault is upgradeable, and its share rate is the market's oracle. Nothing independent checks it.
- **cbBTC and syrupUSDG on Robinhood Chain**: bridged by CCIP, whose mint authority can mint them.
- **Base stock tokens (B20)**: carry corporate actions in `multiplier()`, which nothing on chain reads. No Base mainnet stock market is listed until Coinbase or Chainlink confirm whether the feeds price one token or one share. Base's Coinbase feeds also stop on Friday around 20:00 UTC, four hours before the factory's weekend close. A Base mainnet listing needs a session close that matches the feed. On the Base Sepolia mirror the worker stops fills from Friday 20:00 UTC.

## Testnet only

The testnets use mock feeds, tokens, a mock Spark vault and, on Base Sepolia, a mirror router whose quotes the keeper sets. Nothing on chain bounds the prices the keeper writes there, and the faucets have no limit, so anyone can borrow a testnet market's spare liquidity. If the keeper key leaks, replace it on the factories and the mocks, and reset the mock prices. None of this exists on mainnet, where the feeds are Chainlink's and the tokens their issuers'.

## Exits when the price is wrong

A sale may clear at most 20% under the oracle (`MAX_SELL_TOLERANCE_BPS`). When the oracle is stale and too high by more than that, the one-transaction sale exit refuses, by design: a waiver that let a sale clear at any price is exactly what a sandwich or a bad route needs. The price-free exit is always there: repay the debt from the wallet, then withdraw the collateral (`repay`, which needs no price). The app offers it.

When the oracle can't price at all (it reverts or answers zero), the app still lists that market's positions, marked as having no price, with two exits: repay and close from the wallet, or sell the whole position (not on vault markets such as spUSDG). With no oracle value to hold it to, that sale is bounded only by the quote less slippage, and from v9 the account takes skate9's fee in collateral. A market that can't be read or priced doesn't hide the others.

## Tokens parked in a router

Anyone can send tokens to UniversalRouter or SkateVaultRouter. Buys and sales of a set amount settle exactly what the payer sent and sweep the rest back, so parked tokens can't join them. A whole account close on a pool still settles the router's whole balance, since its size is fixed only when it lands (a trim can land first). Parked collateral would join that sale and can drag it under the route's per-unit price floor, so the app first sweeps it to the user's wallet. Anyone can do that, and whoever parked it loses it. The sweep and the close are two transactions: collateral parked again between them can still revert the close, which then needs another sweep (the parker loses that too). From v11, with the vault router it deploys, an Earn close sells exactly what the account approves, and shares parked there go back to the caller. A v10 account's Earn close still redeems them too, so the app first clears them with a small redeem from the wallet, which hands the rest back as shares.

## Holiday calendar

Keeper fills on stock markets stop on weekends and on the closures the factory lists (`setClosures`). From v10 they also stop once the list runs out (`calendarEnd`, now 25 Dec 2027 02:00 UTC). The worker warns the operator daily from 30 days before. Refresh it with `script/SetClosures.s.sol` (README, "Holiday closures"). From v11 the factory refuses closures that start at 0, last over 4 days or end more than 730 days ahead, so one bad entry can't freeze stock markets or switch the calendar's fail-closed off, and it refuses new chunk orders on stock markets once the calendar has run out.

The app gives a chunk order on a stock market time to finish over closures. Its deadline is 72 hours, or later if the order needs it to see enough open session for its fills plus a day, but at most 7 days and never past `calendarEnd`. When that can't fit, or the calendar or the market's guard can't be read, the app doesn't place the chunks and offers one trade instead.

## Changing a market's pool

From v11, a chunk order placed under one guard pool ends, with its deposit refunded, at its next fill once the guard in force names a different pool or none. An old pool that empties can't then block an order's fills. Change a listed market's pool when it has no live orders, or tell their owners first.

## Moving between markets

From v12 an owner can move a whole position to another listed market with the same collateral and loan token (`migrateMarket`), for a better rate or because a market is closing. One example is from Galaxy's NVDA/USDG market to Thesis's. It runs in one transaction on a Morpho flash loan. Only the owner can start one: neither the factory owner, the guardian nor the keeper can move a position. The target must be listed and the position must land under the owner's LTV ceiling and the trim line. There is no price-freshness check, so moves work over weekends. To fit a lower LLTV, the move can pay the debt down with the owner's USDG or collateral, or sell some collateral. That sale has the same oracle floor and fee as any other. If trims were off for the moved position, they stay off on the target, unless the account already owes on the target. In that case the target keeps its own trims setting. Collateral alone doesn't count: anyone can add some to any position.

The moves run in a second fixed contract, `SkateAccountMoves`. Each account reaches it through its fallback by delegatecall, so the code acts on the account's own storage and positions. Its address is an immutable of the account implementation, set when the factory is built and checked against the factory's Morpho. Like the account, it can't be upgraded or replaced, and it holds nothing. Calling it directly reverts.
