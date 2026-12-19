# Mainnet plan

The order in which the Umbu network moves from Stellar Testnet to real
money, what each stage costs and what has to be true before the next one
starts. This is the plan for the next SCF Build request. Nothing here is on
mainnet, and nothing here has been audited.

## Where it stands

On testnet today: a DeFindex vault over Blend, an SPP pool that holds the
vault's shares, the network service, the auditor, a bootnode, the SDK alpha,
two member apps (TroqPay and a neutral reference client), the
[Integration Profile](../integration-profile.md), usage metering and the
revenue split, and the security package in this folder. Company A paid
Supplier B, and Supplier B paid Supplier C from the protected balance, on the
hosted network.

## Stages

Each stage starts only when the one before it has met its exit condition.
Durations are our estimates.

| # | Stage | What gets built or done | Exit condition | Estimate |
|---|---|---|---|---|
| 1 | Close the testnet limits | The open items L1 to L11 in [review-and-scans.md](review-and-scans.md): quote caps, allowlist reconciliation, private blocked status, separate database roles for the service and the auditor, relayer simulation, self-hosted fonts, an encrypted recovery file, one active payment per payer, a credential for each member, names checked by the payee's member | Each item has a test; the A→B→C run passes again | 3 weeks |
| 2 | Production architecture | A service for many members; corporate recovery and several users per company with approval rules; the view key, allowlist admin, relayer and receipt keys in managed custody with every use logged; multisig on the pool admin and vault manager; two RPC providers and a second bootnode | A restore drill from backups; a key-use log that shows every signature | 6 weeks |
| 3 | External audit | Through the SCF Audit Bank: this repository at a pinned commit, by the priorities in [audit-scope.md](audit-scope.md), plus the SPP version in use if it is still unaudited | Every critical, high and medium finding fixed and re-checked; the report published | 4 to 8 weeks, set by the auditor |
| 4 | Trusted setup | A mainnet ceremony for the SPP circuits in use. If upstream has one, use it; if not, run an open one that members and the Stellar community can join, so that one honest participant is enough | The ceremony transcript and the resulting keys published and verified | 2 weeks |
| 5 | Mainnet deployment | The vault on Circle USDC with the Blend strategy, the pool, allowlist, blocklist and registry from the same reproducible build; per-company and total caps; the reconciliation running against mainnet | The build hashes match the audited commit; the reconciliation passes on mainnet | 1 week |
| 6 | First pilot | TroqPay as the first member with a small group of its business customers, then one more member; low caps that grow with time and volume | 30 days without an unexplained reconciliation difference; every payment confirmed and every receipt checkable | 6 weeks |
| 7 | Open to members | Members join through the Integration Profile and the published SDK; the revenue split pays out on a schedule | A member integrates from the documents alone | Ongoing |

Stages 1 and 2 can overlap with the audit request, which takes time to
schedule. Stage 3 starts on the code from stages 1 and 2, not before.

## Cost

| Item | How it is paid | What we know |
|---|---|---|
| External audit | SCF Audit Bank | The auditor quotes after scoping. The project pays a 5% co-payment, returned when the critical, high and medium findings are fixed within 20 business days ([Audit Bank FAQ](https://stellar.gitbook.io/scf-handbook/supporting-programs/audit-bank/faq)) |
| Engineering, stages 1, 2, 5 and 6 | SCF Build request | About 16 weeks of the estimates above |
| Ceremony | SCF Build request | Coordination and hosting; no fee if upstream runs it |
| Key custody | SCF Build request, then operating cost | Priced in stage 2 against the providers available to the team |
| Hosting | Operating cost | Today one host runs the service, the auditor, the apps, the bootnode and the database for testnet; its first month is being measured |
| Network fees | Relayers and payers, in XLM | About 0.02 XLM per private transfer, measured on testnet |
| Pilot caps | Customers' own funds | Set per company; the network holds no funds of its own |

Pool fees and the vault fee pay members and the network; their final levels
are a commercial decision for the pilot, not part of this plan.

## What stays the same

- Stellar Private Payments is composed as published, not forked. A circuit
  change, such as one view key per member, would need its own ceremony and
  audit, and is only taken on if members need it.
- Customers never handle chain details: the member's app shows amounts in
  USDC, who is paid and when.
- Each member keeps its customers, its brand and its pricing.
