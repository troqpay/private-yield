# Agent guide

Rules for any coding agent working in this repository.

## Scope

- **Stellar Testnet only.** Never add mainnet configuration, real keys or real
  assets. Signers refuse any network other than testnet; keep it that way.
- **No secrets in the repository.** Private keys, view keys and admin keys are
  read from the environment or from a local keys directory outside the
  repository, and never printed. Contract IDs and public keys in
  `src/config/` are public.
- **Stellar RPC only.** Do not add Horizon calls.
- **Compose, do not fork.** Stellar Private Payments and DeFindex are used as
  published packages and deployed contracts. Do not copy their code here.

## Layout

| Path | What |
|---|---|
| `src/core/` | Generic Private Yield modules: payment and top-up rules, raw-hash signer, receipts |
| `server/` | Operator-side checks: sponsor fee bump, vault calls, share price, payer lookup |
| `src/` | Pages and smoke-test hooks |
| `src/config/` | Testnet manifests and the circuit lock |
| `scripts/` | Deploy scripts and `smoke.mjs` |
| `packages/sdk/` | The network's SDK: the accounting model, signed payment requests, sessions, receipts and the revenue split (pure functions; `src/receipts/` pins the SPP disclosure verifying-key hashes; `src/revenue/` splits fees so the parts always add up and builds a member's statement), network reads, and the browser client (`src/client/`) that funds, activates, creates, opens and pays requests over the SPP SDK, adds the account's USDC to the private balance when asked (`add`), shows a payment's fee before it is paid (`estimate`), topping up from USDC when the protected balance is short, and shares and checks receipts. Before each transaction of a transfer goes out it is written down (`src/client/resume.ts`) and kept until the request is paid, so a tab closed in the middle, or a transfer the auditor refused for landing late, is finished on the next try instead of paying twice. The client settles only in the deployment it ships with (`src/client/deployment.ts`, the testnet v2 contracts), refuses a service that answers for another address, and checks each share quote against its own reading of the vault's price. Published as `@umbufi/sdk`: `src/client/testnet-v2.ts` is generated from `deployments/testnet/v2` (`node packages/sdk/scripts/testnet-v2.mjs --write`, a test fails when they drift), `npm run sdk:build` writes `packages/sdk/dist` and `npm run sdk:pack-check` installs the packed tarball in an empty project and checks it, with the page `docs/sdk-guide.md` builds; `.github/workflows/release-sdk.yml` stages a release for approval on npm |
| `services/network/` | The network's service: sessions by signed proof, activation into the allowlist, discovery, payment requests with their states, reservation and share quote, idempotency keys, the testnet faucet relay, the neutral request page (`/r/{id}`, with a "Pay with" button for each member that has an `app` address in `members.json`; `MEMBER_APP_URLS` points members at local addresses for runs on one machine), the relayer that signs private transfers only, for an account with a request reserved, gives each a two-minute time bound and keeps whose transfer it is, so only that payer can report it (`src/relay.ts`), the network receipt of a paid request, signed with a receipt key that holds no funds (`src/receipts.ts`), Umbu tags and the requests sent to them, with the payer's list, decline and block (`src/tags.ts`), a member's usage statement in JSON or CSV (`src/usage.ts`), limits, migrations (`migrations/`) and the OpenAPI contract (`openapi.json`). Tests run on PGlite; `npm run network` needs `DATABASE_URL`, `NETWORK_AUDIENCE`, an allowlist admin (`ASP_ADMIN_SECRET`, or `ASP_ADMIN_IDENTITY` for a Stellar CLI identity) and relayers (`RELAYER_SECRETS` or `RELAYER_IDENTITIES`, comma separated); receipts need `RECEIPT_SIGNER_SECRET` or `RECEIPT_SIGNER_KEY_FILE`. `scripts/testnet/activate.ts` activates a test company through it |
| `services/auditor/` | The auditor: a process with no port and the only holder of the view key. It opens each reported payment with `spp gvk audit` and marks the request paid, or opens it again when the note is not the payee's, carries fewer shares than quoted, settled another request or landed after the quote ran out. A payment it cannot decide yet waits for the next round and never holds the others back. With each paid verdict it writes one usage event, and once a minute it records each member's protected balance from the same reading (`src/balances.ts`). `npm run auditor` needs `DATABASE_URL`, `GVK_KEY_FILE` and `SPP_STORAGE_ACCOUNT` |
| `apps/reference-client/` | The reference client: a neutral app that uses the network only through the SDK package as published on npm (`@umbufi/sdk`, pinned in `package.json`; a change in `packages/sdk` reaches the apps only with a new release); `tests/reference-client-imports.test.ts` fails on any other import, here and in `apps/troqpay/`. `npm run reference-client` serves it; `scripts/testnet/reference-client.ts` drives two businesses in headless Chrome: one asks, the other pays |
| `apps/troqpay/` | TroqPay's screens on the network, in English and for phones, in the TroqPay App's look and order (its tokens; what waits for the customer on top, including money still outside the private balance with a way to add it to Umbu, then the balance with the hide toggle, the quick actions, each on its own screen, and the recent-activity rows): open an account, pick an Umbu tag on the account screen, ask for payments with a link or send them to a tag, approve or decline the ones sent to its tag, pay links, see payments made and received, save a recovery file and open the account with it in another browser (the reference client does the same). Same SDK package and the same import check as the reference client. `npm run troqpay` serves it; `scripts/testnet/abc.ts` runs A→B→C across both apps with the auditor confirming each payment, then has each payee share a receipt that a browser with no account checks (`#/verify/…`); `scripts/testnet/resume.ts` closes the tab after the transfer lands, finishes the payment, then moves the account to a fresh browser with the recovery file and pays from there |
| `apps/shared/` | Serves the SPP SDK untouched under `/spp/` with the cross-origin isolation headers |
| `deploy/` | The hosted testnet network on Railway: one Dockerfile per service (network, auditor, apps, bootnode). The bootnode is built from the SPP `cli-v0.5.0` tag; the auditor downloads the `spp` and `stellar` release binaries by checksum. `apps/shared/serve.ts` serves both apps, one per host name. `scripts/testnet/railway-secrets.ts` puts the testnet secrets into the services without printing them |
| `scripts/testnet/` | Create, extend and read the v2 testnet deployment; run, record and replay the full cycle; record what must be refused |
| `evidence/` | Recorded readings and runs. Written by the scripts, never by hand |
| `deployments/testnet/v2/` | Versioned configuration of the v2 deployment; public IDs and hashes only. `members.json` lists the members, their accounts and the revenue split rules (test values); `scripts/testnet/payout.ts` pays a member its part of the pool fees. `holders.json` lists accounts opened by apps that hold vault shares outside the pool, so the reconciliation counts them. `tests/deployment.test.ts` checks it against `packages/sdk/schemas/` |
| `tests/` | Unit tests |
| `docs/` | The v2 foundation, how to deploy it yourself (`reproduce.md`), the Integration Profile (`integration-profile.md`, each rule mapped to a test), the SDK guide (`sdk-guide.md`, an empty folder to a paid request on testnet; keep its `// main.ts` blocks compiling), privacy model, Private Yield, the HackMeridian pages (`hackmeridian.md`, and `architecture.md`, `evidence.md` and `roadmap.md`, marked as the October demo); `docs/security/` has the threat model, audit scope, mainnet plan and the review and scan log |

## Before every commit

```bash
npm test
npm run typecheck
gitleaks dir .
```

Shell scripts run in Git Bash on Windows too: keep LF line endings.

## Claims

Docs and UI copy must not claim an audit, full anonymity, real yield on
testnet or production readiness. See the Limits section of the README.
