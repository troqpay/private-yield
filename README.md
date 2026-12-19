# Umbu

**Private payments between businesses on Stellar, from a balance that keeps earning.**

Umbu is a shared network that business accounts plug into. Each member app
keeps its customers, its brand and its pricing. Through Umbu, its companies ask
for payments with a link, pay companies on any other member app without
outsiders seeing who paid whom or how much, and keep their balance in a
yield-vault share while it waits.

Built by [TroqPay](https://troqpay.com), its first member. Stellar Testnet
only, with test assets. Nothing here has been audited.

## How it works

- **Balance.** A company's USDC enters a DeFindex vault that lends it on Blend.
  The vault's shares enter a Stellar Private Payments (SPP) pool, so the
  protected balance is the yield position itself.
- **Admission.** Only companies a member admits enter the pool's allowlist.
- **Payment.** The payee signs a payment request and shares a link. The payer's
  browser builds the proof with the SPP SDK and pays in shares, and a relayer
  of the network sends the transaction, so the payer's account does not appear
  on it.
- **Confirmation.** The network's auditor holds the pool's view key. It opens
  each reported payment and marks the request paid only when the payee, the
  shares and the time match the quote.
- **Receipt.** The network signs a receipt for each paid request, and the payee
  can share a disclosure of that one payment that anyone checks in a browser,
  with no account.
- **Revenue.** The pool and vault fees are split between the network and its
  members by published rules (test values in
  [`members.json`](deployments/testnet/v2/members.json)).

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

## Try it on testnet

| | Address |
|---|---|
| TroqPay app | https://troqpay-app-testnet.up.railway.app |
| Reference client (Demo Neobank) | https://reference-client-testnet.up.railway.app |
| Network service | https://network-testnet.up.railway.app (`/.well-known/umbu.json`, `/v1/health`) |

The two apps are separate members of the same network. Open an account in one,
ask for a payment, and pay the link from the other.

## Build on Umbu

- The [Integration Profile](docs/integration-profile.md) (`umbu/1`) fixes the
  messages, the API, the order of steps and the checks each side makes. Every
  rule maps to a test or a test vector.
- The SDK, [`@umbufi/sdk`](https://www.npmjs.com/package/@umbufi/sdk) on npm
  (source in [`packages/sdk`](packages/sdk)), is the client side. The
  [SDK guide](docs/sdk-guide.md) takes an empty folder to a page that asks
  for, pays and confirms a payment on testnet. The
  [reference client](apps/reference-client) uses the published package and
  nothing else, and a test fails if it imports anything more.
- The [OpenAPI contract](services/network/openapi.json) describes the service.
- [Deploy it yourself](docs/reproduce.md) builds a whole network from scratch
  on new testnet accounts.

## Quick start

Requirements: Node.js 22.18+.

```bash
git clone https://github.com/umbufi/umbu.git
cd umbu
npm ci
npm run check
```

`npm run check` runs the unit tests, the type check and the build.

## Testnet deployment v2

Deployed on 17 December 2026 with new testnet accounts, one role each:

| Part | Contract |
|---|---|
| DeFindex vault over Blend test USDC, investing through the Blend strategy | [`CCJYJ2W6…H47B`](https://stellar.expert/explorer/testnet/contract/CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B) |
| SPP pool holding the vault shares, with allowlist, blocklist and a traceable view key | [`CDOZ5P34…SLAQ`](https://stellar.expert/explorer/testnet/contract/CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ) |

The SPP contracts are built from the tag `cli-v0.5.0` with no code change.
[`build.json`](deployments/testnet/v2/build.json) records the commit, the
compiler image and the hash of each contract, and
[`deployments.json`](deployments/testnet/v2/deployments.json) is the
configuration the SPP CLI and SDK read. The first cycle ran the same day: a
deposit of vault shares, a private payment signed by a relayer, an audit with
the view key, a withdrawal and a redemption. The private payment is
[`fe588286…`](https://stellar.expert/explorer/testnet/tx/fe588286f382168239c648ccd937b1b4d434f84b07602377704b17226c7c8f5c).

Read-only checks that need no keys:

```bash
npm run reconcile                                      # invariants INV-1 to INV-6, written to evidence/
npm run failures                                       # what the contracts must refuse, simulated on them
npm run replay                                         # the recorded full cycle against the model, offline
node scripts/testnet/extend.ts --check --min-days 30   # every contract stays alive
node scripts/testnet/balances.ts                       # test accounts, vault and pool
```

The reconciliation reads the vault, its Blend strategy, the pool and the known
wallets at one ledger and checks that the pool's shares are its notes plus its
fees, that every share is accounted for, that the vault's funds match the
strategy's position in Blend, and that the share price does not fall without a
recorded loss. The [first one](evidence/reconciliation-6299899.md) passed on 17
December 2026; `npm run reconcile -- --from <file>` checks a recorded reading
again and fails if it was edited.

The [accounting model](packages/sdk/README.md) follows the same contracts with
their integer rounding and checks INV-1 to INV-10 after every step of thousands
of random sequences with losses and fees (`npx vitest run packages/sdk`). It
reads the recorded reconciliation exactly as the contracts did.

The [full cycle](evidence/full-run-6300581.md) ran on testnet on 17 December
2026: a deposit, its investment through Blend, two private payments, yield, a
partial withdrawal and the full exit of both companies and of the pool. The
whole deployment was read before and after each transaction, and
`npm run replay` follows the record on the model and fails if any value is off
by more than one unit. It also runs in CI.

The [refused transactions](evidence/failures-6300871.md) cover what must not go
through: deposits of nothing, over the limit or while paused, an investment by
someone who is not the manager, redemptions above the balance, a note spent
twice, a forged proof, a relayer that changes a payment and an account that was
not admitted. Each was refused with the expected error and no balance moved.
While the strategy or the pool's deposits are paused, people can still take
their money out.

The scripts that create the deployment (`accounts.ts`, `vault.ts` and `spp.ts`),
admit the test companies (`members.ts`), run the cycle (`full-run.ts`) and
record the refusals (`failures.ts --record`) sign with local Stellar CLI
identities, whose keys never enter this repository.
[Deploy it yourself](docs/reproduce.md) runs them in order on new accounts.

CI runs on every push: the offline checks above, the replay, a schema check of
[the configuration](packages/sdk/schemas/deployment.schema.json) and a secret
scan of every commit, then the reconciliation, the refusals and the expiry
check on the live contracts. [The v2 foundation](docs/foundation.md) maps each
part of the deployment to the test and the record that show it.

## Repository map

| Path | Contents |
|---|---|
| `packages/sdk/` | The SDK: accounting model, signed payment requests, sessions, receipts, revenue split, network reads and the browser client |
| `services/network/` | The network service: sessions, activation, payment requests, quotes, the relayer, receipts, usage statements and the OpenAPI contract |
| `services/auditor/` | The auditor, the only holder of the view key, which confirms each payment |
| `apps/reference-client/` | A neutral member app that uses only the SDK |
| `apps/troqpay/` | TroqPay's screens on the network |
| `deploy/` | The hosted testnet on Railway, one Dockerfile per service |
| `deployments/testnet/v2/` | The v2 deployment: contracts, roles, members, build hashes and circuit lock |
| `scripts/testnet/` | Create, extend and read the deployment; run, record and replay the full cycle; record what must be refused |
| `evidence/` | Recorded readings and runs, written by the scripts |
| `tests/` | Unit and service tests |
| `docs/` | The v2 foundation, the Integration Profile, deploy it yourself and the security package |
| `src/`, `server/`, `scripts/*.mjs` | The HackMeridian 2026 submission, kept as judged |

## Where it comes from

Umbu began as TroqPay Private Yield, TroqPay's entry in the Scale category of
HackMeridian 2026. That submission is described in
[HackMeridian 2026](docs/hackmeridian.md) and kept at the tag
[`hackmeridian-2026`](https://github.com/umbufi/umbu/tree/hackmeridian-2026).
In December 2026 the work continued on Stellar Testnet as a Stellar Community
Fund Instaward, filed as the PrivatePay Network, and the network took the name
Umbu during that sprint.

## Limits

- **Testnet only.** All assets and accounts are test assets.
- **Not audited.** SPP is a preview protocol without a trusted-setup ceremony,
  and the vault configuration and this code are unaudited.
  [Audit scope](docs/security/audit-scope.md) lists what an audit must cover.
- **Test yield.** The vault lends on Blend's testnet pool, so its returns are
  test returns.
- **Entries and exits are public.** The pool hides payment details, but with
  few companies, entries and exits can still be matched by size and time.
- **The view key reads the whole pool.** The auditor holds it and it reads
  every note, inputs included. Members never get it.
- **Operator keys are testnet keys.** The allowlist admin, relayer, receipt and
  view keys live in the hosting provider's variables.
  [The mainnet plan](docs/security/mainnet-plan.md) sets what changes before
  real money.

More detail: [threat model](docs/security/threat-model.md),
[review and scans](docs/security/review-and-scans.md) and
[the v2 foundation](docs/foundation.md).

## Credits and license

- [Stellar Private Payments](https://github.com/NethermindEth/stellar-private-payments)
  by Nethermind: pools, ASP, circuits and SDK.
- [DeFindex](https://github.com/paltalabs/defindex) by PaltaLabs: vault, factory
  and the Blend strategy.
- [Blend](https://github.com/blend-capital): the lending pool behind the vault.

See [NOTICE](NOTICE). Code in this repository is licensed under
[Apache-2.0](LICENSE).
