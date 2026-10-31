# Robinhood Chain facts for Skate

Researched 2026-10-05. [CHAIN] = verified with JSON-RPC, [DOC] = official docs, [3P] = third party, UNVERIFIED = provenance unknown.

## Networks

| | Testnet | Mainnet |
|---|---|---|
| Chain id | 46630 [CHAIN] | 4663 [CHAIN] |
| RPC | `https://rpc.testnet.chain.robinhood.com` (rate-limited) | `https://rpc.mainnet.chain.robinhood.com` (rate-limited) |
| Alchemy | `https://robinhood-testnet.g.alchemy.com/v2/{KEY}` | `https://robinhood-mainnet.g.alchemy.com/v2/{KEY}` |
| Explorer | `https://explorer.testnet.chain.robinhood.com` (Blockscout, API open) | `https://robinhoodchain.blockscout.com` |
| Gas | ETH (Arbitrum Orbit, settles to Sepolia) | ETH |

Testnet faucets [3P]: `faucet.testnet.chain.robinhood.com` (official, bot-checkpointed), Alchemy, QuickNode, Chainstack, Chainlink (`faucets.chain.link/robinhood-testnet`).

Present on testnet [CHAIN]: Permit2 (canonical), Multicall3, Arachnid CREATE2 deployer, CreateX, WETH `0x7943e237c7F95DA44E0301572D358911207852Fa`.

## Testnet: why Skate deploys its own Morpho

Official Morpho (Blue, AdaptiveCurveIrm, Bundler3, GeneralAdapter1) is **not** deployed on testnet; Morpho's docs list no Robinhood testnet. Community copies exist but are unofficial. Uniswap v4 code exists on testnet but the pools are thin (a few hundred units of each faucet stock token), and there is no official NVDA, MSTR or cbBTC on testnet. Skate therefore deploys the audited Morpho stack itself, with mock tokens and keeper-fed mock Chainlink feeds. Swaps use the official v4 PoolManager (`0x8366…0951`), V4Quoter (`0x8Dc1…8F94`) and UniversalRouter 2.1.1 (`0x8876…0904`), the same addresses as mainnet, through Skate-created USDG pools of the mock tokens that `SkateMarketMaker` seeds and keeps at the oracle price.

## Mainnet addresses (the production target)

Morpho [DOC + CHAIN]:

| Contract | Address |
|---|---|
| Morpho Blue | `0x9D53d5E3bd5E8d4Cbfa6DB1ca238AEA02E651010` (not the 0xBBBB… address) |
| AdaptiveCurveIrm | `0x2BD3d5965B26B51814AC95127B2b80dD6CcC0fa1` |
| MorphoChainlinkOracleV2Factory | `0xB7c16F6F8cF531447Bf27Ca7220f981E79C9cdF2` |
| Bundler3 | `0x6478e9393d4C5bB4d53ee881d1DE78786A0344a6` |
| GeneralAdapter1 | `0xc5E188541D107e8B79e43478bDE365F1406665D6` |

No swap adapter (Paraswap etc.) is deployed for Robinhood, so bundles pay UniversalRouter directly and call `execute` with a V4_SWAP that settles the exact amount paid, then a SWEEP that sends back what's left (the same call on testnet and mainnet).

Uniswap [DOC + CHAIN]: v3 Factory `0x1f7d7550b1b028f7571e69a784071f0205fd2efa`, QuoterV2 `0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7`, SwapRouter02 `0xcaf681a66d020601342297493863e78c959e5cb2`; v4 PoolManager `0x8366a39cc670b4001a1121b8f6a443a643e40951`, Quoter `0x8dc178efb8111bb0973dd9d722ebeff267c98f94`; UniversalRouter `0x8876789976decbfcbbbe364623c63652db8c0904` (2.1.2: `0x204FAca1764B154221e35c0d20aBb3c525710498`).

Tokens [DOC + CHAIN]:

