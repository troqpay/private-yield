import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkMembers, type MembersFile, poolFeeParts, type Rules, rulesAt, shareSeconds, split, statement, statementCsv, type UsageEvent } from "../packages/sdk/src/index.ts";

const members = JSON.parse(readFileSync(new URL("../deployments/testnet/v2/members.json", import.meta.url), "utf8")) as MembersFile;
const RULES: Rules = members.rules[0];

/** A small deterministic generator, so a failure can be replayed. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state % below;
  };
}

describe("split", () => {
  it("always adds up to the total, never gives a part more than one unit off its exact share, in 5,000 sequences", () => {
    const next = random(17);
    for (let run = 0; run < 5000; run++) {
      const total = BigInt(next(2_000_000_000)) * BigInt(1 + next(3));
      const weights: [string, bigint][] = Array.from({ length: 1 + next(5) }, (_, index) => [`m${index}`, BigInt(next(10_001))]);
      if (weights.every(([, weight]) => weight === 0n)) weights[0][1] = 1n;
      const parts = split(total, weights);
      const sum = weights.reduce((acc, [, weight]) => acc + weight, 0n);
      expect(Object.values(parts).reduce((acc, part) => acc + part, 0n)).toBe(total);
      for (const [name, weight] of weights) {
        const floor = (total * weight) / sum;
        expect(parts[name] === floor || parts[name] === floor + 1n).toBe(true);
      }
    }
  });

  it("gives what is left over to the largest remainder, ties to the first name", () => {
    expect(split(10n, [["a", 1n], ["b", 1n], ["c", 1n]])).toEqual({ a: 4n, b: 3n, c: 3n });
    expect(split(100_000n, [["network", 4000n], ["payer", 4000n], ["payee", 2000n]])).toEqual({ network: 40_000n, payer: 40_000n, payee: 20_000n });
    expect(split(7n, [["a", 1n], ["b", 2n]])).toEqual({ a: 2n, b: 5n });
    expect(split(0n, [["a", 0n]])).toEqual({ a: 0n });
    expect(() => split(1n, [["a", 0n]])).toThrow("no weights");
  });
});

describe("the members file", () => {
  it("is valid: weights add up to 10,000 and each member has an account", () => {
    expect(checkMembers(members).members.map((member) => member.id)).toEqual(["troqpay", "reference-client"]);
    expect(rulesAt(members.rules, new Date("2026-12-17T12:00:00Z")).version).toBe("2026-12-17");
  });

  it("refuses weights that do not add up and versions out of order", () => {
    expect(() => checkMembers({ ...members, rules: [{ ...RULES, poolFee: { network: 5000, payerMember: 4000, payeeMember: 2000 } }] })).toThrow("does not add up");
    expect(() => checkMembers({ ...members, rules: [RULES, { ...RULES, version: "old", from: "2026-11-01T00:00:00Z" }] })).toThrow("in order");
    expect(() => rulesAt(members.rules, new Date("2026-11-01T00:00:00Z"))).toThrow("no rules in force");
  });

  it("accepts an app address over https, or http on this machine, and refuses anything else", () => {
    const withApp = (app: string) => ({ ...members, members: [{ ...members.members[0], app }] });
    expect(() => checkMembers(withApp("https://app.newbank.test/"))).not.toThrow();
    expect(() => checkMembers(withApp("http://127.0.0.1:5181/"))).not.toThrow();
    for (const bad of ["http://app.newbank.test/", "https://app.newbank.test", "https://app.newbank.test/?x=1", "javascript:alert(1)//", "not a url/"])
      expect(() => checkMembers(withApp(bad)), bad).toThrow("app must be an https address");
  });
});

const event = (change: Partial<UsageEvent> = {}): UsageEvent => ({
  request: "a".repeat(64),
  transaction: "b".repeat(64),
  payeeMember: "reference-client",
  payerMember: "troqpay",
  amount: "250.0000000",
  shares: "2499712334",
  poolFee: "100000",
  rules: RULES.version,
  confirmedAt: "2026-12-17T21:37:13Z",
  ...change,
});

describe("one payment's pool fee", () => {
  it("goes to the network, the payer's member and the payee's member by the rules", () => {
    expect(poolFeeParts(event(), RULES)).toEqual({ network: 40_000n, troqpay: 40_000n, "reference-client": 20_000n });
  });

  it("leaves an unknown payer's part to the network and joins both parts of one member", () => {
    expect(poolFeeParts(event({ payerMember: null }), RULES)).toEqual({ network: 80_000n, "reference-client": 20_000n });
    expect(poolFeeParts(event({ payerMember: "reference-client" }), RULES)).toEqual({ network: 40_000n, "reference-client": 60_000n });
  });
});

describe("balance over time", () => {
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 17) + seconds * 1000);
  it("counts each balance until the member's next sample, inside the window", () => {
    const samples = [
      { at: at(0), member: "troqpay", shares: 100n },
      { at: at(10), member: "troqpay", shares: 40n },
      { at: at(5), member: "reference-client", shares: 7n },
    ];
    expect(shareSeconds(samples, at(0), at(20))).toEqual({ troqpay: 100n * 10n + 40n * 10n, "reference-client": 7n * 15n });
    expect(shareSeconds(samples, at(12), at(20))).toEqual({ troqpay: 40n * 8n, "reference-client": 7n * 8n });
    expect(shareSeconds(samples, at(0), at(3))).toEqual({ troqpay: 300n, "reference-client": 0n });
  });
});

describe("a member's statement", () => {
  const second = event({ request: "c".repeat(64), transaction: "d".repeat(64), payeeMember: "troqpay", payerMember: "reference-client", amount: "100.0000000", shares: "999884935" });
  const input = { from: new Date("2026-12-17T00:00:00Z"), to: new Date("2026-12-18T00:00:00Z"), events: [event(), second], rules: members.rules, memberShareSeconds: 25n, poolShareSeconds: 100n };

  it("lists its payments with its part, and its weight in the vault fee", () => {
    const troqpay = statement({ ...input, member: "troqpay" });
    expect(troqpay.payments.map((payment) => [payment.role, payment.memberPart])).toEqual([["payer", "40000"], ["payee", "20000"]]);
    expect(troqpay.totals).toEqual({ payments: 2, poolFees: "200000", memberPart: "60000" });
    expect(troqpay.vaultFee.fractionBps).toBe(1250);
    const reference = statement({ ...input, member: "reference-client" });
    expect(reference.totals.memberPart).toBe("60000");
  });

  it("splits every fee completely between the network and the members", () => {
    const parts = [event(), second].map((item) => poolFeeParts(item, RULES));
    const total = parts.flatMap((part) => Object.values(part)).reduce((sum, part) => sum + part, 0n);
    expect(total).toBe(200_000n);
  });

  it("is also a CSV with a totals line", () => {
    const csv = statementCsv(statement({ ...input, member: "troqpay" })).trim().split("\n");
    expect(csv[0]).toBe("confirmed_at,request,role,amount_usdc,shares,pool_fee_shares,member_part_shares,transaction,rules");
    expect(csv).toHaveLength(4);
    expect(csv[3]).toBe("total,,,,,200000,60000,,");
  });
});
