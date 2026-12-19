# Umbu Integration Profile

```
Profile: umbu/1
Title: Umbu Integration Profile
Status: Draft
Created: 2026-12-17
Network: Stellar Testnet (stellar:testnet)
Discussion: issues in this repository
```

## Summary

How a member app lets its business customers ask for payments, pay each other
privately and keep the balance in a yield-bearing share, through one shared
network. The profile fixes the messages, the API, the order of steps and the
checks each side makes. It is written in the style of a Stellar Ecosystem
Proposal, and every rule in it has a test or a test vector
([Conformance](#conformance)).

This is a draft for Stellar Testnet. Nothing in it has been audited.

## Motivation

A company that receives a payment through one app should be able to pay a
supplier who uses another app, without either app learning more than it needs
and without outsiders seeing who paid whom. Each member app keeps its
customers, its brand and its pricing; the network gives them a common format
for requests, a common way to pay, and receipts anyone can check.

## Terms

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

| Term | Meaning |
|---|---|
| Network | The service, the auditor and the contracts one operator runs. Its address is the service's origin. |
| Member | A company that runs an app on the network, such as TroqPay or the reference client. Listed in [`members.json`](../deployments/testnet/v2/members.json). |
| Company | A business that uses a member's app. Payee when it asks, payer when it pays. |
| Settlement | Where a payment lands: `{ network, currency, pool, asset }`. The pool is an SPP pool; the asset is a share token whose price rises. |
| Share | A unit of the settlement asset. Payments move shares; amounts are asked in USDC. |
| Auditor | The network's process that holds the pool's view key and confirms payments. |
| SDK | `@umbufi/sdk`, the reference implementation of the client side. |

## Conventions

- Amounts are text with exactly 7 decimals: `"250.0000000"`. Never numbers.
- Times are UTC in seconds: `"2026-12-20T10:00:00Z"`.
- Networks are CAIP-2 ids: `stellar:testnet`.
- Accounts are Stellar `G…` accounts; contracts are `C…` addresses.
- Signed messages use SEP-53 (`Stellar Signed Message:\n` + message, SHA-256,
  Ed25519) and a profile prefix per message type, followed by the message in
  canonical JSON (RFC 8785).
- Errors are JSON: `{ "error": "<Code>", "message": "<text>" }`, with the HTTP
  status that fits. Codes are listed in [Errors](#errors).
- Writes accept an `Idempotency-Key` header (8 to 64 of `A-Z a-z 0-9 - _`).
  The same key with the same change gets the first answer.

## Roles and flow

```
Payee app            Network service            Auditor          Payer app
   | activate  ------->  allowlist insert           |                 |
   | sign request                                   |                 |
   | publish   ------->  /r/{id}  <------------------------------- open link
   |                     quote + reserve  <------------------------- quote
   |                     relayer signs transfer <------------------- transfer
   |                     report  <---------------------------------- report
   |                          ------>  reads note with the view key  |
   |                     paid  <------  verdict                      |
   | receipt  <--------  signed receipt  ------------------------->  receipt
```

## Discovery

**UMBU-1.** A network MUST serve `GET /.well-known/umbu.json`:

```json
{
  "profiles": ["umbu/1"],
  "networks": ["stellar:testnet"],
  "service": "https://network-testnet.up.railway.app",
  "settlements": [{ "network": "stellar:testnet", "currency": "USDC:GATA…5V56", "pool": "CDOZ…SLAQ", "asset": "CCJY…H47B" }],
  "limits": { "maxValiditySeconds": 2592000 },
  "bootnode": "https://bootnode-testnet.up.railway.app",
  "receipts": { "signer": "GD75…ZFSE" },
  "contracts": { "publicKeyRegistry": "CDHG…DCVX", "allowlist": "CAS7…QZUZ", "blocklist": "CDRJ…BQ7L" }
}
```

**UMBU-2.** A client MUST NOT take contracts or settlements from the service. It
ships the deployment it settles in and MUST refuse a service whose `service`
is not the address it called, or whose settlement is not the one it ships.

**UMBU-3.** `GET /v1/accounts/{account}/capabilities` answers
`{ account, state, accepts }`. `state` is one of `missing` (no account on the
network), `unregistered` (no privacy keys), `registered`, `admitted` or
`blocked`. `accepts` lists settlements only when the state is `admitted`. A
client SHOULD check registration on chain and not rely on this answer alone.

## Sessions

**UMBU-4.** A session starts with a proof: the account signs
`umbu/1:session\n` + canonical `{ account, audience, issuedAt, nonce }`,
where `audience` is the service's address. The service MUST refuse a proof for
another audience, more than 5 minutes from its clock, or with a nonce already
used. `POST /v1/sessions` returns a token valid for one hour, sent as
`Authorization: Bearer <token>`.

**UMBU-5.** Every write acts for the session's account only. A route that names
another account MUST answer `403 NotYourAccount`.

## Activation

**UMBU-6.** Before it can ask or pay, a company:

1. derives its privacy keys from one wallet signature over the SPP's fixed
   key-derivation message, in its own browser;
2. registers its public keys in the network's public key registry, from its
   own account;
3. calls `POST /v1/accounts/activate` with
   `{ noteKey, encryptionKey, membershipBlinding, member }`.

The service MUST check that `noteKey` and `encryptionKey` are the keys the
account registered on chain, MUST compute the allowlist entry itself and MUST
insert at most one entry per account. Activating again returns the same
answer.

**UMBU-7.** `member` MUST be a member of the network (`400 UnknownMember`
otherwise). It decides which member earns from the company's activity.

## Payment requests

**UMBU-8.** A request has exactly these fields, all text:

```json
{
  "profile": "umbu/1",
  "type": "payment-request",
  "network": "stellar:testnet",
  "member": "reference-client",
  "payee": { "account": "GCWT…OWGD", "name": "Northwind Supply Ltd", "country": "DE" },
  "amount": "250.0000000",
  "currency": "USDC:GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56",
  "settlement": { "pool": "CDOZ…SLAQ", "asset": "CCJY…H47B" },
  "reference": "INV-2031",
  "createdAt": "2026-12-20T10:00:00Z",
  "expiresAt": "2026-12-27T10:00:00Z",
  "nonce": "q3Jm0xV8cQ2aT5nL1wE7rA"
}
```

The formats are in the [JSON schema](../packages/sdk/schemas/payment-request.schema.json).
A request with a missing or extra field, or a number where text is expected,
is `Malformed`.

**UMBU-9.** The signed text is `umbu/1:payment-request\n` followed by the
request in canonical JSON: keys sorted by UTF-16 code units, no spaces, text
escaped as JSON does. Numbers, booleans and null are not allowed.

**UMBU-10.** The request's id is the SHA-256 of the signed text, in lowercase
hex. Changing any field changes the id and breaks the signature.

**UMBU-11.** The payee signs the text with its Stellar account as a SEP-53
message, and the signed request is `{ request, signature }` with the signature
in base64. Because of the prefix, a request can never be the text that derives
the privacy keys, nor a session proof.

**UMBU-12.** Before paying, the payer MUST check, in this order: the shape
(`Malformed`), the payee's signature (`BadSignature`), the network
(`WrongNetwork`), the currency (`WrongCurrency`), the pool (`WrongPool`), the
share asset (`WrongAsset`), a validity of at most 30 days (`TooLong`), a
`createdAt` no more than 5 minutes ahead of its clock (`NotYetValid`) and that
it has not expired (`Expired`).

**UMBU-13.** `POST /v1/requests` publishes a signed request. The session MUST be
the payee, the payee MUST be admitted and `member` MUST be a member. The same
request published again returns `200` with the same body.

**UMBU-14.** Each request has a neutral page at `/r/{id}` on the service: amount,
payee, reference, validity, state and a "Pay with" button for each member with an
`app` address in `members.json`, which opens `{app}#/pay/{id}`. The encoded request (base64url of the canonical
signed request) MAY travel in the link; the payer still checks it (UMBU-12).

**UMBU-15.** Only the payee cancels (`POST /v1/requests/{id}/cancel`), and not
while a payment is reported.

**UMBU-16.** A request is `open`, `paying`, `paid`, `cancelled` or `expired`.
It is paid once: one confirmed payment per request, and one transaction pays
one request at most.

```
open ──quote──> paying ──auditor──> paid
  │  <──10 min without a report──┘ │
  │  <──auditor refuses────────────┘
  ├──> expired
  └──> cancelled
```

## Tags and sent requests

These rules came with SDK 0.2.0; their numbers follow the last rule of 0.1.

**UMBU-37.** An account MAY choose one Umbu tag (`POST /v1/accounts/{account}/tag`
with `{ tag }`): 3 to 20 lowercase letters, digits or `_`, starting with a letter,
shown with an `@` in front (`@atlas`). The service reads it with or without the
`@`, in lowercase, refuses a tag another account holds (`TagTaken`), and the
account MUST be admitted (`NotAdmitted`). A tag is never a document number, a
phone or an e-mail address. A new tag replaces the old one, and
`POST /v1/accounts/{account}/tag/release` frees it, so its holder can take it
to an account in another member's app.

**UMBU-38.** The payee MAY send an open request to one tag
(`POST /v1/requests/{id}/send` with `{ to }`). The service answers `201` with the
tag, `200` when it went to that tag already, `UnknownTag`, `OwnRequest`,
`PayeeNotAdmitted` for a payee the network blocked,
`AlreadySent` for a second tag and `TooManySent` after 100 in a day. It never
tells the payee which account holds the tag, nor whether that account blocked
the payee. The request keeps its link and stays payable from it.

**UMBU-39.** `GET /v1/accounts/{account}/requests` lists, for that account only,
the requests sent to its tag that it can still pay, newest first and at most 50,
each with `sentAt` and `newContact` (the account never paid that payee). The
payer's app MUST check each one as in UMBU-12 before showing it, MUST show a new
contact as such, and MUST NOT pay without the payer's approval.
`POST /v1/requests/{id}/decline` takes a request off the list; with
`{ "block": true }`, that payee's later requests do not show either.

## Quotes

**UMBU-17.** `POST /v1/requests/{id}/quote` with `{ member }` reserves the
request for the payer for 10 minutes and answers a quote valid for 2 minutes:

```json
{ "id": "…", "status": "paying", "reservedUntil": "…",
  "quote": { "amount": "250.0000000", "shares": "…", "supply": "…", "funds": "…",
             "ledger": "…", "quotedAt": "…", "expiresAt": "…" } }
```

`shares = ⌈amount × supply ÷ funds⌉`, in the asset's units, so the payee can
always redeem at least the amount. While one payer holds the reservation,
others get `409 Reserved`. The same payer MAY ask again for a fresh quote.

**UMBU-18.** The payee cannot pay its own request (`OwnRequest`), the payer MUST
be admitted (`PayerNotAdmitted`) and `member`, when sent, MUST be a member.

**UMBU-19.** The payer MUST check the quote against its own reading of the
asset's price: the same amount, and no more than the fair number of shares
plus 0.1% for the price moving in between.

## Payment

**UMBU-20.** If its protected balance is short, the payer first deposits USDC in
the vault and moves the shares into the pool. The deposit is the shortfall
rounded up to the next 100 USDC, so the entry does not mirror the payment.
Deposits are the payer's own public transactions.

**UMBU-21.** The private transfer is sent by a network relayer, so the payer's
account is not its source:

1. `POST /v1/relay/lease` lends a relayer for 3 minutes, only to an account
   holding a reservation (`409 NotReserved` otherwise).
2. The payer builds the SPP transfer with the relayer as source and sender and
   sends it to `POST /v1/relay`.
3. The relayer signs only a single `transact` call on the network's pool that
   moves nothing in or out, with a fee of at most 2 XLM. It bounds the
   transaction to land within 2 minutes and signs at most 20 transfers per
   account in 10 minutes (`429 RateLimited`).
4. `POST /v1/relay/release` gives the relayer back.

**UMBU-22.** After the transfer lands, the payer reports it with
`POST /v1/requests/{id}/payment` and `{ transaction }`. The service MUST
accept only a transfer its relayer signed for this payer (`409 NotRelayed`),
inside the reservation (`409 NotReserved`), and not one that already paid
another request (`409 TransactionUsed`). It answers `202` and the request
stays `paying` until the auditor decides.

**UMBU-23.** The payer's client MUST write down each transaction of a transfer
before it is sent and keep it until the request is paid. On the next attempt
it reads them from the network: if the transfer landed, it only reports it; if
it failed or ran past its time bound, it pays again; if the network can no
longer say (history older than the RPC window), it MUST NOT pay again and
stops with `PaymentUnknown`.

**UMBU-24.** If the auditor refuses a transfer only because it landed after the
quote expired, the payer asks for a new quote and reports the same transfer
again, as long as the new quote asks for no more shares than were sent. It
does not pay again.

## Confirmation

**UMBU-25.** The auditor reads each reported transfer with the pool's view key.
It marks the request `paid` only when the transaction succeeded, is a
`transact` on the network's pool, closed before the quote expired, and holds a
note to the payee's key with at least the quoted shares that has not settled
another request. Otherwise it refuses, and the request opens again. A transfer
it cannot read yet waits for the next round without holding back the others.
The payer polls `GET /v1/requests/{id}` until it is `paid`.

**UMBU-26.** With each `paid` verdict the auditor writes one usage event, with
the members of both sides and the split rules the request kept.

## Receipts

**UMBU-27.** Once paid, `GET /v1/requests/{id}/receipt` returns the network
receipt to the payee and the payer only (`403 NotAParty` otherwise). The
receipt has `profile`, `type` (`payment-receipt`), `network`, `request`,
`member`, `payee`, `payeeName`, `amount`, `currency`, `reference`, `pool`,
`transaction`, `commitment` (the payee's note), `shares`, `paidAt` and
`issuer`. The network signs `umbu/1:payment-receipt\n` + canonical JSON
as a SEP-53 message with the key published at `receipts.signer`. The payer
is not in the receipt.

**UMBU-28.** The payee MAY add a selective receipt: an SPP disclosure of that
note, with the purpose `umbu/1:payment-receipt:{id}`. A checker MUST
verify it against the disclosure verifying-key hash it ships, not one inside
the receipt, and MUST check that pool, purpose, note and shares match the
network receipt.

**UMBU-29.** Both receipts travel in the URL fragment of a member app,
`{app}#/verify/{bundle}`, which browsers do not send to servers. Checking needs
no account.

## Usage and revenue

**UMBU-30.** The split rules are versioned with a start date in
`members.json`. Weights are in basis points and add up to 10,000. A request
keeps the version in force when it was created.

**UMBU-31.** The pool fee of each confirmed payment goes to the network, the
payer's member and the payee's member, by the rules. A payer with no member
leaves its part to the network; one member on both sides gets both parts. The
vault fee goes in part to the network and in part to members, by each member's
protected shares over time.

**UMBU-32.** Every split adds up to the total exactly. What is left after
rounding goes to the largest remainder, ties to the first name.

**UMBU-33.** `GET /v1/members/{member}/usage` returns the member's statement, in
JSON or CSV, to the member's own account only.

## Yield sources

**UMBU-34.** A yield source enters the network as a settlement: a share token
whose price, `funds ÷ supply`, rises with the yield, held in an SPP pool. The
quote uses that price (UMBU-17), and a payee lists the settlements it accepts in
its capabilities (UMBU-3). A token whose balance grows by itself cannot be a
settlement, because the yield would stay with the pool contract. On testnet
the one settlement is a DeFindex vault lending to Blend.

## Errors

**UMBU-35.** Errors carry a stable code. The service answers unknown routes,
wrong methods, bodies over 64 KiB and non-JSON bodies with a code, and its
OpenAPI document ([`openapi.json`](../services/network/openapi.json)) lists
exactly the routes it serves.

| Where | Codes |
|---|---|
| Any route | `NotFound`, `MethodNotAllowed`, `TooLarge`, `BadJson`, `UnsupportedMediaType`, `BadPath`, `RateLimited`, `Internal` |
| Sessions | `BadSessionProof`, `NoSession`, `NotYourAccount` |
| Idempotency | `BadIdempotencyKey`, `IdempotencyKeyReused` |
| Activation | `UnknownMember`, `BadNoteKey`, `BadEncryptionKey`, `BadBlinding`, `NotRegistered`, `KeysNotRegistered`, `InProgress`, `AdmissionFailed`, `BadAccount` |
| Requests | `Malformed`, `BadSignature`, `WrongNetwork`, `WrongCurrency`, `WrongPool`, `WrongAsset`, `TooLong`, `NotYetValid`, `Expired`, `UnknownMember`, `PayeeNotAdmitted`, `PayerNotAdmitted`, `OwnRequest`, `Reserved`, `PaymentReported`, `Paid`, `Cancelled`, `Conflict` |
| Tags | `BadTag`, `TagTaken`, `NotAdmitted`, `UnknownTag`, `OwnRequest`, `PayeeNotAdmitted`, `AlreadySent`, `TooManySent`, `NotSentToYou` |
| Payment | `BadTransaction`, `NotRelayed`, `NotReserved`, `TransactionUsed` |
| Relayer | `NotReserved`, `RelayersBusy`, `NoLease`, `NotRelayed`, `RateLimited`, `Malformed` |
| Receipts and usage | `NotAParty`, `NotPaid`, `NoReceiptKey`, `NotTheMember`, `BadDate`, `BadPeriod` |
| SDK | `BadTag`, `PaymentShort`, `PaymentUnknown`, `PaymentInProgress`, `UnknownProfile`, `WrongService`, `WrongNetwork` |

## Versions

**UMBU-36.** Every message names its profile and type. A client MUST refuse a
request of another profile or another type, even when it is signed. A new
major version gets a new profile string (`umbu/2`) and new prefixes, so
a signature for one version never passes in another.

## Security considerations

- **Keys.** The signature that derives the privacy keys can spend the
  company's notes. It never leaves the browser, and the SDK signs only the
  message types in this profile.
- **The operator reads the pool.** The pool has one traceable view key, held by
  the auditor. It reads every note, as a bank reads its own ledger. Members
  trust the operator with it; see the [threat model](security/threat-model.md).
- **Public edges.** Deposits into and exits from the pool are public. With few
  companies, an observer can match them by size and time. Privacy grows with
  the number of companies and with the value that stays in the pool.
- **Request pages are public to whoever has the link.** They show the payee's
  name, the amount and the reference.
- **Tags.** The service knows which account holds each tag and which account
  each request was sent to, as it already learns the payer when a request is
  reserved. Neither goes on the ledger, and a payee cannot look up who holds a
  tag. A request from a payee the payer never paid comes marked as a new
  contact, because a request someone did not expect is how payment scams start.
- **Testnet only.** All assets are test assets. Yield is the lending pool's
  testnet rate, not real yield.

Limits and open items: [threat model](security/threat-model.md),
[review and scans](security/review-and-scans.md).

## Conformance

Each rule and where it is checked. Paths are relative to the repository root.

| Rule | Test or vector |
|---|---|
| UMBU-1 | `services/network/test/accounts.test.ts`: "publishes what the network accepts at /.well-known/umbu.json", "names the bootnode when the service has one" |
| UMBU-2 | `packages/sdk/test/client-checks.test.ts`: "ships the same deployment the service reads", "accepts a service that answers for its own address and settles in the known pool" |
| UMBU-3 | `services/network/test/accounts.test.ts`: "tells missing, unregistered, registered, admitted and blocked apart", "does not take the service's word for what the network shows" |
| UMBU-4 | `services/network/test/api.test.ts`: "signs in with a signed proof, once", "refuses proofs for another service, out of time or signed by someone else", "ends sessions after an hour and refuses unknown tokens" |
| UMBU-5 | `services/network/test/api.test.ts`: "a write route refuses an account that is not the session's" |
| UMBU-6 | `services/network/test/accounts.test.ts`: "admits a registered account once, with the leaf the service computes", "refuses keys other than the registered ones, so the browser cannot pick the entry", "two activations at once make one entry", "refuses another account, an unregistered one and bad keys" |
| UMBU-7 | `services/network/test/accounts.test.ts`: "keeps the member whose app opened the account, and refuses an unknown member" |
| UMBU-8 | Vectors "amount as a number" and "an unknown field" in `packages/sdk/test/vectors/payment-requests.json`; `packages/sdk/test/requests.test.ts`: "the schema accepts the well-formed vectors and refuses the malformed ones" |
| UMBU-9 | `signedText` of every vector; `requests.test.ts`: "orders keys by UTF-16 code units and adds no spaces", "escapes text the way JSON does", "refuses numbers, booleans and null" |
| UMBU-10 | `id` of every vector; `requests.test.ts`: "a script with no SDK and no Stellar library agrees on every vector", "changing any field breaks the signature" |
| UMBU-11 | Vector "valid"; `requests.test.ts`: "signs a text no other message can be", "round trip: build, sign, encode, decode, verify" |
| UMBU-12 | Vectors "amount changed after signing", "signed by another account", "another network", "another currency", "another pool", "another share", "open for 31 days", "dated in the future", "expired"; `requests.test.ts`: "expires, and refuses other networks and pools" |
| UMBU-13 | `services/network/test/requests.test.ts`: "publishes a request signed by the session's account, once", "refuses a request of another account, a changed one and an unadmitted payee", "refuses a request for a member the network does not have" |
| UMBU-14 | `services/network/test/public.test.ts`: "shows a request on a neutral page that opens in every member's app"; `requests.test.ts` (SDK): "refuses text that is not an encoded request" |
| UMBU-15 | `services/network/test/requests.test.ts`: "only the payee cancels, and not while a payment is reported" |
| UMBU-16 | `services/network/test/requests.test.ts`: "one confirmed payment per request, and one transaction per request", "a payment the auditor refuses opens the request again" |
| UMBU-17 | `services/network/test/requests.test.ts`: "quotes enough shares to cover the amount, valid for 2 minutes", "two payers at the same time: one reserves, the other waits", "a reservation with nothing reported ends after 10 minutes and someone else can pay"; `tests/private-yield.test.ts`: "converts a USDC amount into vault shares, rounding up" |
| UMBU-18 | `services/network/test/requests.test.ts`: "refuses the payee paying itself and an unadmitted payer", "keeps the member whose app pays, and refuses an unknown member" |
| UMBU-19 | `packages/sdk/test/client-checks.test.ts`: "accepts the fair number of shares and a price that moved within the tolerance", "refuses more shares than the amount is worth, another amount and a malformed quote" |
| UMBU-20 | `tests/private-yield.test.ts`: "pays from protected shares without moving public USDC when they cover the payment", "moves the shortfall rounded up to the next 100 USDC, capped by the public balance" |
| UMBU-21 | `services/network/test/relay.test.ts`: "a private transfer on our pool, sent by the relayer", "refuses a transaction from another source", "refuses a deposit even with a lease", "lends no relayer to an account with nothing to pay", "signs a limited number of transfers per account", "leases a relayer, signs its transfer and releases it", "refuses to sign without a lease, or with someone else's" |
| UMBU-22 | `services/network/test/requests.test.ts`: "refuses a transfer the network did not relay for this payer", "expiring in the middle: a payment reported inside the reservation stands, new quotes do not", "one confirmed payment per request, and one transaction per request" |
| UMBU-23 | `tests/resume.test.ts`: "reports the transfer that landed", "pays again when the transfer failed or ran past its time bound", "waits for a transfer still on its way", "a transfer in two transactions paid only when both landed", "refuses to pay again when the RPC no longer has the time the transfer was sent", "the journal keeps the attempt until it is removed" |
| UMBU-24 | `services/network/test/requests.test.ts`: "a transfer refused for landing late is reported again with a new quote" |
| UMBU-25 | `services/auditor/test/audit.test.ts`: "confirms a payment that carries the quoted shares to the payee", "refuses a note that already settled another request", "waits for a transaction it cannot see yet, and refuses it once the reservation is over", "waits while the view key has not read the transaction", "a payment it cannot read now waits, and the others go on"; `services/auditor/test/source.test.ts`: "names any other call without reading it as a proof" |
| UMBU-26 | `services/auditor/test/metering.test.ts`: "writes one usage event per confirmed payment, with the rules the request kept" |
| UMBU-27 | `tests/network-receipts.test.ts`: "verifies with the issuer's key", "fails when any field changes after signing", "fails with another issuer, a malformed field or an extra field"; `services/network/test/receipts.test.ts`: "gives the payee and the payer the same signed receipt once the auditor confirms", "refuses anyone else, an unknown request and a network without a receipt key" |
| UMBU-28 | `tests/network-receipts.test.ts`: "matches the payee's note with at least the quoted shares" |
| UMBU-29 | `tests/network-receipts.test.ts`: "carries both receipts in the fragment and reads them back" |
| UMBU-30 | `tests/revenue.test.ts`: "is valid: weights add up to 10,000 and each member has an account", "refuses weights that do not add up and versions out of order" |
| UMBU-31 | `tests/revenue.test.ts`: "goes to the network, the payer's member and the payee's member by the rules", "leaves an unknown payer's part to the network and joins both parts of one member", "counts each balance until the member's next sample, inside the window", "splits every fee completely between the network and the members" |
| UMBU-32 | `tests/revenue.test.ts`: "always adds up to the total, never gives a part more than one unit off its exact share, in 5,000 sequences", "gives what is left over to the largest remainder, ties to the first name" |
| UMBU-33 | `services/network/test/usage.test.ts`: "shows the member its payments of the last 30 days, its part of the fees and its weight in the vault fee", "answers CSV and takes a period", "is only for the member's own account" |
| UMBU-34 | `tests/deployment.test.ts`: "puts the vault's shares in the pool"; `tests/private-yield.test.ts`: "converts a USDC amount into vault shares, rounding up"; capabilities as in UMBU-3 |
| UMBU-35 | `services/network/test/api.test.ts`: "answers unknown routes, wrong methods, big bodies and non-JSON with a code", "the OpenAPI document lists exactly the routes the service has", "answers an address it cannot read with 400" |
| UMBU-36 | `packages/sdk/test/requests.test.ts`: "refuses another profile version or another message type, even when signed" |
| UMBU-37 | `services/network/test/tags.test.ts`: "takes a tag with or without the @, in lowercase, once in the network", "refuses …" (each case), "needs an active account, and acts only for the session's own", "frees the old tag on a change and on release, for another account to take"; `packages/sdk/test/tags.test.ts`: "reads … as …", "refuses …" |
| UMBU-38 | `services/network/test/tags.test.ts`: "puts it in the payer's list as a new contact, and the payee learns nothing about the payer", "refuses another account's request, an unknown tag, the payee's own and a blocked payee", "refuses a request that is no longer open", "stops a payee after 100 sent in a day" |
| UMBU-39 | `services/network/test/tags.test.ts`: "keeps only what the payer can still pay, and marks a payee it paid before as known", "drops a declined request, and with a block every later one from that payee"; `packages/sdk/test/tags.test.ts`: "keeps a request its payee signed, under the id of what was signed" |

The full A→B→C cycle across both member apps is `scripts/testnet/abc.ts`; its
recorded runs are in [`evidence/`](../evidence/).

## Reference implementation

| Side | Where |
|---|---|
| Client SDK | [`packages/sdk/`](../packages/sdk/) |
| Network service | [`services/network/`](../services/network/), API in [`openapi.json`](../services/network/openapi.json) |
| Auditor | [`services/auditor/`](../services/auditor/) |
| Member apps | [`apps/troqpay/`](../apps/troqpay/), [`apps/reference-client/`](../apps/reference-client/) |
