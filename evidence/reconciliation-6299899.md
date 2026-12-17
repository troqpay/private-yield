# Reconciliation at ledger 6299899

Read on 2026-12-17T15:59:13Z from Stellar testnet. Every invariant holds.

| Check | Result | Detail |
|---|---|---|
| INV-1 | ok | the pool holds 40.01 shares: 39.98 in notes and 0.03 in fees |
| INV-2 | ok | 189.9997758 shares issued = 149.9896758 in known wallets + 40.01 in the pool + 0.0001 locked |
| INV-3 | ok | the vault manages 190.0025294 USDC: 0 idle + 190.0025294 invested; the strategy holds 190.0026266 USDC for it, of which 0.0000972 is the fee already separated |
| INV-4 | ok | the vault has 0.2299% of the strategy: 176.0028232 of its 76541.8734584 bTokens in Blend, worth 190.0026266 USDC |
| INV-5 | ok | the notes are worth 39.980488 USDC of the vault's 190.0020952 USDC |
| INV-6 | ok | first reading of this vault: nothing to compare yet |

## Position

- Vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B`: 189.9997758 shares, redeemable for 190.0020952 USDC after fees.
- 190.0025294 USDC invested through the Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY`, 0 idle.
- Pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ`: 40.01 shares; its tree has used 6 of 1,048,576 leaves.
- Allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ`: 2 of 1,024 leaves used.

## Lifetimes

| Contract | Whose | Instance (days) | Code (days) |
|---|---|---|---|
| pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ` | ours | 180.0 | 180.0 |
| allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ` | ours | 180.0 | 180.0 |
| blocklist `CDRJJF3HI5QTMWBUANG47KH3EEHEUBAMXWXWX7WXLOJKFSJ2FJMQBQ7L` | ours | 180.0 | 180.0 |
| key registry `CDHGWRAWOVUKMYOA3T6P4ZAHNWVIYD7F677Z4UXIHEVYHGTH7WHMDCVX` | ours | 180.0 | 180.0 |
| registry verifier `CAQGU2D5JJWWWCVZALZ4OMQYLSALQOCXJRD5ER6HVY37AWBDTDDFX4KW` | ours | 180.0 | 180.0 |
| pool verifier AB_gvk_T `CBEDR3CF5YBDCCPJM77JXFZW5GFXOSXXT4QKIPCTWB7SMLTNL2ZSGNRJ` | ours | 180.0 | 180.0 |
| vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B` | ours | 180.0 | 180.0 |
| Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY` | third party | 180.0 | 180.0 |
| DeFindex factory `CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32` | third party | 29.7 | 29.7 |
| Blend pool `CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF` | third party | 108.8 | 172.2 |
| USDC `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` | third party | 108.8 | built in |

| Entry | Days |
|---|---|
| pool tree (State) | 180.0 |
| pool admin | 180.0 |
| allowlist tree (State) | 180.0 |
| allowlist next index | 180.0 |
| vault position in the strategy (VaultPos) | 120.0 |
| key registration of pp-test-a | 8.0 |
| key registration of pp-test-b | 8.0 |

## Warnings

- DeFindex factory (third party) expires in 29.7 days
- key registration of pp-test-a expires in 8.0 days
- key registration of pp-test-b expires in 8.0 days
