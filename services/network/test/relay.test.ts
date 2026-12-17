import { randomBytes } from "node:crypto";
import { Account, Address, Contract, Keypair, nativeToScVal, Networks, Operation, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { readDeployment } from "../src/config.ts";
import { keypairAdmin } from "../src/chain.ts";
import { LEASE_SECONDS, MAX_RELAYED, RELAYED_SECONDS, type Relayer, relayRefusal, relayRoutes } from "../src/relay.ts";
import { startService } from "./harness.ts";

const deployment = readDeployment();
const POOL = deployment.settlement.pool;
const OTHER = deployment.settlement.asset;
const keys = [Keypair.random(), Keypair.random()];
const relayers: Relayer[] = keys.map((keypair) => ({ address: keypair.publicKey(), sign: keypairAdmin(keypair, Networks.TESTNET) }));

const extData = (amount: bigint) =>
  xdr.ScVal.scvMap(
    [
      ["encrypted_output0", xdr.ScVal.scvBytes(Buffer.alloc(8))],
      ["encrypted_output1", xdr.ScVal.scvBytes(Buffer.alloc(8))],
      ["ext_amount", nativeToScVal(amount, { type: "i256" })],
      ["recipient", new Address(Keypair.random().publicKey()).toScVal()],
    ].map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key as string), val: val as xdr.ScVal })),
  );

/** A transact call like the SPP SDK builds, or a variation of it. */
function envelope(
  source: string,
  change: { contract?: string; fn?: string; amount?: bigint; sender?: string; fee?: string; extra?: boolean; sequence?: string } = {},
) {
  const call = new Contract(change.contract ?? POOL).call(
    change.fn ?? "transact",
    xdr.ScVal.scvBytes(Buffer.alloc(16)),
    extData(change.amount ?? 0n),
    new Address(change.sender ?? source).toScVal(),
  );
  const builder = new TransactionBuilder(new Account(source, change.sequence ?? "7"), { fee: change.fee ?? "100000", networkPassphrase: Networks.TESTNET }).addOperation(call);
  if (change.extra) builder.addOperation(Operation.bumpSequence({ bumpTo: "9" }));
  return builder.setTimeout(300).build().toXDR();
}

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());
const start = async () => {
  service = await startService({ routes: (parts) => relayRoutes(parts, relayers) });
};
/** Signs in an account with a request reserved to pay, which is what a relayer is lent for. */
const payer = async (keypair = Keypair.random()) => {
  const who = await service.signIn(keypair);
  await service.db.query(
    `INSERT INTO requests (id, payee, member, amount, signed, expires_at, status, payer, reserved_until)
     VALUES ($1, 'GPAYEE', 'troqpay', '1.0000000', '{}', now() + interval '1 day', 'paying', $2, now() + interval '1 day')`,
    [randomBytes(32).toString("hex"), who.account],
  );
  return who;
};

describe("what the relayer signs", () => {
  const relayer = relayers[0].address;
  const refuse = (change: Parameters<typeof envelope>[1], source = relayer) => relayRefusal(envelope(source, change), relayer, POOL, Networks.TESTNET);

  it("a private transfer on our pool, sent by the relayer", () => {
    expect(refuse({})).toBeNull();
  });

  it.each([
    ["a deposit", { amount: 1_000_000n }, "deposits and withdrawals are not relayed"],
    ["a withdrawal", { amount: -1_000_000n }, "deposits and withdrawals are not relayed"],
    ["another contract", { contract: OTHER }, "another contract"],
    ["another function", { fn: "withdraw" }, "another function"],
    ["another sender", { sender: Keypair.random().publicKey() }, "the relayer is not the sender"],
    ["a fee above the ceiling", { fee: "20000001" }, "fee above the ceiling"],
    ["a second operation", { extra: true }, "one operation only"],
  ])("refuses %s", (_, change, reason) => {
    expect(refuse(change)).toBe(reason);
  });

  it("refuses a transaction from another source", () => {
    expect(refuse({}, Keypair.random().publicKey())).toBe("the relayer is not the source");
  });
});

