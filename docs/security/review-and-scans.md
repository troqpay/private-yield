# Security review, scans and remediation log

The sprint's own review of the code that moves or confirms money, the scans run
on the repository, what was fixed and what stays open. This is the team's
review, not an external audit. Nothing in this repository has been audited.

- **Reviewed:** commit `2988e98` (17 December 2026).
- **Fixed in:** commit `4733d79`, deployed to the hosted testnet network the
  same day. Two Semgrep annotations followed in the next commit.
- **Re-run after the fixes:** the full A→B→C cycle and the resume run, locally
  and on the hosted network, both passed.

## What was reviewed

| Area | Files | Why it matters |
|---|---|---|
| Requests, quotes and payment reports | `services/network/src/requests.ts` | Decides which request a transfer pays |
| Relayer | `services/network/src/relay.ts` | Signs and pays fees for private transfers |
| Activation | `services/network/src/accounts.ts`, `chain.ts` | Writes to the pool's allowlist with the admin key |
| Receipts and usage | `services/network/src/receipts.ts`, `usage.ts` | Signed statements other parties rely on |
| Auditor | `services/auditor/src/` | The only part that marks a request paid |
| Browser client | `packages/sdk/src/client/`, `packages/sdk/src/requests/quote.ts` | Builds and sends the payer's transfer |
| Apps server | `apps/shared/serve.ts` | Serves both apps and the SPP SDK |
| Payout script | `scripts/testnet/payout.ts` | Pays members their part of the pool fees |

Each suspected attack was first written as a failing test against the old code.
Only confirmed findings are listed. Severity is for a network holding real
money; on testnet only test assets were ever at stake.

## Findings and fixes

| ID | Severity | Finding | Fix | Test |
|---|---|---|---|---|
| F1 | High | **A payer could settle its own request with someone else's transfer.** Any session could report any transfer hash it saw on chain. If it reported first, a request of its own to the same payee was marked paid with the other payer's money, and the honest report was refused. | The relayer records whose transfer it signed. Only that account can report it (`409 NotRelayed`). | `requests.test.ts`: "refuses a transfer the network did not relay for this payer" |
| F2 | High | **One refused payment stopped every confirmation.** A transfer refused once and reported again hit a duplicate key in the audit table; the error ended the auditor's round, so every other request stayed "paying". | Each request is decided on its own; the audit row is updated, not inserted twice. | `audit.test.ts`: "a refused transfer reported again does not hold back anyone's confirmation" |
| F3 | High | **The SDK took the contracts from the service.** The client read the pool and contracts from `/v1/deployment`, so a compromised or impostor service could point payers at another pool. | The SDK ships the testnet deployment (`client/deployment.ts`), refuses a service that answers for another address or settles elsewhere, and binds sessions to the checked address. | `client-checks.test.ts`: "ships the same deployment the service reads", "accepts a service that answers for its own address…" |
| F4 | Medium | **The SDK accepted any share quote.** A service could quote more shares than the amount is worth. | The SDK reads the vault's price itself and refuses a quote above the fair number plus 0.1% (`quoteProblem`). | `client-checks.test.ts`: "refuses more shares than the amount is worth…" |
| F5 | Medium | **Paying twice was possible in edge cases:** two tabs paying the same request; the payment note removed when a report failed; a transfer landing after its quote ran out, then paid again. | One payment at a time per browser (`navigator.locks`); the note of a sent transfer is kept until the request is paid; the relayer bounds each transfer to two minutes; a late transfer is reported again with a new quote, and never paid again when the network cannot say whether it landed (`PaymentUnknown`). | `requests.test.ts`: "a transfer refused for landing late is reported again with a new quote"; `resume.test.ts`: "refuses to pay again when the RPC no longer has the time the transfer was sent" |
| F6 | Medium | **Anyone with a session could use the relayers.** A lease needed no request to pay, so one account could hold every relayer or drain their fees. | A relayer is lent only to an account with a reserved request, and signs at most 20 transfers per account in 10 minutes. | `relay.test.ts`: "lends no relayer to an account with nothing to pay", "signs a limited number of transfers per account" |
| F7 | Medium | **A non-pool transaction stopped the auditor.** Reporting any other contract call made the proof parser throw. | The auditor names the contract and function first and parses only the pool's `transact`; a payment it cannot read waits without holding back the others. | `source.test.ts`: "names any other call without reading it as a proof"; `audit.test.ts`: "a payment it cannot read now waits, and the others go on" |
| F8 | Medium | **A malformed address ended the apps server** (`GET //`). | Requests are handled inside an error boundary that answers 400. | `apps-server.test.ts`: "answers an address it cannot read with 400 and keeps running" |
| F9 | Medium | **Requests could name a member the network does not have,** which breaks the revenue split. | Publish and quote refuse an unknown member (`400 UnknownMember`). | `requests.test.ts`: "refuses a request for a member the network does not have" |
| F10 | Low | Two admissions at the same moment shared the admin's sequence number, so one failed. | Admissions run one at a time. | Hosted runs: three accounts activated in a row |
| F11 | Low | The service answered 500 to a path with bad percent-encoding. | `400 BadPath`. | `api.test.ts`: "answers an address it cannot read with 400" |
| F12 | Low | An idle database connection error ended the service process. | The pool's error event is logged. | Manual |
| F13 | Low | Used session nonces were kept forever. | Deleted after a day; a proof is valid for 5 minutes. | Manual |
| F14 | Low | A crash in the middle of a ledger's balance samples left that ledger half written. | One database transaction per ledger. | Manual |
| F15 | Low | The payout script could pay a period twice. | It refuses a period that overlaps a statement already recorded. | Manual |
| F16 | Low | The apps sent no content security policy. | Scripts only from the page's own origin; no framing; no form posts elsewhere. | `apps-server.test.ts`: "sends the isolation headers, and pages with a policy…" |

