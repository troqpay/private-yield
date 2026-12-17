import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { keypairSigner, newRequest, signRequest, type SignedRequest, toUnits, valueOf } from "../../../packages/sdk/src/requests/index.ts";
import { readDeployment } from "../src/config.ts";
import { markPaid, QUOTE_SECONDS, RESERVATION_SECONDS, reopen, requestRoutes } from "../src/requests.ts";
import { startService } from "./harness.ts";

// Testnet values of 17 December 2026: a share is worth a little more than 1 USDC.
const PRICE = { supply: 1_002_390_000_000n, funds: 1_003_124_455_781n, ledger: 6302600 };
const T0 = new Date("2026-12-20T10:00:00Z");
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);
const tx = () => randomBytes(32).toString("hex");
/** A transfer the relayer signed for `who`: the only kind a payer can report. */
const relayed = async (who: { account: string }) => {
  const hash = tx();
  await service.db.query("INSERT INTO relayed (transaction, account, relayed_at) VALUES ($1, $2, $3)", [hash, who.account, T0]);
  return hash;
};

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

async function start() {
  service = await startService({ routes: (parts) => requestRoutes(parts, { current: async () => PRICE }) });
  service.setClock(T0);
  const admit = async () => {
    const who = await service.signIn();
    await service.db.query("INSERT INTO accounts (account, note_key, leaf, status) VALUES ($1, $2, $3, 'admitted')", [who.account, tx(), tx()]);
    return who;
  };
  const payee = await admit();
  const request = async (expiresIn = 3600) =>
    signRequest(
      newRequest({
        member: "reference-client",
        payee: { account: payee.account, name: "Northwind Supply Ltd", country: "DE" },
        amount: "250",
        reference: "INV-2031",
        settlement: readDeployment().settlement,
        expiresIn,
        now: service ? T0 : undefined,
      }),
      keypairSigner(payee.keypair),
    );
  const publish = async (signed?: SignedRequest) => {
    const answer = await service.call("POST", "/v1/requests", signed ?? (await request()), payee.token);
    expect(answer.status).toBe(201);
    return answer.body.id as string;
  };
  return { admit, payee, request, publish };
}

describe("publishing", () => {
  it("publishes a request signed by the session's account, once", async () => {
    const { payee, request } = await start();
    const signed = await request();
    const first = await service.call("POST", "/v1/requests", signed, payee.token);
    expect(first).toMatchObject({ status: 201, body: { status: "open", request: signed } });
    expect((await service.call("POST", "/v1/requests", signed, payee.token)).status).toBe(200);
    expect((await service.call("GET", `/v1/requests/${first.body.id}`)).body.status).toBe("open");
  });

  it("refuses a request for a member the network does not have", async () => {
    const { payee } = await start();
    const signed = await signRequest(
      newRequest({ member: "not-a-member", payee: { account: payee.account, name: "Northwind Supply Ltd", country: "DE" }, amount: "1", reference: "X", settlement: readDeployment().settlement, expiresIn: 3600, now: T0 }),
      keypairSigner(payee.keypair),
    );
    expect((await service.call("POST", "/v1/requests", signed, payee.token)).body.error).toBe("UnknownMember");
  });

  it("refuses a request of another account, a changed one and an unadmitted payee", async () => {
    const { admit, payee, request } = await start();
    const signed = await request();
    const other = await admit();
    expect((await service.call("POST", "/v1/requests", signed, other.token)).body.error).toBe("NotYourAccount");
    const changed = { ...signed, request: { ...signed.request, amount: "2500.0000000" } };
    expect((await service.call("POST", "/v1/requests", changed, payee.token)).body.error).toBe("BadSignature");
    await service.db.query("UPDATE accounts SET blocked_at = now() WHERE account = $1", [payee.account]);
    expect((await service.call("POST", "/v1/requests", signed, payee.token)).body.error).toBe("PayeeNotAdmitted");
  });
});

