# The v2 foundation on Stellar Testnet

A balance that pays privately and keeps earning, built from published parts:
a DeFindex vault lends test USDC to Blend through a pinned strategy, and a
Stellar Private Payments (SPP) pool holds the vault's shares. A company keeps
shares in the pool, pays other admitted companies in shares without naming
itself, and redeems shares for USDC when it wants dollars out. Everything here
runs on Stellar Testnet with test assets; the yield is Blend's testnet rate,
not real yield. Nothing here has been audited.

This page lists what was deployed, the rules it keeps, and where each claim is
checked. To build your own copy, follow [Deploy it yourself](reproduce.md).

## What is deployed

Deployed on 17 December 2026. One test account holds each role
([`network.json`](../deployments/testnet/v2/network.json)).

| Part | Contract | Whose |
|---|---|---|
| DeFindex vault `pyUSDC`, created by the DeFindex factory, not upgradable | [`CCJYJ2W6…H47B`](https://stellar.expert/explorer/testnet/contract/CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B) | Ours |
| SPP pool holding the vault's shares | [`CDOZ5P34…SLAQ`](https://stellar.expert/explorer/testnet/contract/CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ) | Ours |
| Allowlist (ASP membership) | [`CAS7NPED…QZUZ`](https://stellar.expert/explorer/testnet/contract/CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ) | Ours |
| Blocklist (ASP non-membership) | [`CDRJJF3H…BQ7L`](https://stellar.expert/explorer/testnet/contract/CDRJJF3HI5QTMWBUANG47KH3EEHEUBAMXWXWX7WXLOJKFSJ2FJMQBQ7L) | Ours |
| Public key registry and its verifier | [`CDHGWRAW…DCVX`](https://stellar.expert/explorer/testnet/contract/CDHGWRAWOVUKMYOA3T6P4ZAHNWVIYD7F677Z4UXIHEVYHGTH7WHMDCVX), [`CAQGU2D5…X4KW`](https://stellar.expert/explorer/testnet/contract/CAQGU2D5JJWWWCVZALZ4OMQYLSALQOCXJRD5ER6HVY37AWBDTDDFX4KW) | Ours |
| Groth16 verifier of the pool's circuit | [`CBEDR3CF…GNRJ`](https://stellar.expert/explorer/testnet/contract/CBEDR3CF5YBDCCPJM77JXFZW5GFXOSXXT4QKIPCTWB7SMLTNL2ZSGNRJ) | Ours |
| DeFindex strategy "USDC Blend Strategy" | [`CALLOM5I…FSUY`](https://stellar.expert/explorer/testnet/contract/CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY) | DeFindex, shared with other vaults |
| Blend pool and its test USDC | [`CCEBVDYM…4HGF`](https://stellar.expert/explorer/testnet/contract/CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF), [`CAQCFVLO…RCJU`](https://stellar.expert/explorer/testnet/contract/CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU) | Blend |

- **Vault:** one asset, one strategy, a fee of 20% of the yield (DeFindex keeps
  20% of that fee). The first deposit left 1,000 units of shares in the vault
  for good, so its supply never returns to zero.
- **Pool:** a fee of 0.01 share per transaction, deposits from 1 share after the fee
  to 10,000 shares, allowlist and blocklist on, and a traceable view key: its holder can
  read every note, the inputs as well as the outputs.
- **Source:** the SPP contracts are compiled from the tag `cli-v0.5.0` with no
  change. [`build.json`](../deployments/testnet/v2/build.json) has the commit,
  the compiler image and each contract's hash; the same source in the same image
  gives the same bytes. DeFindex and Blend are used as they are deployed. This
  repository does not copy their code.

The configuration in [`deployments/testnet/v2/`](../deployments/testnet/v2/) is
checked on every push against a [JSON schema](../packages/sdk/schemas/deployment.schema.json)
and against itself: the pool's token is the vault, the contracts are the ones
in `build.json`, both files state the same view key, and only testnet is
allowed.

## The rules it keeps

Ten invariants, listed with their exact statements in the
[SDK](../packages/sdk/README.md#invariants). In short: every share has an
owner, the pool's shares are its notes plus its fees, the vault's funds are
what it holds less the fee it owes, a private payment moves no shares, and the
price of a share does not fall without a loss.

They are checked in three places:

| Where | What | Invariants |
|---|---|---|
| `npm run reconcile` | The live contracts, read at one ledger, through public RPC | INV-1 to INV-6 |
| `npx vitest run packages/sdk` | An accounting model with the contracts' integer rounding, after every step of 5,000 random sequences with losses and fees | INV-1 to INV-10 |
| `npm run replay` | Every recorded transaction of the full cycle, on the model | INV-1 to INV-10, and each value within one unit of the network |

## Where each part is shown

| Part | Shown by | Evidence |
|---|---|---|
| Deposit | Shares minted as `amount × supply ÷ funds`, rounded down (INV-8). Deposits of nothing, of a negative amount or worth no share are refused | [Full cycle](../evidence/full-run-6300581.md), step 1; [refusals](../evidence/failures-6300871.md) |
| Investment | The manager moves idle USDC into Blend through the strategy; anyone else is refused, and so is anyone while the strategy is paused | Full cycle, step 3; refusals |
| Share pricing | The price from the vault's funds and supply, the fee already taken. A share went from 1.0000342 to 1.000037 USDC in 10 minutes | Full cycle, step 7 |
| Private transfer | Two payments, each signed by a relayer: no company address in them, no share moved. A note spent twice, a forged proof and a payment a relayer altered are refused | Full cycle, steps 5 and 6; refusals |
| Withdrawal | Shares out of the pool, then redeemed for at least `shares × funds ÷ supply` (INV-9) | Full cycle, steps 8 and 9 |
| Full redemption | Both companies and the pool's fees leave; the pool ends at 0. The last holder's exit is simulated and pays what the model predicts | Full cycle, steps 10 to 15 |
| Rounding | Each move between the vault and the strategy costs the holders at most 8 units of 0.0000001 USDC at testnet values | [SDK](../packages/sdk/README.md#what-the-rounding-costs) |
| Reconciliation | The live invariants passed before and after the cycle and after the refusals | [6299899](../evidence/reconciliation-6299899.md), [6300768](../evidence/reconciliation-6300768.md), [6300907](../evidence/reconciliation-6300907.md) |

The full cycle compared 593 values with the network, and none differed. Its
14 transactions cost 0.2872808 XLM in network fees. While the strategy or the
pool's deposits were paused, people could still take their money out.

## What CI runs

On every push ([`ci.yml`](../.github/workflows/ci.yml)):

- **Offline:** unit tests, the model's property tests, the schema check, the
  replay of the recorded cycle and of the recorded refusals, the type check and
  the build; then a secret scan of the working tree and of every commit.
- **On testnet, with no key:** every contract of ours has more than 30 days to
  live, the reconciliation passes on the live contracts, and the refusals,
  simulated again, still come back with the expected errors. The reading is
  kept as an artifact of the run for 30 days.

## What the deployment taught

Four behaviours of the DeFindex vault, found by the model and on testnet, are
written up in the [SDK](../packages/sdk/README.md#defindex-behaviours-the-model-keeps).
Two of them matter to whoever runs a vault:

- The vault can stop serving reads, deposits and withdrawals when the fee it
  owes exceeds what the strategy holds for it. The manager can end it with
  `release_fees` and `lock_fees`.
- On testnet, DeFindex's fee receiver has no trustline to this USDC, so the
  vault cannot pay its fee out, and an investment by the manager fails while a
  fee is locked. The manager gives the fee back to the holders first. Deposits,
  payments and redemptions do not depend on it.

## Limits

- Testnet only, with test assets. No mainnet configuration exists here.
- Not audited: not the SPP contracts, which upstream calls a proof of concept,
  and not this composition.
- The yield is Blend's testnet rate on test assets.
- The view key's holder sees every note of the pool. The public ledger shows
  who puts shares into the pool and who takes them out, but not who paid whom
  inside it. This is not anonymity from the operator.
- Stellar RPC keeps 7 days of events. A wallet opened later reads the pool from
  an event archive (the SPP bootnode), which today runs on one machine.
