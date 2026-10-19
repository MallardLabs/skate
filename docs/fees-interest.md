# Fees: taking a share of borrowers' interest

Researched 2026-10-12. Mainnet reads are from Robinhood Chain (4663) and the Morpho API on that date. Not legal advice.

## Summary

1. **Morpho's own market fee is out.** Only Morpho's owner can switch it on. On Robinhood Chain that's the Morpho DAO's 5-of-9 Safe. The fee is capped at 25%, comes out of lenders' yield, goes to one global recipient, and has never been turned on.
2. **To enforce a cut of borrowers' interest, skate9's contract must be the borrower.** That means a per-user account contract (an ERC-1167 clone owned by the user). The split orders and gentle liquidation need the same contract, so it can be built and audited once.
3. **Without new contracts there are two weaker options.** A fee on accrued interest charged in skate9's own reduce and close bundles works, but users skip it by closing anywhere else. A vault or curator deal taxes lenders, not borrowers, and needs depositors.
4. **The money scales with debt and time.** At $10M average debt and 6% borrow, a 10% cut is about $60k a year. At $100M it's about $600k. A vault earns that much only if it supplies all of the markets.
5. **Recommendation:** launch with the front-end interest fee, shown in the cost and in "% cheaper". Build the account contract together with split orders and pre-liquidation, and move the fee on-chain there. Add a revenue share if a partner vault supplies the markets.

## Who pays: lenders or borrowers

Interest on Morpho flows from borrowers to lenders. A "skim" can sit on either side, and that changes who notices.

| Route | Taken from | Borrower's rate | Enforced |
|---|---|---|---|
| 1. Morpho market fee | Lenders' share of interest | Unchanged | Yes, but only Morpho's owner controls it |
| 2. Vault curation | Depositors' yield in skate9's vault | Unchanged | Yes, on the vault's share of supply |
| 3. Per-user account contract | Added to the borrower's cost | Market rate plus the fee | Yes |
| 4. Front-end fee at close | Added to the borrower's cost | Market rate plus the fee | No, users can close elsewhere |

Lender-side fees still reach borrowers in the end. AdaptiveCurveIrm moves the rate to keep utilization near 90%. If lenders net less, fewer of them supply, and the borrow rate drifts up.

## 1. Morpho Blue's market fee

**How it works.** Verified in `contracts/lib/bundler3/lib/morpho-blue/src`:
- `setFee(marketParams, newFee)` is `onlyOwner` and requires `newFee <= MAX_FEE` (`Morpho.sol:123–127`).
- `MAX_FEE` is `0.25e18`, so 25% of interest (`libraries/ConstantsLib.sol:5`).
- `setFeeRecipient` is also `onlyOwner`. There is one `feeRecipient` for the whole Morpho deployment, not one per market (`Morpho.sol:139–142`).
- On every accrual, `_accrueInterest` adds the full interest to supply, then mints supply shares worth `interest × fee` to `feeRecipient` (`Morpho.sol:483–509`). Lenders absorb the fee. Borrowers pay the same rate either way.

**Mainnet.**
- `owner()` on Robinhood Morpho Blue (`0x9D53…1010`) is `0x0605…9728`, a Safe with a 5-of-9 threshold.
- `feeRecipient()` is `0x0000…0000`. Morpho's docs list the fee switch as a governance power ([Governance & Fees](https://docs.morpho.org/morpho/concepts/governance-&-fees)). It has never been activated anywhere (docs/rates.md: a `fee_gte: 0.0001` query over every Morpho market returns nothing).
- So skate9 cannot set a fee on mainnet markets. Getting one would mean persuading the DAO to switch it on, and then sharing a recipient that the DAO controls. That isn't a plan.

**Testnet.** skate9's deployer owns the testnet Morpho, so it could call `setFee` today. Don't. Mainnet can't copy it, and the rate keeper pins the borrow APY, so the fee would only lower testnet supply APY.

