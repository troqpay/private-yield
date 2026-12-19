# Threat model, data flow and trust boundaries

What each part of the Umbu network on Stellar Testnet holds, where data
goes, what a member has to trust the network operator for today, and what an
attacker can do with each part. Every threat has a defence or a stated limit.

Nothing here has been audited. The network runs on testnet with test assets
only. Findings of the sprint review are in [review-and-scans.md](review-and-scans.md).

## Parts and what they hold

| Part | Runs where | Holds | Can |
|---|---|---|---|
| Company browser | The company's device, inside a member's app | Its Stellar test wallet, its privacy keys (derived from one wallet signature), its notes, the payment journal | Create and sign requests, prove notes, pay, receive, share receipts |
| Member app | A static site per member (TroqPay, the reference client) | Nothing secret | Serve the screens and the SDK |
| Network service | Railway, `services/network` | The allowlist admin key, three relayer keys, the receipt key, the database | Sessions, activation, requests, quotes, relaying, receipts, usage statements |
| Auditor | Railway, no public port, `services/auditor` | The pool's view key | Read every note in the pool, mark requests paid, record usage |
| Bootnode | Railway, SPP `cli-v0.5.0` | Public pool events | Give a new device the pool history beyond the RPC window |
| Stellar RPC | Public testnet RPC | Public ledger data, about 7 days of history | Submit and read transactions |
| Pool, allowlist, blocklist, key registry, verifier | Stellar Testnet, SPP `cli-v0.5.0` | Notes as commitments and ciphertexts, the allowlist and blocklist trees, registered public keys | Verify proofs and move shares |
| Vault and strategy | Stellar Testnet, DeFindex over Blend | Test USDC lent to Blend | Mint and redeem shares |
| Pool admin and vault manager | One test account (`pp-admin`) | Pool admin, vault manager, rebalance and emergency roles | Change the vault fee, pause the strategy, rebalance |

Account roles and addresses are in
[`network.json`](../../deployments/testnet/v2/network.json).

## Data flow

```mermaid
flowchart LR
  subgraph Device["Company device"]
    App["Member app + SDK"]
    Keys[("Wallet, privacy keys,<br/>notes, journal")]
  end
  subgraph Operator["Network operator"]
    Service["Network service<br/>allowlist admin, relayers, receipt key"]
    DB[("Database<br/>accounts, requests, usage")]
    Auditor["Auditor<br/>view key"]
    Boot["Bootnode"]
  end
  RPC["Stellar RPC"]
  Chain[("Testnet contracts<br/>vault, pool, allowlist, registry")]
  Third["Receipt checker<br/>(no account)"]

  App <--> Keys
  App -- "session proof, signed request,<br/>quote, transfer to relay, report" --> Service
  Service -- "relayer-signed transfer,<br/>allowlist insert" --> RPC
  App -- "deposits, key registration,<br/>reads" --> RPC
  App -- "pool history" --> Boot
  RPC <--> Chain
  Boot -- "pool events" --> RPC
  Service <--> DB
  Auditor -- "verdicts, usage" --> DB
  Auditor -- "reads notes with the view key" --> RPC
  App -- "receipt link in the URL fragment" --> Third
```

| Data | Created by | Kept in | Readable by |
|---|---|---|---|
| Company name and country | The company, in the app | The signed request, the service database, the request page `/r/{id}` | Anyone with the request link |
| Amount, reference, validity | The payee | Same as above | Anyone with the request link |
| Who pays a request | The payer's session | The service database | The operator; never in the receipt |
| Umbu tag | The account, in its app | The service database | The operator; a payee sends to it without learning which account holds it |
| Whom a request was sent to | The payee | The service database | The operator and that account; never on the ledger or the request page |
| Payment amount and recipient | The payer's SDK | Encrypted notes on chain | The payer, the payee and the view key holder (the auditor) |
| Deposits into and exits from the pool | The company | Public transactions | Everyone |
| A private transfer | The payer's SDK | A public pool call sent by a relayer | Everyone sees that the pool was used, not by whom or for whom |
| Verdicts and usage events | The auditor | The service database | The operator; each member sees its own statement |
| Each member's protected balance over time | The auditor | The service database | The operator; the member sees its weight in the vault fee |
| Network receipt | The service, after the auditor confirms | The service database; the receipt link | The payee and the payer; anyone they share the link with |
| Selective receipt (SPP disclosure) | The payee's browser | The receipt link | Anyone the payee shares it with |
| Recovery file | The company's browser | The company's device | Whoever holds the file |
| Network addresses (IP) | The visitor | Rate limiter memory, hosting logs, Google Fonts | The operator, the host, Google |

