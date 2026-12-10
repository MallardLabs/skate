# Runbook: incidents

What to do when something goes wrong on a mainnet, with the calls. Written from the code at `5f871ed`. Line references are to `contracts/src/SkateAccountFactory.sol` unless a file is named; "account" means `contracts/src/SkateAccount.sol`.

## Who can do what, and how fast

**The guardian acts at once**, but can only take risk away (`_onlyOwnerOr`, :283):

| Call | Effect |
|---|---|
| `delist(mp)` (:723) | No new opens, buys or chunk fills on that market, and no moves onto it (`moveTerms`, :425). Live orders there end at their next keeper fill, with their deposits refunded. Positions can still be reduced, repaid, withdrawn, topped up with collateral (account:346) and moved off |
| `setKeeper(address(0))` (:827) | No chunk fills anywhere. Owners can still cancel, and anyone can end an order past its deadline |
| `setSuccessor(address(0))` (:809) | No account can authorize a move to the named next version, and anyone can revoke a grant already given (`revokeSuccessor`, account:492-497) |
| `setPredecessor(<old factory>, false)` (:818) | No positions move in from that version |

**The owner acts only through the timelock**, at least 7 days after scheduling: everything else, including relisting (`setMarket`, :697), a new keeper, cutting a swap path (`setRouter(<router>, false)`, :836; `setSpender`, :844), stopping trims (`setPreLiquidation(mp, address(0))`, :800), guards, closures, the fee recipient and the guardian.

**The guardian can't** stop an exit or a trim, cut a router, relist a market, set a keeper, or undo its own calls. There is no pause.

**Nobody can** move or freeze a user's position. No skate9 role (owner, guardian, keeper or fee recipient) can withdraw collateral, borrow against an account, or stop `repay`, which needs no price, router, keeper or factory setting (account:436-470). Accounts and the moves module can't be upgraded (`MOVES` is an immutable, account:136). What the owner can do to existing users, after its delay:

- drop a router, which stops `reduce` through it (not `repay`);
- raise a market's fee, to at most 1%, applying `FEE_DELAY` later;
- list another trim contract, only one within the gentle bounds (`trimmerFor`, :588);
- name a keeper key it holds, which can fill live chunk orders at their worst allowed price ([trust-assumptions.md](../trust-assumptions.md), "Owner and keeper together").

