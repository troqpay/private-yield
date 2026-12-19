# @umbufi/sdk

The TypeScript SDK of [Umbu](https://github.com/umbufi/umbu): private payments
on Stellar between the customers of any member app, people or companies, from a
balance that keeps earning. It is the
client side of the [Integration Profile](https://github.com/umbufi/umbu/blob/main/docs/integration-profile.md)
`umbu/1`.

**Alpha, Stellar Testnet only, with test assets. Nothing here has been
audited.** The API can change before 1.0.

```bash
npm install @umbufi/sdk
npm install stellar-private-payments@0.5.0   # only for the browser client
```

The browser client takes the SPP SDK 0.5.0 module from the app (`spp` below)
and never imports it itself, so the package does not depend on it.

| Part | What it does |
|---|---|
| Browser client (`Umbu`) | Signs in to a network service, opens an account, activates private receiving, creates, opens and pays payment requests, sends them to an Umbu tag, and shares and checks receipts |
| Payment requests | Build, sign, encode and verify signed requests |
| Receipts | Check a network receipt and the payee's disclosure of one payment |
| Accounting model | The vault, strategy and pool with their contracts' integer rounding |
| Revenue | Split fees between the network and its members |

It ships the testnet deployment it settles in and never takes contracts from
the service.

## The browser client

```ts
import { keypairWallet, Umbu } from "@umbufi/sdk";

// The SPP SDK 0.5.0 finds its workers, Wasm and circuits next to its own
// files: serve node_modules/stellar-private-payments/{js,dist} as they are,
// with Cross-Origin-Opener-Policy: same-origin and
// Cross-Origin-Embedder-Policy: require-corp, and load it at run time.
const spp = await import("/spp/js/index.js");

const pay = await Umbu.connect({
  service: "https://network-testnet.up.railway.app",
  member: "reference-client", // a member listed in deployments/testnet/v2/members.json
  wallet: keypairWallet(keypair), // or your own wallet
  spp,
  circuitsBaseUrl: "/spp/dist/circuits/",
  databaseKey, // 32 random bytes kept with the wallet
});
await pay.activate();

const { id, link } = await pay.requests.create({
  amount: "250",
  reference: "INV-2031",
  expiresIn: 7 * 86_400,
  payee: { name: "Northwind Supply Ltd", country: "DE" },
});
// The payer, in another app on the same network:
// await pay.requests.open(id); await pay.pay(id);
```

A payer with an Umbu tag gets the request in its own app, with no link. A tag
is the name an account picks (`@atlas`): 3 to 20 lowercase letters, digits or
`_`, never a document number, a phone or an e-mail address.

```ts
await pay.tag.set("northwind"); // this account's tag, once
await pay.requests.send(id, "@atlas"); // shows in the list of whoever holds @atlas

// The payer, in its own app:
const waiting = await pay.requests.inbox(); // each one checked against its payee's signature
// waiting[0].newContact: this account never paid that payee before; show it as such.
// await pay.pay(waiting[0].id) only when the payer approves, or:
// await pay.requests.decline(waiting[0].id, { block: true });
```

Payments come from the private balance. Money the account holds outside it
(test USDC, or vault shares left by a move that stopped halfway) goes in with
`add`, ideally well before paying: an amount that enters and leaves at once is
easier to link than one that waited in the pool. `pay` still moves in what a
payment is short of, so `add` is a choice, never a step a payment needs.

```ts
const { usdc, cash } = await pay.balance(); // private, and outside it, in USDC units
await pay.add(); // all of `cash`; pay.add(500_000_000n) adds 50 USDC
const { fee, topUp } = await pay.estimate(id); // before paying: the pool fee, and what pay(id) adds first
```

`Umbu.verifyReceipt` checks a shared receipt with no account. The
[SDK guide](https://github.com/umbufi/umbu/blob/main/docs/sdk-guide.md) builds a
whole page from an empty folder, step by step. The
[reference client](https://github.com/umbufi/umbu/tree/main/apps/reference-client)
is a whole app built on this package and nothing else.

## Accounting model

The accounting model of the
testnet deployment: the DeFindex vault, its Blend strategy and the share pool
of Stellar Private Payments, with the integer rounding of their contracts.
Pure functions over plain data, no network and no keys.

```ts
import { apply, attempt, newWorld } from "@umbufi/sdk";

let world = newWorld(1_079_543_061_833n, { business: 1_000_000_000n });
world = apply(world, { kind: "deposit", from: "business", amount: 1_000_000_000n, invest: true });
const { refusal } = attempt(world, { kind: "redeem", from: "business", shares: 2_000_000_000n });
// refusal.code === "AmountOverTotalSupply": the network would revert, and `world` is unchanged.
```

`apply` runs one transaction and returns the next state, or throws a `Refusal`
with the contract's error name. Amounts are in units of 10⁻⁷ USDC or share.

## Invariants

| # | Rule | Checked |
|---|---|---|
| INV-1 | The pool's shares are its notes plus the fees it has not paid out | every state |
| INV-2 | Every share is held by someone; the vault keeps 1,000 units of the first deposit | every state |
| INV-3 | The vault's funds are its idle USDC plus the strategy balance, less the fee due | every state |
| INV-4 | The strategy's shares all have owners; Blend credits it at least the bTokens it counts | every state |
| INV-5 | The notes are worth no more than the vault's funds | every state |
| INV-6 | The shares that stay do not lose value, beyond rounding, without a loss | every step |
| INV-7 | A private payment moves no shares and lowers the notes only by the fee | every payment |
| INV-8 | A deposit mints `amount × supply ÷ funds` shares, rounded down | every deposit |
| INV-9 | A redemption pays `shares × funds ÷ supply`, rounded down, or a few units more | every redemption |
| INV-10 | What the vault holds is what came in, plus what the strategy earned, less what went out | every step and the exit |

In the repository, `npm run reconcile` checks INV-1 to INV-6 on the network. The tests run them after
every step of random sequences of deposits, investments, private payments,
yield, losses, fees and redemptions, with other vaults using the same strategy,
and at the end everyone leaves:

```bash
npx vitest run packages/sdk                                   # 5,000 sequences, a few seconds
ACCOUNTING_RUNS=30000 ACCOUNTING_SEED=7 npx vitest run packages/sdk   # a longer search
```

A failure prints its seed and steps, and `ACCOUNTING_SEED=<seed> ACCOUNTING_RUNS=1`
replays it.

## What the rounding costs

The strategy rounds its shares and bTokens down when it credits and up when it
debits. Each move of USDC between the vault and the strategy can cost the
vault's holders up to `2 × ⌈(1 + bTokens per share) × rate⌉ + 2` units: 8 units
at the testnet's values on 17 December 2026. A withdrawal from the strategy
pays what it asked or up to that much more. The first deposit into an empty
strategy leaves 1,000 strategy shares there for good.

## DeFindex behaviours the model keeps

The first three were found by the random sequences and the fourth on testnet.
The model keeps them because the contracts do the same:

1. **An investment forgets a booked loss.** `rebalance` with `Invest`
   overwrites the vault's booked result, so gains that only recover an earlier
   loss pay the 20% fee, at once if they already happened.
2. **`lock_fees` and `distribute_fees` do not report first.** A loss since the
   last report does not offset the gains already booked, which pay the fee.
3. **The vault can stop.** When the fee due exceeds what the strategy holds
   for the vault, after a loss or when the strategy is nearly emptied, the
   vault refuses reads, deposits and withdrawals (`WrongLockedFees`). Interest
   ends it if the gap is small; otherwise the manager gives the fee back with
   `release_fees` and sets the rate to 0 and back with `lock_fees`.

4. **The fee needs a receiver that can hold the asset.** Every payout sends
   DeFindex its part, so while its receiving account has no trustline to the
   asset, `distribute_fees` fails, and so does any `rebalance` with a fee
   locked. Testnet is in this state: the manager gives the fee back with
   `release_fees` before investing. Deposits, also those that invest, and
   redemptions pay no fee out and go on as usual.

On testnet, where Blend's rate has only risen, the losses the vault books are
the strategy's rounding, a few units, so the first two cost holders at most a
unit.

## Payment requests

A payee asks to be paid with a signed request (`src/requests/`). The payee's
Stellar account signs it as a SEP-53 message; the signed text is a fixed
prefix and the request in RFC 8785 canonical JSON, and the request's number is
the SHA-256 of that text. Every value is text.

```ts
import { encodeSignedRequest, keypairSigner, newRequest, signRequest, verifyRequest } from "@umbufi/sdk";

const request = newRequest({
  member: "reference-client",
  payee: { account: payee.publicKey(), name: "Northwind Supply Ltd", country: "DE" },
  amount: "250",
  reference: "INV-2031",
  settlement, // network, currency, pool and share asset of the deployment
  expiresIn: 7 * 24 * 60 * 60,
});
const signed = await signRequest(request, keypairSigner(payee)); // or the wallet's SEP-53 signMessage
const link = encodeSignedRequest(signed);

const { id } = verifyRequest(signed, settlement); // throws RequestError with a code
```

A payer refuses a request whose signature does not match, that settles on
another network, currency, pool or share, that is open for more than 30 days,
that is dated in the future or that has expired. `schemas/payment-request.schema.json`
(shipped in the package as `@umbufi/sdk/schemas/payment-request.schema.json`)
describes the shape, and
[`test/vectors/payment-requests.json`](https://github.com/umbufi/umbu/blob/main/packages/sdk/test/vectors/payment-requests.json)
holds 12 cases with the answer each one must get.
[`scripts/check-request-vectors.mjs`](https://github.com/umbufi/umbu/blob/main/scripts/check-request-vectors.mjs)
checks them with nothing but Node's crypto, to show the format can be
implemented without this SDK.

## Building the package

In the repository, `npm run sdk:build` writes `packages/sdk/dist`, and
`npm run sdk:pack-check` packs it as npm would, installs the tarball in an
empty project and checks every request vector and the types from there. CI
runs both on every push. Apache-2.0, built by TroqPay.
