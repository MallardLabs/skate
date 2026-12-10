# Audit scope

What skate9 sends auditors to get a quote. Written from the code at commit `5f871ed` (main, 4 Dec 2026). The commit to audit is fixed when we tag the release, and the line counts are taken again from that commit. Line references below are to `contracts/src` at `5f871ed`.

skate9 launches on Base first, with crypto and Coinbase stock-token markets against USDC. Robinhood Chain follows, with stock markets and Earn on Spark's spUSDG against USDG. The audit slot sets the launch date.

## In scope

skate9's own contracts in `contracts/src`, Solidity 0.8.28, built with Foundry:

| File | Lines | nSLOC | What it does |
|---|---|---|---|
| `SkateAccountFactory.sol` | 1,003 | 657 | Deploys one account per wallet. Holds the settings accounts read (markets, fees, price guards, routers, trim contracts, keeper, guardian, versions, holiday closures) and the fixed checks that read them |
| `SkateAccount.sol` | 586 | 375 | The per-wallet account: open, chunk orders, reduce, repay, trims, successor, the Morpho supply and repay callbacks |
| `SkateAccountCore.sol` | 478 | 330 | What the account and its moves module share: storage, events, errors, the lock, swaps, fees, order ending |
| `SkateAccountMoves.sol` | 345 | 232 | Account v12's moves: `migrate` and `migrateMarket`, and Morpho's flash-loan callback, reached through the account's fallback by delegatecall |
| `SkateVaultRouter.sol` | 118 | 69 | Stateless ERC-4626 deposit and redeem for accounts (spUSDG) |
| **Total** | **2,530** | **1,663** | |

nSLOC counts lines that hold code: lines that are neither blank nor wholly a comment (`//`, `///`, `/* */`, NatSpec). Counted with

```bash
grep -cvE '^[[:space:]]*(//|/\*|\*|$)' contracts/src/<file>.sol
```

and checked against a small tokenizer that strips comments wherever they sit on a line. Both give the numbers above.

Build: via-IR, `evm_version = "cancun"` (the lock and the vault router use transient storage), `bytecode_hash = "none"`. `SkateAccount`, `SkateAccountMoves`, the factory that compiles them, and `SkateVaultRouter` build at 200 optimizer runs, the rest at 999,999 (`contracts/foundry.toml`). The account fits the 24,576-byte limit only at 200 runs.

## Out of scope

- **Audited dependencies, used unmodified**, pinned in `contracts/install-deps.sh`: Morpho Blue v1.0.0, AdaptiveCurveIrm v1.0.0, MorphoChainlinkOracleV2 and its factory v2.0.0, Bundler3 and GeneralAdapter1, Morpho PreLiquidation and its factory (the trim contracts), Uniswap v4 PoolManager, V4Quoter and UniversalRouter 2.1.1, and the OpenZeppelin contracts Bundler3 pins (Clones, SafeERC20, EnumerableSet, Math, ReentrancyGuardTransient). The README's "What's audited vs new" table lists them.
- `contracts/src/mocks/`: testnet-only mock tokens, feeds, the market maker, the Spark vault stand-in and the Base mirror's router, IRM and faucet. Every script path that deploys them refuses off a testnet (`requireTestnet`, `contracts/script/SkateSystem.sol:130`).
- `contracts/src/deps/`: import shims that compile the dependencies at their own compiler versions. Nothing in them is copied or changed.
- `contracts/script/` (deploy scripts) and `contracts/test/`.
- The SDK (`packages/sdk`), the web app (`apps/web`) and the worker (`apps/worker`).

**Optional add-on quote: the SDK's planning code.** It builds the calls users sign: the amounts, minimums, oracle tolerances, fee caps, LTV ceilings, routes and chunk parameters the contracts then check. A planning bug can't break a contract check, but it can make a user sign worse terms than the app showed. The files, in `packages/sdk/src`:

| File | nSLOC | What it does |
|---|---|---|
| `plan.ts` | 561 | Open, reduce and close plans: sizes, minimums, tolerances, `maxFeeBps`, `maxLtv` |
| `account.ts` | 438 | Encodes account calls |
| `movePlan.ts` | 421 | `migrateMarket` plans, including paying an LLTV gap down |
| `chunks.ts` | 384 | Chunk order plans and the keeper's fill sizing |
| `swap.ts` | 321 | UniversalRouter v4 routes, per-hop price floors, the oracle deviation check |
| `bundles.ts` | 221 | Bundler3 bundles for positions held outside accounts |
| `oracle.ts` | 179 | Oracle reads and staleness |
| `feeRoutes.ts` | 116 | Fee model |
| `session.ts` | 68 | Session and closure calendar |
| `math.ts` | 55 | Morpho share math |
| `trims.ts` | 41 | Trim line |
| **Total** | **2,805** | |