Token issuers (USDC's, USDG's, the stock tokens', Spark) can freeze or seize at the token level, and skate9 can't stop them.

So if a bug lets someone take funds through a path that stays open (an exit, a move, a trim), nothing on chain stops it. The defense is users acting first.

## Setup

```bash
export ETH_RPC_URL=<the chain's RPC>
export FACTORY=<accountFactory in contracts/deployments/<chainId>.json>
export MORPHO=<morpho in the same file>
export MP="(loanToken,collateralToken,oracle,irm,lltv)"   # a market's params, as in exit-without-skate9.md
export ID=<that market's id>
export NONE=0x0000000000000000000000000000000000000000
```

A guardian that is a key sends with `cast send ... --account <guardian keystore>`. A guardian that is a Safe takes the calldata, `cast calldata "<function>" <args>`, into a Safe transaction to `$FACTORY`. Owner calls are scheduled and executed on the timelock as in [deploy.md](deploy.md), step 7. Check every account factory version that is live; each has its own settings.

## First minutes, any incident

1. Say who is handling it, and write down times as you go.
2. Decide whether new risk must stop. The guardian's calls only take risk away, so when in doubt, delist the affected markets and stop the keeper.
3. Read what is live: `isListed(bytes32)(bool)`, `keeper()(address)`, `ordersCount()(uint256)` on each factory.
4. Tell users (Comms, below).

## A bug in the account or factory

Guardian, at once, on each affected version:

```bash
cast send $FACTORY "delist((address,address,address,address,uint256))" "$MP" --account <guardian>   # each market
cast send $FACTORY "setKeeper(address)" $NONE --account <guardian>
cast send $FACTORY "setSuccessor(address)" $NONE --account <guardian>                   # if users would move into the bad version
cast send $FACTORY "setPredecessor(address,bool)" <older factory> false --account <guardian>   # if moves in are the risk
```

Check:

```bash
cast call $FACTORY "isListed(bytes32)(bool)" $ID          # false
cast call $FACTORY "keeper()(address)"                    # 0x0
cast call $FACTORY "successorFactory()(address)"          # 0x0
cast call $FACTORY "ordersCount()(uint256)"               # accounts still holding a live order
```

That stops opens, buys, chunk fills and moves onto the delisted markets. Exits, trims, `cancelOrder`, `setTrims`, `sweep`, `revokeSuccessor` and adding collateral keep working.

With the keeper stopped, live orders keep their deposits reserved until the owner cancels or the deadline passes (at most 7 days). Once one is past its deadline, anyone can end it and refund the deposit to its owner (account:274). There is no script for this (Gap):

```bash
cast call $FACTORY "accountsWithOrdersPage(uint256,uint256)(address[])" 0 100
cast call <account> "liveOrders()(bytes32[],((address,address,address,address,uint256),uint128,uint128,uint16,uint16,uint16,uint32,uint40,uint40,uint64,uint16,uint128,uint32)[])"   # ids; each order's deadline is its 9th field
cast send <account> "expireOrder(bytes32)" <id> --account <any key>
```

If the bug is in the swap path, only the owner can cut a router, through the timelock (`DATA=$(cast calldata "setRouter(address,bool)" <router> false)`, and `setSpender` likewise). Delisting stops buys meanwhile; sales still run.

If the bug is in an exit, a move or the trim path, nothing on chain stops it. Tell users which paths are safe. The fix is a new version, and moving users to it needs the owner: `setSuccessor` on the old factory and `setPredecessor` on the new one, each through the timelock, then `SUCCESSOR_DELAY`.

## A bad or stale price

What already happens: every buy and fill needs fresh feeds (`StalePrice`), no issuer pause (`PricePaused`), and the market's pool within the premium of the oracle (`PoolBelowOracle`) (`_checkGuard`, :882-903). That stops opens and fills on a stale feed, or on an oracle well above the pool. It doesn't stop exits (by design), trims or Morpho liquidations, which use the oracle whatever it says.

Read the price and the guard:

```bash
cast call <oracle> "price()(uint256)"
cast call <feed> "latestRoundData()(uint80,int256,uint256,uint256,uint80)"                   # the 4th value is updatedAt
cast call $FACTORY "checkOpen((address,address,address,address,uint256))(uint16)" "$MP"     # reverts with the guard's reason (MarketNotListed once delisted)
```

- **A stale feed.** Buys already refuse. Sales are held to the stale price: more than 20% above the market, `reduce` reverts and users repay from the wallet ([exit-without-skate9.md](../exit-without-skate9.md), sections 2 and 5).
- **A wrong but fresh price.** Guardian: `delist` the market and `setKeeper(address(0))`. Users can switch trims off on their position at once:

  ```bash
  cast send <account> "setTrims((address,address,address,address,uint256),bool)" "$MP" false --account <owner>
  ```

  Stopping trims for everyone takes the owner: schedule `setPreLiquidation((address,address,address,address,uint256),address)` with `"$MP" $NONE` through the timelock, then anyone calls `syncTrims` on each account (account:516; accounts from `accountCount()(uint256)` and `accountsPage(uint256,uint256)(address[])`):

  ```bash
  cast send <account> "syncTrims((address,address,address,address,uint256))" "$MP" --account <any key>
  ```

  Nobody can stop Morpho liquidations. Users at risk add collateral (an `open` with only `depositCollateral` works on a delisted market for an existing position, account:346) or repay.
- **The oracle reverts or prices zero.** Buys refuse (`OracleUnavailable`). Users can still sell the whole position, with the fee taken in collateral, and repay from the wallet: Morpho reads no price once the debt is zero. Morpho liquidations can't run meanwhile.
- **An issuer pause on a Robinhood stock** (`oraclePaused()`). Opens and fills refuse (`PricePaused`); trims don't check it.
- **Base stock feeds stop on Friday about 20:00 UTC**, four hours before the factory's weekend close, so keeper fills could land at a frozen price in between. No Base stock market lists until that is resolved ([audit-scope.md](../audit-scope.md), S-13 and T-01).

## A compromised keeper key

On mainnet the keeper can only fill live chunk orders within each order's limits, and end orders whose market was delisted, whose pool changed or whose position lost collateral (`checkFiller`, :393; account:222-265). Anyone can run trims anyway.

1. Guardian, on every factory whose `keeper()` is that key:

   ```bash
   cast send $FACTORY "setKeeper(address)" $NONE --account <guardian>
   cast call $FACTORY "keeper()(address)"    # 0x0
   ```

2. Stop the worker sending from it:

   ```bash
   pnpm --filter @skate/worker exec wrangler secret delete KEEPER_FILL_PK
   pnpm --filter @skate/worker exec wrangler secret delete KEEPER_PK    # if it is the same key, or also leaked
   ```

   Without a fill key the chunk step does nothing (`apps/worker/src/chunks/run.ts:170-171`); without `KEEPER_PK` the trims and feed steps skip (`apps/worker/src/trims/run.ts:192-193`, `apps/worker/src/keeper/run.ts:93`).
3. Move what the key holds (gas, the trims' loan-token float) to a safe address before the attacker does.
4. A new key: generate it, fund it, `wrangler secret put`, then the owner schedules `setKeeper(<new key>)` through the timelock. Chunk fills stay off until it lands.
5. Users with live orders can `cancelOrder` to get the deposit back now.

What a leaked key could have taken: on each fill, up to the order's tolerance under the oracle, plus however far the oracle sat above the market. Read the `ChunkFilled` events (`SkateAccountCore.sol:210`) since the leak.

## A compromised owner key (the owner Safe)

Every owner call is scheduled in public on the timelock and waits at least 7 days. That delay is the defense.

1. Watch the timelock's `CallScheduled` events. Cancel every call you didn't schedule, from any canceller (`cancel(bytes32)`, with the event's operation id):

   ```bash
   cast calldata "cancel(bytes32)" <operation id>    # sent to the timelock by a canceller
   ```

   The owner Safe, as proposer, is a canceller. If the attacker controls the Safe, the cancel Safe cancels: a canceller outside it, with cold keys, set up before launch ([deploy.md](deploy.md), step 1). It has the timelock's 7 days to do it.
2. If a scheduled call threatens users, the guardian blunts it at once: delist, stop the keeper, cancel the successor.
3. Replace the Safe's signers, if they still hold the threshold.
4. If a call lands anyway:

   | Call | What it does to users | Answer |
   |---|---|---|
   | `setRouter(<router>, false)` | Sales through it revert | Repay from the wallet |
   | `setRouter(<attacker>, true)`, `setSpender` | Nothing unless a user signs a route to it; output is still held to the oracle | Take the frontend down if it's compromised too |
   | `setFeeRecipient` | Fees go to the attacker | |
   | `setMarket` with a higher fee | At most 1%, `FEE_DELAY` later | Users exit before it applies |
   | `setKeeper(<attacker key>)` | Live orders fill at their worst allowed price | Users cancel orders; guardian `setKeeper(address(0))` |
   | `setSuccessor(<attacker factory>)` | Counts `SUCCESSOR_DELAY` later; a user must still call `authorizeSuccessor` | Guardian `setSuccessor(address(0))`; tell users not to move |
   | `setGuardian` | Removes the fast brake | |
   | `setClosures` with an empty list | Stock fills stop | |
   | `setPreLiquidation` | Only a gentle one from Morpho's factory is accepted | Users can switch trims off |
   | `transferOwnership(<attacker>)` | The attacker can accept: ownership is lost | See below |

If ownership is lost, nothing takes it back. A lost owner can't name a successor, so positions can't move to a new version: users close and reopen there, paying fees and swap costs both ways.

## A compromised guardian key

It can only keep taking risk away: delist markets, stop the keeper, cancel successors and predecessors. Exits are untouched.

1. The owner schedules `setGuardian(<new guardian>)` through the timelock. The old key may repeat its calls until that lands.
2. Once it lands, undo what it did, through the timelock as well: relist each market (`setMarket((address,address,address,address,uint256),bool,uint16)` with `"$MP" true <fee>`; a fee no higher than the one in force applies at once, and a rise already scheduled keeps its date, :709-711), `setKeeper(<keeper>)`, and `setSuccessor` and `setPredecessor` as they were. A successor named again waits `SUCCESSOR_DELAY` again.

Check: `guardian()(address)`, `isListed(bytes32)(bool)`, `keeper()(address)`.

## A compromised frontend

A bad build can ask wallets to sign anything. The contracts bound what an account does with what it is asked: routes only through allowlisted routers, output at least the oracle value less the signed tolerance (at most 5% on a buy, 20% on a sale), fees no higher than the signed caps. They don't bound what a wallet signs elsewhere: token approvals and Morpho authorizations to other addresses.

1. Roll the site back, or take it down:

   ```bash
   cd apps/web
   pnpm exec wrangler deployments list
   pnpm exec wrangler rollback <a known-good version id>
   ```

   If the Cloudflare account itself is compromised, take its credentials back first.
2. Check: open the site and read `document.documentElement.dataset.build` in the browser console; it should name a known commit.
3. Tell users not to sign anything in the app, and to check what they have already signed:

   ```bash
   cast call $MORPHO "isAuthorized(address,address)(bool)" <wallet> <address>
   cast send $MORPHO "setAuthorization(address,bool)" <address> false --account <wallet>
   cast call <account> "successor()(address)"
   cast send <account> "revokeSuccessor()" --account <wallet>
   ```

   and to revoke token approvals to anything they don't recognize. Every exit works without the app: [exit-without-skate9.md](../exit-without-skate9.md).

## A compromised worker

The worker holds the secrets `KEEPER_PK`, `KEEPER_FILL_PK`, `KEEPER_RPC_URL`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` (`apps/worker/wrangler.jsonc`, end). It serves display data (`/v1/funding`, `/v1/yields`, `/v1/markets`) and the alert bot.

1. Treat the keeper keys as leaked: "A compromised keeper key", above.
2. Stop its cron at once: set `"crons": []` under `"triggers"` (`apps/worker/wrangler.jsonc:21`) and `pnpm --filter @skate/worker exec wrangler deploy`, or roll back to a known-good version with `wrangler rollback`.
3. Revoke the bot's token with @BotFather, put a new `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`, and set the webhook again (README, "Liquidation alerts"). Tell subscribers that messages from the bot meanwhile weren't ours.
4. Rotate the RPC provider key in `KEEPER_RPC_URL` with the provider.

Wrong funding rates or yields mislead but move no funds. Check: `curl -s https://skate-worker.mallard.workers.dev/v1/keeper/status` and `pnpm --filter @skate/worker exec wrangler secret list`.

## A Morpho market or vault problem

- **Spark's vault out of liquidity (spUSDG).** `previewRedeem` and `redeem` revert "SparkVault/insufficient-liquidity", so sales of spUSDG revert and the SDK refuses to plan them (`VaultLiquidityError`). Repaying from the wallet still works and sends the spUSDG to the wallet, to redeem once Spark refills ([exit-without-skate9.md](../exit-without-skate9.md), section 2). If new loops shouldn't open meanwhile, the guardian delists the spUSDG market. Check: `cast call <spUSDG> "previewRedeem(uint256)(uint256)" <shares>`. A deposit cap stops buys only.
- **A market fully borrowed.** New borrows revert on Morpho; repaying works and frees liquidity. Opens fail on their own.
- **An IRM that reverts.** Morpho calls it on every accrual, so repaying, withdrawing and liquidating on that market revert for everyone (:695-696). Only Morpho's side can fix it. Guardian delist; tell users.
- **Bad debt, a curator problem or a market closing.** Guardian delist. Users move to another listed market with the same tokens in one transaction (`migrateMarket`, `contracts/src/SkateAccountMoves.sol:147`) or close.
- **A bad oracle:** "A bad or stale price", above.

## The RPC is down

- **The app.** Users set another RPC in the network menu; it is saved for that chain once it answers with the chain's id (`saveCustomRpc`, `apps/web/src/lib/network.ts:97`). The app falls back from the user's RPC to the build's and then the chain's own (`rpcTransport`, `:117`). Any RPC works for the exits in [exit-without-skate9.md](../exit-without-skate9.md).
- **The worker.** Reads try every listed RPC in turn. On Robinhood Chain the keeper signs through one RPC only, `KEEPER_RPC_URL` or else the first `TESTNET_RPC_URL` entry (`signingUrl`, `apps/worker/src/keeper/chain.ts:100-102`), so while it is down fills and trims don't go out, and nothing wrong is sent. Point it elsewhere with `pnpm --filter @skate/worker exec wrangler secret put KEEPER_RPC_URL`. A mainnet keeper doesn't exist yet ([deploy.md](deploy.md), step 11).
- **The chain itself.** Nothing to do on our side, and no contract checks sequencer uptime. When it comes back, buys wait for fresh feeds, and Morpho liquidations can follow at once.

## Comms

Who to tell. Names and channels are to be filled in before launch (Gap):

| Who | When |
|---|---|
| William | Every incident |
| The guardian's holder | Every incident: the first move is theirs |
| The owner Safe's signers | Anything that needs an owner call or a cancel |
| Morpho | A market, oracle or IRM problem |
| Spark | spUSDG |
| Chainlink, and Coinbase or Robinhood | A feed or a stock token |
| USDC's or USDG's issuer | A freeze |
| Cloudflare | The web app or the worker |
| The auditors | A bug in skate9's contracts |

What users should do:

- **Always:** every exit works without the app, the API or the keeper ([exit-without-skate9.md](../exit-without-skate9.md)).
- **A bug:** use the paths we name as safe, and cancel live chunk orders.
- **A bad price:** add collateral or repay; switch trims off if trims at a wrong price are the risk.
- **A compromised app:** don't sign; revoke approvals and Morpho authorizations they don't recognize.
- **An owner compromise:** exit before a scheduled call that threatens them lands.
- **spUSDG illiquid:** repay from the wallet, or wait.

Gaps: there is no published security contact, no status page and no in-app notice that can be switched on without a web deploy.
