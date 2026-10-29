# skate9 Terms of Use

Last updated: October 21, 2026

> **In short**
>
> - skate9 is an interface. You keep your keys and your funds.
> - Leverage can lose your whole deposit.
> - Testnet tokens have no value.
> - Not available to restricted persons or places.
> - No investment advice.

## 1. About these Terms

These Terms of Use ("Terms") are an agreement between you and [LEGAL ENTITY NAME], registered in [JURISDICTION] with its registered address at [REGISTERED ADDRESS] ("we", "us", "our"). They govern your use of the skate9 website at [WEBSITE URL], its API and related features (together, "skate9"). skate9 was previously called Skate.

By accessing skate9, connecting a wallet to it or signing a transaction it prepares, you agree to these Terms and confirm that you have read our Privacy Policy. If you don't agree, don't use skate9.

If you use skate9 for a company or other organisation, you confirm that you can bind it, and "you" includes it.

Section 19 requires most disputes to be resolved by individual arbitration and waives class actions.

## 2. What skate9 is

skate9 is a web interface. It reads public blockchain data and helps you prepare transactions that open, adjust and close leveraged long positions on Robinhood Chain. A typical transaction supplies collateral to a Morpho Blue lending market, borrows against it, and swaps what you borrowed for more collateral on Uniswap, all in one bundle.

Code running in your browser builds each transaction, and you sign it in your own wallet. skate9 deploys a few smart contracts of its own: your skate9 account (Section 7), the factory that creates accounts and holds their settings, and a router for markets whose collateral is a vault. Everything else is smart contracts built and deployed by third parties (the "Protocols"). They include:

- **Morpho Blue** lending markets, plus **Morpho Bundler3** and its **GeneralAdapter1**, which combine the steps into one transaction;
- **Uniswap v4** (PoolManager and UniversalRouter) for swaps; and
- **Chainlink** price feeds, which Morpho markets use as oracles.

We don't own, operate or control the Protocols, Robinhood Chain or the assets you use with them. We don't set market parameters such as liquidation thresholds, oracles or interest rate models. We do set the settings of skate9's own contracts: which markets accounts can open, skate9's fee, price limits, swap routes and gentle trims. We aren't a party to your transactions, and we aren't your broker, lender, exchange, custodian or counterparty. We choose which markets skate9 shows and may stop showing any of them. That doesn't affect positions you hold on-chain.

Your positions are held in Morpho by your skate9 account (or by your wallet, for positions opened before skate9 accounts), not by us. Other Morpho interfaces can't manage a position your skate9 account holds. If skate9 is unavailable, your wallet can still call your skate9 account directly to repay, close or withdraw; our docs show how.

Accessing the Morpho protocol through skate9 is governed by these Terms and by Morpho's Disclaimer at https://morpho.org/disclaimers. By using skate9, you acknowledge that you have read and understood these Terms and the risks involved.

## 3. Testnet phase

skate9 currently runs only on Robinhood Chain Testnet, as a prototype. During this phase:

- **Testnet tokens have no value.** The NVDA, TSLA, AAPL, AMZN, META, COIN, HOOD, MSTR, cbBTC, WETH and USDG tokens on testnet are mock tokens. They don't represent any stock, security, cryptocurrency or other asset, and you can't redeem or exchange them for one. The issuers of the real assets and the companies named don't issue or endorse them.
- **Don't trade them for value.** Don't buy, sell or accept testnet tokens for money or other assets. Never send real assets to a testnet address.
- **We control the test setup.** On testnet, we deploy and control the contracts skate9 uses: a copy of the Morpho contracts, the mock tokens, mock price feeds, and a market-making contract that keeps pool prices close to those feeds. Our software copies mainnet Chainlink prices onto the mock feeds on a schedule, and those prices can lag, stop or differ from real prices. We may change prices, mint tokens, pause, redeploy, reset or remove any of this at any time without notice. As a result, your testnet positions and balances may be liquidated, changed or lost.
- **Testnet isn't a forecast.** Rates, costs, prices and results on testnet don't show how skate9 or the Protocols will perform on mainnet.
- **Features will change.** Features are experimental and may change or be removed.

If we launch skate9 on mainnet, it will involve real assets and real losses. We may update these Terms before then (Section 15). The Terms in force when you use skate9 apply.

