# Audit scope

What an external audit of the PrivatePay network should cover before real
money, in priority order, pinned to commits. No external audit has been done
yet. The sprint's own review is in [review-and-scans.md](review-and-scans.md);
the threats are in [threat-model.md](threat-model.md).

## Pinned versions

| Component | Source | Pin |
|---|---|---|
| PrivatePay network (this repository) | `troqpay/private-yield` | commit `4733d79` (code reviewed and fixed in the sprint) |
| Stellar Private Payments contracts and circuits | `NethermindEth/stellar-private-payments` | tag `cli-v0.5.0`, commit `95f1e4590b3ef0bec5d836d2f51d2b47b42e290e` |
| SPP browser SDK | npm `stellar-private-payments` | `0.5.0`, served untouched under `/spp/` |
| Contract build | [`build.json`](../../deployments/testnet/v2/build.json) | Compiler image and each contract's hash; the build reproduces byte for byte |
| DeFindex vault and Blend strategy | Deployed contracts | Used as deployed; listed in [foundation.md](../foundation.md) |

Line counts below are non-blank lines of TypeScript and SQL at `4733d79`.

## Priority 1: where money moves or a payment is confirmed

| Area | Paths | Lines |
|---|---|---|
| Requests, reservation, quote, payment report; relayer; activation and allowlist inserts; sessions, idempotency, HTTP; migrations | `services/network/src/{requests,relay,accounts,chain,app,http,db}.ts`, `services/network/migrations/` | 916 |
| Auditor: reading transfers with the view key, verdicts, usage events, balance samples | `services/auditor/src/` | 332 |
| Browser client: funding, activation, paying, top-up, journal and resume, deployment and quote checks | `packages/sdk/src/client/` | 706 |
| Signed requests, canonical JSON, sessions, SEP-53 signing, network and selective receipts | `packages/sdk/src/{requests,receipts}/`, `packages/sdk/src/{session,signing}.ts` | 510 |

Questions for the auditor:

1. Can a request be marked paid without the payee receiving at least the quoted
   shares in a note it can spend?
2. Can one transfer settle two requests, or one request be paid twice by the
   SDK's own retries?
3. Can a payer report a transfer it did not send, or the service accept one the
   relayer did not sign for that payer?
4. Can the relayer be made to sign anything other than a private transfer on
   the network's pool, or to pay more than the fee ceiling?
5. Can the SDK be led to sign the text that derives the privacy keys, to settle
   in another pool, or to accept a quote above the amount's worth?
6. Can a network receipt or a selective receipt be forged, or moved to another
   request?
7. Can the view key leave the auditor through logs, errors or the database?

## Priority 2: what members rely on for money they are owed

| Area | Paths | Lines |
|---|---|---|
| Revenue split, usage statements, network receipt route, limits, configuration, payout script | `packages/sdk/src/revenue/`, `services/network/src/{usage,receipts,limits,public,config,main}.ts`, `scripts/testnet/payout.ts` | 667 |
| Apps server: isolation headers, content policy, SPP SDK serving | `apps/shared/serve.ts` | 69 |

Questions: does every split add up to the fee it splits; can a member read
another member's statement; can a period be paid twice.

## Priority 3: models and screens

| Area | Paths | Lines |
|---|---|---|
| Accounting model and invariants, network reads | `packages/sdk/src/{accounting,network}/` | 1,081 |
| Member apps | `apps/troqpay/src/`, `apps/reference-client/src/` | 586 |

## SPP, if still unaudited upstream

The network composes SPP and does not change it. If the version in use has no
public audit when the network moves to mainnet, the audit request includes:

- the pool contract with the traceable view key (`pool_gvk`);
- the allowlist and blocklist contracts and the public key registry;
- the circuits `AB_gvk_T` and `keyOwnership`, and their verifiers;
- the parts of the SPP SDK that build proofs, encrypt notes and derive keys.

The auditor sizes these from the tag. A trusted-setup ceremony for mainnet is
a separate step in the [mainnet plan](mainnet-plan.md).

## Out of scope

- DeFindex and Blend contracts: used as deployed; their audit status is checked
  before mainnet, not audited here.
- Test scripts, evidence files and the October demo (`src/`, `server/`).
- Hosting and custody infrastructure, which does not exist yet for mainnet.
