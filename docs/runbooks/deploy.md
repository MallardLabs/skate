# Runbook: deploying to a mainnet

What a mainnet launch takes with the scripts that exist today, in order, with the check after each step. Written from the code at `5f871ed`; nothing has been deployed to a mainnet yet. A step with no script says **Gap**: don't improvise one during a launch, write and test it first.

Line references are to `contracts/src/SkateAccountFactory.sol` unless a file is named. Every `cast call` below is read-only. Set these first:

```bash
export ETH_RPC_URL=<the chain's RPC>
export FACTORY=<accountFactory, from step 3>
export TIMELOCK=<the owner timelock, from step 1>
export ZERO=0x0000000000000000000000000000000000000000000000000000000000000000
```

## 0. The roles

Decided on 9 Dec 2026. Which people sign for each Safe, and its threshold, are set when the Safes are made (step 1).

| Role | What the code requires | Decided |
|---|---|---|
| Owner | Off the testnets, a contract that answers `getMinDelay()` with at least 7 days, not a key and not an EIP-7702 delegated key (`checkMainnetRoles`, `contracts/script/DeployAccounts.s.sol:152-162`) | A TimelockController with a 7-day delay and no admin. The owner Safe is its only proposer and executor. A separate cancel Safe can also cancel (step 1) |
| Guardian | Non-zero off the testnets (`DeployAccounts.s.sol:154`). It is the only role that acts at once | A Safe of its own, with no signer key shared with the owner Safe, and a threshold its signers can meet within the hour. Its calls only take risk away, so speed matters more than a high threshold |
| Fee recipient | Non-zero off the testnets (`DeployAccounts.s.sol:153`) | The owner Safe, which serves as the treasury. Never a key |
| Keeper | A key with no code (`DeployAccounts.s.sol:59`), read from the deployment file's `keeper` | A fresh key, used only by the mainnet keeper worker (step 11) |
| Deployer | Any key. It owns the factory until the timelock accepts ownership (step 7) | A fresh hardware-wallet key used for nothing else. It stays the owner for the 7 days the handover takes, so it goes offline once steps 3, 5 and 7's batch are sent |
| Canceller | Not a factory role: the timelock's `CANCELLER_ROLE` | The owner Safe (as proposer) and a cancel Safe with cold keys. It has 7 days to cancel a call scheduled by a compromised owner Safe, so it can be slow. A hot key here could cancel everything, so it is not the guardian |

Only one skate9 contract has an owner on mainnet: `SkateAccountFactory` (`owner`, :129). Each account belongs to its wallet for good. `SkateAccountMoves`, `SkateVaultRouter`, Morpho's `PreLiquidationFactory` and the PreLiquidation contracts it makes have no owner. Morpho, its oracles and IRM, Uniswap and the tokens aren't ours. The mocks and their owners exist only on testnets: every script path that deploys them refuses elsewhere (`requireTestnet`, `contracts/script/SkateSystem.sol:130`).

## 1. Safes and the timelock (Gap: no script)

Create the owner, guardian and cancel Safes with Safe's own tools. Deploy OpenZeppelin's `TimelockController(minDelay, proposers, executors, admin)` (from the copy Bundler3 pins, `lib/bundler3/lib/openzeppelin-contracts/contracts/governance/TimelockController.sol`) with `minDelay` 604800 (7 days) and the owner Safe as the only proposer and executor. Proposers also get the canceller role. To add the cancel Safe, pass the deployer as `admin`, then have the deployer call `grantRole(CANCELLER_ROLE, <cancel Safe>)` and `renounceRole(DEFAULT_ADMIN_ROLE, <deployer>)`. The timelock then administers itself. Nothing in the repo deploys either.

Check:

