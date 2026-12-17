# Reconciliation at ledger 6303149

Read on 2026-12-17T20:30:05Z from Stellar testnet. Every invariant holds.

| Check | Result | Detail |
|---|---|---|
| INV-1 | ok | the pool holds 599.9628957 shares: 599.9028957 in notes and 0.06 in fees |
| INV-2 | ok | 999.9345192 shares issued = 399.9715235 in known wallets + 599.9628957 in the pool + 0.0001 locked |
| INV-3 | ok | the vault manages 1000.0317027 USDC: 0.0199832 idle + 1000.0117195 invested; the strategy holds 1000.0131862 USDC for it, of which 0.0014667 is the fee already separated |
| INV-4 | ok | the vault has 1.1969% of the strategy: 926.2413185 of its 77384.7406625 bTokens in Blend, worth 1000.0131862 USDC |
| INV-5 | ok | the notes are worth 599.9609817 USDC of the vault's 1000.0313386 USDC |
| INV-6 | ok | a share redeemed for 1.0000439 at ledger 6300907 and for 1.0000968 now |

## Position

- Vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B`: 999.9345192 shares, redeemable for 1000.0313386 USDC after fees.
- 1000.0117195 USDC invested through the Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY`, 0.0199832 idle.
- Pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ`: 599.9628957 shares; its tree has used 30 of 1,048,576 leaves.
- Allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ`: 12 of 1,024 leaves used.

## Lifetimes

| Contract | Whose | Instance (days) | Code (days) |
|---|---|---|---|
| pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ` | ours | 179.8 | 179.9 |
| allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ` | ours | 179.8 | 179.9 |
| blocklist `CDRJJF3HI5QTMWBUANG47KH3EEHEUBAMXWXWX7WXLOJKFSJ2FJMQBQ7L` | ours | 179.8 | 179.9 |
| key registry `CDHGWRAWOVUKMYOA3T6P4ZAHNWVIYD7F677Z4UXIHEVYHGTH7WHMDCVX` | ours | 179.8 | 179.9 |
| registry verifier `CAQGU2D5JJWWWCVZALZ4OMQYLSALQOCXJRD5ER6HVY37AWBDTDDFX4KW` | ours | 179.8 | 179.9 |
| pool verifier AB_gvk_T `CBEDR3CF5YBDCCPJM77JXFZW5GFXOSXXT4QKIPCTWB7SMLTNL2ZSGNRJ` | ours | 179.8 | 179.9 |
| vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B` | ours | 179.8 | 179.9 |
| Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY` | third party | 179.9 | 179.9 |
| DeFindex factory `CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32` | third party | 29.6 | 29.6 |
| Blend pool `CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF` | third party | 108.6 | 172.0 |
| USDC `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` | third party | 108.6 | built in |

| Entry | Days |
|---|---|
| pool tree (State) | 179.8 |
| pool admin | 179.8 |
| allowlist tree (State) | 179.8 |
| allowlist next index | 179.8 |
| vault position in the strategy (VaultPos) | 119.8 |
| key registration of pp-test-a | 7.8 |
| key registration of pp-test-b | 7.8 |

## Warnings

- DeFindex factory (third party) expires in 29.6 days
- key registration of pp-test-a expires in 7.8 days
- key registration of pp-test-b expires in 7.8 days
