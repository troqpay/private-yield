import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { verifyNetworkReceipt } from "../../../packages/sdk/src/receipts/index.ts";
import { keypairSigner, newRequest, signRequest } from "../../../packages/sdk/src/requests/index.ts";
import { accountRoutes } from "../src/accounts.ts";
import type { Chain } from "../src/chain.ts";
import { readDeployment } from "../src/config.ts";
import { receiptRoutes, type ReceiptSigner } from "../src/receipts.ts";
import { markPaid, requestRoutes } from "../src/requests.ts";
import { startService } from "./harness.ts";

const PRICE = { supply: 1_002_390_000_000n, funds: 1_003_124_455_781n, ledger: 6302600 };
const hex = () => randomBytes(32).toString("hex");
const key = Keypair.random();
const signer: ReceiptSigner = { address: key.publicKey(), sign: keypairSigner(key) };

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

async function start(withSigner: ReceiptSigner | null = signer) {
  service = await startService({
    routes: (parts) => [...accountRoutes(parts, {} as Chain, { receiptSigner: withSigner?.address }), ...requestRoutes(parts, { current: async () => PRICE }), ...receiptRoutes(parts, withSigner)],
  });
  const admit = async () => {
    const who = await service.signIn();
    await service.db.query("INSERT INTO accounts (account, note_key, leaf, status) VALUES ($1, $2, $3, 'admitted')", [who.account, hex(), hex()]);
    return who;
  };
  const payee = await admit();
  const payer = await admit();
  const signed = await signRequest(
    newRequest({
      member: "reference-client",
      payee: { account: payee.account, name: "Northwind Supply Ltd", country: "DE" },
      amount: "250",
      reference: "INV-2031",
      settlement: readDeployment().settlement,
      expiresIn: 3600,
    }),
    keypairSigner(payee.keypair),
  );
  const id = (await service.call("POST", "/v1/requests", signed, payee.token)).body.id as string;
  const quote = (await service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token)).body.quote;
  const transaction = hex();
  await service.db.query("INSERT INTO relayed (transaction, account, relayed_at) VALUES ($1, $2, now())", [transaction, payer.account]);
  expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction }, payer.token)).status).toBe(202);
  /** What the auditor does once the view key shows the payee's note. */
  const confirm = async (commitment = hex()) => {
    await service.db.query("INSERT INTO audits (request_id, transaction, verdict, commitment) VALUES ($1, $2, 'paid', $3)", [id, transaction, commitment]);
    expect(await markPaid(service.db, id, transaction)).toBe(true);
    return commitment;
  };
  return { payee, payer, id, quote, transaction, confirm };
}

describe("the network receipt route", () => {
  it("gives the payee and the payer the same signed receipt once the auditor confirms", async () => {
    const { payee, payer, id, quote, transaction, confirm } = await start();
    expect((await service.call("GET", `/v1/requests/${id}/receipt`, undefined, payee.token)).body.error).toBe("NotPaid");
    const commitment = await confirm();

    const known = (await service.call("GET", "/.well-known/privatepay.json")).body;
    expect(known.receipts.signer).toBe(signer.address);
    const forPayee = await service.call("GET", `/v1/requests/${id}/receipt`, undefined, payee.token);
    expect(forPayee.status).toBe(200);
    const receipt = verifyNetworkReceipt(forPayee.body, known.receipts.signer);
    expect(receipt).toMatchObject({
      request: id,
      payee: payee.account,
      payeeName: "Northwind Supply Ltd",
      amount: "250.0000000",
      reference: "INV-2031",
      transaction,
      commitment: `0x${commitment}`,
      shares: quote.shares,
      issuer: signer.address,
    });
    expect(JSON.stringify(receipt)).not.toContain(payer.account);
    expect((await service.call("GET", `/v1/requests/${id}/receipt`, undefined, payer.token)).body).toEqual(forPayee.body);
  });

  it("refuses anyone else, an unknown request and a network without a receipt key", async () => {
    const { id, payee, confirm } = await start();
    await confirm();
    const stranger = await service.signIn();
    expect((await service.call("GET", `/v1/requests/${id}/receipt`, undefined, stranger.token)).body.error).toBe("NotAParty");
    expect((await service.call("GET", `/v1/requests/${id}/receipt`)).status).toBe(401);
    expect((await service.call("GET", `/v1/requests/${hex()}/receipt`, undefined, payee.token)).status).toBe(404);
    await service.close();

    const keyless = await start(null);
    await keyless.confirm();
    expect((await service.call("GET", "/.well-known/privatepay.json")).body.receipts.signer).toBeNull();
    expect((await service.call("GET", `/v1/requests/${keyless.id}/receipt`, undefined, keyless.payee.token)).body.error).toBe("NoReceiptKey");
  });
});
