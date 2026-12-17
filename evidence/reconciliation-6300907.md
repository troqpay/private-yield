# Reconciliation at ledger 6300907

Read on 2026-12-17T17:23:11Z from Stellar testnet. Every invariant holds.

| Check | Result | Detail |
|---|---|---|
| INV-1 | ok | the pool holds 0.02 shares: 0 in notes and 0.02 in fees |
| INV-2 | ok | 100.02 shares issued = 99.9999 in known wallets + 0.02 in the pool + 0.0001 locked |
| INV-3 | ok | the vault manages 100.0243968 USDC: 0.0199832 idle + 100.0044136 invested; the strategy holds 100.0045068 USDC for it, of which 0.0000932 is the fee already separated |
| INV-4 | ok | the vault has 0.1211% of the strategy: 92.6332089 of its 76458.5038441 bTokens in Blend, worth 100.0045068 USDC |
| INV-5 | ok | the notes are worth 0 USDC of the vault's 100.0243951 USDC |
| INV-6 | ok | a share redeemed for 1.0000376 at ledger 6300768 and for 1.0000439 now |

## Position

- Vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B`: 100.02 shares, redeemable for 100.0243951 USDC after fees.
- 100.0044136 USDC invested through the Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY`, 0.0199832 idle.
- Pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ`: 0.02 shares; its tree has used 22 of 1,048,576 leaves.
- Allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ`: 2 of 1,024 leaves used.

## Lifetimes

| Contract | Whose | Instance (days) | Code (days) |
|---|---|---|---|
| pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ` | ours | 179.9 | 179.9 |
| allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ` | ours | 179.9 | 179.9 |
| blocklist `CDRJJF3HI5QTMWBUANG47KH3EEHEUBAMXWXWX7WXLOJKFSJ2FJMQBQ7L` | ours | 179.9 | 179.9 |
| key registry `CDHGWRAWOVUKMYOA3T6P4ZAHNWVIYD7F677Z4UXIHEVYHGTH7WHMDCVX` | ours | 179.9 | 179.9 |
| registry verifier `CAQGU2D5JJWWWCVZALZ4OMQYLSALQOCXJRD5ER6HVY37AWBDTDDFX4KW` | ours | 179.9 | 179.9 |
| pool verifier AB_gvk_T `CBEDR3CF5YBDCCPJM77JXFZW5GFXOSXXT4QKIPCTWB7SMLTNL2ZSGNRJ` | ours | 179.9 | 179.9 |
| vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B` | ours | 179.9 | 179.9 |
| Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY` | third party | 179.9 | 179.9 |
| DeFindex factory `CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32` | third party | 29.7 | 29.7 |
| Blend pool `CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF` | third party | 108.7 | 172.2 |
| USDC `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` | third party | 108.7 | built in |

| Entry | Days |
|---|---|
| pool tree (State) | 179.9 |
| pool admin | 179.9 |
| allowlist tree (State) | 179.9 |
| allowlist next index | 179.9 |
| vault position in the strategy (VaultPos) | 119.9 |
| key registration of pp-test-a | 7.9 |
| key registration of pp-test-b | 7.9 |

## Warnings

- DeFindex factory (third party) expires in 29.7 days
- key registration of pp-test-a expires in 7.9 days
- key registration of pp-test-b expires in 7.9 days