Counted the same way (`grep` above, with `.ts`).

## Architecture

**One account per wallet.** `SkateAccountFactory.createAccount(user)` (`SkateAccountFactory.sol:295`) clones the account implementation at a CREATE2 address salted by the wallet (`:290`, `:1000`). Anyone may call it; the account always belongs to `user`, fixed at `initialize` (`SkateAccount.sol:151`). `createAndCall` (`SkateAccountFactory.sol:309`) creates the caller's account and calls it in one transaction. The account treats the factory as its owner (`SkateAccountCore.sol:284-286`), which is why the factory only ever calls `msg.sender`'s own account. The account, not the wallet, is the Morpho borrower. It holds nothing between actions except the deposits reserved for live chunk orders (`reserved`, `SkateAccountCore.sol:184`), which no other action can spend (`_free`, `:430`). Accounts are never upgraded: a new version is a new factory and implementation.

**Trading.** `open` (`SkateAccount.sol:161`) supplies the deposit plus the swap's minimum output to Morpho with a callback. Inside `onMorphoSupplyCollateral` (`:529`) the account borrows and buys collateral, and Morpho pulls the collateral when the callback returns. `reduce` (`:386`) repays through Morpho with a callback, and `onMorphoRepay` (`:539`) withdraws and sells collateral. `repay` (`:436`) pulls the loan token from the owner, repays and withdraws, with no price and no sale. Every buy needs the factory's `checkBuy` (`SkateAccountFactory.sol:358`): a listed market that passes its price guard (`_checkGuard`, `:882`): fresh feeds, no issuer pause, and the market's Uniswap v4 pool within `maxPremiumBps` of the oracle. Exits never check freshness.

**Swaps and the router allowlist.** A route (`Swap`, `SkateAccountCore.sol:109`) names a target, a spender and calldata built off chain, and is untrusted. `checkRoute` (`SkateAccountFactory.sol:488`) requires `isRouter[target]` and, unless the input is prefunded, `isSpender[spender]`; neither may be the account, Morpho, the factory, Permit2 or either token (`_dangerous`, `:974`). `_swap` (`SkateAccountCore.sol:370`) then requires what arrived to be at least `minOut` and the oracle value less the caller's tolerance (at most `MAX_BUY_TOLERANCE_BPS` = 5% on a buy and `MAX_SELL_TOLERANCE_BPS` = 20% on a sale, `SkateAccountFactory.sol:70-71`, `swapBounds` `:501`), reverts if the route moved the account's own Morpho position (`PositionMoved`), and on a buy holds the result to the premium and the pool again (`checkBought`, `:383`). The owner sets routers and spenders with `setRouter` and `setSpender` (`:836`, `:844`).

**Fees.** Each market's fee is in `marketConfig` (`SkateAccountFactory.sol:171`); `feeBps(id)` (`:321`) is the one in force. `setMarket` (`:697`) caps it at `MAX_FEE_BPS` = 1% (`:60`). A cut applies at once; a rise, a market's first fee included, applies `FEE_DELAY` later. `FEE_DELAY` and `SUCCESSOR_DELAY` are immutables between 7 days (`MAINNET_MIN_DELAY`) and 30 days (`MAX_DELAY`) on every chain but the test chains 31337, 46630, 84532 and 11155111 (`:250-264`, `_testChain` `:963`). An open names the most it pays (`maxFeeBps`, reverts `FeeAboveMax`), a chunk order keeps its placement fee as a cap (`ChunkOrder.feeBps`, `SkateAccountCore.sol:145`), and a move names one too (`SkateAccountMoves.sol:165`, `:268`). The fee is on the loan token a buy puts in, taken before the swap and borrowed with it (`_buy`, `SkateAccount.sol:329`); on the larger of what a sale returns and the oracle value sold (`:422`); in collateral on withdrawals (`_withdraw`, `:551`) and on positions moved in from the wallet (`SkateAccountMoves.sol:208`). It rounds up (`SkateAccountCore.sol:353`). A fee the recipient can't receive is waived rather than block the action (`_payFee`, `:346`; `SkateAccount.sol:555-560`). The deploy scripts set 10 bps on longs and 1 bp on Earn (`contracts/script/SkateSystem.sol:216-217`).