## 4. Eligibility

To use skate9, you must:

- be at least 18 and old enough to form a binding contract where you live;
- not be a Restricted Person (Section 5);
- not have been blocked from skate9 by us; and
- comply with the laws that apply to you.

Being able to reach skate9 from where you are doesn't make using it legal there. Checking that is your responsibility.

## 5. Restricted persons and jurisdictions

**Sanctions.** You may not use skate9 if you are any of the following ("Restricted Persons"), or if you act for, or are owned or controlled by, one:

- a person or entity on a sanctions list kept by the United Nations Security Council, the United States (including the OFAC Specially Designated Nationals list), the European Union, the United Kingdom, or any other authority whose sanctions apply to us; or
- a person located in, organised in, or ordinarily resident in a Restricted Jurisdiction.

"Restricted Jurisdictions" means [RESTRICTED JURISDICTIONS: proposed default is Cuba, Iran, North Korea, Russia, Belarus, Syria, and the Crimea, Donetsk, Luhansk, Kherson and Zaporizhzhia regions of Ukraine], and any other country or region under comprehensive sanctions from any of the authorities above.

**Tokenized stocks.** Tokenized stocks (Section 6) carry extra restrictions. You may not use skate9 to acquire, hold, borrow against or otherwise deal in tokenized stocks if:

- you are a US person (as defined in Regulation S under the US Securities Act of 1933) or are in the United States;
- you are located or resident in [STOCK TOKEN RESTRICTED JURISDICTIONS: proposed default is Canada, the United Kingdom, Switzerland and the United Arab Emirates]; or
- the token issuer's terms don't allow you to hold the token.

[US PERSONS: counsel to decide whether, on mainnet, US persons are excluded from all of skate9, including crypto markets such as cbBTC and WETH, or only from tokenized-stock markets.]

The tokenized-stock restrictions apply to real tokenized stocks, not to testnet mock tokens, which have no value. The sanctions restrictions always apply.

**Enforcement.** We may use IP-based location checks, wallet screening, self-certification and other tools to enforce this section. We may block access, wallet addresses or features without notice. Don't use a VPN, proxy or any other means to hide your location or get around these restrictions. The restrictions may change, so check this section each time you use skate9.

## 6. Tokenized stocks

On Robinhood Chain mainnet, tokens such as NVDA, TSLA, AAPL, AMZN, META, COIN, HOOD and MSTR are stock tokens issued by third parties, not by us. If you use them through skate9:

- **They aren't shares.** Robinhood describes its Stock Tokens, issued by Robinhood Assets (Jersey) Limited, as tokenized debt securities. They give economic exposure to the underlying shares but no legal or beneficial rights in, or against the issuer of, those shares. You don't become a shareholder and you get no voting rights. Any rights you have are against the token issuer, under its terms.
- **The issuer sets the rules.** The issuer, not us, decides who may hold the tokens, how corporate actions such as dividends and splits are reflected, and whether the tokens can be redeemed, paused, frozen or changed. The token contracts let the issuer pause transfers, block addresses, burn tokens from any holder (`adminBurn`) and upgrade the token contracts, which can change any of this. We know of no delay on these powers. The issuer's restrictions apply to you on top of these Terms.
- **Issuer risk.** Their value depends on the issuer meeting its obligations, and they may trade above or below the price of the underlying shares.
- **Market hours.** Their oracle prices follow the trading schedule of the underlying shares. See "Market hours and price gaps" in Section 9.
- **No affiliation.** skate9 isn't affiliated with, endorsed by or sponsored by Robinhood, the token issuers, or the companies whose shares the tokens track. We use company names and tickers only to identify the tokens.

We don't issue, offer, sell or broker any security, arrange its sale, or extend credit. [COUNSEL: confirm this characterisation for each target market.]

## 7. Your wallet and transactions

