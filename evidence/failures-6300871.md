# Refused transactions on Stellar Testnet, ledgers 6300871 to 6300905

Run on 2026-12-17, 17:20 to 17:23 UTC, with test assets: things the vault, the pool and the
wallet must not allow, tried on the real contracts.

All 22 were refused with the expected error, and no balance moved. The accounting model covers 14 of them and refuses each with the same error. 2 were sent to the network, which recorded them as failed.

## With everything open

| Tried | Refused by | Error | How |
|---|---|---|---|
| Deposit nothing into the vault | vault | `InsufficientAmount` (117) | simulated on the contract |
| Deposit a negative amount | vault | `AmountNotAllowed` (110) | simulated on the contract |
| Deposit so little that it is worth no share | vault | `InsufficientAmount` (117) | simulated on the contract |
| Deposit more USDC than the wallet holds | token | `BalanceError` (10) | simulated on the contract |
| Invest the vault's funds without being its manager | vault | `Unauthorized` (130) | simulated on the contract |
| Redeem nothing | vault | `AmountNotAllowed` (110) | simulated on the contract |
| Redeem one unit more than the wallet holds | vault | `InsufficientBalance` (111) | simulated on the contract |
| Redeem more shares than exist | vault | `AmountOverTotalSupply` (124) | simulated on the contract |
| Redeem a share for no less than 2 USDC, when it is worth about 1 | vault | `InsufficientOutputAmount` (160) | simulated on the contract |
| Pay out the vault's fee, which DeFindex's account cannot receive on testnet | token | `TrustlineMissing` (13) | simulated on the contract |
| Put more into the pool than one deposit may carry (10,000 shares) | pool | `WrongExtAmount` (6) | simulated on the contract |
| Put less into the pool than the smallest deposit (1 share after the fee) | pool | `WrongExtAmount` (6) | simulated on the contract |
| Spend again the notes of a past private payment | pool | `AlreadySpentNullifier` (9) | simulated on the contract |
| Pay with notes that do not exist | verifier | `InvalidProof` (0) | simulated on the contract |
| Pay with a proof made for an allowlist other than the pool's | pool | `InvalidProof` (7) | simulated on the contract |
| As the relayer, turn a payment it carries into a withdrawal to itself | pool | `WrongExtHash` (10) | simulated on the contract |
| Put shares into the pool from an account that was not admitted | wallet | `NotAdmitted` | the wallet, before any transaction |
| Pay privately with no notes | wallet | `InsufficientNotes` | the wallet, before any transaction |

Every balance is the same at ledgers 6300871 and 6300879, before and after these attempts: 100 vault shares in all, 0 of them in the pool.

## With the strategy paused

Set up first:

- Company A deposits 5 USDC into the vault, not invested yet ([`e8c3de47…`](https://stellar.expert/explorer/testnet/tx/e8c3de47322f5eff9e1159fc52a8c8bab7429e85e2ac0aa622fd442b4e8033b2))
- The manager gives the holders back the fee locked so far, which testnet cannot pay out ([`18ba216c…`](https://stellar.expert/explorer/testnet/tx/18ba216cfa11b85822666d05a2fc9d5cf567e754a68179ec64c4ed203c91277f))
- The manager pauses the Blend strategy ([`9c5b8fd7…`](https://stellar.expert/explorer/testnet/tx/9c5b8fd7e0546a8335cbc2f313041724c3f78f960270afe857db1bb40735da80))

| Tried | Refused by | Error | How |
|---|---|---|---|
| Invest the idle USDC, signed before the pause | vault | `StrategyPaused` (144) | sent and failed: [`91eb535d…`](https://stellar.expert/explorer/testnet/tx/91eb535d51736a00581b7d1461db12869285c927bbd3c469d1028909425e5761) |

Still works meanwhile:

- Company A can redeem all its shares
- The vault's first depositor can redeem all its shares, invested in the strategy
- Company A can deposit, and its USDC waits in the vault

Every balance is the same at ledgers 6300884 and 6300885, before and after these attempts: 104.9997984 vault shares in all, 0 of them in the pool.

Afterwards:

- The manager resumes the strategy ([`de1ce84e…`](https://stellar.expert/explorer/testnet/tx/de1ce84eba595c1d6ad7af55a62ea1792ccb294712ad142a9e1458ac3d874fd7))

## With the pool's deposits paused

Set up first:

- Company A puts 2 shares into the private pool ([`ceabb691…`](https://stellar.expert/explorer/testnet/tx/ceabb691d7aed4c97891552b72f4dd3aea6a1640e149d9857c652b539a19df84))
- The operator pauses the pool's deposits ([`41677fa4…`](https://stellar.expert/explorer/testnet/tx/41677fa4dbfc5074d44077892804863d701e23e4d797d846d594995bff3e2559))

| Tried | Refused by | Error | How |
|---|---|---|---|
| Put 2 more shares into the pool | pool | `DepositsPaused` (18) | simulated on the contract |
| The same, from company A's wallet | wallet | `DepositsPaused` | the wallet, before any transaction |

Every balance is the same at ledgers 6300892 and 6300896, before and after these attempts: 104.9997984 vault shares in all, 2.01 of them in the pool.

Afterwards:

- Still paused, company A takes all its shares out of the pool ([`1e7168f5…`](https://stellar.expert/explorer/testnet/tx/1e7168f58f582f8b8feaf97cbf8c72cbc578439cb6183b0d2dc18f3156bb3049))
- The operator resumes the pool's deposits ([`68223185…`](https://stellar.expert/explorer/testnet/tx/68223185d62c726569e95dd9c7eb51a0c7ddfc77f3ba0911cbb758fe66b69877))

## With the shares already redeemed

Set up first:

- Company A redeems all its shares ([`3359a698…`](https://stellar.expert/explorer/testnet/tx/3359a698aeaee3b40c9885be07b4da6b2860973467cb998358aea02a0023615b))

| Tried | Refused by | Error | How |
|---|---|---|---|
| Redeem the same shares again, signed before the first redemption | vault | `InsufficientBalance` (111) | sent and failed: [`ff0e9034…`](https://stellar.expert/explorer/testnet/tx/ff0e90346b3e69cbc3acd1598c2a97d4cddcf8ac56623fab7c42fc552b2e759a) |

Every balance is the same at ledgers 6300904 and 6300905, before and after these attempts: 100.02 vault shares in all, 0.02 of them in the pool.

## Check it again

Against the live contracts, with no key: the first table, simulated again.

```bash
npm run failures
```

The JSON file next to this page holds the readings and the answers. The tests
check it against the accounting model, offline (`npx vitest run tests/failures.test.ts`).