**Chunk orders and the keeper.** `openChunked` (`SkateAccount.sol:176`) fills a first chunk and stores one order per market (`ChunkOrder`, `SkateAccountCore.sol:133`), reserving the rest of the deposit. `checkOrder` (`SkateAccountFactory.sol:526`) bounds it: fewer than `MAX_CHUNKS` (120) later chunks, at least `MIN_CHUNK_INTERVAL` (30 s) apart, a deadline within `MAX_ORDER_LIFETIME` (7 days), a tolerance between `MIN_FILL_TOLERANCE_BPS` (0.1%) and 5%, chunks of at least the guard's `minChunk`, and an LTV ceiling under the LLTV. `checkOrderFits` (`:555`) refuses an order that couldn't finish under its ceiling at the worst price its tolerance allows. Only the factory's `keeper` fills (`fillChunk`, `SkateAccount.sol:222`), from its own transaction with no code (`checkFiller`, `SkateAccountFactory.sol:393`). Each fill must pass the guard in force and the guard the order was placed under (`_orderGuard`, `:873`), and on stock markets the session must be open: not from Saturday 00:00 to Monday 02:00 UTC, not in an owner-scheduled closure, and not once the closure calendar has run out (`calendarEnd`; `sessionClosed` `:449`, `_closedSince` `:909`). After the fill, `checkLtv` (`:577`) holds the position under the order's ceiling and `TRIM_LINE_MARGIN` (0.5%) under the trim line. An order ends, its deposit refunded (`_endOrder`, `SkateAccountCore.sol:295`), when the owner cancels, reduces, withdraws, buys or moves a position in on that market, when the position loses collateral (a trim or a liquidation), when the market is delisted, or when the guard's pool changes or is dropped (`checkFill`, `SkateAccountFactory.sol:405`). Anyone may end an order past its deadline (`expireOrder`, `SkateAccount.sol:274`).

**Gentle trims.** A market may have a Morpho PreLiquidation contract (`preLiquidationOf`, `SkateAccountFactory.sol:183`; `setPreLiquidation`, `:800`). Accounts authorize on Morpho only the one `trimmerFor` (`:588`) returns: made by the immutable `PRE_LIQUIDATION_FACTORY` for this market, this Morpho and the market's oracle, starting at most 3 LTV points before liquidation, repaying at most 5% of the debt per call there rising to 20%, and paying the trimmer at most 1% rising to 2% (`:84-89`). Opens, fills and moves sync it (`_syncTrims`, `SkateAccountCore.sol:326`), anyone may (`syncTrims`, `SkateAccount.sol:516`), and the owner can switch trims off per market (`setTrims`, `:506`). Anyone may call the PreLiquidation contract on a position past its line; on the testnets the worker's keeper does it every minute.

**The moves module (v12).** `SkateAccountMoves` is a second fixed contract. The account's `fallback` (`SkateAccount.sol:575`) delegatecalls it, so its code runs on the account's storage, balances and Morpho positions. Its address is an immutable of the implementation (`MOVES`, `:136`), checked against the factory's Morpho at construction (`:139`). Both contracts inherit `SkateAccountCore`, which declares all the storage (`SkateAccountCore.sol:180-193`); the module adds only the immutable `SELF` and the `delegated` modifier, so calling it directly reverts (`SkateAccountMoves.sol:93-102`). `migrate` (`:118`) moves a position on one market from the owner's wallet or the owner's older account. `migrateMarket` (`:147`) moves a whole position to another listed market with the same collateral and loan token, and can pay the debt down with the owner's loan token, more collateral or a sale. Both flash-borrow the debt from Morpho (`onMorphoFlashLoan`, `:246`; `_shift`, `:256`): repay the source's debt, take its collateral, sell if asked, supply on the target and borrow there what the flash loan needs. A source other than the account authorizes the account on Morpho, by signature or, for a contract wallet, in its own batch; a key-held wallet's authorization must be revoked in the same call (`RevokeFailed`, `:233`). `migrateMarket` lands under the owner's `maxLtv` and the trim line (`:240`). Neither checks price freshness.

**Morpho callbacks and the lock.** Three callbacks: `onMorphoSupplyCollateral` (`SkateAccount.sol:529`), `onMorphoRepay` (`:539`) and `onMorphoFlashLoan` (`SkateAccountMoves.sol:246`). Each starts with `_enterCallback` (`SkateAccountCore.sol:459`): the caller must be Morpho and the transient lock must read `AWAITING_CALLBACK`, which the account sets right before the Morpho call that calls back (`SkateAccount.sol:373`, `:417`; `SkateAccountMoves.sol:223`). The `lock` modifier (`SkateAccountCore.sol:278`) refuses any other account entry point while an action runs.