```bash
cast call $TIMELOCK "getMinDelay()(uint256)"                                                    # >= 604800
cast call $TIMELOCK "hasRole(bytes32,address)(bool)" $(cast keccak "PROPOSER_ROLE") <owner Safe>   # true
cast call $TIMELOCK "hasRole(bytes32,address)(bool)" $(cast keccak "EXECUTOR_ROLE") <owner Safe>   # true
cast call $TIMELOCK "hasRole(bytes32,address)(bool)" $(cast keccak "CANCELLER_ROLE") <owner Safe>  # true
cast call $TIMELOCK "hasRole(bytes32,address)(bool)" $(cast keccak "CANCELLER_ROLE") <cancel Safe> # true
cast call $TIMELOCK "hasRole(bytes32,address)(bool)" $ZERO <deployer>                              # false: no admin
```

## 2. The deployment file (Gap: no script)

`DeployAccounts` reads `contracts/deployments/<chainId>.json`. No script writes one for a mainnet: `DeploySkate` and `DeployBaseTestnet` deploy mocks and refuse off the testnets. Write it by hand with the keys `loadDeployment` and `loadMarketAt` read (`contracts/script/SkateSystem.sol:855`, `:1016`): `chainId`, `morpho`, `adaptiveCurveIrm`, `bundler3`, `generalAdapter1`, `wNative`, `oracleFactory`, `usdg` (the loan token: USDC on Base), `usdgFeed`, `poolManager`, `v4Quoter`, `universalRouter`, `keeper`, `deployer`, `deployedAtBlock`, and under `markets.<key>` for each market: `collateralToken`, `feed`, `oracle`, `id`, `lltv`, `vault`, and for a pool `poolFee`, `poolTickSpacing` and `poolHooks`.

Two script gaps to fix before the mainnet run:

- `loadDeployment` reads `poolManager`, `v4Quoter` and `universalRouter` only when the file has a `marketMaker` key (`SkateSystem.sol:865`). A mainnet file has no market maker, so `deployAccountFactory` stops at "no Uniswap PoolManager" (`SkateSystem.sol:321`).
- The price guard's settings come from the collateral's symbol (`accountGuard`, `SkateSystem.sol:282`). Any symbol but cbBTC, WETH, LAB and the four Earn tokens counts as a stock (`isStock`, `:275`): keeper fills only in the US session and a 100-hour feed age. A Base crypto market on another token would be set up as a stock.

Off the testnets, every market priced by feeds needs an initialized, hookless Uniswap v4 pool of its two tokens, or it can't be listed (`setGuard` :776-782, :790; `listAccountMarket`, `SkateSystem.sol:399`). Check each market against Morpho and its oracle:

```bash
cast call <morpho> "idToMarketParams(bytes32)(address,address,address,address,uint256)" <id>   # the file's loan token, collateral, oracle, IRM, LLTV
cast call <oracle> "price()(uint256)"                                                          # answers, non-zero
```

## 3. Deploy the factory

Simulate first (the same command without `--broadcast`) and read the log. Then:

```bash
cd contracts
FINAL_OWNER=$TIMELOCK GUARDIAN=<guardian> FEE_RECIPIENT=<fee recipient> LIST_LATER=true \
  forge script script/DeployAccounts.s.sol --rpc-url $ETH_RPC_URL --broadcast --slow \
  --account <deployer keystore> --sender <deployer> --verify <verifier flags, step 4>
```

In one broadcast (`deployAccountFactory`, `contracts/script/SkateSystem.sol:306-343`) it deploys:

- Morpho's `PreLiquidationFactory` (`SkateSystem.sol:308`);
- the moves module (`SkateSystem.sol:84-89`);
- the factory, which deploys the account implementation (`SkateAccountFactory.sol:270`), with `FEE_DELAY` and `SUCCESSOR_DELAY` of 7 days (`SkateSystem.sol:119-127`).

Then it sets the keeper and sends the NYSE closures that haven't ended (`SkateSystem.sol:326-328`). For each market it sets the price guard, the fee (unlisted, from `LIST_LATER`) and a PreLiquidation contract for trims (`listAccountMarket`, `SkateSystem.sol:394-417`). It allows UniversalRouter (`SkateSystem.sol:332`), names the guardian and offers ownership to `FINAL_OWNER` (`DeployAccounts.s.sol:119-120`), and writes the addresses to the deployment file.

