import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { accountRoutes } from "../src/accounts.ts";
import type { Chain } from "../src/chain.ts";
import { type Deployment, readDeployment } from "../src/config.ts";
import { usageRoutes } from "../src/usage.ts";
import { startService } from "./harness.ts";

const T0 = new Date("2026-12-17T20:00:00Z");
const troqpay = Keypair.random();
const reference = Keypair.random();
const base = readDeployment();
// The same rules, with member accounts whose keys the test holds.
const deployment: Deployment = {
  ...base,
  members: {
    ...base.members,
    members: [
      { id: "troqpay", name: "TroqPay", account: troqpay.publicKey() },
      { id: "reference-client", name: "Reference client", account: reference.publicKey() },
    ],
  },
};

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

async function start() {
  service = await startService({ deployment, routes: (parts) => [...usageRoutes(parts), ...accountRoutes(parts, {} as Chain)] });
  service.setClock(new Date(T0.getTime() + 3600_000));
  for (const [id, payee, payer, at] of [
    ["r1", "reference-client", "troqpay", T0],
    ["r2", "troqpay", "reference-client", new Date(T0.getTime() + 600_000)],
    ["r3", "reference-client", null, new Date(T0.getTime() - 40 * 86_400_000)],
  ] as const) {
    await service.db.query(
      "INSERT INTO requests (id, payee, member, amount, signed, expires_at, status, payer_member) VALUES ($1, 'G', $2, '1.0000000', '{}', $3, 'paid', $4)",
      [id, payee, at, payer],
    );
    await service.db.query(
      "INSERT INTO usage_events (request_id, transaction, payee_member, payer_member, amount, shares, pool_fee, rules, confirmed_at) VALUES ($1, $2, $3, $4, '1.0000000', '9', '100000', '2026-12-17', $5)",
      [id, `${id}-tx`, payee, payer, at],
    );
  }
  // TroqPay's customers hold 100 shares for the last half hour, the reference client's 300.
  await service.db.query(
    "INSERT INTO member_balances (ledger, closed_at, member, shares) VALUES (1, $1, 'troqpay', 100), (1, $1, 'reference-client', 300)",
    [new Date(T0.getTime() + 1800_000)],
  );
}

describe("a member's usage statement", () => {
  it("shows the member its payments of the last 30 days, its part of the fees and its weight in the vault fee", async () => {
    await start();
    const member = await service.signIn(troqpay);
    const { status, body } = await service.call("GET", "/v1/members/troqpay/usage", undefined, member.token);
    expect(status).toBe(200);
    expect(body.payments.map((payment: { request: string; role: string; memberPart: string }) => [payment.request, payment.role, payment.memberPart])).toEqual([
      ["r1", "payer", "40000"],
      ["r2", "payee", "20000"],
    ]);
    expect(body.totals).toEqual({ payments: 2, poolFees: "200000", memberPart: "60000" });
    // 100 of 400 shares, for the members' half of the vault fee: 12.5%.
    expect(body.vaultFee).toMatchObject({ memberWeight: 5000, fractionBps: 1250 });
  });

  it("answers CSV and takes a period", async () => {
    await start();
    const member = await service.signIn(reference);
    const response = await fetch(`${service.url}/v1/members/reference-client/usage?format=csv&from=2026-11-01T00:00:00Z&to=2026-12-17T20:05:00Z`, {
      headers: { Authorization: `Bearer ${member.token}` },
    });
    expect(response.headers.get("content-type")).toContain("text/csv");
    const lines = (await response.text()).trim().split("\n");
    expect(lines.slice(1).map((line) => line.split(",").slice(1, 3))).toEqual([
      ["r3", "payee"],
      ["r1", "payee"],
      ["", ""],
    ]);
  });

  it("is only for the member's own account", async () => {
    await start();
    const other = await service.signIn(reference);
    expect((await service.call("GET", "/v1/members/troqpay/usage", undefined, other.token)).body.error).toBe("NotTheMember");
    expect((await service.call("GET", "/v1/members/nobody/usage", undefined, other.token)).status).toBe(404);
    expect((await service.call("GET", "/v1/members/troqpay/usage")).status).toBe(401);
    expect((await service.call("GET", "/v1/members/reference-client/usage?from=nope", undefined, other.token)).body.error).toBe("BadDate");
  });
});
