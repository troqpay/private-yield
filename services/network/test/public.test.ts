import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { keypairSigner, newRequest, signRequest } from "../../../packages/sdk/src/requests/index.ts";
import { readDeployment } from "../src/config.ts";
import { checkFaucetEnvelope, memberApps, publicRoutes } from "../src/public.ts";
import { markPaid, requestRoutes } from "../src/requests.ts";
import { startService } from "./harness.ts";

const issuer = Keypair.random();
const USDC = new Asset("USDC", issuer.publicKey());
/** What the faucet sends, or a variation of it. */
function envelope(account: string, extra: (builder: TransactionBuilder) => void = () => {}) {
  const builder = new TransactionBuilder(new Account(issuer.publicKey(), "1"), { fee: "1000", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: USDC, source: account }))
    .addOperation(Operation.payment({ destination: account, asset: USDC, amount: "1000" }));
  extra(builder);
  const transaction = builder.setTimeout(300).build();
  transaction.sign(issuer);
  return transaction.toXDR();
}

let service: Awaited<ReturnType<typeof startService>>;
// Only a test that started a service closes one.
let running = false;
afterEach(async () => {
  if (running) await service.close();
  running = false;
});

const appUrls = { troqpay: "https://troqpay.test/", "reference-client": "https://reference.test/" };

async function start(faucet?: (account: string) => Promise<string>) {
  service = await startService({
    routes: (parts) => [...requestRoutes(parts, { current: async () => ({ supply: 1n, funds: 1n, ledger: 1 }) }), ...publicRoutes(parts, { appUrls, faucet })],
  });
  running = true;
}

describe("public routes", () => {
  it("serves the deployment and the circuit lock the SDK needs", async () => {
    await start();
    const { body } = await service.call("GET", "/v1/deployment");
    expect(body.deployments.pools[0].poolContractId).toBe(readDeployment().settlement.pool);
    expect(Object.keys(body.circuits).length).toBeGreaterThan(0);
  });

  it("relays the testnet faucet only when it pays into the account", async () => {
    let next = (account: string) => envelope(account);
    await start(async (account) => next(account));
    const { account, token } = await service.signIn();
    const good = await service.call("POST", "/v1/faucet", {}, token);
    expect(good.status).toBe(200);
    expect(checkFaucetEnvelope(good.body.envelope, account).operations).toHaveLength(2);
    next = (who) => envelope(who, (builder) => builder.addOperation(Operation.payment({ source: who, destination: issuer.publicKey(), asset: Asset.native(), amount: "9000" })));
    expect((await service.call("POST", "/v1/faucet", {}, token)).body.error).toBe("FaucetFailed");
  });

  it("shows a request on a neutral page that opens in every member's app", async () => {
    await start();
    const payee = await service.signIn();
    await service.db.query("INSERT INTO accounts (account, note_key, leaf, status) VALUES ($1, 'k', 'l', 'admitted')", [payee.account]);
    const signed = await signRequest(
      newRequest({
        member: "reference-client",
        payee: { account: payee.account, name: "Northwind <Supply> & Co", country: "DE" },
        amount: "250",
        reference: "INV-2031",
        settlement: readDeployment().settlement,
        expiresIn: 3600,
      }),
      keypairSigner(payee.keypair),
    );
    const { body } = await service.call("POST", "/v1/requests", signed, payee.token);
    const page = await fetch(`${service.url}/r/${body.id}`);
    const html = await page.text();
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(html).toContain("250.00 USDC");
    expect(html).toContain("Northwind &lt;Supply&gt; &amp; Co");
    expect(html).not.toContain("<Supply>");
    expect(html).toContain(`href="https://troqpay.test/#/pay/${body.id}"`);
    expect(html).toContain(`href="https://reference.test/#/pay/${body.id}"`);

    await service.db.query("UPDATE requests SET status = 'paying', payment_tx = 'aa' WHERE id = $1", [body.id]);
    await markPaid(service.db, body.id, "aa");
    const paid = await (await fetch(`${service.url}/r/${body.id}`)).text();
    expect(paid).toContain("Paid");
    expect(paid).not.toContain("#/pay/");
    expect((await fetch(`${service.url}/r/${"0".repeat(64)}`)).status).toBe(404);
  });

  it("takes the member apps from members.json, so a new member's button needs no other setting", () => {
    const members = readDeployment().members.members;
    expect(memberApps(members)).toEqual(members.map((member) => ({ name: member.name, url: member.app })));
    expect(memberApps(members).every((app) => app.url.startsWith("https://"))).toBe(true);
    expect(memberApps(members, { troqpay: "http://127.0.0.1:5181/" })[0]).toEqual({ name: "TroqPay", url: "http://127.0.0.1:5181/" });
    const joining = [...members, { id: "newbank", name: "Newbank", account: Keypair.random().publicKey(), app: "https://app.newbank.test/" }];
    expect(memberApps(joining).at(-1)).toEqual({ name: "Newbank", url: "https://app.newbank.test/" });
    expect(memberApps([...members, { id: "quiet", name: "Quiet", account: Keypair.random().publicKey() }])).toHaveLength(members.length);
  });
});
