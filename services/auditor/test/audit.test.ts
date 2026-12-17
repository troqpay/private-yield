import { afterEach, describe, expect, it } from "vitest";

import { startService } from "../../network/test/harness.ts";
import { readDeployment } from "../../network/src/config.ts";
import { type AuditedTransact, type AuditSource, auditPending, type Landed, viewKeyOrder } from "../src/audit.ts";

const POOL = readDeployment().settlement.pool;
const T0 = new Date("2026-12-17T20:00:00Z");
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const PAYEE = "GPAYEE";
const PAYEE_KEY = `0x${"ab".repeat(31)}01`;
const OTHER_KEY = `0x${"cd".repeat(31)}02`;

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

/** A request reported as paid by `transaction`, quoted at `shares`, the quote lasting until T0 + 2 min. */
async function reported(id: string, transaction: string, shares = 100n) {
  const quote = { shares: shares.toString(), expiresAt: new Date(T0.getTime() + 120_000).toISOString() };
  await service.db.query(
    `INSERT INTO requests (id, payee, member, amount, signed, expires_at, status, payer, reserved_until, quote, payment_tx)
     VALUES ($1, $2, 'test', '1.0000000', '{}', $3, 'paying', 'GPAYER', $4, $5, $6)`,
    [id, PAYEE, new Date(T0.getTime() + 86_400_000), new Date(T0.getTime() + 600_000), JSON.stringify(quote), transaction],
  );
}

/** A fake network and view key: each transaction lands in its own ledger with the given notes. */
function source(transactions: Record<string, { landed?: Partial<Landed>; outputs?: { pk: string; amount: bigint; commitment: number }[] }>): AuditSource {
  const ledgers = Object.keys(transactions);
  return {
    async transaction(hash) {
      const item = transactions[hash];
      if (!item) return { status: "missing" };
      const outputs = item.outputs ?? [];
      return { status: "success", ledger: 100 + ledgers.indexOf(hash), closedAt: T0, contract: POOL, fn: "transact", commitments: outputs.map((note) => hex(note.commitment)), ...item.landed };
    },
    async transacts(): Promise<AuditedTransact[]> {
      return ledgers.map((hash, index) => ({
        ledger: 100 + index,
        outputs: (transactions[hash].outputs ?? []).map((note) => ({ pk: viewKeyOrder(note.pk), amount: note.amount, commitment: hex(note.commitment) })),
      }));
    },
    async closedAt(ledger) {
      return new Date(T0.getTime() + (ledger - 100) * 5000);
    },
  };
}

async function start() {
  service = await startService();
  await service.db.query("INSERT INTO accounts (account, note_key, leaf, status) VALUES ($1, $2, 'leaf', 'admitted')", [PAYEE, PAYEE_KEY]);
}
const status = async (id: string) => (await service.db.query<{ status: string }>("SELECT status FROM requests WHERE id = $1", [id]))[0].status;
const at = (when: Date) => ({ pool: POOL, now: () => when });