describe("relay routes", () => {
  it("lends no relayer to an account with nothing to pay", async () => {
    await start();
    const stranger = await service.signIn();
    expect((await service.call("POST", "/v1/relay/lease", undefined, stranger.token)).body.error).toBe("NotReserved");
  });

  it("signs a limited number of transfers per account", async () => {
    await start();
    const paying = await payer();
    const { relayer } = (await service.call("POST", "/v1/relay/lease", undefined, paying.token)).body;
    const answers = [];
    for (let index = 0; index <= MAX_RELAYED; index++) answers.push((await service.call("POST", "/v1/relay", { transaction: envelope(relayer, { sequence: String(index) }) }, paying.token)).status);
    expect(answers.filter((status) => status === 200)).toHaveLength(MAX_RELAYED);
    expect(answers.at(-1)).toBe(429);
  });

  it("leases a relayer, signs its transfer and releases it", async () => {
    await start();
    const paying = await payer();
    const { body: lease } = await service.call("POST", "/v1/relay/lease", undefined, paying.token);
    expect(relayers.map((relayer) => relayer.address)).toContain(lease.relayer);
    const signed = await service.call("POST", "/v1/relay", { transaction: envelope(lease.relayer) }, paying.token);
    expect(signed.status).toBe(200);
    const transaction = TransactionBuilder.fromXDR(signed.body.transaction, Networks.TESTNET) as Transaction;
    const keypair = keys.find((key) => key.publicKey() === lease.relayer)!;
    expect(keypair.verify(transaction.hash(), transaction.signatures[0].signature())).toBe(true);
    // It can land for two minutes, and the network keeps whose transfer it is.
    const now = Math.floor(Date.now() / 1000);
    expect(Number(transaction.timeBounds!.maxTime)).toBeGreaterThan(now + RELAYED_SECONDS - 10);
    expect(Number(transaction.timeBounds!.maxTime)).toBeLessThanOrEqual(now + RELAYED_SECONDS + 1);
    const [kept] = await service.db.query<{ account: string }>("SELECT account FROM relayed WHERE transaction = $1", [transaction.hash().toString("hex")]);
    expect(kept.account).toBe(paying.account);

    expect((await service.call("POST", "/v1/relay/release", undefined, paying.token)).body.released).toBe(true);
    expect((await service.call("POST", "/v1/relay", { transaction: envelope(lease.relayer) }, paying.token)).status).toBe(409);
  });

  it("refuses to sign without a lease, or with someone else's", async () => {
    await start();
    const [a, b] = [await payer(), await payer()];
    const held = (await service.call("POST", "/v1/relay/lease", undefined, a.token)).body.relayer;
    const other = relayers.find((relayer) => relayer.address !== held)!.address;
    expect((await service.call("POST", "/v1/relay", { transaction: envelope(other) }, a.token)).body.error).toBe("NoLease");
    expect((await service.call("POST", "/v1/relay", { transaction: envelope(held) }, b.token)).body.error).toBe("NoLease");
  });

  it("refuses a deposit even with a lease", async () => {
    await start();
    const paying = await payer();
    const { relayer } = (await service.call("POST", "/v1/relay/lease", undefined, paying.token)).body;
    const answer = await service.call("POST", "/v1/relay", { transaction: envelope(relayer, { amount: 5n }) }, paying.token);
    expect(answer.status).toBe(422);
    expect(answer.body.message).toBe("deposits and withdrawals are not relayed");
  });

  it("gives two payers two relayers, keeps each one's, and frees them when the lease ends", async () => {
    await start();
    const [a, b, c] = [await payer(), await payer(), await payer()];
    const first = (await service.call("POST", "/v1/relay/lease", undefined, a.token)).body.relayer;
    const second = (await service.call("POST", "/v1/relay/lease", undefined, b.token)).body.relayer;
    expect(first).not.toBe(second);
    expect((await service.call("POST", "/v1/relay/lease", undefined, a.token)).body.relayer).toBe(first);
    expect((await service.call("POST", "/v1/relay/lease", undefined, c.token)).status).toBe(503);

    service.setClock(new Date(Date.now() + (LEASE_SECONDS + 1) * 1000));
    const late = await payer(c.keypair);
    expect([first, second]).toContain((await service.call("POST", "/v1/relay/lease", undefined, late.token)).body.relayer);
  });
});
