# Exit without skate9

Every way out of a skate9 position works without the app, the API or the keeper. Your wallet calls your skate9 account, or Morpho, directly. The lines below use [Foundry's `cast`](https://book.getfoundry.sh/reference/cast/); any tool that can send a contract call works.

Checked against the deployed contracts on 2026-10-29. Testnet values first; on mainnet, use mainnet's addresses.

## Addresses

Robinhood Chain Testnet (46630). The current ones are also in `contracts/deployments/46630.json` and under Advanced, Contracts in the app.

| | Address |
|---|---|
| Morpho | `0x75150280a26Fda23697E4B06fe9DB46A4ce1D2A2` |
| USDG | `0x17BEC468DE58279d5e8Fc73b27913dcD9F88C184` |

skate9 account factories, newest first. Your account lives on the version you opened with.

| Version | Factory |
|---|---|
| 12 | `0x2c96372116e6Ce5a88139eCE2E249f44799a65c5` |
| 11 | `0x18F3F0AeD3826FF9F544EC79AA3C334CB0458FF3` |
| 10 | `0xb6Bf656C454761613Ce2B86a5C785f8196957583` |
| 9 | `0xE21D48b6a135DC56a45CF584925b783e7357205b` |
| 8 | `0x4C6ae21e12f2962DC74b03469b57F8f1D591C9cE` |
| 7.1 | `0x6b61B3f1289814D72e49847051aEEb6eA955Ea0D` |
| 7 | `0x34d35a52b73F6f8eC547722fe4358fA6EF1767Ac` |
| 6 | `0xEBae54421f6a9c9B5f5a3635D4c77DacDC2F0931` |
| 5 | `0x7f3A996Cf568ceC87bF3ACe5651066Ab8F70612C` |
| 4 | `0x6359d8869Fa849D85DF7E22C14016A17752022cD` |
| 3 | `0x35B185994F5Eb7892E8dd8f30C863bA21691f2f5` |
| 2 | `0x1F692Bdced1Bb13FC2229396beB0038d05f93C40` |
| 1 | `0x3CE91564531d1979D3d99d5193dc3A216816e1aC` |

Base Sepolia (84532), the mirror of Base mainnet's stock markets: Morpho `0xfe4d487C871A725C94f9684979c34cf026456d30`, USDC `0xFae9CB07598c5693fb73940AD0A7aDC23F6e6c92`, account factories v12 `0x086bA23888C612Ab5304AaA5CE0799bf99034Bc3`, v11 `0xAa13BA7197da8663e576369fDe2aD678c972d3F0`, v10 `0x91bb0794076E665123a6171dF79307DFDF61afb7` and v9 `0xCC5DDf49e8d8Aa7D224867dAA76B0771Facac012`. The calls below work there the same way, with `https://sepolia.base.org` as the RPC and USDC for USDG.

Which calls each version has:

| Call | Versions |
|---|---|
| `repay`, `sweep` | all |
| `reduce` | 2 on |
| `cancelOrder`, `expireOrder` | 3 on |
| `setTrims` | 4 on |
| `revokeSuccessor` | 5 on |

## 1. Find your account and position

```bash
export ETH_RPC_URL=https://rpc.testnet.chain.robinhood.com
export MORPHO=0x75150280a26Fda23697E4B06fe9DB46A4ce1D2A2
export USDG=0x17BEC468DE58279d5e8Fc73b27913dcD9F88C184
export FACTORY=0x2c96372116e6Ce5a88139eCE2E249f44799a65c5   # your version's factory
export ME=0xYourWallet

# Your account is a fixed address per wallet and factory. It exists if it has code.
export ACCOUNT=$(cast call $FACTORY "accountOf(address)(address)" $ME)
cast code $ACCOUNT

# The market: its id is in the deployment file. Morpho turns it into the market's parameters.
export ID=0xe8909407ec7fd0f4fdfa0882d41d4f656e5258d2ddcfe44c55ac5692dc36e782   # NVDA
cast call $MORPHO "idToMarketParams(bytes32)(address,address,address,address,uint256)" $ID
export MP="(loanToken,collateralToken,oracle,irm,lltv)"   # the five values above, in that order

# The position: supply shares, borrow shares, collateral.
cast call $MORPHO "position(bytes32,address)(uint256,uint128,uint128)" $ID $ACCOUNT
export SHARES=<borrow shares>

# Its debt in USDG units (6 decimals) and the collateral's oracle value. Any version's account works here.
cast call 0x2c96372116e6Ce5a88139eCE2E249f44799a65c5 "health((address,address,address,address,uint256),address)(uint256,uint256)" "$MP" $ACCOUNT
```

`health` reads Morpho's last stored totals, so the debt grows a little by the time you send. Pull a bit more than it shows: what a repay doesn't use comes back.

Every call below is sent from the wallet that owns the account (`--account` names your Foundry keystore; `--private-key` or a hardware wallet flag also works).

## 2. Close from your wallet

Needs USDG in your wallet for the whole debt. It needs no price, no sale, no router and no keeper, so it works while the oracle is down or stuck.

```bash
export PULL=<a little more than the debt>
cast send $USDG "approve(address,uint256)" $ACCOUNT $PULL --account me
cast send $ACCOUNT "repay(((address,address,address,address,uint256),uint256,uint256,uint256))" "($MP,$PULL,$(cast max-uint),$(cast max-uint))" --account me
```

The three numbers are the USDG to pull, the borrow shares to burn (`max` for all of them) and the collateral to send to your wallet (`max` for all of it, less skate9's fee in collateral).

## 3. Repay part, or take collateral out

The same call. Repay only:

```bash
cast send $ACCOUNT "repay(((address,address,address,address,uint256),uint256,uint256,uint256))" "($MP,$PULL,$SOME_SHARES,0)" --account me
```

Take collateral out only (pull 0, shares 0). Morpho refuses an amount that would leave the position past its liquidation line.

```bash
cast send $ACCOUNT "repay(((address,address,address,address,uint256),uint256,uint256,uint256))" "($MP,0,0,$AMOUNT)" --account me
```

## 4. Close by selling

`reduce` repays with a sale of the collateral. It needs a swap route: a call to an allowlisted router that sends the USDG back to the account.

```bash
cast send $ACCOUNT "reduce(((address,address,address,address,uint256),uint256,uint256,uint256,uint16,bool,uint256,(address,address,bool,bytes)))" "($MP,$(cast max-uint),$(cast max-uint),$MIN_OUT,150,true,$DEADLINE,($ROUTER,$ROUTER,true,$ROUTE))" --account me
```

In order: borrow shares to burn, collateral to sell, the least USDG the sale must return, how far under the oracle value it may fill (in bps, at most 2,000), whether to send what's left to your wallet, a deadline (unix seconds), and the route. For Uniswap's UniversalRouter the route is `(router, router, true, <execute calldata>)`: the account sends the collateral to the router first, then calls it. Building that calldata by hand is fiddly; the repay paths need none.

Anyone can leave collateral in the router, and a sale that settles the router's whole balance sells it too, which can drag the sale under the route's per-unit price floor. So settle exactly what the account sends and sweep the rest back to the account, as the app does for a partial sale. A whole account close settles the balance, so the app first sweeps the router to your wallet (anyone can).

A sale must fill at the oracle value less your limit. If the oracle price sticks far above the market (a frozen feed), no route can meet that and `reduce` reverts. Repaying from your wallet doesn't depend on it.

If the oracle can't price the sale at all (it reverts or answers zero), a version 9 or later account still sells the whole position: every borrow share and all the collateral (`$(cast max-uint)` for both, as above). It takes skate9's fee in collateral first, and only `$MIN_OUT` and the route's own limits bound the sale. A partial sale reverts, since Morpho checks the position's health with the oracle while any debt is left. The app offers this as Sell all on a market with no price, beside Repay and close.

## 5. Withdraw, sell, repay

No USDG for the whole debt and no sale through the account? Close in rounds:

1. Take out collateral the position can spare (section 3). Aim a few points under the liquidation line. Morpho refuses more.
2. Sell it for USDG anywhere, from your wallet.
3. Repay with it (section 3, repay only). Burn a few shares fewer than the USDG covers.
4. Repeat. Each round frees more collateral. When the debt is gone, take the rest out with `repay` (`$MP,0,0,max`).

It works while the oracle is stuck, since Morpho itself prices the withdrawals. Tests closed a 3x position in 2 to 9 rounds.

## 6. Your account can't receive USDG

If USDG is frozen at your account's address, `repay` and `reduce` revert: the USDG has to pass through the account. Anyone can repay the account's Morpho debt directly instead, then the account sends the collateral home without touching USDG:

```bash
cast send $USDG "approve(address,uint256)" $MORPHO $PULL --account me
cast send $MORPHO "repay((address,address,address,address,uint256),uint256,uint256,address,bytes)" "$MP" 0 $SHARES $ACCOUNT 0x --account me
cast send $ACCOUNT "repay(((address,address,address,address,uint256),uint256,uint256,uint256))" "($MP,0,0,$(cast max-uint))" --account me
```

If your wallet is the one frozen, the Morpho repay can come from any other wallet; the collateral still only goes to yours. If a stock's issuer blocks your wallet, sending the stock to it fails; sell it with `reduce` instead.

## 7. Stop a chunk order

```bash
cast call $ACCOUNT "liveOrders()"
cast send $ACCOUNT "cancelOrder(bytes32)" $ID --account me
```

The unused deposit comes back to your wallet. Anyone can end an order past its deadline with `expireOrder(bytes32)`.

## 8. Trims on or off

```bash
cast send $ACCOUNT "setTrims((address,address,address,address,uint256),bool)" "$MP" false --account me
```

## 9. Take back a newer version's permission

Moving to a new version lets your new account take over the old one's positions. Take that permission back on the old account:

```bash
cast call $ACCOUNT "successor()(address)"
cast send $ACCOUNT "revokeSuccessor()" --account me
```

Do it after the last market has moved; until then each market needs it. The permission covers every market of the old account and stays on until you send this: no account version takes it back on its own. The app offers it in Portfolio once the old account is empty. From version 9, anyone can send it once skate9's factory no longer names that successor.

## 10. Tokens left in the account

A refund your wallet couldn't receive (a frozen wallet, for example) stays in the account. Send all of one token home:

```bash
cast send $ACCOUNT "sweep(address)" $TOKEN --account me
```

## What can still stop an exit

- **The chain.** Every exit needs Robinhood Chain to include your transaction.
- **A stuck price.** Blocks selling (`reduce`), not repaying.
- **Collateral left in the router.** Can block a sale that settles the router's whole balance until someone sweeps it out. Not repaying.
- **skate9's factory owner.** It can drop a swap router at once, which stops `reduce` through it. It can't stop `repay`, withdrawals, `cancelOrder`, `setTrims` or `sweep`.
- **A new wallet.** Your account belongs to the wallet that created it, for good. To move a position to another wallet, close it and open it again from the new wallet, paying fees and swap costs both ways.