**Successors and migrations between versions.** The factory owner names the next version's factory (`setSuccessor`, `SkateAccountFactory.sol:809`), which counts `SUCCESSOR_DELAY` later (`isSuccessorAccount`, `:621`). The new factory accepts the old one (`setPredecessor`, `:818`). An account owner then calls `authorizeSuccessor(next)` (`SkateAccount.sol:475`) on the old account, which ends its live orders and gives the owner's new account a Morpho authorization over every market of the old one. The new account's `migrate` or `migrateMarket` moves the positions; only the new account's owner can call them, and the new factory checks the source is the same owner's older account (`moveTerms`, `SkateAccountFactory.sol:419`; `isPredecessorAccount`, `:635`). The permission stays until `revokeSuccessor` (`SkateAccount.sol:492`): the owner, the old factory or the successor may call it at any time, anyone once the old factory stops naming that successor (`namesSuccessor`, `SkateAccountFactory.sol:629`). A version is retired by delisting its markets at fee zero and setting its keeper to zero (`retireFactory`, `contracts/script/SkateSystem.sol:931`).

**The vault router.** `SkateVaultRouter` (stateless, ownerless) deposits into and redeems from an ERC-4626 vault for a receiver (`deposit` `SkateVaultRouter.sol:50`, `redeem` `:76`). It takes its input by allowance (v11 and later accounts approve the exact amount) or prefunded (older accounts), spends exactly the amount it is given, sends any more of the input it holds back to the caller (`_take`, `:97`), measures the output as the receiver's balance change, refuses a zero minimum, reverts if any input is left (`_checkEmpty`, `:114`), and is non-reentrant. The factory allows it as a router and a spender. The account checks what arrives against the market's oracle, which for spUSDG reads the vault's own share rate.

## Roles

From the code. "Factory" lines are `SkateAccountFactory.sol`, "account" lines `SkateAccount.sol`, "core" lines `SkateAccountCore.sol`, "moves" lines `SkateAccountMoves.sol`.

| Role | Who on mainnet | Can | Can't |
|---|---|---|---|
| **Factory owner** (`owner`, factory:129) | A TimelockController with at least a 7-day delay, required by `DeployAccounts` off the testnets (`contracts/script/DeployAccounts.s.sol:152`), with a Safe as proposer | List and delist markets and set fees (`setMarket` factory:697); price guards (`setGuard` :768); routers and spenders (`setRouter` :836, `setSpender` :844); trim contracts (`setPreLiquidation` :800); the keeper (`setKeeper` :827); the guardian (`setGuardian` :756); the fee recipient (`setFeeRecipient` :851); successor and predecessors (`setSuccessor` :809, `setPredecessor` :818); holiday closures (`setClosures` :737); `delist` (:723); `transferOwnership` (:857) | Move, freeze or seize funds; act on an account (the factory only calls the caller's own, `createAndCall` :309); upgrade accounts or the factory (no proxies); stop `repay`, withdrawals, `cancelOrder`, `setTrims` or `sweep`; set a fee above 1% or raise one sooner than `FEE_DELAY`; list a trim contract outside the gentle bounds (`NotPreLiquidation`, :803); have a contract fill chunks (`checkFiller` :393); make a successor count sooner than `SUCCESSOR_DELAY` |
| **Pending owner** (`pendingOwner`, factory:130) | The timelock, between `transferOwnership` and acceptance | `acceptOwnership` (factory:862) | Anything else |
| **Guardian** (`guardian`, factory:133) | To be decided; `DeployAccounts` requires one off the testnets | Only take risk away, at once (`_onlyOwnerOr`, factory:283): `delist` (:723), `setKeeper(address(0))` (:827), `setSuccessor(address(0))` (:809), `setPredecessor(factory, false)` (:818) | List or relist, raise a fee, add a router or spender, set a keeper, successor or predecessor, change guards, trim contracts, closures, the fee recipient, the guardian or ownership. It can't block an exit or a trim |
| **Keeper** (`keeper`, factory:178) | A key-held address with no code | Fill live chunk orders (`fillChunk`, account:222), each within its order's interval, deadline, tolerance, placement guard, guard in force, session and LTV ceiling; end an order there when its market is delisted, its pool changed or its position lost collateral (account:238-241) | Anything else on the factory or an account. A contract, a call from a constructor or an EIP-7702 delegation can't fill (`checkFiller`, factory:393-395) |
| **Trimmer** (`trimmer[id]`, core:189) | The market's PreLiquidation contract, called by anyone (the worker's keeper on the testnets) | Repay part of a position's debt and take collateral at a bonus, once the position is past the trim line, within the bounds `trimmerFor` checks (factory:588-602) | Touch a position under its line or one whose owner switched trims off (`setTrims`, account:506); trim harder than the bounds |
| **Fee recipient** (`feeRecipient`, factory:131) | To be decided; required off the testnets | Receive fees (`_payFee` core:346, `_withdraw` account:551) | Anything else. If it can't receive a token, the fee is waived (core:348-349, account:558-559) |
| **Account owner** (`owner`, core:182) | The wallet that created the account, for good (account:151-154) | `open` (account:161), `openChunked` (:176), `cancelOrder` (:268), `reduce` (:386), `repay` (:436), `authorizeSuccessor` (:475), `revokeSuccessor` (:492), `setTrims` (:506), `sweep` (:521), `migrate` (moves:118), `migrateMarket` (moves:147), directly or through `createAndCall` (factory:309) | Fill its own chunks; spend reserved deposits (core:430-435); buy more than 5% or sell more than 20% under the oracle; grow a position on an unlisted market or a stale price; transfer the account |
| **Successor account** | The owner's account on the next version, after `authorizeSuccessor` | Act on Morpho for the old account on every market (account:484), used only by its own `migrate` and `migrateMarket`, which only the same owner can call (moves:124, :147) | Anything outside those calls |
| **Morpho** | Morpho Blue | Call the three callbacks, only while the account awaits one (core:459-463) | Call them at any other time |
| **Anyone** | | `createAccount(user)` (factory:295); `expireOrder` past the deadline (account:274); `syncTrims` (account:516); `revokeSuccessor` once the factory no longer names that successor (account:495); trims through the PreLiquidation contract; repay an account's Morpho debt directly and liquidate on Morpho; use the vault router (`SkateVaultRouter.sol:50`, `:76`) | Anything else on an account |

