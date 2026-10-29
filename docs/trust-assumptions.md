# Trust assumptions

What skate9's off-chain code trusts, and what it doesn't. Auditors: findings that only hold when a configured RPC lies are covered here and are accepted, unless the same code also misbehaves with honest RPCs.

## Live versions

Account v10 is live on both testnets since 2026-10-29: Robinhood Chain Testnet (46630) factory `0xb6Bf656C454761613Ce2B86a5C785f8196957583` and Base Sepolia (84532) factory `0x91bb0794076E665123a6171dF79307DFDF61afb7`. v9 and older are retired: positions there can be reduced, closed and moved into v10, but not opened or added to. `contracts/deployments/<chainId>.json` is the record. The contract sources in this repo are the deployed v10.

## RPC providers

An RPC provider is the service the keeper, the worker and the app ask for chain data. Each path trusts them differently.

- **Signing.** The keeper reads nonces, gas, fees and any state it signs over from its first-party RPC only (`KEEPER_RPC_URL`, or the first `TESTNET_RPC_URL` entry). It signs locally with the chain id fixed by its config (`apps/worker/src/keeper/send.ts`), so no RPC can pick the chain a transaction is valid on. The SDK's signing scripts use a transport bound the same way (`packages/sdk/scripts/testnet-rpc.ts`).
- **Mainnet values copied into testnet transactions.** Feed rounds, the vault rate and everything the Base mirror copies need two configured readers to agree, and pass plausibility bounds. A value without that agreement isn't copied that run.
- **Authorization decisions.** An alert sign-up's smart-wallet signature (ERC-1271) is checked on the chain's own RPC, or on two other configured RPCs that agree. It is never checked on the keeper's private RPC.
- **Display and public reads.** Public HTTP routes, the alert job's health reads and the browser's reads trust the configured RPC list. The operator chose those providers, and a provider that lies is outside the threat model. The mitigation before mainnet is a private keyed RPC. What is fixed is everything that goes wrong with honest providers: a provider on the wrong chain is refused, reads from providers at different heights aren't mixed, values have bounds, and a partial read is shown as incomplete.
- **The browser's own RPC.** A user-set RPC (`skate9:rpc:<chainId>` in localStorage) is the user's choice, like a wallet's network setting. It is refused when it answers for another chain.

## Roles

- **Owner** of each factory: the deployer on testnet, a timelock on mainnet. It lists markets, sets guards and fees (rises wait `FEE_DELAY`), schedules holiday closures and names successors. It can't move funds or upgrade accounts.
- **Keeper**: a key-held address with no code. It fills chunk orders within each order's guard, runs trims within the trim contract's bounds, and copies feeds and rates on testnet.
- **Guardian**: may only take risk away at once (delist, stop the keeper, cancel a successor). None is named on testnet yet.

## Holiday calendar

Keeper fills on stock markets stop on weekends and on the closures the factory lists (`setClosures`). From v10 they also stop once the list runs out (`calendarEnd`, now 25 Dec 2027 02:00 UTC). The worker warns the operator daily from 30 days before. Refresh it with `script/SetClosures.s.sol` (README, "Holiday closures").