## Scans

| Scan | Tool | Before | After |
|---|---|---|---|
| Secrets in files and in history | gitleaks 8.30.1, `gitleaks dir .` and `gitleaks git .` | 0 | 0 |
| Dependencies | `npm audit` | 1 high (`follow-redirects`), 5 moderate (`semver` through `@stellar/freighter-api` and `stellar-private-payments` 0.2.1, used by the October demo; `vitest`) | 0, with and without dev dependencies |
| Static analysis | Semgrep 1.170.1, rulesets `p/typescript`, `p/nodejs`, `p/secrets`, `p/dockerfile`, `p/github-actions`, `p/sql-injection`, metrics off | 7 | 0 |
| Types | `tsc --noEmit` | 0 errors | 0 errors |
| Tests | Vitest | all passing | 247 passing, including one for each fix above that names a test |

Semgrep details:

- 5 findings: GitHub Actions referenced by a tag that can move. Fixed by
  pinning each action to a commit.
- 2 findings: `insertAdjacentHTML` in the apps' error line. False positives: the
  text goes through `html()`, which escapes it. Annotated in place.

Dependency fixes: `follow-redirects` 1.16.3, `semver` 7.8.6 and 6.3.2 through
`overrides`, `vitest` 4.1.12. CI installs with `npm ci` and passed.

## Open and accepted for testnet

These stay open on purpose. Each is bounded on testnet and listed with what
closes it before real money.

| ID | What | Bound today | Before real money |
|---|---|---|---|
| L1 | A payer can keep a request reserved by asking for new quotes, so other payers wait. | The payee can cancel and send a new request. | Cap quotes per payer and request. |
| L2 | An account can stay "admitting" if the service stops between the allowlist insert and the database update. | The account cannot be admitted twice; an operator can fix the row. | Reconcile with the allowlist at start. |
| L3 | The capabilities route tells anyone whether an account is blocked. | Testnet accounts only. | Answer "blocked" to the account's own session only. |
| L4 | The service and the auditor share one database role, so a compromised service could mark a request paid. | Testnet only; the view key stays with the auditor, so the service still cannot read a note. | Separate roles: only the auditor writes verdicts. |
| L5 | The relayer signs without simulating the transfer. | 20 transfers per account in 10 minutes, a 2 XLM fee ceiling, only `transact` on the pool with nothing in or out. | Simulate before signing. |
| L6 | The rate limiter's cleanup walks every tracked address. | The number of tracked addresses is capped. | A store with expiry. |
| L7 | The apps load fonts from Google, which sees the visitor's address. | Public test pages. | Serve the fonts from the app. |
| L8 | The recovery file holds the test wallet's seed in clear. | Test wallets only. | Encrypt it with a password, and use the member's own custody. |
| L9 | The tab lock covers one browser. Two devices restored from the same file can pay the same request at once; the auditor confirms one and the payee keeps the other transfer. | One confirmed payment per request. | One active payment per payer on the service. |
| L10 | A member app does not prove which member it is. The `member` field of an activation, a request and a payment is checked only against the list in `members.json`, so an app can name another member and take that member's part of the fees. | Test fees only; every member is listed and reviewed. | A credential for each member: the member's account signs the activation of its companies, and the service checks it against `members.json`. |
| L11 | Tags are first come, and a look-alike tag (`@n0rthwind`) can pass for another company. The payer sees the payee's name from the signed request and a new-contact mark, but the name is the one the payee's app wrote. | Test accounts only; nothing is paid without approval. | The payee's member checks the name against its own customer checks and signs it (with the credential of L10), and verified companies can reserve their names. |

Protocol and deployment limits (allowlist size, pool capacity, one view key per
pool, public entries and exits) are in the [threat model](threat-model.md).
