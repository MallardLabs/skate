# skate9 Privacy Policy

Last updated: October 21, 2026

> **In short**
>
> - We don't ask for your name or email address, we don't set tracking cookies and we don't use analytics.
> - Your wallet address and transactions are public on the blockchain, and so is your skate9 account, which anyone can link to your wallet. skate9 reads them to show your positions, and no one can delete them.
> - Cloudflare, our host, sees your IP address. So do services your browser connects to, such as blockchain nodes, wallet connectors and some exchanges.
> - Your settings stay in your browser. If you turn on Telegram alerts, we store your chat ID, wallet address and alert level until you unsubscribe.
> - We don't sell your data.

## 1. Who we are

skate9 (previously called Skate) is operated by [LEGAL ENTITY NAME], registered in [JURISDICTION] ("we", "us", "our"). We are the controller of the personal data described in this policy.

This policy covers the skate9 website at [WEBSITE URL], its API and its alert features (together, "skate9"). It doesn't cover the blockchains, protocols, wallets or other third-party services you use with skate9. Their own policies apply.

## 2. What we collect

skate9 runs mostly in your browser, so we learn very little about you.

| Data | When | Who receives it | How long |
|---|---|---|---|
| Wallet address and public on-chain data | When you connect a wallet | Your browser reads it from blockchain node providers (Section 4) | We don't store it, except for Telegram alerts |
| IP address and request details | When you load skate9 or it calls our API | Cloudflare, our host | Up to 7 days in our API logs. Cloudflare's own logs follow its policy |
| Settings | When you change a setting or connect a wallet | No one. They stay in your browser | Until you clear them |
| Telegram chat ID, wallet address and alert level | If you turn on Telegram alerts | Us (stored with Cloudflare) and Telegram | Until you unsubscribe (Section 10) |
| Your messages | If you contact us | Us and our email provider | [SUPPORT RETENTION PERIOD] |

### Wallet addresses and blockchain data

When you connect a wallet, skate9 reads the balances, positions and transaction history of your address on Robinhood Chain. This happens in your browser. We don't send your address to our servers unless you turn on Telegram alerts.

Blockchain data is public and permanent. Anyone can see it, and no one, including us, can change or delete it. Your skate9 account's address is derived from your wallet address, and the account records your wallet as its owner, so anyone can link the two.

### Technical data

Cloudflare hosts skate9's website and API. To deliver and protect them, Cloudflare processes your IP address, your browser type, the pages and API endpoints you request, and the time of each request.

Our API keeps request logs for up to 7 days, to fix problems and prevent abuse. These logs can include your IP address and an approximate location derived from it. API requests don't include your wallet address, except when you set up Telegram alerts.

### Data stored in your browser

skate9 uses your browser's local storage, not cookies, to remember:

- which wallet you last connected, so it can reconnect;
- whether you've seen the intro; and
- your alert preferences.

The wallet libraries skate9 uses, such as WalletConnect and Coinbase Wallet's SDK, may also store connection data there. This data stays on your device and we can't see it. You can clear it in your browser settings.

We don't set cookies. Cloudflare may set strictly necessary security cookies if its protections require them.

### Liquidation alerts

**Browser notifications** are created in your browser from data it already has. They need your browser's permission, which you can withdraw in your browser settings. We receive nothing.

**Telegram alerts** work like this if you turn them on:

- skate9 sends our API your wallet address and the alert level you chose. We return a one-time link that expires after 15 minutes.
- When you open the link and press Start, Telegram sends our bot your chat ID along with basic profile details, such as your Telegram name and username. We keep only the chat ID.
- We store the chat ID, wallet address and alert level in Cloudflare's storage. We check that address's public positions periodically and send alerts through Telegram's Bot API.
- We also keep short-lived counters, which may include your IP address, to limit abuse.

Telegram alerts link your Telegram account to your wallet address in our records. If you don't want that link to exist, use browser notifications instead.

### Messages you send us

If you email us, we receive your email address and whatever you include, and we use it to reply.

## 3. What we don't collect

- No accounts, names, email sign-ups or identity documents.
- No private keys or seed phrases. We will never ask for them.
- No tracking cookies, advertising trackers or analytics tools.

We'll update this policy before we start collecting any of these.

## 4. Services your browser connects to

skate9 runs in your browser, so your browser connects directly to some third parties. Each of them sees your IP address and the request, and handles them under its own privacy policy.