The receipt link carries both receipts in the URL fragment, which browsers do
not send to servers.

## What a member trusts the operator for

| Trust today | Why | What removes it |
|---|---|---|
| Admission | One allowlist admin key decides who enters the pool. | Admission policy published, admin key under multisig and in an HSM, each insert logged. |
| Reading the whole pool | The pool has one view key, held by the auditor. It reads every note, inputs included, and cannot be rotated. | Custody in an HSM or TEE with every access logged; per-member view keys need a circuit change and a new pool. |
| Confirming payments | The auditor's verdict marks a request paid. | Each payee can check its own notes, and the selective receipt checks without the network. A second, independent auditor. |
| Relaying | The relayer hides the payer as the transaction's source. | Several relayers, or the payer submits its own transfer and gives up that cover. |
| Receipts | The network signs receipts with one key. | The key is published at `/.well-known/umbu.json`; rotation and a key list before real money. |
| Being online | Requests, quotes and confirmations go through the service. | Funds do not: notes are spent with the company's own keys, and history comes from RPC or any bootnode. |
| The vault | The manager can change the vault fee and pause the strategy. | Multisig and a time lock on mainnet. |

## Threats by part

### Company browser or device

| Threat | Defence | Limit |
|---|---|---|
| Malware or a malicious page reads the keys | Keys stay in the app's origin; the apps send a content security policy and cross-origin isolation | A compromised device loses its own funds; nothing protects a device that is fully taken |
| A page asks the wallet to sign the text that derives the privacy keys | The SDK signs only known message types with fixed prefixes (`umbu/1:payment-request`, `umbu/1:session`) | Another app with access to the same wallet is outside the SDK's control |
| The tab closes in the middle of a payment | The journal finishes the payment instead of paying twice | Switching to another device in the middle of a transfer is not covered (L9) |
| The recovery file is stolen | Testnet only | The file holds the test seed in clear (L8) |

### Member app

| Threat | Defence | Limit |
|---|---|---|
| The app serves a changed SDK | The SPP SDK is served untouched; scripts only from the page's origin | Each member hosts its own app and answers for what it serves |
| The app shows a request with a different payee | The SDK checks the payee's signature, the network, the pool and the expiry before paying | The person still reads the payee's name on screen |
| The app names another member to take its part of the fees | The member must be listed in `members.json` | The service does not yet check that the app is that member (L10) |

### Network service

| Threat | Defence | Limit |
|---|---|---|
| A payer settles its request with someone else's transfer | Only the account the relayer signed for can report a transfer (F1) | |
| Two payers pay one request | One confirmed payment per request in the database; a 10-minute reservation | A payer can hold the reservation by asking for new quotes (L1) |
| One transfer pays two requests | Each note settles one request; each transaction pays one request | |
| Replay of a session proof or a change | Proofs bound to the service's address, 5-minute window, nonce used once; idempotency keys on changes | |
| A compromised service points payers at another pool | The SDK ships the deployment and refuses a service that answers for another address (F3) | |
| A compromised service overcharges in shares | The SDK checks each quote against its own reading of the vault price (F4) | |
| A compromised service marks requests paid | Usage and verdicts come from the auditor | Shared database role (L4) |
| A compromised service admits anyone | The service computes each allowlist entry itself, one per account, only for keys registered on chain | The admin key can insert any entry; multisig before real money |
| A compromised service forges receipts | The selective receipt is a proof the network cannot forge | The network receipt is only as good as the receipt key |
| A request the payer did not expect, to trick it into paying | Nothing is paid without the payer's approval in its app; a payee it never paid comes marked as a new contact; the payer can decline and block; a payee sends at most 100 a day | A look-alike tag can pass for another company (L11) |
| A payee finds out who holds a tag | The service never answers which account holds a tag, nor whether it blocked the payee | It answers whether a tag exists (`UnknownTag`), as any handle does |
| Denial of service | Rate limits per address and per account, body size limits | One instance; no edge protection on testnet |