| Token | Address | Decimals |
|---|---|---|
| USDG | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` | 6 |
| NVDA | `0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC` | 18 |
| MSTR | `0xec262a75e413fAfD0dF80480274532C79D42da09` | 18 |
| cbBTC (CCIP-bridged, address UNVERIFIED-official) | `0xCEC185eB182c47d1bA1EFc84e6959e18cd620Be4` | 8 |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | 18 |
| syrupUSDG (Maple, CCIP-bridged from Ethereum's ERC-4626 vault `0x87b6…3Cd7A`) | `0x40858070814a57FdF33a613ae84fE0a8b4a874f7` | 6 |
| spUSDG (Spark Savings USDG, an ERC-4626 vault on USDG native to Robinhood Chain; [Spark's address registry](https://github.com/sparkdotfi/spark-address-registry/blob/master/src/Robinhood.sol)) | `0xde770c84FE66E063336b31737cFE9790f18c4087` | 6 |

Stock tokens implement ERC-8056 `uiMultiplier()` (not rebasing): underlying shares = raw × uiMultiplier / 1e18. NVDA's was 1.000775…; Robinhood says the Chainlink stock feeds already include it.

Chainlink feeds [DOC + CHAIN], 8 decimals, 24h heartbeat, 0.5% deviation:

| Feed | Address | Hours |
|---|---|---|
| RHNVDA / USD | `0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15` | us_equities 24/5 |
| Robinhood MSTR / USD | `0x396118bdFB181e6240E74D243F266B061c0edc3D` | 24/5 |
| BTC / USD | `0xa2c5184bF03d373Dc9dE4876eb4Bce595B460251` | 24/7 |
| CBBTC / USD | `0x0009cD492adf8167f9eEBf1293556A673530a21a` | 24/7 |
| USDG / USD | `0x61B7e5650328764B076A108EFF5fa7282a1B9aD2` | 24/7 |
| syrupUSDG / USDG Exchange Rate (**18 decimals**, USDG per syrupUSDG; published daily ~19:10 UTC) | `0x3bEdEA9CE3ead0Db4EA60dC497568DEdDe85dBa3` | 24/7 |

The syrupUSDG feed is the one the mainnet syrupUSDG/USDG Morpho market's oracle (`0x152c…Ca91`, MorphoChainlinkOracleV2 with no quote feed) prices with, so syrupUSDG is valued at NAV, not at its DEX price (~0.1% lower). On 2026-10-12 it read 1.014482851852623049, up 4.98% a year over 30 days (docs/rates.md).

Skate's testnet keeper copies each mainnet round onto the testnet mock feed with mainnet's own publish time, so a testnet feed is exactly as old as mainnet's. These feeds are deviation-triggered with a 24h heartbeat, so their age says little about whether a market is open: the app takes market hours from the session calendar and the account factory's holiday closures instead. See `docs/perp-funding-apis.md`, "Worker implementation notes".

## Trust

What the chain and the token issuers can do, whatever skate9's contracts say. Checked 2026-10-21.

- **Censorship.** Mainnet runs ArbOS 61 (`ArbSys(0x64).arbOSVersion()` = 116) [CHAIN]. Its operator can filter any transaction by registering its hash in the `ArbFilteredTransactionsManager` precompile, even one force-included through Ethereum's delayed inbox, so force inclusion is no reliable escape. L2BEAT doesn't rate the chain even Stage 0, and its core contracts can be upgraded by a Robinhood multisig with no delay, so there is no exit window [3P, [L2BEAT](https://l2beat.com/layer2s/projects/robinhood)]. skate9's `FEE_DELAY`, `SUCCESSOR_DELAY` and every exit only help while the chain includes the user's transactions.
- **USDG.** An upgradeable EIP-1967 proxy (implementation `0x6818…6f8f`) that answers `isFrozen(address)`, so its issuer can freeze any address, a skate9 account included [CHAIN]. A frozen account can't take USDG in, so its `repay` and `reduce` revert; anyone can still repay its Morpho debt directly (docs/exit-without-skate9.md, section 6).
- **Stock tokens.** NVDA is a beacon proxy (beacon `0xe10b…1b00`) whose implementation (`0xb354…5aE2`) has `adminBurn(address,uint256)`, `pause()` and `isBlocked(address)` [CHAIN]: the issuer can burn from any holder, pause transfers and block addresses, and can upgrade all of it through the beacon. Who holds those roles, and whether a timelock sits in front of them, isn't checked.

## Existing mainnet Morpho markets (USDG loan)

Large, listed: USDe 91.5% (`0xc845…ddd6`, ~$354M), syrupUSDG 91.5% (`0x919a…61c7`, $133M supplied, ~89% utilized, ~4.2% borrow), spUSDG 91.5% (`0x0309…4114`), mGLO 91.5%. Skate's testnet syrupUSDG market copies the syrupUSDG one: same LLTV, decimals and oracle shape. Its spUSDG market copies the spUSDG one (oracle `0xe694…1574`, a MorphoChainlinkOracleV2 that reads the vault itself, no feeds): same LLTV, decimals and oracle shape, over a mock Spark vault whose rate follows mainnet's. There is no Chainlink spUSDG feed.

Stock collateral, small and unlisted, all 62.5% LLTV: NVDA `0x8b16891f…9c3e` (~$686k, 100% utilized), NVDA `0x66306c08…4edc` (~$6.6k), MSTR `0x01baec96…bc80`, cbBTC `0x26f3bd59…103b`.

## Mainnet DEX depth [3P, DexScreener]

- NVDA/USDG: Uniswap v3 0.05% `0xd4EB21209C4D6093f80B5b84f5C45cc093EA14a3` ~$3.1M; v4 pools ~$0.4–0.8M each.
- MSTR/USDG: v4 ~$1.35M and ~$1.17M; v3 1% `0x17578C0e0D15da44f31677263114F71aE76653EA` ~$0.56M.
- cbBTC/USDG: v4 ~$0.69M; v3 0.05% `0x9664D869540E9D0a76f12C6623946C6D5d201e09` ~$0.11M; cbBTC/WETH v3 ~$1.3M.
- syrupUSDG/USDG: v4 0.08%, tick spacing 5, no hooks, pool id `0xeda1…9ae2`, ~$1.8M; concentrated, so ~0.06% price impact per $100k [CHAIN].
- spUSDG/USDG: three v4 pools (0.05%/10 `0x2585…4134`, a hooked 0/10 `0x5e59…8730`, 90%/18000 `0xa514…8288`), about $100 in all on 2026-10-19 [CHAIN]. spUSDG converts through the vault (deposit, redeem) at NAV instead.

Loops above the low six figures will see meaningful slippage on mainnet.