The owner settings that reach existing positions and orders at once are listed in [trust-assumptions.md](trust-assumptions.md), "Roles". Every owner action on mainnet waits for the timelock; only the guardian acts at once.

## Invariants to try to break

1. Only the account's owner (directly, or through `createAndCall` from that owner) changes its position, except: keeper fills within a live order, trims through the vetted PreLiquidation contract, Morpho liquidations, repayments and collateral supplied on its behalf on Morpho, and moves by the same owner's newer account after `authorizeSuccessor`.
2. No admin path (factory owner, guardian, keeper, fee recipient) can move a user's funds, freeze a position, or stop `repay`. `repay` needs only Morpho, the tokens and the market's IRM: no price, router, keeper or factory setting.
3. Every swap returns at least `minOut` and the oracle value of the input less the caller's tolerance (at most 5% on a buy, 20% on a sale). A buy also fills no more than the guard's premium above the oracle, with the pool in line before and after.
4. Between actions an account holds only `reserved` deposits for live orders, and no action can spend them. Every leftover goes to the owner, or stays in the account for `sweep` when the owner can't receive it.
5. Fees: never above 1%, never above an open's or a move's `maxFeeBps`, never above an order's placement fee on its fills. A rise, a first fee included, applies only `FEE_DELAY` after it is set. Nothing is left owed, and a recipient that can't receive never blocks an action.
6. A chunk fill comes only from the keeper's own transaction with no code, no sooner than `minInterval`, no later than the deadline, in session on stock markets, passing both its placement guard and the guard in force, and leaves the position under the order's ceiling and the trim line. An order ends with its deposit refunded on every event listed under "Chunk orders"; none of them can be skipped.
7. An account authorizes on Morpho only the trim contract `trimmerFor` returns for that market, or none when the owner switched trims off, and anyone's `syncTrims` can apply only that.
8. A position moves to another account only by the owner's acts on both accounts, and only to a successor the old factory named at least `SUCCESSOR_DELAY` before.
9. The moves module runs only by delegatecall from an account, only for its owner or for Morpho's flash-loan callback, and the account and the module never disagree on storage layout. A move from a key-held wallet leaves the account without Morpho permission on it.
10. No reentry into any account entry point while an action or callback runs. The callbacks run only from Morpho, only during the account's own call.
11. `migrateMarket` lands on a listed market with the same tokens, under the owner's `maxLtv` and the trim line, and its sale pays the same fee and oracle floor as any sale.
12. The vault router spends exactly the amount it is given, returns everything else it holds of the input to the caller, measures the output at the receiver, and keeps nothing.
13. The guardian can only remove risk: no sequence of its calls lists a market, raises a fee, sets a keeper, a successor or a predecessor.
14. Fail closed: a feed that is stale or can't be read, a paused issuer, a pool far under the oracle, a closed session or a calendar that has run out stops buys and fills, never exits.

