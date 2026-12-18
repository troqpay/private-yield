# Reconciliation at ledger 6321339

Read on 2026-12-18T21:45:54Z from Stellar testnet. Every invariant holds.

| Check | Result | Detail |
|---|---|---|
| INV-1 | ok | the pool holds 5598.6507036 shares: 5598.3407036 in notes and 0.31 in fees |
| INV-2 | ok | 5998.8823271 shares issued = 400.2315235 in known wallets + 5598.6507036 in the pool + 0.0001 locked |
| INV-3 | ok | the vault manages 6001.8664423 USDC: 0.0199833 idle + 6001.846459 invested; the strategy holds 6002.3045136 USDC for it, of which 0.4580546 is the fee already separated |
| INV-4 | ok | the vault has 6.7739% of the strategy: 5556.7290776 of its 82031.4420834 bTokens in Blend, worth 6002.3045136 USDC |
| INV-5 | ok | the notes are worth 5601.1236669 USDC of the vault's 6001.8644017 USDC |
| INV-6 | ok | a share redeemed for 1.0000968 at ledger 6303149 and for 1.0004971 now |

## Position

- Vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B`: 5998.8823271 shares, redeemable for 6001.8644017 USDC after fees.
- 6001.846459 USDC invested through the Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY`, 0.0199833 idle.
- Pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ`: 5598.6507036 shares; its tree has used 132 of 1,048,576 leaves.
- Allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ`: 57 of 1,024 leaves used.

## Lifetimes

| Contract | Whose | Instance (days) | Code (days) |
|---|---|---|---|
| pool `CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ` | ours | 178.7 | 178.8 |
| allowlist `CAS7NPED43VOIA6PETPOISDHN2K4RHEZHQPYJ7IH3W6YGBCB6ITTQZUZ` | ours | 178.7 | 178.8 |
| blocklist `CDRJJF3HI5QTMWBUANG47KH3EEHEUBAMXWXWX7WXLOJKFSJ2FJMQBQ7L` | ours | 178.7 | 178.8 |
| key registry `CDHGWRAWOVUKMYOA3T6P4ZAHNWVIYD7F677Z4UXIHEVYHGTH7WHMDCVX` | ours | 178.7 | 178.8 |
| registry verifier `CAQGU2D5JJWWWCVZALZ4OMQYLSALQOCXJRD5ER6HVY37AWBDTDDFX4KW` | ours | 178.7 | 178.8 |
| pool verifier AB_gvk_T `CBEDR3CF5YBDCCPJM77JXFZW5GFXOSXXT4QKIPCTWB7SMLTNL2ZSGNRJ` | ours | 178.7 | 178.8 |
| vault `CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B` | ours | 178.7 | 178.8 |
| Blend strategy `CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY` | third party | 178.8 | 178.8 |
| DeFindex factory `CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32` | third party | 29.6 | 29.6 |
| Blend pool `CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF` | third party | 107.5 | 171.0 |
| USDC `CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU` | third party | 107.5 | built in |

| Entry | Days |
|---|---|
| pool tree (State) | 178.7 |
| pool admin | 178.7 |
| allowlist tree (State) | 178.7 |
| allowlist next index | 178.7 |
| vault position in the strategy (VaultPos) | 118.7 |
| key registration of pp-test-a | 6.7 |
| key registration of pp-test-b | 6.7 |

## Warnings

- DeFindex factory (third party) expires in 29.6 days
- key registration of pp-test-a expires in 6.7 days
- key registration of pp-test-b expires in 6.7 days