The script deploys its own copy of Morpho's audited `PreLiquidationFactory`. Decided: use the official one where Morpho has deployed it, and our own copy only on a chain where it hasn't. On Base that is `0x8cd16b62E170Ee0bA83D80e1F80E6085367e2aef`, which `DeployBaseMainnet` uses ([base-mainnet.md](../base-mainnet.md)). `DeployAccounts` needs a change to take one (Gap: the variant that does is used only when replacing a version).

Check:

```bash
cast call $FACTORY "owner()(address)"                  # the deployer, until step 7
cast call $FACTORY "pendingOwner()(address)"           # the timelock
cast call $FACTORY "guardian()(address)"
cast call $FACTORY "keeper()(address)"
cast call $FACTORY "feeRecipient()(address)"
cast call $FACTORY "FEE_DELAY()(uint256)"              # 604800
cast call $FACTORY "SUCCESSOR_DELAY()(uint256)"        # 604800
cast call $FACTORY "MORPHO()(address)"
cast call $FACTORY "POOL_MANAGER()(address)"           # the chain's v4 PoolManager
cast call $FACTORY "PRE_LIQUIDATION_FACTORY()(address)"
cast call $FACTORY "isRouter(address)(bool)" <UniversalRouter>   # true
cast call $FACTORY "calendarEnd()(uint256)"            # the last NYSE closure's end
export IMPL=$(cast call $FACTORY "IMPLEMENTATION()(address)")
cast call $IMPL "FACTORY()(address)"                   # $FACTORY
cast call $IMPL "MOVES()(address)"                     # accountMoves in the file
cast call $IMPL "owner()(address)"                     # 0x000000000000000000000000000000000000dEaD
cast call <accountMoves> "MORPHO()(address)"           # the chain's Morpho
```

For each market (`MP` is `"(loanToken,collateralToken,oracle,irm,lltv)"`, `ID` its id):

```bash
cast call $FACTORY "marketConfig(bytes32)(bool,uint16,uint16,uint40,bool)" $ID     # false, 0, the fee, about now + 7 days, true
cast call $FACTORY "guardOf(bytes32)((uint32[4],uint16,uint128,bytes32,bool,bool))" $ID   # ages, premium, min chunk, pool, session, pause probe
cast call $FACTORY "preLiquidationOf(bytes32)(address)" $ID
cast call $FACTORY "trimmerFor((address,address,address,address,uint256))(address)" "$MP"  # the same address: the factory accepts it
```

## 4. Verify on the explorer

With the build profile in [contracts/README.md](../../contracts/README.md): via-IR, `evm_version = "cancun"`, `bytecode_hash = "none"`, 200 optimizer runs for `SkateAccount`, `SkateAccountMoves`, the factory and `SkateVaultRouter`, from the commit that deployed them. `--verify` in step 3 tries every contract it deployed. Robinhood Chain's explorer is Blockscout (`--verifier blockscout --verifier-url https://robinhoodchain.blockscout.com/api/`); on Base, Basescan (`--verifier etherscan`, with an `ETHERSCAN_API_KEY`). No skate9 contract has been verified on any explorer yet, testnets included, so this has never been rehearsed. By hand:

```bash
forge verify-contract $FACTORY src/SkateAccountFactory.sol:SkateAccountFactory <verifier flags> --watch \
  --constructor-args $(cast abi-encode "constructor(address,address,address,address,uint256,uint256,address,address)" \
    <morpho> <deployer> <fee recipient> <PreLiquidationFactory> 604800 604800 <PoolManager> <accountMoves>)
forge verify-contract $IMPL src/SkateAccount.sol:SkateAccount <verifier flags> --watch \
  --constructor-args $(cast abi-encode "constructor(address,address,address)" <morpho> $FACTORY <accountMoves>)
forge verify-contract <accountMoves> src/SkateAccountMoves.sol:SkateAccountMoves <verifier flags> --watch \
  --constructor-args $(cast abi-encode "constructor(address)" <morpho>)
forge verify-contract <vaultRouter> src/SkateVaultRouter.sol:SkateVaultRouter <verifier flags> --watch
```