## Chains and tokens

| Chain | Id | Loan token | Markets at launch |
|---|---|---|---|
| Base | 8453 | USDC, 6 decimals | Crypto, and Coinbase stock tokens (see the Base items below) |
| Robinhood Chain | 4663 | USDG, 6 decimals | Stock tokens, and spUSDG for Earn |

Mainnet addresses are in [robinhood-chain.md](robinhood-chain.md) and [base-mirror.md](base-mirror.md). Neither chain has a skate9 deployment yet.

- **Decimals.** Collateral has 6 (spUSDG, syrupUSDG), 8 (cbBTC, Coinbase's stock tokens) or 18 decimals (Robinhood's NVDA and MSTR, WETH, deSPXA, mGLO). The factory works in raw units at Morpho's 1e36 oracle scale (`swapBounds`, factory:501-517) and orders a pool's price by token address (`poolPrice`, factory:460-469). `contracts/test/SkateMev.t.sol` sandwiches 6, 8 and 18-decimal collateral on both sides of the pool.
- **Robinhood stock tokens.** They implement ERC-8056 `uiMultiplier()`: underlying shares = raw × `uiMultiplier` / 1e18. Nothing on chain reads it; Robinhood says the Chainlink stock feeds include it. They answer `oraclePaused()` during corporate actions, which the guard reads (`pauseProbe`, factory:898-901). The issuer can pause, block and burn from any holder (`adminBurn`), and upgrade all of it through a beacon.
- **Base's Coinbase stock tokens (B20).** Base's built-in token standard, 8 decimals. Every transfer scope (`TRANSFER_SENDER_POLICY`, `TRANSFER_RECEIVER_POLICY`, `TRANSFER_EXECUTOR_POLICY`, `MINT_RECEIVER_POLICY`) points to one blocklist policy, so a blocked account, router or Morpho can't send, receive or move them. `multiplier()` carries corporate actions and nothing on chain reads it. B20 pauses stop transfers outright, and the tokens have no `oraclePaused()`. Coinbase's feeds stop on Friday about 20:00 UTC, four hours before the factory's weekend close, and can go 4.5 hours without an update in session. `contracts/test/SkateBaseMirrorFork.t.sol` runs B20 transfers into and out of Morpho, a pool and an account on a Base Sepolia fork; [base-mirror.md](base-mirror.md) has the rest.
- **Pools off the test chains.** A market priced by feeds must name an initialized, hookless Uniswap v4 pool of its two tokens (`setGuard`, factory:776-782, :790). [base-mirror.md](base-mirror.md) found one v4 pool for NVDAc on 26 Oct 2026; a Base stock token without one can't be listed.
- **spUSDG.** Spark's ERC-4626 vault on USDG. The market's oracle reads its share rate, with no feed (all guard ages zero, no pool). When the vault runs short of idle USDG, `previewRedeem` and `redeem` revert "SparkVault/insufficient-liquidity", so sales revert while repaying from the wallet still works. Spark can set a deposit cap, and the vault is upgradeable.
- **USDG and USDC.** Both issuers can freeze addresses. A frozen account can't take the loan token in, so `repay` and `reduce` revert; anyone can repay its Morpho debt directly ([exit-without-skate9.md](exit-without-skate9.md), section 6).
- **Token behavior assumed.** The account counts what arrives by balance, which is why `setMarket` refuses a market whose two tokens are the same (factory:701). Fee-on-transfer and rebasing tokens aren't supported; listing is the owner's call.
- **Chain trust.** Robinhood Chain is an Arbitrum Orbit chain whose operator can filter transactions, with no exit window ([robinhood-chain.md](robinhood-chain.md), "Trust"). No skate9 contract checks sequencer uptime.

## Known issues and accepted risks

Already known, so please don't spend time here unless you find a worse variant. The IDs are the internal reviews' (below).

