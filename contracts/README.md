# skate9 contracts

Foundry project for skate9's own contracts, the testnet mocks, and the deploy scripts. The repo's [README](../README.md) covers deploying, keys and roles.

## What's here

| Path | What |
|---|---|
| `src/SkateAccountFactory.sol` | Deploys one account per wallet and holds the settings every account reads: listed markets, fees, price guards, routers, trim contracts, the keeper, the guardian |
| `src/SkateAccount.sol` | The per-wallet account: holds the wallet's Morpho positions, takes skate9's fee, runs chunk orders, lets gentle trims in |
| `src/SkateAccountMoves.sol` | The account's moves (v12): `migrate` moves a position in, `migrateMarket` moves one to another market. Reached through the account's fallback by delegatecall |
| `src/SkateAccountCore.sol` | What the account and its moves share: storage, events, errors, the lock |
| `src/SkateVaultRouter.sol` | Buys and sells vault collateral (spUSDG) for accounts |
| `src/mocks/` | Testnet only: mock tokens, feeds, the market maker and the Spark vault stand-in |
| `script/` | Deploys. `SkateSystem.sol` holds the shared settings |
| `deployments/` | Addresses per chain. `46630.json` is Robinhood Chain Testnet |
| `lib/` | Morpho, Uniswap and OpenZeppelin, unmodified |

Every exit works without the app: [docs/exit-without-skate9.md](../docs/exit-without-skate9.md) has the direct calls.

## Build and test

```bash
./install-deps.sh
forge build
forge test
RH_TESTNET_RPC_URL=https://rpc.testnet.chain.robinhood.com forge test --match-contract SkateForkTest   # fork tests; skipped without the URL
```

## Verifying on the explorer

No skate9 contract is verified yet. Verify from the commit that deployed it, with its build profile:

- via-IR, `evm_version = "cancun"`, `bytecode_hash = "none"`;
- `SkateAccount.sol` and `SkateAccountMoves.sol`, and everything that compiles them (the factory too), at 200 optimizer runs; the rest at 999,999;
- `SkateVaultRouter`: the deployed build is the 200-run one.

```bash
forge verify-contract <address> src/SkateAccountFactory.sol:SkateAccountFactory \
  --verifier blockscout --verifier-url https://explorer.testnet.chain.robinhood.com/api/ \
  --constructor-args <abi-encoded args> --watch
```