### Relayer

| Threat | Defence | Limit |
|---|---|---|
| Used to sign something other than a transfer | Signs only one `transact` on the network's pool, sent by itself, moving nothing in or out, under a 2 XLM fee ceiling | |
| Fee drain or holding every relayer | Lent only to an account with a reservation, 3-minute lease, 20 transfers per account in 10 minutes (F6) | No simulation before signing (L5) |
| A signed transfer lands much later | Each transfer can land for two minutes | |
| The relayer key leaks | It holds only fee money and can only send transfers the payer proved | Rotation is manual |

### Auditor and view key

| Threat | Defence | Limit |
|---|---|---|
| One bad report stops confirmations | Each request is decided on its own (F2, F7) | |
| The view key leaks | It never leaves the auditor, which has no port; it is read from a key file and never logged | It opens the whole pool history and cannot be rotated: the answer is a new pool |
| A payer sends a note the payee cannot open | The auditor checks the note with the view key and can give the data to the payee | The proof does not guarantee the payee can decrypt it |

### Allowlist admin

| Threat | Defence | Limit |
|---|---|---|
| Admits an account that should not be in | Admission needs keys registered on chain by that account | The key holder decides; KYB is simulated on testnet |
| Removes someone | The allowlist has no removal; the blocklist exists for that | The blocklist is public on chain; the capabilities route shows it to anyone (L3) |

### Vault, strategy and lending pool (DeFindex, Blend)

| Threat | Defence | Limit |
|---|---|---|
| Loss in the lending pool | The share price falls; the reconciliation shows it | Test assets; real yield and real loss only on mainnet |
| Redemptions blocked by low liquidity | Small runs; liquidity read before each run | Redemption depends on the lending pool's free liquidity |
| The vault manager raises the fee or pauses | One test account | Multisig and a time lock before real money |

### SPP contracts and circuits

| Threat | Defence | Limit |
|---|---|---|
| A bug in the pool, the circuits or the verifier | Contracts compiled from the tag `cli-v0.5.0` with no change and a reproducible build; verifying-key hashes pinned in the SDK | Unaudited; the testnet trusted setup is best effort |
| The pool fills up | The reconciliation shows how full it is | 524,288 transactions per pool; a full pool refuses everything, so migration starts early |
| The allowlist fills up | | 1,024 entries; a new allowlist means everyone is admitted again |

### RPC and bootnode

| Threat | Defence | Limit |
|---|---|---|
| RPC lies about a transaction | The auditor reads results and events; receipts are checked against the pinned verifying key | One RPC provider on testnet |
| History older than 7 days is gone | The bootnode keeps pool events | Bootnode down for more than 7 days loses what RPC dropped |
| A transfer cannot be found any more | The SDK refuses to pay again when it cannot tell (`PaymentUnknown`) | The person asks the operator |

### Outside observer

| Threat | Defence | Limit |
|---|---|---|
| Links payer and payee | The transfer is sent by a relayer and its notes are encrypted | With few companies, entries and exits can be matched by size and time; deposits are rounded up to 100 USDC |
| Reads amounts | Amounts inside the pool are hidden | Deposits and exits are public |

### Supply chain and CI

| Threat | Defence | Limit |
|---|---|---|
| A changed GitHub Action | Actions pinned by commit | |
| A vulnerable dependency | `npm audit` at 0; lock file installed with `npm ci` | Upstream releases are not reviewed line by line |
| A secret in the repository | gitleaks on files and history before every commit | |

## Out of scope

Mainnet, real assets, production custody, a corporate account with several
users, external audits and partner pilots. The [mainnet plan](mainnet-plan.md)
covers the order in which these come.