| ID | What | Why accepted |
|---|---|---|
| B:M-2, B:L-12 | A stale oracle more than 20% above the market blocks the one-transaction sale exit | A waiver is what a sandwich needs. `repay` needs no price ([trust-assumptions.md](trust-assumptions.md), "Exits when the price is wrong") |
| A:F-01, B:M-1 | In session, a keeper with its own capital can move the pool around its own fill and fill at the order's floor; a dead feed stays usable up to `SESSION_PRICE_AGE` (26 h) | Bounded by the order's tolerance plus the oracle's gap; a time-weighted price needs hooked pools |
| GI #18 | A holiday missing from the closure list lets fills through at a frozen price | Closures are an owner operation |
| S-13, T-01 | No Base mainnet stock listing until Coinbase or Chainlink confirm what the feeds price and a session close matches the feeds' Friday stop. Nothing on chain refuses such a listing | A launch precondition, held off chain |
| ERC20-1, B:I-10 | An issuer that wipes an account's reserved loan token blocks actions until the order is cancelled | `cancelOrder` always works |
| B:L-24 | An owner can trim their own position fee-free | Charging would let trims be blocked |
| A:H589 | `repay` has no fee cap and no deadline | Exits carry no cap; `FEE_DELAY` protects them |
| B:L-7 | An issuer's oracle pause stops opens and fills, not trims | The keeper skips paused markets |
| A:H603 | A mismatched vault leaves a prefund in the vault router | Only the route's builder can cause it |
| B:L-10 | Anyone with capital can push the guard's pool and pause opens and fills on that market | Fails closed |
| A:F-10, B:L-16 | After a move reverts on chain, its signed Morpho allow can still be submitted alone, leaving the account authorized by the wallet | Only the owner's own `migrate` and `migrateMarket` use that permission (`SkateAccountMoves.sol:124`, `:147`) |
| ORACLE-3 | The guard doesn't read a feed's min and max answer | They never bind on these feeds |
| ORACLE-2 | No sequencer uptime check | Chain 4663 has no uptime feed |
| I-4 | `accountsPage` order shifts when an account leaves the set | The keeper's cursors tolerate it |
| S-02, S-12 | An honest pool change ends live orders; an order placed just before `calendarEnd` stops there | Change pools with no live orders; refresh the calendar ahead |
| N-2 | Off the test chains a feed-priced market must name a v4 pool | The pool check |
| N-3 | A keeper fill planned across a scheduled fee rise reverts once | The router's exact settle reverts; the fill is retried next run |
| Admin trust | The factory acts as the owner inside `createAndCall`; owner settings take effect at once; the timelock isn't checked again after deploy; the account doesn't bind route calldata | [trust-assumptions.md](trust-assumptions.md), "Roles"; the route's output is what the account checks |

Also accepted, from [trust-assumptions.md](trust-assumptions.md): issuer powers over listed collateral; a lying RPC; tokens parked in a router; the two-transaction sweep before a whole close; testnet mocks.

Still open in the internal reviews, all by design or Info:

- B:L-23: no partial move; a move flash-borrows the whole debt.
- B:L-45: an account's owner is fixed for good; a new wallet closes and reopens.
- C25 (Info): a move from an older account with trims off switches trims off on the target, unless the account already has a position there (`SkateAccountMoves.sol:166-171`).
- C17 (Info): an owner's `open` checks `maxLtv` without the trim line (`SkateAccount.sol:315`).
- C06 (Info): the raw `marketConfig(id).feeBps` is stale once a scheduled rise is in force; `feeBps(id)` is right.
- B:NV-4, B:NV-8, B:NV-6: how stock blocklists and pauses affect exits, a real EIP-7702 wallet's signature, and splits against feed timing. Ours to check with the issuers.

## Prior reviews

All of these are **internal, AI-assisted reviews**: the team ran AI models (Claude, Gemini and Grok) with security-review skills, checklists, Semgrep and Slither. **None is an external audit.** Their reports live outside this repo and go to the auditors with the quote request, so a quote can leave out what they already found and fixed.