- **Self-custody.** You use skate9 with a self-custodial wallet made by a third party. We never hold your assets, private keys or seed phrase, and we can't access, freeze, move or recover them. We will never ask for your seed phrase or private key. Anyone who does isn't us.
- **Check before you sign.** Review every transaction and message in your wallet before you sign it. Blockchain transactions are final, so we can't cancel, reverse or refund them.
- **Your skate9 account.** New positions are held by a skate9 account: a smart contract deployed for your wallet by your first trade. Only your wallet can open, reduce, repay or withdraw through it, and what it withdraws goes to your wallet. It isn't upgradeable, and we can't move what it holds. It belongs to that wallet for good: to move a position to another wallet, close the position and open it again from the new wallet, paying fees and swap costs both ways. It hasn't been audited yet.
- **Approvals and authorisations.** Opening or managing a position may ask you to sign token approvals that let your skate9 account move your tokens (unlimited approvals if you choose them). Positions opened before skate9 accounts may instead ask for approvals and a Morpho authorisation for Morpho's GeneralAdapter1. Approvals and authorisations stay in effect until you revoke them.
- **Gentle trims.** Where skate9 lists them, positions in a skate9 account can be trimmed a little before Morpho's liquidation line: our keeper repays a slice of the debt and takes that much collateral plus a fee of 1–2%. From version 9, your skate9 account only accepts trim settings that start at most 3 LTV points before the liquidation line, repay at most a fifth of the debt at a time (several trims can follow one another in one transaction while the position stays in the trim band) and pay at most 2% (versions 4 to 8 allow up to 10 points, half the debt and 3%). You can switch trims off for a market. Trims only help when a price falls gradually. A price that jumps past the liquidation line, for example when a stock opens after a weekend, skips them, and the position can be liquidated in the normal way.
- **Moving a position.** A position held directly by your wallet can be moved into your skate9 account in one transaction, without a swap. You sign a Morpho permission for your account and its revoke, and both are used in that transaction. Moving it in pays skate9's fee of 0.1% of the collateral (0.01% on Earn loops), taken in that collateral, as if you had opened it in skate9.
- **Moving to a new skate9 version.** When skate9 releases a new account version, positions in your account on the version just before it can be moved into your new one, without a swap. Positions on older versions can be closed where they are. Your old account first lets the new one take its positions over, ending any chunk orders, and then each position moves in its own transaction. Moving is free. When you move into a version 9 account, trims you switched off stay off. The permission goes only to your new account, which only you control, and your old account can take it back at any time (version 4 accounts can't). skate9 doesn't take it back for you yet. From version 9, once skate9 stops naming that new version, anyone can take it back.
- **Chunks.** A large trade can be filled in chunks. Your transaction fills the first chunk and leaves an order in your skate9 account; our keeper fills the rest, about a minute apart, within limits your order sets: each chunk may fill up to the order's price limit under the oracle price, and fills stop if they would take the position past the order's LTV limit. From version 9, fills also stop at the line where trims start and must pass the price checks in force when you placed the order; on stock markets they pause from Saturday 00:00 to Monday 02:00 UTC, and an order ends if a trim or a liquidation takes collateral from the position. Our keeper picks each chunk's route and timing within those limits. Chunks may fill at different prices, wait while a price is frozen, or not fill at all. You can cancel an order at any time, and what's unused comes back to your wallet. If your wallet can't receive it, it stays in your skate9 account until you withdraw it.
- **Failed transactions.** A transaction can fail, for example if the price moves past your slippage limit or its deadline passes. You still pay network fees.
- **What you see.** skate9 reads balances, positions and prices from the blockchain through third-party node providers, so what it shows may be delayed or wrong. The on-chain state is what counts.

## 8. No advice

skate9 provides software and information, not advice. Nothing on skate9 is financial, investment, legal or tax advice. Nor is it a recommendation or offer to buy, sell or hold any asset or to use any strategy. We don't owe you fiduciary duties.

Figures shown by skate9 are estimates. They include liquidation prices, health factors, profit and loss, leverage, borrow rates, yearly costs, break-even periods, and comparisons with perpetual futures ("perps"). They depend on oracle prices, on rates that change, and on third-party data such as funding rates from Hyperliquid, Lighter, Arcus, Binance and Bitget. They also rely on assumptions, such as trading fees and holding periods, that may not match your situation. Past funding and borrow rates don't predict future ones. Perp comparisons cover cost only, and perps carry different risks.

Make your own decisions, and get professional advice where you need it.

## 9. Risks

Using leverage on blockchain protocols is risky. By using skate9, you accept the risks below. The list isn't exhaustive.

- **Leverage and total loss.** Leverage multiplies losses as well as gains. At 3x, a fall of about a third in the collateral's price would wipe out your equity, and liquidation happens well before that. You can lose your entire deposit.
- **Liquidation.** If your debt grows too large compared with the oracle value of your collateral (above the market's liquidation threshold), anyone can liquidate your position. Liquidators repay some or all of your debt and take more collateral than they repay, and Morpho allows an incentive of up to 15%. This can happen at any moment, without warning.
- **Market hours and price gaps.** Price feeds for tokenized stocks follow the underlying market's sessions, currently a 24-hour, five-day schedule from Sunday evening to Friday evening US Eastern time. They don't update at weekends, on US market holidays or during trading halts. The tokens may keep trading on-chain at other prices in the meantime. When the feed resumes, the price can jump straight past your liquidation price. You may be liquidated before you can act, and your loss may be larger than the liquidation price suggested. Swaps outside market hours may also cost more.
- **Oracles.** Price feeds can be wrong, delayed, manipulated or stopped. This can cause unwarranted liquidations or block transactions. A sale is held to the oracle price less a limit, so a price stuck far above the market blocks closing by a sale. Repaying from your wallet still works.
- **Interest rates.** Borrow rates are variable and set by each market's interest rate model. They can rise sharply when a market is heavily borrowed. That raises your cost and moves you closer to liquidation over time.
- **Smart contracts.** The Protocols may contain bugs or be exploited, even if they have been audited. Losses may be total and unrecoverable.
- **Slippage, liquidity and MEV.** Pools can be thin, so your swap can move the price against you. Others may front-run or sandwich your transactions. skate9's price checks and slippage limits reduce these risks but don't remove them.
- **Networks and infrastructure.** Robinhood Chain relies on a single sequencer run by a third party. The chain, node (RPC) providers, wallets or skate9 may go down, slow down or show wrong data. That can happen just when you need to add collateral or close a position.
- **Censorship.** Robinhood Chain's operator can refuse or filter any transaction, including one forced in through Ethereum, and can upgrade the chain's contracts with no delay. skate9's delays and exits only protect you while the chain includes your transactions.
- **USDG freezes.** USDG's issuer can freeze USDG at any address, including your wallet or your skate9 account. A frozen address can't send or receive USDG, which can block repaying or closing that way.
- **Assets.** Stablecoins such as USDG can lose their peg. Wrapped or bridged assets such as cbBTC and WETH depend on their custodians and bridges. Tokenized stocks carry the issuer risks in Section 6.
- **Legal, regulatory and tax.** Laws may change, or be applied in ways that restrict skate9, the Protocols or the assets, or that affect your taxes.
- **Security.** Phishing sites, malicious wallet software, compromised devices and fake copies of skate9 can drain your wallet. Check the website address before you connect.

## 10. Fees and taxes

skate9 charges a fee each time a position held in a skate9 account changes size: 0.1% on longs and 0.01% on Earn loops. On an open or an increase, including each chunk of a chunk order, it's charged on the USDG put in (your deposit plus what's borrowed) and is borrowed along with the rest, so it's added to the position's debt in the same transaction. On a reduce or close that sells collateral, it's charged on the USDG the sale returns, or on the oracle value of the collateral sold if that's higher, and paid from the sale. From version 9, fees are rounded up to the token's smallest unit, and if the oracle can't price a sale, the fee is charged in collateral on all the collateral sold. On collateral you withdraw, it's charged in that collateral. Moving a position in from your wallet pays the fee on its collateral, in that collateral. Moving a position from your account on an older skate9 version, adding collateral and repaying debt are free. Trims and liquidations pay no skate9 fee, including a trim you run on your own position. If skate9's fee address can't receive a fee on an exit, the fee is waived. Positions held directly by your wallet aren't charged. Accounts on skate9 versions 1 to 6 took a share of the interest instead: 10% on longs and 1% on Earn loops. Positions still in those versions can keep paying it until we retire them, which is under way. Closing them stops it. skate9 shows the fee before you confirm and includes it in the costs and comparisons it shows. Others set the other costs you pay, including:

- network (gas) fees, which aren't refunded even if a transaction fails;
- swap pool fees and price impact;
- interest to lenders in Morpho markets;
- liquidation incentives, if you're liquidated; and
- any fees set by market or vault curators.

We may change skate9's fee. From version 7, the contracts cap it at 1% of each trade. If we change it, we'll update these Terms first and show the new fee in skate9 before it applies. A fee change applies only to trades after it. From version 8, a higher fee only applies a set time after we schedule it (7 days on mainnet, an hour on testnet), and from version 9 a market's first fee waits that time too. Versions 7 and 7.1 apply fee changes at once. On versions 1 to 6 we can change the interest share at once, up to 25%.

You're responsible for all taxes on your transactions and for reporting them.

## 11. Liquidation alerts

skate9 may offer optional alerts when a position nears liquidation, through browser notifications or a Telegram bot. Alerts:

- are best-effort and for information only;
- may be late, wrong or missing, for example because our checks run periodically (currently about every five minutes), a service is down, or prices gap;
- may cover only some networks or markets (during the testnet phase, testnet positions only); and
- don't replace monitoring your own positions.

We aren't responsible for losses caused by an alert that is late, wrong or missing. Telegram delivers Telegram alerts under its own terms. We may change or stop alerts at any time. Our Privacy Policy explains what data alerts use.

## 12. Prohibited use

You must not:

- use skate9 in breach of any law, including sanctions, anti-money-laundering, securities, derivatives and tax laws;
- use skate9 if you are a Restricted Person, use it for one, or evade Section 5;
- use proceeds of crime, or use skate9 to finance terrorism or other unlawful activity;
- manipulate prices, pools or oracles, including to trigger liquidations;
- exploit bugs or vulnerabilities in skate9 or the Protocols, or interfere with them, for example with malware or denial-of-service attacks;
- overload or scrape skate9 or its API, or bypass its rate limits;
- copy, frame or clone skate9 to mislead people, or impersonate us;
- infringe anyone's intellectual property or other rights; or
- abuse faucets, alerts or other features, for example by spamming.

We may block wallet addresses, IP addresses or access, and report activity to the authorities where required.

## 13. Third-party services and links

skate9 relies on, and links to, services we don't control, such as:

- the Protocols and Robinhood Chain;
- wallets and wallet connectors, such as WalletConnect and Coinbase Wallet;
- node providers, Cloudflare and Telegram; and
- token issuers, block explorers, faucets and perp exchanges.

Their own terms and privacy policies apply. We don't endorse them, and we aren't responsible for their services, availability or content, or for losses they cause. Links to perp exchanges are for comparison only, and those exchanges may not be available where you live.

## 14. Intellectual property

We or our licensors own skate9, including its design, text, graphics, and the skate9 name and logo. Open-source components and third-party materials are excluded, and open-source code is governed by its own licence. Subject to these Terms, we give you a limited, revocable, non-exclusive, non-transferable licence to use skate9 for its intended purpose.

If you send us feedback, we may use it without restriction or payment.

Other names and logos on skate9 belong to their owners. These include those of Robinhood, Morpho, Uniswap, Chainlink, Coinbase, and the companies whose shares the listed tokens track. Using them doesn't imply affiliation or endorsement.

## 15. Changes, suspension and termination

**Changes to skate9.** We may change, suspend or discontinue all or part of skate9 at any time, including the networks and markets it supports.

**Changes to these Terms.** We may update these Terms by posting a new version with a new "Last updated" date. We'll give reasonable notice of material changes in skate9. If you keep using skate9 after an update, you accept it. Changes to Section 19 won't apply to disputes you've already notified us about.

**Suspension and termination.** We may restrict or end your access at any time, including if we believe you've breached these Terms or the law requires it. You may stop using skate9 at any time. Ending access doesn't affect your on-chain positions. Sections 8 to 10 and 14 to 21, and any other terms that by their nature should survive, continue to apply.

## 16. Disclaimer of warranties

skate9 is provided "as is" and "as available". To the fullest extent the law allows, we disclaim all warranties, express or implied. This includes warranties of merchantability, fitness for a particular purpose, title, non-infringement and accuracy, and that skate9 will be uninterrupted, timely, secure or error-free. We make no warranty about the Protocols, the networks, the assets or any third-party data.

Some jurisdictions don't allow these exclusions. Where that's the case, they apply only as far as the law allows.

## 17. Limitation of liability

To the fullest extent the law allows:

- we, our affiliates, and our and their directors, officers, employees, contractors and agents aren't liable for any indirect, incidental, special, consequential or punitive damages. Nor are we liable for loss of profits, revenue, data, digital assets or goodwill, even if we were told such losses were possible;
- we aren't liable for losses caused by the Protocols, networks, oracles, wallets, assets or other third parties. Nor are we liable for losses caused by liquidation, price movements or gaps, unauthorised access to your wallet, or your failure to follow these Terms; and
- our total liability for all claims relating to skate9 or these Terms is limited to the greater of [LIABILITY CAP] and the fees you paid us for skate9 in the 12 months before the event that gave rise to the claim.

Nothing in these Terms limits liability that the law doesn't allow us to limit, such as liability for fraud or for death or personal injury caused by negligence. Nor do these Terms affect your statutory rights as a consumer.

## 18. Indemnity

To the extent the law allows, you will indemnify and hold harmless [LEGAL ENTITY NAME], its affiliates, and their directors, officers, employees, contractors and agents. This covers claims, losses, liabilities, damages, costs and expenses, including reasonable legal fees, that arise from:

- your use of skate9;
- your breach of these Terms;
- your breach of any law or of anyone else's rights; or
- your transactions with the Protocols.

We may take over the defence of any such claim, and you'll cooperate with us.

## 19. Dispute resolution and arbitration

Please read this section carefully. It affects how disputes are resolved, and it waives class actions.

**Talk to us first.** Before you bring a claim, email [CONTACT EMAIL] with your name, your wallet address, a description of the dispute and the outcome you want. We'll both try in good faith to resolve it within 30 days.

**Binding arbitration.** If we can't, any dispute arising out of or relating to these Terms or skate9 will be finally resolved by arbitration under the [ARBITRATION RULES], before a single arbitrator. The seat of arbitration is [SEAT OF ARBITRATION]. The language is English, and the proceedings are confidential. Any court with jurisdiction may enter judgment on the award.

**Exceptions.** Either of us may bring an individual claim in a small-claims court with jurisdiction. Either of us may also ask a court for urgent interim relief to protect intellectual property, or to stop unauthorised access to or attacks on skate9.

**Individual claims only.** You and we may bring claims only individually, not as a plaintiff or class member in any class, collective, consolidated or representative proceeding. The arbitrator may not consolidate claims or grant relief to anyone except the individual parties. If a court finds this waiver unenforceable for a particular claim, that claim alone goes to the courts named in Section 20, and it is paused until the arbitration of the other claims ends.

**Opt-out.** You may opt out of arbitration within 30 days after you first accept these Terms. To do so, email [CONTACT EMAIL] with your name, your wallet addresses and a clear statement that you opt out. Disputes will then go to the courts named in Section 20.

**Consumers.** If you're a consumer and the law where you live gives you rights that this section can't override, such as the right to sue in your local courts, this section doesn't remove them.

## 20. Governing law

The laws of [GOVERNING LAW] govern these Terms and any dispute or claim arising out of or relating to them or skate9, including non-contractual disputes, without regard to conflict-of-laws rules. Subject to Section 19, the courts of [COURTS] have exclusive jurisdiction. If you're a consumer, you also keep the protection of the mandatory laws of the country where you live.

## 21. General

- **Entire agreement.** These Terms and our Privacy Policy are the whole agreement between you and us about skate9.
- **Severability.** If any provision is unenforceable, it applies as far as it can, and the rest stays in force.
- **No waiver.** If we don't enforce a right, that doesn't waive it.
- **Assignment.** You may not transfer your rights under these Terms. We may transfer ours, including in a merger or sale.
- **Force majeure.** We aren't liable for failures caused by events beyond our reasonable control. These include network failures, attacks and changes in law.
- **No third-party rights.** No one else has rights under these Terms, except the people protected by Sections 17 and 18.
- **Language.** If these Terms are translated, the English version prevails.
- **Notices.** We may give you notices through skate9. Send notices to us at [CONTACT EMAIL].

## 22. Contact

Questions about these Terms: email [CONTACT EMAIL], or write to [LEGAL ENTITY NAME], [REGISTERED ADDRESS].
