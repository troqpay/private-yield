# Build on Umbu: the SDK guide

This guide takes an empty folder to a web page where one business asks for a
payment with a link, another pays it privately, the network confirms it and
the payee shares a receipt anyone can check. It uses
[`@umbufi/sdk`](https://www.npmjs.com/package/@umbufi/sdk) from npm and the
public testnet network.

**Alpha, Stellar Testnet only, with test assets. Nothing here has been
audited.** Every account in this guide is a new test account funded by the
testnet faucets.

You need Node 22 or later and Chrome, Edge or Firefox. Once the page is
written, activating an account and paying each take under a minute.

## 1. The project

```bash
mkdir umbu-quickstart && cd umbu-quickstart
npm init -y
npm pkg set type=module
npm install @umbufi/sdk @stellar/stellar-sdk@14 stellar-private-payments@0.5.0
npm install --save-dev vite
```

`@stellar/stellar-sdk@14` is the version `@umbufi/sdk` uses, so the page and
the SDK share one copy. `stellar-private-payments` is the SDK of
[Stellar Private Payments](https://github.com/NethermindEth/stellar-private-payments)
(SPP), the privacy pool Umbu settles in. Umbu's SDK drives it but does not
bundle it: it finds its workers, Wasm and circuits next to its own files, so
the page serves it as it is under `/spp/`, and its prover threads need a
cross-origin isolated page. `vite.config.js` does both:

```js
// vite.config.js
import { createReadStream, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { defineConfig } from "vite";

const SPP = resolve(import.meta.dirname, "node_modules/stellar-private-payments");
const ISOLATION = { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" };
const TYPES = { ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };

/** Serves the SPP SDK's js/ and dist/ folders untouched under /spp/. */
const spp = () => ({
  name: "spp",
  configureServer(server) {
    server.middlewares.use((request, response, next) => {
      const { pathname } = new URL(request.url, "http://localhost");
      if (!pathname.startsWith("/spp/")) return next();
      const file = resolve(SPP, decodeURIComponent(pathname.slice("/spp/".length)));
      const inside = [join(SPP, "js"), join(SPP, "dist")].some((folder) => file.startsWith(folder + sep));
      if (!inside || !statSync(file, { throwIfNoEntry: false })?.isFile()) return response.writeHead(404, ISOLATION).end();
      response.writeHead(200, { ...ISOLATION, "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
      createReadStream(file).pipe(response);
    });
  },
});

export default defineConfig({ plugins: [spp()], server: { headers: ISOLATION } });
```

In production, serve the same two folders under `/spp/` and send the same two
headers with every page.

The page itself:

```html
<!-- index.html -->
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <title>Umbu quickstart</title>
  </head>
  <body>
    <h1>Umbu quickstart</h1>
    <p id="account"></p>
    <p id="stage"></p>
    <div id="app"></div>
    <script type="module" src="/main.ts"></script>
  </body>
</html>
```

The rest of this guide is `main.ts`, in order. Vite compiles TypeScript with
no further setup.

## 2. Connect

```ts
// main.ts
import { Keypair } from "@stellar/stellar-sdk";
import { keypairWallet, readReceiptLink, type ReceiptBundle, Umbu, UmbuError } from "@umbufi/sdk";

const SERVICE = "https://network-testnet.up.railway.app";
const MEMBER = "reference-client";

const app = document.getElementById("app")!;
const stage = (text: string) => (document.getElementById("stage")!.textContent = text);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A line of text, or a link when there is an address. */
function show(text: string, href?: string) {
  const line = app.appendChild(document.createElement(href ? "a" : "p"));
  line.textContent = text;
  if (href) Object.assign(line, { href, style: "display: block" });
}
/** A button, and a promise that it was pressed. */
function pressed(label: string) {
  const button = app.appendChild(document.createElement("button"));
  button.textContent = label;
  return new Promise<void>((done) => (button.onclick = () => ((button.disabled = true), done())));
}

/** Testnet only: one new test account per browser, kept in localStorage. */
function testWallet() {
  let saved = JSON.parse(localStorage.getItem("umbu-quickstart") ?? "null");
  if (!saved) {
    saved = { secret: Keypair.random().secret(), databaseKey: Array.from(crypto.getRandomValues(new Uint8Array(32))) };
    localStorage.setItem("umbu-quickstart", JSON.stringify(saved));
  }
  return { wallet: keypairWallet(Keypair.fromSecret(saved.secret)), databaseKey: Uint8Array.from(saved.databaseKey) };
}

const loadSpp = () => import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);

async function connect() {
  const { wallet, databaseKey } = testWallet();
  return Umbu.connect({
    service: SERVICE,
    member: MEMBER,
    wallet,
    spp: await loadSpp(),
    circuitsBaseUrl: `${location.origin}/spp/dist/circuits/`,
    databaseKey,
    onStage: stage,
  });
}
```

`Umbu.connect` reads the service's `/.well-known/umbu.json` and refuses a
service that announces another profile, network or set of contracts than the
testnet deployment the SDK ships with.

- **`member`** is the app's id on the network, written into every request it
  creates and used to split the fees. It must be listed in the network's
  [`members.json`](../deployments/testnet/v2/members.json): try the network as
  `reference-client`, then [join](#join-the-network) under your own id.
- **`wallet`** is any object with an address and three signatures
  (`signMessage`, `signTransaction`, `signAuthEntry`). `keypairWallet` keeps a
  key in the page, which is fine for test accounts only; put a real wallet in
  its place for anything else.
- **`databaseKey`** encrypts the SPP SDK's local database. Keep it with the
  wallet; losing it costs nothing, because the SDK rebuilds the database from
  the wallet's signature and the pool's history.

## 3. Activate

```ts
// main.ts
async function main() {
  const receipt = readReceiptLink(location.hash);
  if (receipt) return verify(receipt);

  const umbu = await connect();
  document.getElementById("account")!.textContent = `Account ${umbu.address}`;
  await umbu.activate();
  const paying = /^#\/pay\/([0-9a-f]{64})$/.exec(location.hash);
  return paying ? pay(umbu, paying[1]) : ask(umbu);
}
```

`activate` turns on private receiving. The first time, on testnet, it gets the
account test XLM from Friendbot and 1,000 test USDC through the network's
faucet, derives the privacy keys from the wallet's signature, registers the
public ones and asks the network to admit the account. It reports each step
through `onStage`, and later calls return at once.

## 4. Ask for a payment

```ts
// main.ts
async function ask(umbu: Umbu) {
  await pressed("Ask for 25 USDC");
  const { id } = await umbu.requests.create({
    amount: "25",
    reference: `QS-${Date.now()}`,
    expiresIn: 24 * 60 * 60,
    payee: { name: "Quickstart Supplier", country: "DE" },
  });
  show("Pay link: open it in another browser profile", `${location.origin}/#/pay/${id}`);

  // Anyone can read a request's status by its id; the auditor marks it paid.
  stage("Waiting for the payment");
  while ((await (await fetch(`${SERVICE}/v1/requests/${id}`)).json()).status !== "paid") await sleep(5000);
  stage("Paid");

  const { link } = await umbu.receipts.share(id, `${location.origin}/`);
  show("Receipt anyone can check", link);
}
```

`requests.create` signs the request with the payee's wallet and publishes it.
Its `id` is the hash of the signed request; the service also returns `link`,
the network's neutral page for it, which any member app can pay from. This
page builds its own pay link instead, so the payer lands on step 5. A member
app can also take the link pasted by its own customer: the `id` is the 64 hex
digits after `/r/`, and the app opens the request from its own service, as
both apps in `apps/` do under Pay, "Have a payment link?".

The payer can also get the request in its own app, with no link, when it has
an Umbu tag. A tag is the name an account picks (`@atlas`); it is never a
document number, a phone or an e-mail address.

```ts
await umbu.tag.set("quickstart_supplier"); // this account's own tag, once
await umbu.requests.send(id, "@atlas"); // shows in the list of whoever holds @atlas
```

On the payer's side, `requests.inbox()` lists the requests sent to its tag that
it can still pay, each checked as `requests.open` checks one, with `newContact`
true when this account never paid that payee. Show a new contact as such and
pay only when the payer approves; `requests.decline(id, { block: true })` takes
a request off the list and hides that payee's later ones.

## 5. Pay

```ts
// main.ts
async function pay(umbu: Umbu, id: string) {
  const { request, status } = await umbu.requests.open(id);
  show(`${request.payee.name} asks for ${request.amount} USDC, ${request.reference} (${status})`);
  await pressed("Pay");
  const { transaction } = await umbu.pay(id);
  stage("Sent. Waiting for the network to confirm");
  stage((await umbu.confirm(id)) ? `Paid in transaction ${transaction}` : "Sent. The confirmation is on its way");
}
```

`requests.open` checks the request as a payer must: the payee's signature, the
network, currency, pool and share asset, the dates, and that the payee can
receive. `pay` tops up the protected balance from the account's USDC when it is
short, in steps of 100 USDC, gets a share quote it checks against its own
reading of the vault's price, and sends a private transfer that the network's
relayer signs and pays for. `confirm` waits until the auditor, which holds the
pool's view key, has opened the note and marked the request paid.

A tab closed in the middle of a payment does not pay twice: the SDK writes each
transaction down before it goes out, and the next `pay` on the same request
finishes it.

## 6. Check the receipt

```ts
// main.ts
async function verify(bundle: ReceiptBundle) {
  const check = await Umbu.verifyReceipt({ service: SERVICE, spp: await loadSpp(), circuitsBaseUrl: `${location.origin}/spp/dist/circuits/` }, bundle);
  const proof = check.selective;
  const valid = check.receipt && proof?.proof && proof.context && proof.mismatches.length === 0;
  stage(valid ? `Valid: ${check.receipt!.amount} USDC paid to ${check.receipt!.payeeName}` : `Not valid: ${check.problem ?? proof?.mismatches.join(", ")}`);
}

main().catch((error) => stage(error instanceof UmbuError ? `${error.code}: ${error.message}` : String(error)));
```

The payee's receipt link carries two receipts: the network's, signed with the
key the service announces, and the payee's own proof, made with the SPP
disclosure circuit, that the note which paid the request is its own and holds
the amount. `Umbu.verifyReceipt` checks both with no account and no keys; a
receipt changed after it was shared fails.

## 7. Run it

```bash
npx vite --port 5173
```

1. Open `http://localhost:5173` and wait for "Ready to receive". This browser
   is the payee.
2. Press **Ask for 25 USDC** and copy the pay link.
3. Open the link in another browser profile, or a private window, so it gets
   an account of its own. Wait for "Ready to receive" and press **Pay**.
4. The payer's page says "Paid", then the payee's does and shows the receipt
   link. Open it anywhere: it says "Valid".

## Errors

The browser client throws `UmbuError` with a `code` and a sentence a screen
can show. The service's codes are listed in the
[Integration Profile](integration-profile.md#errors); the client adds its own,
among them:

| Code | When |
|---|---|
| `WrongService`, `UnknownProfile`, `WrongNetwork` | The service is not the testnet network this SDK settles in |
| `FundingFailed` | Friendbot or the faucet failed, or the faucet sent a transaction the wallet will not sign |
| `PayeeNotReady` | The payee's account cannot receive private payments yet |
| `NotPayable` | The request is no longer open, for example paid or expired |
| `PaymentInProgress` | The same payment is being made in another tab |
| `BadQuote` | The service's share quote does not match the vault's price or the request |
| `PaymentShort` | The payment landed after its quote and is now worth less than the request |
| `TopUpFailed`, `PaymentFailed`, `Timeout` | A transaction failed or was not confirmed; calling `pay` again picks up where it stopped |
| `PaymentUnknown` | A payment started here is too old to check; ask the payee before paying again |
| `NotThePayee`, `NoteNotFound` | Only the payee's wallet can share a receipt |
| `BadTag` | The text is not a tag: 3 to 20 lowercase letters, digits or _, starting with a letter |

## Join the network

On testnet, open a pull request that adds your app to
[`members.json`](../deployments/testnet/v2/members.json) with:

- `id` and `name`: how the network and the request page call your app;
- `account`: the Stellar account that receives your part of the fees;
- `app`: your app's https address, where `{app}#/pay/{id}` opens a payment
  request. The request page shows "Pay with" your app from then on.

Once it is merged and the service restarts, use your id as `member`, and
`umbu.usage()`, signed by that account, returns your statement: the payments
your app's businesses made and received, and your part of the pool and vault
fees.

## More

- [Integration Profile](integration-profile.md): every message, endpoint, step
  and check, so another implementation can interoperate without this SDK.
- [OpenAPI](../services/network/openapi.json) of the network service.
- [Reference client](../apps/reference-client/src/main.ts), shown as Demo Neobank: a
  whole app on the same package, with a recovery file to open the account in another browser.
- [Package README](../packages/sdk/README.md): payment requests, receipts, the
  accounting model and the revenue split as plain functions.