describe("paying", () => {
  it("quotes enough shares to cover the amount, valid for 2 minutes", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const payer = await admit();
    const { status, body } = await service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token);
    expect(status).toBe(200);
    const shares = BigInt(body.quote.shares);
    expect(valueOf(shares, PRICE.supply, PRICE.funds)).toBeGreaterThanOrEqual(toUnits("250.0000000"));
    expect(valueOf(shares - 1n, PRICE.supply, PRICE.funds)).toBeLessThan(toUnits("250.0000000"));
    expect(body.quote.expiresAt).toBe(new Date(T0.getTime() + QUOTE_SECONDS * 1000).toISOString());
    expect(body.reservedUntil).toBe(new Date(T0.getTime() + RESERVATION_SECONDS * 1000).toISOString());
  });

  it("keeps the member whose app pays, and refuses an unknown member", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const payer = await admit();
    expect((await service.call("POST", `/v1/requests/${id}/quote`, { member: "nobody" }, payer.token)).body.error).toBe("UnknownMember");
    expect((await service.call("POST", `/v1/requests/${id}/quote`, { member: "troqpay" }, payer.token)).status).toBe(200);
    expect((await service.db.query<{ payer_member: string }>("SELECT payer_member FROM requests WHERE id = $1", [id]))[0].payer_member).toBe("troqpay");
  });

  it("two payers at the same time: one reserves, the other waits", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const [a, b] = [await admit(), await admit()];
    const answers = await Promise.all([a, b].map((payer) => service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token)));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(answers.find((answer) => answer.status === 409)!.body.error).toBe("Reserved");
  });

  it("a reservation with nothing reported ends after 10 minutes and someone else can pay", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const [a, b] = [await admit(), await admit()];
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, a.token)).status).toBe(200);
    service.setClock(minutes(10));
    expect((await service.call("GET", `/v1/requests/${id}`)).body.status).toBe("open");
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: await relayed(a) }, a.token)).body.error).toBe("NotReserved");
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, b.token)).status).toBe(200);
  });

  it("the same change sent again gets the same answer", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const payer = await admit();
    const send = (path: string, body: unknown, key: string) =>
      fetch(`${service.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${payer.token}`, "Idempotency-Key": key },
        body: JSON.stringify(body),
      }).then(async (response) => ({ status: response.status, body: await response.json() }));
    const first = await send(`/v1/requests/${id}/quote`, {}, "quote-key-1");
    service.setClock(minutes(1));
    expect(await send(`/v1/requests/${id}/quote`, {}, "quote-key-1")).toEqual(first);
    expect((await send(`/v1/requests/${id}/payment`, {}, "quote-key-1")).body.error).toBe("IdempotencyKeyReused");
    const hash = await relayed(payer);
    const reported = await send(`/v1/requests/${id}/payment`, { transaction: hash }, "pay-key-1");
    expect(reported.status).toBe(202);
    expect(await send(`/v1/requests/${id}/payment`, { transaction: hash }, "pay-key-1")).toEqual(reported);
    // Without a key, the same report is still recognized.
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: hash }, payer.token)).status).toBe(200);
  });

  it("expiring in the middle: a payment reported inside the reservation stands, new quotes do not", async () => {
    const { admit, publish, request } = await start();
    const id = await publish(await request(5 * 60));
    const late = await publish(await request(10 * 60));
    const [a, b] = [await admit(), await admit()];
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, a.token)).status).toBe(200);
    service.setClock(minutes(7));
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, b.token)).body.error).toBe("Reserved");
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: await relayed(a) }, a.token)).status).toBe(202);
    expect((await service.call("GET", `/v1/requests/${id}`)).body.status).toBe("paying");

    service.setClock(minutes(12));
    expect((await service.call("POST", `/v1/requests/${late}/quote`, {}, a.token)).body.error).toBe("Expired");
    expect((await service.call("GET", `/v1/requests/${late}`)).body.status).toBe("expired");
  });

  it("one confirmed payment per request, and one transaction per request", async () => {
    const { admit, publish, request } = await start();
    const [first, second] = [await publish(), await publish(await request(7200))];
    const payer = await admit();
    const hash = await relayed(payer);
    await service.call("POST", `/v1/requests/${first}/quote`, {}, payer.token);
    await service.call("POST", `/v1/requests/${first}/payment`, { transaction: hash }, payer.token);
    await service.call("POST", `/v1/requests/${second}/quote`, {}, payer.token);
    expect((await service.call("POST", `/v1/requests/${second}/payment`, { transaction: hash }, payer.token)).body.error).toBe("TransactionUsed");
    expect(await markPaid(service.db, first, tx())).toBe(false);
    expect(await markPaid(service.db, first, hash)).toBe(true);
    expect(await markPaid(service.db, first, hash)).toBe(false);
    expect((await service.call("GET", `/v1/requests/${first}`)).body.status).toBe("paid");
    expect((await service.call("POST", `/v1/requests/${first}/quote`, {}, payer.token)).body.error).toBe("Paid");
  });

  it("a payment the auditor refuses opens the request again", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const payer = await admit();
    const hash = await relayed(payer);
    await service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token);
    await service.call("POST", `/v1/requests/${id}/payment`, { transaction: hash }, payer.token);
    expect(await reopen(service.db, id, hash)).toBe(true);
    expect((await service.call("GET", `/v1/requests/${id}`)).body.status).toBe("open");
  });

  it("refuses a transfer the network did not relay for this payer", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const [a, b] = [await admit(), await admit()];
    // b's transfer, seen on the network, reported by a for the request a reserved.
    const theirs = await relayed(b);
    await service.call("POST", `/v1/requests/${id}/quote`, {}, a.token);
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: theirs }, a.token)).body.error).toBe("NotRelayed");
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: tx() }, a.token)).body.error).toBe("NotRelayed");
    expect((await service.call("GET", `/v1/requests/${id}`)).body.status).toBe("paying");
  });

  it("a transfer refused for landing late is reported again with a new quote", async () => {
    const { admit, publish } = await start();
    const id = await publish();
    const payer = await admit();
    const hash = await relayed(payer);
    await service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token);
    await service.call("POST", `/v1/requests/${id}/payment`, { transaction: hash }, payer.token);
    expect(await reopen(service.db, id, hash)).toBe(true);
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: hash }, payer.token)).body.error).toBe("NotReserved");
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token)).status).toBe(200);
    expect((await service.call("POST", `/v1/requests/${id}/payment`, { transaction: hash }, payer.token)).status).toBe(202);
  });

  it("refuses the payee paying itself and an unadmitted payer", async () => {
    const { payee, publish } = await start();
    const id = await publish();
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, payee.token)).body.error).toBe("OwnRequest");
    const stranger = await service.signIn(Keypair.random());
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, stranger.token)).body.error).toBe("PayerNotAdmitted");
  });
});

describe("cancelling", () => {
  it("only the payee cancels, and not while a payment is reported", async () => {
    const { admit, payee, publish, request } = await start();
    const id = await publish();
    const payer = await admit();
    expect((await service.call("POST", `/v1/requests/${id}/cancel`, {}, payer.token)).body.error).toBe("NotYourAccount");
    expect((await service.call("POST", `/v1/requests/${id}/cancel`, {}, payee.token)).body.status).toBe("cancelled");
    expect((await service.call("POST", `/v1/requests/${id}/quote`, {}, payer.token)).body.error).toBe("Cancelled");

    const paying = await publish(await request(7200));
    await service.call("POST", `/v1/requests/${paying}/quote`, {}, payer.token);
    expect((await service.call("POST", `/v1/requests/${paying}/cancel`, {}, payee.token)).body.error).toBe("Reserved");
    await service.call("POST", `/v1/requests/${paying}/payment`, { transaction: await relayed(payer) }, payer.token);
    service.setClock(minutes(30));
    expect((await service.call("POST", `/v1/requests/${paying}/cancel`, {}, payee.token)).body.error).toBe("Reserved");
  });
});
