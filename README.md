# TroqPay Private Yield

**Private B2B payments on Stellar, with protected balances represented by yield-vault shares.**

> **December 2026.** This repository continues as the PrivatePay Network, a
> Stellar Community Fund Instaward sprint on Stellar Testnet. The new testnet
> deployment is in [Testnet deployment v2](#testnet-deployment-v2), summed up in
> [the v2 foundation](docs/foundation.md), and [Deploy it yourself](docs/reproduce.md)
> builds a copy from scratch. The rest of
> this page describes the HackMeridian 2026 submission, kept as judged at the
> tag [`hackmeridian-2026`](https://github.com/troqpay/private-yield/tree/hackmeridian-2026).
> The hosted demo from the event has ended.

When a company pays a supplier with a public-chain stablecoin, competitors can
observe counterparties, amounts and frequency. Stellar Private Payments (SPP)
can hide payment details, but idle shielded balances do not earn. Private Yield
composes SPP with a DeFindex vault: vault shares are held and transferred inside
the private pool, so privacy and the yield-bearing representation coexist.

## Who this is for

TroqPay serves Brazilian companies that sell locally and operate globally: an
importer paying a supplier in Asia, a software company paying contractors
abroad, an exporter being paid by a buyer in Mexico. Today they pay in public
USDC from the TroqPay Global Account, and every transfer leaves a public record
of the supplier, the price and the cadence, which a competitor, a customer or
the supplier's other clients can read on any explorer. The alternative, a
shielded pool, leaves the money idle, and a treasury that already earns on its
Digital Dollar balance will not park it where it earns nothing.

With Private Yield the company keeps the normal Send screen and chooses only
who and how much. If the recipient is another TroqPay company, the payment
leaves privately, from a protected balance that keeps earning. If not, it goes
out publicly as before. Nothing else changes for the user: no XLM, no pool, no
keys on screen. The recipient sees the payer's name on its statement and can
prove one payment to an accountant or a bank with a receipt that reveals
nothing else.

## Why this is new

Private pools on public chains stay small because a shielded balance does not
earn, and a small pool protects nobody. Private Yield removes that trade-off:
the protected balance **is** the yield position (DeFindex vault shares held
inside the SPP pool), so staying protected becomes the default rather than a
sacrifice, and every company that joins makes the pool larger and the privacy
stronger for everyone already in it. The privacy layer is paid for by the
20% performance fee on yield and a per-payment fee, not by locking capital.

It also fits how regulated B2B payments work: only companies that passed KYB
are admitted, the operator holds a traceable view key (as a bank sees its own
ledger), and the recipient, not the operator, chooses what to disclose and to
whom. Private for the market, auditable by TroqPay.

The judged product is this flow inside the existing TroqPay Global Account. The
TroqPay application and API remain proprietary. This repository is the public,
reproducible core and evaluator harness: rules, signer, sponsor checks, receipt
verification, deployment manifests, tests and a browser smoke test.

- [A real selective-disclosure receipt](docs/receipt-example.json) from the
  event: a 4-share private payment on the Private Yield pool
- [Latest private payment on Stellar Expert](https://stellar.expert/explorer/testnet/tx/88363ba321522aabbfe380e03c170e4d20d9e8e5c1e215385a8cf710cd5b6bd1)
- Built for HackMeridian 2026, Scale path

The hosted product and its walletless receipt verifier ran during the event and
have since been taken down.

## Quick start

Requirements: Node.js 22.18+.

```bash
git clone https://github.com/troqpay/private-yield.git
cd private-yield
npm ci
npm run check
```

`npm run check` runs the unit tests, the type check and the build. The October
browser smoke tests (`npm run smoke` and `npm run smoke:transactional`) no
longer run: they read the event's pools through public Stellar RPC, which keeps
7 days of events, and those pools had no event archive of their own. The v2
deployment has kept its own archive since the day it was deployed.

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

## Product flow

| Step | What happens |
|---|---|
| Activate | A TroqPay company gets a sponsored Stellar wallet and registers its private-payment keys. |
| Protect | Public test USDC enters a DeFindex vault; the resulting SEP-41 shares enter an SPP pool. |
| Pay | The company chooses a recipient and amount in the normal Send flow and confirms once. |
| Receive | An admitted recipient sees the payment and identified payer inside TroqPay. |
| Prove | The recipient creates a selective-disclosure receipt for one payment. Anyone can verify it without a wallet or login. |
| Spend | A public send can release protected value through the pool and vault when necessary. |

The production design admits companies after compliance approval. For the
HackMeridian testnet demo, Etherfuse approval is simulated because its sandbox
approval flow changed during the event. Wallets, USDC trustlines, contract
calls, private payments, receipts and verification remain real testnet actions.

## Architecture

```text
Company browser (Privy wallet, no XLM)
  ├─ SPP SDK: keys, notes, Groth16 proofs and pool calls ──► Stellar RPC
  └─ Privy signer: SEP-53 message, auth-entry and transaction hashes

Sponsor backend
  ├─ accepts one allowed contract call from the company's wallet
  ├─ enforces the contract and fee cap
  └─ wraps the signed transaction in a fee bump

Stellar Testnet
  ├─ DeFindex vault over Circle test USDC → SEP-41 shares
  ├─ SPP pool holding the shares
  └─ allowlist, blocklist, key registry and Groth16 verifier contracts
```

Nothing is forked. The vault is a standard DeFindex vault created through its
factory. The pools are standard SPP contracts from commit `ea39d0c`. TroqPay's
code is the composition and product layer: Private Yield rules, Privy signer,
sponsor validation, payer lookup, receipts and the Global Account experience.

The implementation uses Stellar RPC for simulation, submission, polling,
events and ledger-entry reads. It does not depend on Horizon.

## Repository map

| Path | Contents |
|---|---|
| `src/core/` | Private Yield rules, Privy-compatible signer and receipt helpers |
| `server/` | Sponsor validation, fee bump, vault calls, payer lookup and evaluator server |
| `src/demo/` | Public evaluator UI and disposable-company flow |
| `src/config/` | Public testnet contract manifests and pinned circuit metadata |
| `scripts/` | Deployment, fee measurement and browser smoke tests |
| `packages/sdk/` | The network's SDK; today the accounting model of the vault, strategy and pool, with its property tests, and the signed payment requests with their test vectors |
| `scripts/testnet/` | Create, extend and read the v2 deployment, run the full cycle, replay it and try what must be refused; browser check with the SPP SDK |
| `deployments/testnet/v2/` | The v2 deployment: contracts, roles, build hashes, circuit lock and transactions |
| `evidence/` | Reconciliations, recorded cycles and refused transactions of the v2 deployment, as JSON with a Markdown summary |
| `tests/` | Unit and service tests for the public core |
| `docs/` | The v2 foundation and how to deploy it yourself; architecture, privacy model, evidence and roadmap |

## Testnet evidence

The latest end-to-end TroqPay payment used a new US company and paid an
existing TroqPay company 2 test USDC privately:

- public USDC funding: `67abf12fbc1c6c5de3e0faf68858d1bd7563781cbeb13f00917c5355e2bef2e1`
- protected-balance entry: `eec84219e71a1b08824d367524590bcb7e30664da132ea813586799c9455d105`
- private payment: `88363ba321522aabbfe380e03c170e4d20d9e8e5c1e215385a8cf710cd5b6bd1`

The private payment is successful in ledger `5,391,271`. Public observers see
the payer call the pool, but not a plain recipient or amount. Additional
transactions and contract addresses are in [docs/evidence.md](docs/evidence.md).

## HackMeridian delivery

TroqPay entered the Scale category as an existing Global Account product. The
table is the honest starting point and end point of the hackathon work; the
existing TroqPay platform and the upstream SPP and DeFindex components are not
claimed as hackathon work.

| | Starting point (built 21–24 Oct, before the event) | Delivered during HackMeridian (25–26 Oct) |
|---|---|---|
| Product | Global Account in production; on testnet, SPP + DeFindex composed (pools, vault, share pool) and private payments wired into the Send flow, the statement and a receipt page, tested with one real company and a CLI test identity | The experience finished and validated end to end by **two distinct TroqPay companies** onboarded during the event, with the fixes that made it hold up for real users |
| Paying | Automatic private routing and sponsor fee bump in place; first-use failures (Privy signing stalls, cold prover timeouts, silent activation errors) | Privy wallet proxy wait and signing timeout, proof warm-up, visible activation state with retry, balance UX aligned with automatic protection |
| Receiving | Statement lines with the payer recorded from the chain | Trust states for the receiving side, protected-balance synchronisation made clear, internal metadata hidden from receipts |
| Trust | Sponsor validated contract, method, source wallet, fee cap and signature | Internal rate limits sized for two live companies; security review of the public repository run and its three findings closed |
| Onboarding | Brazilian company only | Country-adaptive onboarding exercised with a new company; Etherfuse approval simulated for the demo |
| Evaluator | Nothing public | This repository: public core, deployment scripts, tests, browser smoke, open demo page, evidence and a verifiable receipt |

AI-assisted development used Codex and Claude Code for implementation,
debugging, tests, documentation and submission preparation. The team reviewed
and validated the resulting code and testnet transactions.

## Security notes

- **No secret is in this repository or its history.** Contract IDs, authority
  public keys and hashes are public testnet evidence.
- **The demo view key is not the TroqPay view key.** The open demo runs on its
  own pools, allowlist and viewing key. Publishing the demo key reveals demo
  pool activity only, never the TroqPay pools.
- **Privileged smoke modes stay on this machine.** `--transact`,
  `--troqpay-pools`, `--yield`, `--inspect` and `--pay-to` sign with local
  Stellar CLI identities and read the local view key, so they refuse any target
  that is not `http://localhost` or `http://127.0.0.1`. A remote `--url` is
  read-only and a remote `--demo` behaves as a visitor, with no local keys.
- **The demo operator is meant for local use.** Its admission limit (20 valid
  admissions per peer per hour) only counts well-formed requests, forgets
  idle peers and caps how many it tracks. Put it behind an edge rate limit and
  a trusted-proxy setup before exposing it on the Internet.

## Limits

- **Testnet only.** All assets and accounts are test assets.
- **Not audited.** SPP is a preview protocol without a trusted-setup ceremony;
  this vault configuration is also unaudited.
- **Yield is not real.** In the October demo, test USDC was sent to the vault
  and no strategy invested it. The v2 vault invests through the Blend strategy
  on testnet, so its returns are test returns.
- **KYB approval is simulated only in the demo.** It must use real provider and
  compliance decisions before production.
- **Entries and exits are public.** The pool hides payment details, but a small
  anonymity set can still allow correlation.
- **RPC history is bounded.** A production service must persist the indexed
  events required for recovery and payer attribution.
- **Operator secrets are not distributed.** Sponsor, ASP admin and view keys
  require controlled production custody such as an HSM or TEE.

More detail: [architecture](docs/architecture.md),
[privacy model](docs/privacy-model.md),
[Private Yield design](docs/private-yield.md) and
[roadmap](docs/roadmap.md). For the network:
[Integration Profile](docs/integration-profile.md),
[threat model](docs/security/threat-model.md),
[audit scope](docs/security/audit-scope.md),
[mainnet plan](docs/security/mainnet-plan.md) and
[review and scans](docs/security/review-and-scans.md).

## Credits and license

- [Stellar Private Payments](https://github.com/NethermindEth/stellar-private-payments)
  by Nethermind: pools, ASP, circuits and SDK.
- [DeFindex](https://github.com/paltalabs/defindex) by Paltalabs: vault and factory.
- [Privy](https://privy.io): embedded wallet and raw-hash signing.

See [NOTICE](NOTICE). Code in this repository is licensed under
[Apache-2.0](LICENSE).