describe("the auditor", () => {
  it("confirms a payment that carries the quoted shares to the payee", async () => {
    await start();
    await reported("r1", "t1", 100n);
    const verdicts = await auditPending(service.db, source({ t1: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }, { pk: OTHER_KEY, amount: 7n, commitment: 2 }] } }), at(T0));
    expect(verdicts).toEqual([{ id: "r1", transaction: "t1", verdict: "paid", commitment: hex(1).slice(2) }]);
    expect(await status("r1")).toBe("paid");
  });

  it.each([
    ["a note for another payee", { outputs: [{ pk: OTHER_KEY, amount: 100n, commitment: 1 }] }, "no note for the payee"],
    ["less than the quoted shares", { outputs: [{ pk: PAYEE_KEY, amount: 99n, commitment: 1 }] }, "less than the quoted shares"],
    ["a transfer after the quote ran out", { landed: { closedAt: new Date(T0.getTime() + 121_000) }, outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }] }, "the quote had expired"],
    ["a failed transaction", { landed: { status: "failed" as const } }, "the transaction failed"],
    ["a call on another contract", { landed: { contract: "COTHER" }, outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }] }, "not a private transfer on the network's pool"],
  ])("refuses %s and opens the request again", async (_, transaction, reason) => {
    await start();
    await reported("r1", "t1");
    const [verdict] = await auditPending(service.db, source({ t1: transaction }), at(T0));
    expect(verdict).toMatchObject({ verdict: "refused", reason });
    expect(await status("r1")).toBe("open");
    const [audit] = await service.db.query<{ verdict: string; reason: string }>("SELECT verdict, reason FROM audits WHERE request_id = 'r1'");
    expect(audit).toEqual({ verdict: "refused", reason });
  });

  it("refuses a note that already settled another request", async () => {
    await start();
    const network = source({ t1: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }] } });
    await reported("r1", "t1");
    await auditPending(service.db, network, at(T0));
    // A second request reported with a transaction whose note is the same one.
    const twin = source({ t1: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }] }, t2: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }] } });
    await reported("r2", "t2");
    const [verdict] = await auditPending(service.db, twin, at(T0));
    expect(verdict).toMatchObject({ id: "r2", verdict: "refused", reason: "the note already settled another request" });
    expect([await status("r1"), await status("r2")]).toEqual(["paid", "open"]);
  });

  it("waits for a transaction it cannot see yet, and refuses it once the reservation is over", async () => {
    await start();
    await reported("r1", "t1");
    expect((await auditPending(service.db, source({}), at(T0)))[0].verdict).toBe("waiting");
    expect(await status("r1")).toBe("paying");
    const [late] = await auditPending(service.db, source({}), at(new Date(T0.getTime() + 601_000)));
    expect(late).toMatchObject({ verdict: "refused", reason: "the transaction is not on the network" });
  });

  it("waits while the view key has not read the transaction", async () => {
    await start();
    await reported("r1", "t1");
    const network = source({ t1: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 1 }] } });
    const behind: AuditSource = { ...network, transacts: async () => [] };
    expect((await auditPending(service.db, behind, at(T0)))[0]).toMatchObject({ verdict: "waiting" });
    expect(await status("r1")).toBe("paying");
  });

  it("a refused transfer reported again does not hold back anyone's confirmation", async () => {
    await start();
    const network = source({ bad: { landed: { status: "failed" } }, t2: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 9 }] } });
    await reported("r1", "bad");
    expect((await auditPending(service.db, network, at(T0)))[0]).toMatchObject({ verdict: "refused" });
    // The same transfer reported for the same request again, and an honest payment behind it.
    await service.db.query("UPDATE requests SET status = 'paying', payer = 'GPAYER', payment_tx = 'bad', reserved_until = $1, quote = $2 WHERE id = 'r1'", [
      new Date(T0.getTime() + 600_000),
      JSON.stringify({ shares: "100", expiresAt: new Date(T0.getTime() + 120_000).toISOString() }),
    ]);
    await reported("r2", "t2");
    const verdicts = await auditPending(service.db, network, at(T0));
    expect(verdicts.map((verdict) => [verdict.id, verdict.verdict])).toEqual([["r1", "refused"], ["r2", "paid"]]);
    expect(await status("r2")).toBe("paid");
  });

  it("a payment it cannot read now waits, and the others go on", async () => {
    await start();
    const network = source({ t2: { outputs: [{ pk: PAYEE_KEY, amount: 100n, commitment: 9 }] } });
    const broken: AuditSource = { ...network, transaction: async (hash) => (hash === "t1" ? Promise.reject(new Error("unreadable")) : network.transaction(hash)) };
    await reported("r1", "t1");
    await reported("r2", "t2");
    const verdicts = await auditPending(service.db, broken, at(T0));
    expect(verdicts).toEqual([
      { id: "r1", transaction: "t1", verdict: "waiting", reason: "unreadable" },
      { id: "r2", transaction: "t2", verdict: "paid", commitment: hex(9).slice(2) },
    ]);
    expect([await status("r1"), await status("r2")]).toEqual(["paying", "paid"]);
  });

  it("leaves requests without a reported payment alone", async () => {
    await start();
    expect(await auditPending(service.db, source({}), at(T0))).toEqual([]);
  });
});