The factory's constructor takes the deployer as `owner_`. `PreLiquidationFactory` and its PreLiquidation contracts are Morpho's code, built at their own compiler version through `src/deps/PreLiquidationDeps.sol`.

Check: the explorer shows each contract's source as verified.

## 5. The vault router (Robinhood Chain, for Earn)

A fresh deployment file has no vault router, so step 3 allowed none. While the deployer still owns the factory (the script requires it, `contracts/script/DeployVaultRouter.s.sol:21`):

```bash
forge script script/DeployVaultRouter.s.sol --rpc-url $ETH_RPC_URL --broadcast \
  --account <deployer keystore> --sender <deployer> --verify <verifier flags>
```

Check:

```bash
cast call $FACTORY "isRouter(address)(bool)" <vaultRouter>    # true
cast call $FACTORY "isSpender(address)(bool)" <vaultRouter>   # true
```

and the file records `vaultRouter` and `"vaultRouterPull": true`.

## 6. List the markets once their fees are in force

A market's first fee applies `FEE_DELAY` after it is set, so step 3 left every market unlisted.

Decided: the timelock lists them, in the same batch that accepts ownership (step 7). The owner Safe schedules that batch right after steps 3 and 5. It runs 7 days later, when the fees are in force, so launch day is 7 days after the deploy and the deployer sends nothing after step 5. Gap: no script prints the batch's calldata yet. `SkateBaseMainnetFork` builds it and runs it through a real TimelockController (`test_timelockListsOnceFeesAreInForce`).

The fallback, if the batch isn't ready: seven days after step 3, while the deployer still owns the factory:

```bash
forge script script/ListAccountMarkets.s.sol --rpc-url $ETH_RPC_URL --broadcast --account <deployer keystore> --sender <deployer>
```

It lists each market whose fee is in force and leaves the rest. `FORCE=true` lists them anyway, fee-free until the fee applies. Check for each market:

```bash
cast call $FACTORY "isListed(bytes32)(bool)" $ID    # true
cast call $FACTORY "feeBps(bytes32)(uint16)" $ID    # 10 on longs, 1 on Earn
```

If ownership has already moved (step 7), `ListAccountMarkets` can't send the calls and doesn't print them (Gap). Schedule `setMarket((address,address,address,address,uint256),bool,uint16)` with `"$MP" true <fee>` for each market through the timelock, as in step 7.

## 7. Hand ownership to the timelock

Step 3 called `transferOwnership(FINAL_OWNER)` (:857), so the timelock is `pendingOwner`. It takes ownership by calling `acceptOwnership()` (:862), and like every timelock call that waits its delay:

```bash
export DATA=$(cast calldata "acceptOwnership()")
export SALT=$(cast keccak "skate9 accept ownership $FACTORY")
export DELAY=$(cast call $TIMELOCK "getMinDelay()(uint256)")
# The owner Safe sends this to $TIMELOCK:
cast calldata "schedule(address,uint256,bytes,bytes32,bytes32,uint256)" $FACTORY 0 $DATA $ZERO $SALT $DELAY
# Once DELAY has passed, an executor sends this to $TIMELOCK:
cast calldata "execute(address,uint256,bytes,bytes32,bytes32)" $FACTORY 0 $DATA $ZERO $SALT
```

Check:

```bash
export OP=$(cast call $TIMELOCK "hashOperation(address,uint256,bytes,bytes32,bytes32)(bytes32)" $FACTORY 0 $DATA $ZERO $SALT)
cast call $TIMELOCK "isOperationReady(bytes32)(bool)" $OP   # true once the delay has passed
cast call $FACTORY "owner()(address)"                       # after execute: the timelock
cast call $FACTORY "pendingOwner()(address)"                # after execute: 0x0
```

