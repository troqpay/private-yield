import { afterEach, describe, expect, it } from "vitest";

import { readDeployment } from "../../network/src/config.ts";
import { startService } from "../../network/test/harness.ts";
import { type AuditSource, auditPending, viewKeyOrder } from "../src/audit.ts";
import { memberBalances, recordBalances, UNATTRIBUTED } from "../src/balances.ts";

const deployment = readDeployment();
const POOL = deployment.settlement.pool;
const T0 = new Date("2026-12-17T20:00:00Z");
const hex = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const KEY_B = `0x${"ab".repeat(31)}01`;
const KEY_C = `0x${"cd".repeat(31)}02`;
const KEY_X = `0x${"ef".repeat(31)}03`;
const note = (key: string, amount: bigint, commitment: number) => ({ pk: viewKeyOrder(key), amount, commitment: hex(commitment) });
const metering = { rules: deployment.members.rules, poolFee: 100_000n };

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

describe("member balances from the view key", () => {
  const owners = new Map([
    [viewKeyOrder(KEY_B).slice(2), "reference-client"],
    [viewKeyOrder(KEY_C).slice(2), "troqpay"],
  ]);

  it("adds the notes a member's accounts receive and takes away the ones they spend", () => {
    const samples = memberBalances(
      [
        { ledger: 10, outputs: [note(KEY_X, 1000n, 1)] },
        { ledger: 11, inputs: [note(KEY_X, 1000n, 1)], outputs: [note(KEY_B, 250n, 2), note(KEY_X, 749n, 3)] },
        { ledger: 12, inputs: [note(KEY_B, 250n, 2)], outputs: [note(KEY_C, 100n, 4), note(KEY_B, 149n, 5)] },
        { ledger: 12, outputs: [note(KEY_C, 5n, 6)] },
      ],
      owners,
    );
    expect(samples).toEqual([
      { ledger: 10, member: UNATTRIBUTED, shares: 1000n },
      { ledger: 11, member: "reference-client", shares: 250n },
      { ledger: 11, member: UNATTRIBUTED, shares: 749n },
      { ledger: 12, member: "reference-client", shares: 149n },
      { ledger: 12, member: "troqpay", shares: 105n },
    ]);
  });
});

describe("metering in the auditor", () => {
  async function setUp() {
    service = await startService();
    await service.db.query("INSERT INTO accounts (account, note_key, leaf, status, member) VALUES ('GB', $1, 'l1', 'admitted', 'reference-client'), ('GC', $2, 'l2', 'admitted', 'troqpay')", [KEY_B, KEY_C]);
    const quote = JSON.stringify({ shares: "250", expiresAt: new Date(T0.getTime() + 120_000).toISOString() });
    await service.db.query(
      `INSERT INTO requests (id, payee, member, amount, signed, expires_at, status, payer, payer_member, reserved_until, quote, payment_tx, created_at)
       VALUES ('r1', 'GB', 'reference-client', '250.0000000', '{}', $1, 'paying', 'GA', 'troqpay', $2, $3, 't1', $4)`,
      [new Date(T0.getTime() + 86_400_000), new Date(T0.getTime() + 600_000), quote, T0],
    );
    const transacts = [
      { ledger: 100, outputs: [note(KEY_X, 1000n, 1)] },
      { ledger: 101, inputs: [note(KEY_X, 1000n, 1)], outputs: [note(KEY_B, 250n, 2), note(KEY_X, 749n, 3)] },
    ];
    const source: AuditSource = {
      transaction: async () => ({ status: "success", ledger: 101, closedAt: T0, contract: POOL, fn: "transact", commitments: [hex(2), hex(3)] }),
      transacts: async () => transacts,
      closedAt: async (ledger) => new Date(T0.getTime() + (ledger - 100) * 5000),
    };
    return { source, transacts };
  }

  it("writes one usage event per confirmed payment, with the rules the request kept", async () => {
    const { source } = await setUp();
    const confirmedAt = new Date(T0.getTime() + 30_000);
    expect((await auditPending(service.db, source, { pool: POOL, now: () => confirmedAt, metering }))[0].verdict).toBe("paid");
    await auditPending(service.db, source, { pool: POOL, now: () => confirmedAt, metering });
    const events = await service.db.query("SELECT * FROM usage_events");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      request_id: "r1",
      transaction: "t1",
      payee_member: "reference-client",
      payer_member: "troqpay",
      amount: "250.0000000",
      shares: "250",
      pool_fee: "100000",
      rules: "2026-12-17",
    });
    // A second event for the same request is refused by the table itself.
    await expect(
      service.db.query("INSERT INTO usage_events (request_id, transaction, payee_member, amount, shares, pool_fee, rules) VALUES ('r1', 't2', 'x', '1', '1', '1', 'v')"),
    ).rejects.toThrow();
  });

  it("records member balances once, with each ledger's close time", async () => {
    const { source, transacts } = await setUp();
    expect(await recordBalances(service.db, source)).toBe(3);
    expect(await recordBalances(service.db, source)).toBe(0);
    transacts.push({ ledger: 102, inputs: [note(KEY_B, 250n, 2)], outputs: [note(KEY_C, 100n, 4), note(KEY_B, 149n, 5)] });
    expect(await recordBalances(service.db, source)).toBe(2);
    const rows = await service.db.query<{ ledger: number; member: string; shares: string; closed_at: Date }>("SELECT * FROM member_balances ORDER BY ledger, member");
    expect(rows.map((row) => [row.ledger, row.member, row.shares])).toEqual([
      [100, UNATTRIBUTED, "1000"],
      [101, "reference-client", "250"],
      [101, UNATTRIBUTED, "749"],
      [102, "reference-client", "149"],
      [102, "troqpay", "100"],
    ]);
    expect(rows[4].closed_at).toEqual(new Date(T0.getTime() + 10_000));
  });
});