| Date | Review | Code | Result |
|---|---|---|---|
| 18 Oct 2026 | EVM checklist review | Account v5; contracts, SDK, web, worker | 1 High (later rated Medium), 7 Medium, 7 Low, 2 Info. Fixed in v6 |
| 19 Oct 2026 | Checklist review | v7.1; contracts with the vault router, SDK, web, worker | 3 Medium, 7 Low. Taken into the 21 Oct remediation |
| 21 Oct 2026 | Two reviews: a security-audit run and an EVM checklist run | v8 at `19098a5`, older versions from history; whole system | 1 Medium, 13 Low, 1 Info; and 6 Medium, 59 Low, 24 Info |
| 21 Oct 2026 | Remediation | Produced v9 (`f090b5b`) | 221 items in 73 clusters; 4 accepted, 3 left as owner decisions |
| 24 Oct 2026 | Two deep reviews | v9 at `f090b5b`; whole system | No confirmed findings; 29 leads, rated 22 Low and 7 Info. Off-chain fixes; contracts unchanged |
| 29 Oct 2026 | Deep review | v10 at `73df636`; contracts, SDK, web, worker | No High or Medium; 8 Low, 10 Info. Fixed in v11 |
| 29 Oct 2026 | Final review | v11 at `52c5cb1`; contracts, and the off-chain code against v10 and v11 | 1 Medium (off chain), 5 Low, 16 Info. Of 71 earlier contract items: 48 fixed, 17 accepted, 4 open, 0 regressed |
| 29–31 Oct 2026 | Final remediation | v11 as released (`0d62ecb`) | Every final-review item fixed or accepted. Its contract changes (a buy held to what its route kept, the vault router's pull path) were checked by that pass's own re-review, not by a new full review |
| 9 Dec 2026 | v12 moves review | Everything in `contracts/src` since `d6a8d78` (v11's follow-up and v12), and the SDK's `movePlan.ts` | 1 Medium (R-01: anyone's 1 wei of collateral on a move's target cancelled the trims-off carry), fixed in the next account version with its PoC as a regression test. 16 hypotheses checked, none confirmed |

Account v12 (`SkateAccountMoves.sol`, `SkateAccountCore.sol`, split out of the account for it, and `migrateMarket`) has run on both testnets since 8 Nov 2026 and was committed on 23 Nov 2026. Only the 9 Dec review covers it, one internal pass against the eight before it.

The PoCs from the 29 Oct final review are in `contracts/test/audit-poc/`.

## Tests

```bash
cd contracts
./install-deps.sh
forge test
```

550 test functions in 51 files under `contracts/test`, against the current sources:

| Area | Files | Tests |
|---|---|---|
| Account: opens, exits, fees, orders, trims, successors (`SkateAccount*.t.sol`, named for the version they were written for) | 7 | 128 |
| Bundles, leverage and sandwiches (`SkateLeverage`, `SkateMev`, `SkateMocks`) | 3 | 41 |
| Vault router and spUSDG (`SkateVaultRouter`, `SkateVaultAccount`, `SkateMockSparkVault`) | 3 | 40 |
| Adding markets (`SkateAddMarkets`) | 1 | 15 |
| The Base mirror's router (`SkateMirrorRouter`) | 1 | 9 |
| `v9/`: fees, guards, the pool guard, orders, moves, refunds, closures, scripts, review findings | 14 | 155 |
| `v10/`: the closure calendar | 1 | 6 |
| `v11/`: fixes, deploy script, router donations, sale settlement, vault pull, and an invariant run (`V11Invariants`, a handler driving every account action as owner, keeper and anyone) | 10 | 50 |
| `v12/`: `migrateMarket`, the moves module's safety, a Robinhood mainnet fork | 3 | 68 |
| `audit-poc/`: PoCs from the 29 Oct final review | 5 | 26 |
| Fork suites (`SkateFork`, `SkateV8UpgradeFork`, `SkateBaseMirrorFork`) | 3 | 12 |

Fork tests skip unless their RPC is set:

| Suite | Env | Forks |
|---|---|---|
| `SkateFork.t.sol`, `SkateV8UpgradeFork.t.sol` | `RH_TESTNET_RPC_URL` | Robinhood Chain testnet: the live UniversalRouter and pools, and a version upgrade |
| `SkateVaultAccount.t.sol` (`SkateVaultRouterMainnetForkTest`) | `RH_MAINNET_RPC_URL` | Spark's real spUSDG vault |
| `SkateBaseMirrorFork.t.sol` | `BASE_SEPOLIA_RPC_URL`; `BASE_RPC_URL` (Base mainnet, default `https://mainnet.base.org`) | Base Sepolia, reading Base mainnet: B20 tokens through an account |
| `v12/V12GalaxyToThesisFork.t.sol` | `RH_MAINNET_RPC_URL` (default Robinhood's public RPC), `FORK_BLOCK` | Robinhood Chain mainnet's two NVDA markets. It runs whenever the public RPC answers; leave it out with `--no-match-path test/v12/V12GalaxyToThesisFork.t.sol` |

```bash
RH_TESTNET_RPC_URL=https://rpc.testnet.chain.robinhood.com forge test --match-contract SkateForkTest
BASE_SEPOLIA_RPC_URL=https://sepolia.base.org forge test --match-contract SkateBaseMirrorFork
```

Off chain, vitest suites cover the SDK (46 files), the worker (63) and the web app (56): `pnpm --filter @skate/sdk test`, `pnpm --filter @skate/worker test`, `pnpm --filter @skate/web test`.