- **Blockchain node (RPC) providers.** skate9 reads Robinhood Chain through a node provider, currently Robinhood Chain's public endpoint. The provider sees your IP address and which addresses and contracts are queried. Your wallet may use its own node providers.
- **Your wallet.** Wallet apps and extensions, such as MetaMask, Rabby or Coinbase Wallet, handle your keys and transactions under their own terms.
- **WalletConnect.** If you connect a mobile wallet through WalletConnect, encrypted messages pass through relay servers run by WalletConnect (Reown).
- **Perp exchanges.** To compare costs, our API fetches public funding rates from Hyperliquid, Lighter, Arcus, Binance and Bitget, and sends them no data about you. If our API can't reach Binance or Bitget, your browser fetches the same public data from them directly. That reveals your IP address and browser details to them, but not your wallet address.
- **Links you follow.** Block explorers, faucets, perp exchanges and other sites you open from skate9 have their own policies.

## 5. How we use information

We use the information described above to:

- run skate9 and our API, and keep them secure and working;
- send the alerts you ask for;
- reply to you;
- prevent abuse and fraud, enforce our Terms, and keep out sanctioned persons and restricted jurisdictions; and
- comply with the law and with legal requests, and protect our rights.

We don't sell personal data, share it for targeted advertising, or build profiles of you. We don't make decisions with legal or similarly significant effects on you based solely on automated processing, except for any compliance screening described in Section 8.

## 6. Legal bases

If the EU or UK GDPR applies to you, we rely on:

- **legitimate interests**, to run, secure and improve skate9, prevent abuse, and handle your messages;
- **contract**, to provide Telegram alerts you request;
- **consent**, for browser notifications, given through your browser's permission. You can withdraw it at any time; and
- **legal obligation**, to comply with the law, including sanctions law.

## 7. How we share information

We share personal data only with:

- **Service providers** that run skate9 for us. Cloudflare provides hosting, the API, logs and alert storage. Telegram delivers alerts. Cloudflare also processes some data as an independent controller for network security, under its own policy (https://www.cloudflare.com/privacypolicy/). Telegram processes your use of Telegram under its own policy (https://telegram.org/privacy).
- **Authorities and others**, where the law requires it, or where needed to protect rights, safety or security, or to investigate fraud or sanctions breaches.
- **A successor**, if we're involved in a merger, acquisition or sale of assets. This policy will continue to protect your data.

## 8. Compliance screening

During the testnet phase, we don't screen wallet addresses. [CONFIRM: whether any location blocking is in place.] Before or after a mainnet launch, we expect to:

- use your IP address to estimate your country and block restricted locations;
- check wallet addresses against sanctions and risk lists, using [SCREENING PROVIDER]; and
- ask you to confirm that you're eligible.

These checks may be automated and may block your access. If you think we blocked you in error, contact us. Before the checks begin, we'll update this policy to name the providers and say how long we keep the results.

## 9. International transfers

We are based in [JURISDICTION]. Cloudflare and Telegram process data in many countries, including the United States. Where the law requires it, we protect these transfers with safeguards such as the European Commission's standard contractual clauses.

## 10. Retention

- **API request logs:** up to 7 days.
- **Telegram alert data:** until you unsubscribe or block the bot, or after [ALERT RETENTION PERIOD] without activity, whichever comes first.
- **One-time Telegram links:** 15 minutes.
- **Rate-limit counters:** a short time, after which they're deleted automatically.
- **Emails:** [SUPPORT RETENTION PERIOD].
- **Local storage:** until you clear it.
- **Blockchain data:** permanent, and outside our control.

We may keep data longer if the law requires it or we need it to resolve a dispute.

## 11. Security

We use reasonable technical and organisational measures to protect personal data, including encrypted (HTTPS) connections and restricted access to our systems. No system is perfectly secure. Protect your wallet, your device and your seed phrase. We will never ask for your seed phrase or private key.

## 12. Your rights

Depending on where you live, you may have the right to:

- access your personal data, correct it, delete it, or get a copy of it;
- restrict or object to how we use it; and
- withdraw your consent.

To use these rights, email [CONTACT EMAIL]. We may need to verify your request, for example through your Telegram chat. We hold so little data that we often can't link it to you. Blockchain data can't be changed or deleted by anyone. You can also complain to your data protection authority.

Residents of some US states have rights to know about, delete and correct their personal information, and to opt out of its sale or sharing. We don't sell or share personal information as those laws define it, and we won't treat you differently for using your rights.

## 13. Children

skate9 isn't for anyone under 18, and we don't knowingly collect children's data. If you think a child has given us personal data, contact us and we'll delete it.

## 14. Changes to this policy

We may update this policy. When we do, we'll change the "Last updated" date. For material changes, we'll give notice in skate9 before they take effect.

## 15. Contact

For questions or requests about your data, email [CONTACT EMAIL], or write to [LEGAL ENTITY NAME], [REGISTERED ADDRESS]. [EU/UK REPRESENTATIVE: name and address, if one is required.]