**1b. skate9's own Morpho Blue deployment.** Morpho Blue was licensed BUSL-1.1 with a change date of "the earlier of 2026-01-01" or a later trigger. It has been GPL-2.0-or-later since 2026-01-01 (`morpho-blue/LICENSE`). skate9 could now deploy its own instance and own `setFee`. It would lose everything that makes Morpho useful here:
- the existing USDG lenders (Steakhouse's $546M vault allocates to the canonical instance);
- the Morpho app and API listing;
- the liquidator ecosystem.

That is a new lending protocol with a cold start, so I don't recommend it.

- **Liquidations:** no effect.
- **UX cost:** none.
- **Compliance:** not applicable.

## 2. Curating a Morpho vault

**How it works.** skate9, or a partner, runs a Morpho vault that takes USDG deposits and supplies them to skate9's markets. The vault charges a fee on the interest it earns.
- Robinhood Chain uses **Vault V2**. The Morpho API lists no MetaMorpho v1 vaults on chain 4663.
- Vault V2 has a performance fee of up to 50% of interest and a management fee of up to 5% a year on total assets. The curator sets both, behind a timelock. Both are paid by minting vault shares to `performanceFeeRecipient` and `managementFeeRecipient` ([Fees](https://docs.morpho.org/curate/concepts/fee/)).
- MetaMorpho v1 had only the performance fee, up to 50%, set by the owner with no timelock (same page).

**What skate9 earns.** Fee × the vault's share of supply × the interest borrowers pay. skate9 earns on the vault's share of supply, not on skate9's borrowers. A vault that supplies a quarter of a market earns a quarter of that market's interest, whoever opened the positions.

**Live comparables on Robinhood Chain** (Morpho API, 2026-10-12):

| Vault | Assets | Performance fee | Management fee | Net APY |
|---|---|---|---|---|
| Steakhouse USDG | $546.4M | 0% | 0% | 3.76% |
| Galaxy USDG RH Stock Tokens | $2.1M | 0% | 0.05% | 4.03% |
| NetNet Credit | $1.3M | 10% | 0% | 38.3% |
| Purinta USDG | $63k | 5% | 0% | 4.98% |

**The cold start.**
- Robinhood Earn sends USDG to Steakhouse at 0% fees (docs/rates.md). A new skate9 vault has to find its own depositors.
- At 90% utilization and 6% borrow, the gross supply APY is about 5.4%. After a 10% fee that's about 4.9%; after 20%, about 4.3%. Both beat Steakhouse's 3.76%.
- That edge is real, but it comes with stock collateral, thin liquidation pools and weekend price gaps. Depositors will want paying for that risk.
- Likely sources of deposits:
  - skate9's own users, through an Earn tab. Today Earn only illustrates a possible future product.
  - A partner. docs/viability-and-compliance.md assumes Mezo's vault supplies the markets.
  - skate9's own treasury.

**Curator duties.**
- **Setup:** set caps per adapter, collateral and market. Raising a cap is timelocked; lowering one is instant ([Roles](https://docs.morpho.org/curate/tutorials-v2/roles/)).
- **Before deposits:** make a dead deposit, lock the adapter registry and harden the timelocks ([Checklist](https://docs.morpho.org/curate/tutorials-v2/checklist/)).
- **Ongoing:** review oracles and LLTVs, watch liquidations, and run emergency procedures.
- **Bad debt:** it lowers the vault's share price, so the depositors bear it and the curator's reputation suffers.
- **Listing:** creating a vault is permissionless. Being listed in the Morpho app is "subject to listing process", and the criteria aren't published ([Vault V2](https://docs.morpho.org/learn/concepts/vault-v2/)).

**Lighter variants.**
- **Revenue share with an existing curator.** skate9 brings the borrowers and the curator shares its fee. Morpho documents both an off-chain agreement (example: 50/50 on performance fees) and an on-chain splitter as the fee recipient ([Generate revenue](https://docs.morpho.org/developers/earn/concepts/generate-revenue/)). This only pays if the curator charges a fee. Steakhouse USDG charges 0%.
- **Fee Wrapper.** A Vault V2 that adds a fee on top of an existing Vault V2 ([Fee Wrapper](https://docs.morpho.org/build/earn/concepts/fee-wrapper/)). It earns on the deposits skate9 brings, not on borrowers' interest. It would suit a future Earn tab.

**The rest.**
- **Technical:** no new contracts if a partner curates; Morpho's Vault V2 if skate9 curates. The app keeps working unchanged, because borrowers still borrow from the same markets.
- **Bypass:** none. Borrowers pay the market rate whoever supplies it.
- **Liquidations:** unchanged for borrowers. The vault's depositors take any bad debt.
- **UX cost:** none for borrowers.
- **Compliance:** a curator decides where depositors' money goes, in markets backed by tokenized securities. That looks like asset management. ESMA and the EBA have proposed rules for services that give access to DeFi lending (links in docs/viability-and-compliance.md). A partner curator keeps skate9 out of that role.

## 3. Positions held through skate9's own contracts

### 3a. A per-user account contract

**How it works.**
- A factory deploys one small account per wallet, an ERC-1167 clone ([EIP-1167](https://eips.ethereum.org/EIPS/eip-1167)). It uses CREATE2 with the owner's address as salt, so the app can compute the address without a lookup.
- The account, not the wallet, is the Morpho borrower. Morpho only lets a position's owner, or an address it has authorized, borrow or withdraw (`_isSenderAuthorized`, `Morpho.sol:467–469`). Only the account's code decides what happens to the position, and that is what makes the fee enforceable.

**Measuring the fee.**
- Morpho debt is `borrowShares × totalBorrowAssets / totalBorrowShares`, and the share price only goes up.
- The account stores the share price at its last checkpoint. Interest since then is `borrowShares × (price now − price then)`, and the fee owed is that times the fee share.
- The account settles the fee before any change to `borrowShares`, then moves the checkpoint. That's one Morpho read, and it's exact.

**Collecting it.** Collect it as extra debt:
- At the start of every action, the account borrows the fee owed on its own behalf and sends it straight to skate9's fee recipient.
- A permissionless `chargeFee()` lets the keeper do the same now and then for idle positions, say weekly.
- If borrowing would make the position unhealthy, the fee is carried as an IOU and settled from the proceeds at close.
- Because the fee becomes debt, collateral can't leave without it being repaid. The user needs no USDG to pay it.

**Bypass.** None, as long as the account never forwards arbitrary calls or grants Morpho authorization to arbitrary addresses. Two rules prevent that:
- It only calls Bundler3, and it authorizes a fixed list of contracts: GeneralAdapter1, Morpho's PreLiquidation, and the split-order logic if that's a separate contract.
- The owner can always act through the account, including closing with no skate9 server running.

As built (account v5, kept in v6): anyone can repay an account's debt straight on Morpho, so the account remembers the position it last left. If debt disappears without collateral leaving (a trim or liquidation always takes collateral), the fee is charged on the debt it last held. With no debt left to borrow against, the fee is taken in collateral at the oracle price. A fee that can't be delivered (a frozen recipient, no price) stays pending rather than blocking an exit.

Moving to a new version (v6): a fee still owed on the old account moves with the position, and the old account waives its copy once it is empty, so the fee is charged once. On the old account that shows as a `FeeWaived` event, which is not lost revenue.

**What changes in this codebase.**
- **Bundles** (`packages/sdk/src/bundles.ts`):
  - **Who acts:** GeneralAdapter1 borrows and withdraws on behalf of `initiator()`, the address that called `Bundler3.multicall` (`GeneralAdapter1.sol:240–248, 327–334`). So the account must call `multicall` itself: the wallet calls `account.execute(bundle)`, which calls Bundler3.
  - **Addresses:** today's bundles put `user` in `onBehalf` and `erc20Transfer(…, user, …)`. These become the account, and outputs are swept to the owner.
  - **Deposits:** `erc20TransferFrom` pulls from the initiator. The account first takes the owner's deposit, through an approval to the account or Permit2.
- **Authorization:** `authorizationTypedData` and `SignedAuthorization` in bundles.ts go away. The account authorizes GeneralAdapter1 when it's created. The first trade deploys it, ideally as `factory.createAndExecute`.
- **Activity log** (`packages/sdk/src/activity.ts:178–183`): event queries use `onBehalf: account`. Fee borrows sent to the fee recipient need their own kind, "fee", so they don't show as borrows.
- **Portfolio reads** (`packages/sdk/src/reads.ts`): positions are read for the account, and balances and allowances for the owner.
- **Worker alerts** (`apps/worker/src/alerts/chain.ts`): subscriptions are by wallet. Map each wallet to its account address before reading positions.
- **Split orders:** the planned split-order contract needs authority over the user's position anyway. The account can hold the order and let the keeper trigger each part within the owner's signed limits. Same contract, one audit.
- **Pre-liquidation:** the account authorizes Morpho's PreLiquidation contract for its own position ([Pre-Liquidation](https://docs.morpho.org/build/borrow/concepts/preliquidation)). Pre-liquidations and normal liquidations work unchanged, because the liquidator only needs the borrower's address.
- **Tests:** the SDK's bundle and MEV tests (`packages/sdk/test/mev.test.ts`, 364 tests), the contract tests and the e2e scripts all assume the wallet is the borrower.

**Gas.** One clone deployment per user, plus a hop and a fee calculation on every action. At testnet's 0.02 gwei, that's a cent or two. It's a rounding error on Robinhood Chain.

**Migrating existing positions.** One transaction with no swap:
1. The user authorizes their new account on their wallet's Morpho position.
2. The account flash-borrows USDG and repays the wallet's debt.
3. It withdraws the wallet's collateral and supplies it to its own position.
4. It borrows to repay the flash loan.

On testnet only demo positions exist, and reopening them is simpler.

**Audit scope.** This contract can borrow against users' collateral, so a bug is critical. In scope:
- the account implementation and the factory;
- the fee math and checkpoints;
- bundle forwarding and the authorization list;
- the exit path;
- split-order execution, if it's merged in.

Expect two independent audits plus invariant tests: the fee never exceeds its cap, only the owner moves funds, and the owner can always exit.

**UX cost.**
- **First trade:** it deploys the account. The separate authorize step goes away.
- **Visibility elsewhere:** positions show under the account's address, not the wallet. The Morpho app and other dashboards won't show them under the user's wallet, which some users will read as lock-in.

**Compliance.** Still non-custodial, because only the owner can move funds. But skate9's revenue now scales with the credit extended, which makes skate9 look more like a lender or margin provider than an interface. Add this to the counsel questions in docs/viability-and-compliance.md.

**Comparable.** Gearbox v3 puts every position in a per-user Credit Account, Gearbox's own contract. A curator sets an interest fee and a liquidation fee per Credit Manager. The fee is collected on repay and split 50/50 between the DAO and the curator ([Gearbox fee sharing](https://docs.gearbox.finance/curators/fee-sharing.md)).

### 3b. One pooled position for everyone

This means one Morpho position holding every user's collateral and debt, with skate9 keeping the per-user records. It doesn't work:
- Morpho checks health and liquidates the pooled position as a whole. One user's losing trade drags everyone toward liquidation, and a Morpho liquidation hits all of them at once.
- To isolate users, skate9 would need its own per-user health checks, liquidation engine and bad-debt handling. That is a new lending protocol on top of Morpho.
- skate9 would hold everyone's funds in one place, which is the custody and security burden the account design avoids.

## 4. A front-end fee on accrued interest

**How it works.** skate9's reduce and close bundles end with one more call: `erc20Transfer(USDG, feeRecipient, fee)` on GeneralAdapter1 (`CoreAdapter.sol:63`). The fee comes out of the proceeds, so there are no new contracts.

**Computing it from on-chain data.** The SDK already replays each position from Morpho events (`activity.ts`). Charge the fee on every skate9 action, on the interest since the previous skate9 action:

```
interest = debt now
         − debt right after the last skate9 transaction
         − borrowed since + repaid since (including liquidators' and pre-liquidators' repayments)
fee      = fee share × interest
```

`debt now` comes from `expectedBorrowAssets`. The rest comes from the replay. An increase can pay its fee by borrowing that much more, so every action settles the fee.

**Bypass.** Easy. Closing on the Morpho app, another front end or a hand-built bundle pays nothing. So does a position that gets liquidated. It's an honor-system fee, like other interface fees.

**The rest.**
- **Liquidations:** no fee is collected. Pre-liquidation repayments by bots count as repaid debt, not as interest.
- **UX cost:** small, but it must be disclosed. Show the fee accruing on the position, for example "Interest $412 incl. skate9 fee $37".
- **Compliance:** the most familiar of the four routes. Front ends charge per-action fees today. Summer.fi takes 0.2% of value per Multiply action ([DeFi Saver comparison](https://help.defisaver.com/summer.fi/fee-comparison)). The same "lender or margin provider" question as option 3 applies.

## Revenue model

Shared assumptions:
- Average outstanding debt D = $10M or $100M.
- Average leverage 3×, so equity is D/2.
- Average hold 60 days, so the book turns over about 6 times a year.
- Borrow APY 6%, used as a simple annual rate.
- Supply is D / 0.9 at 90% utilization.

Borrowers pay $600k a year in interest at $10M, and $6M at $100M.

| Option | Assumption | D = $10M | D = $100M |
|---|---|---|---|
| 1. Morpho market fee | DAO-controlled | $0 | $0 |
| 1b. Own Morpho instance | 10% / 20% of interest | $60k / $120k | $600k / $1.2M |
| 2. Vault performance fee, vault supplies 25% | 10% / 20% | $15k / $30k | $150k / $300k |
| 2. Vault performance fee, vault supplies 100% | 10% / 20% | $60k / $120k | $600k / $1.2M |
| 2. Vault management fee instead, 0.5%/yr | 25% / 100% of supply | $14k / $56k | $139k / $556k |
| 3. Account contract | 10% / 20% of interest | $60k / $120k | $600k / $1.2M |
| 4. Front-end fee, nobody bypasses | 10% / 20% | $60k / $120k | $600k / $1.2M |
| 4. Front-end fee, 30% of closes elsewhere (illustrative) | 10% / 20% | $42k / $84k | $420k / $840k |

**Per position.** $10k of equity at 3× is $20k of debt. Over 60 days it pays $197 of interest. A 10% fee is $19.73 and a 20% fee is $39.45. That's 0.20% and 0.39% of the user's equity.

**Interest fee vs a fee per trade.**
- A 10% interest fee earns 0.6% of debt a year. A fee of 10 bps of the borrowed amount at open and at close earns 0.2% per round trip.
- The interest fee earns more only on holds longer than 0.2% ÷ 0.6% = 4 months.
- So it rewards long holds, which is the idea. At a 60-day average hold it earns about half as much as a 10 bps-a-side trade fee.

## Keeping "% cheaper" accurate

Options 3 and 4 raise the borrower's real cost. Every quote of the loop's interest must use the market rate × (1 + fee share).

**Where it changes:**
- `costCompare` in `apps/web/src/components/trade/lib.ts:48–67` computes `loopCarryOnEquity(borrowApr, lev)` from `snapBorrowApr(snap)`. It feeds the hero, the trade form, the market list and onboarding.
- `snapBorrowApr` in `apps/web/src/lib/compare.ts:28` feeds `compareVenues`, the docs simulator and the docs page.

**How:** replace both with one `effectiveBorrowApr(snap)` that includes the fee. Use it for the position's yearly interest in dollars too. That keeps every number in the app on the same basis.

**What it does to the headline.** NVDA at 3× today, with borrow at 6.11% APR and the cheapest perp at 5.78% (Hyperliquid, 30-day):

| Fee share | Loop carry on equity | Perp carry | skate9 cheaper by | Break-even borrow at 3× |
|---|---|---|---|---|
| 0% | 12.22% | 17.34% | 29.5% | 8.67% |
| 10% | 13.44% | 17.34% | 22.5% | 7.88% |
| 20% | 14.66% | 17.34% | 15.4% | 7.23% |

Options 1 and 2 leave the borrower's rate unchanged, so the comparison stays as it is. The Terms (`docs/legal/terms.md`) must state whichever fee ships.

## Comparable protocols

| Protocol | Fee on interest | Who sets it | Enforced by |
|---|---|---|---|
| Morpho Blue | 0–25%, never activated | Morpho DAO | Core contract |
| Morpho Vault V2 | Up to 50% performance, up to 5%/yr management | Curator, timelocked | Vault contract |
| Aave v3 | Reserve factor, 20% on Ethereum USDG (docs/rates.md) | Aave governance | Core contract |
| Euler v2 | Per-vault `interestFee`. The DAO may take up to 50% of it; protocol fees were set to 0% in April 2026 | Vault governor | Vault contract ([whitepaper](https://github.com/euler-xyz/euler-vault-kit/blob/master/docs/whitepaper.md), [Fee Flow](https://docs.euler.finance/EUL/fee-flow/)) |
| Gearbox v3 | Interest and liquidation fees per Credit Manager | Curator, split 50/50 with the DAO | Per-user Credit Accounts |
| Summer.fi | 0.2% per Multiply action, not on interest | Front end | Front end |

## Sources

- Morpho Blue source, as vendored in `contracts/lib/bundler3/lib/morpho-blue`: [Morpho.sol](https://github.com/morpho-org/morpho-blue/blob/main/src/Morpho.sol), [ConstantsLib.sol](https://github.com/morpho-org/morpho-blue/blob/main/src/libraries/ConstantsLib.sol), [LICENSE](https://github.com/morpho-org/morpho-blue/blob/main/LICENSE).
- Bundler3 source, as vendored in `contracts/lib/bundler3`: [GeneralAdapter1.sol](https://github.com/morpho-org/bundler3/blob/main/src/adapters/GeneralAdapter1.sol), [Bundler3.sol](https://github.com/morpho-org/bundler3/blob/main/src/Bundler3.sol).
- Robinhood Chain reads, 2026-10-12, Morpho Blue `0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010`:
  - `owner()` = `0x060595638692de6CCd47ca04094F1772D3D39728`, a Safe with `getThreshold()` = 5 and 9 owners;
  - `feeRecipient()` = `0x0`.
- Morpho API (`blue-api.morpho.org/graphql`), `vaultV2s` and `vaults` on chain 4663, 2026-10-12.
- Morpho docs:
  - [Governance & Fees](https://docs.morpho.org/morpho/concepts/governance-&-fees)
  - [Vault fees](https://docs.morpho.org/curate/concepts/fee/)
  - [Vault V2](https://docs.morpho.org/learn/concepts/vault-v2/)
  - [Vault V2 roles](https://docs.morpho.org/curate/tutorials-v2/roles/)
  - [Vault V2 checklist](https://docs.morpho.org/curate/tutorials-v2/checklist/)
  - [Generate revenue](https://docs.morpho.org/developers/earn/concepts/generate-revenue/)
  - [Fee Wrapper](https://docs.morpho.org/build/earn/concepts/fee-wrapper/)
  - [Pre-Liquidation](https://docs.morpho.org/build/borrow/concepts/preliquidation)
  - [Account management and authorization](https://docs.morpho.org/morpho-blue/tutorials/account-managment)
- Gearbox: [Fee sharing](https://docs.gearbox.finance/curators/fee-sharing.md).
- Euler: [EVK whitepaper](https://github.com/euler-xyz/euler-vault-kit/blob/master/docs/whitepaper.md), [Fee Flow](https://docs.euler.finance/EUL/fee-flow/).
- DeFi Saver: [Summer.fi fee comparison](https://help.defisaver.com/summer.fi/fee-comparison).
- [EIP-1167, minimal proxy](https://eips.ethereum.org/EIPS/eip-1167).
- In this repo: docs/rates.md, docs/viability-and-compliance.md, docs/robinhood-chain.md.