As decided in step 6, send it as one batch with the listings: `scheduleBatch` and `executeBatch` take the same arguments with arrays, and `acceptOwnership` goes first, so the timelock owns the factory before it lists. Schedule it right after steps 3 and 5, which need the deployer as owner. Until it executes, the deployer key holds every owner power at once, for at least 7 days: keep it offline, and watch for the factory's `OwnershipTransferStarted` event, since another `transferOwnership` from the deployer replaces the pending owner. If ownership was offered to the wrong address, the deployer sends `transferOwnership(<timelock>)` again before anyone accepts.

From here every owner call goes through the timelock the same way: `DATA=$(cast calldata "<function>" <args>)`, schedule, wait the delay, execute. Allow the delay plus signing time for anything the owner must do.

## 8. The guardian

Step 3 named it (`setGuardian`, :756). Check it, and rehearse each of its calls as a simulation from its address (`cast call --from` changes nothing):

```bash
cast call $FACTORY "guardian()(address)"
cast call --from <guardian> $FACTORY "delist((address,address,address,address,uint256))" "$MP"   # no revert
cast call --from <guardian> $FACTORY "setKeeper(address)" 0x0000000000000000000000000000000000000000
```

A later change goes through the timelock: `DATA=$(cast calldata "setGuardian(address)" <new guardian>)`.

## 9. The holiday calendar

Step 3 sent every NYSE closure in `nyseClosures` (`contracts/script/NyseCalendar.sol:12`) that hadn't ended. Today the list runs through 24 Dec 2027, so `calendarEnd` is 25 Dec 2027 02:00 UTC. From `calendarEnd`, keeper fills on stock markets stop until a new list lands (`sessionClosed`, `SkateAccountFactory.sol:449`), and new chunk orders there are refused (`checkOrder`, `SkateAccountFactory.sol:544`). Check:

```bash
cast call $FACTORY "calendarEnd()(uint256)"
cast call $FACTORY "closures()((uint40,uint40)[])"
cast call $FACTORY "sessionClosed()(bool)"
```

To refresh it, add the next year's NYSE holidays and early closes to `nyseClosures`. `setClosures` (:737) replaces the whole list and refuses more than 16 closures (`MAX_CLOSURES`), one longer than 4 days, one starting at 0 and one ending more than 730 days ahead. Then run the script from any address but the owner's:

```bash
forge script script/SetClosures.s.sol --rpc-url $ETH_RPC_URL --sender <any address>
```

Run by anyone but the owner, it prints the `setClosures` calldata instead of sending it (`contracts/script/SetClosures.s.sol:24-27`). Schedule that through the timelock so it lands well before `calendarEnd`, and check `calendarEnd()` after it executes. The worker warns the operator daily from 30 days before `calendarEnd` (`apps/worker/src/chunks/run.ts:438`), but only on chains it runs (step 11).

On Base, the list doesn't cover Coinbase's feeds stopping on Friday about 20:00 UTC, four hours before the factory's weekend close: [audit-scope.md](../audit-scope.md), S-13 and T-01.

Decided: Base launches with its crypto markets only (cbBTC, WETH, cbXRP, cbETH), which trade all week. NVDAc and GOOGLc are set up unlisted and list only once three things hold:
- the price guard can read the pool where they trade (today it reads only hookless v4 pools: [base-mainnet.md](../base-mainnet.md), "Needs a change");
- the Friday stop is handled;
- their Morpho markets have USDC to lend (NVDAc had $75 borrowable on 9 Dec 2026).

## 10. The SDK and the web app

```bash
pnpm --filter @skate/sdk sync-deployments    # deployments/<chainId>.json into packages/sdk/src/deployments.generated.ts
```

Gap: the SDK knows Robinhood Chain mainnet only as a chain the app reads (`packages/sdk/src/chains.ts:16`) and has no Base mainnet chain (8453 has only a log-scan profile, `:97`). The app needs both as trading chains before it can use a mainnet deployment.

Deploy the web app from a clean commit:

```bash
pnpm --filter @skate/web run deploy
```

It builds with `SKATE_RELEASE=1`, which refuses anything but a clean commit (`apps/web/vite.config.ts:188-200`), then runs `wrangler deploy` for the `skate` worker (`apps/web/wrangler.jsonc`). Build env: `VITE_FUNDING_API_URL` and `VITE_ROBINHOOD_RPC_URL` must be public https URLs (`vite.config.ts:198-199`) and ship in the bundle, so neither may carry a key; `VITE_WALLETCONNECT_PROJECT_ID`.

Check: open the site and read `document.documentElement.dataset.build` in the browser console. It is the commit you deployed (`apps/web/src/main.tsx:22-23`).

## 11. The worker (Gap: no mainnet keeper)

The worker's keeper runs on Robinhood Chain testnet and Base Sepolia only (`KEEPER_CHAINS`, `apps/worker/src/keeper/chains.ts:107`). On a mainnet, nothing fills chunk orders, runs trims, syncs trim permissions, sends liquidation alerts or warns about the calendar until a mainnet chain is added there, with:

- a first-party RPC to sign through ([trust-assumptions.md](../trust-assumptions.md), "RPC providers");
- the testnet steps off: feed copies, vault rates, the rate keeper and the Base mirror;
- on Base, a fee bump for a stuck send (open in the last internal review).

Decided: mainnet runs in its own worker. It is the same code deployed under another name, with its own keeper keys, KV namespace and signing RPC, so a testnet bug, a stuck lease or a testnet key never touches mainnet.

Until then, exits work without it, anyone can run a trim through the PreLiquidation contract, and live chunk orders end at their deadline (`expireOrder`, anyone). What exists for the worker's deploy once that is done:

```bash
cd apps/worker
pnpm exec wrangler secret put KEEPER_PK                # trims, and fills unless KEEPER_FILL_PK is set
pnpm exec wrangler secret put KEEPER_FILL_PK           # optional: chunk fills' own key; then the factory's keeper is its address
pnpm exec wrangler secret put KEEPER_RPC_URL           # the private RPC the keeper signs through
pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN       # alerts, with TELEGRAM_WEBHOOK_SECRET (README, "Liquidation alerts")
pnpm exec wrangler secret put TELEGRAM_WEBHOOK_SECRET
pnpm exec wrangler deploy
```

The key that fills must be the factory's `keeper()`. Vars live in `apps/worker/wrangler.jsonc`: the RPC lists, `KEEPER_ALERT_CHAT` (the operator's Telegram chat) and `TELEGRAM_BOT_USERNAME`. The cron runs every minute (`"triggers"`, `apps/worker/wrangler.jsonc:21`), one chain at a time under a KV lease (`apps/worker/src/keeper/schedule.ts:62`), with state in the `KEEPER` KV namespace (`apps/worker/wrangler.jsonc:28`).

Check:

```bash
curl -s https://skate-worker.mallard.workers.dev/v1/keeper/status
pnpm exec wrangler tail      # [chunks] and [trims] lines each minute
```

## 12. After launch

- **Monitoring (Gap).** Nothing watches the factory's admin events. Watch `OwnershipTransferStarted`, `OwnershipTransferred`, `GuardianSet`, `KeeperSet`, `RouterSet`, `SpenderSet`, `PreLiquidationSet`, `SuccessorSet`, `PredecessorSet`, `FeeScheduled`, `FeeRecipientSet`, `MarketSet`, `GuardSet` and `ClosuresSet` (:203-227), and the timelock's `CallScheduled`. A scheduled call is the warning an owner-key compromise gives (see [incident.md](incident.md)).
- **Next versions.** `DeployAccounts` with `REDEPLOY=true` and `RetireOldVersions` send their calls on older factories only when the broadcaster owns them, and `RetireOldVersions` requires it (`contracts/script/RetireOldVersions.s.sol`). With a timelock owner those calls must be scheduled by hand (Gap).
