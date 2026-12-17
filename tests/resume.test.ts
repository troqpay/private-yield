import { describe, expect, it } from "vitest";

import { PrivatePayError } from "../packages/sdk/src/client/errors.ts";
import { type Landing, landedPayment, memoryJournal, type PendingPayment } from "../packages/sdk/src/client/resume.ts";

const quote = { amount: "250.0000000", shares: "2499699662", expiresAt: "2026-12-17T22:00:00Z" };
const at = 1_797_000_000;
const sent = (hash: string, maxTime = at + 30) => ({ hash, maxTime, sentAt: at });

/** A clock that moves only when waited on, and a chain where some transactions show up after a few looks. */
function chain(states: Record<string, Landing[]>) {
  let time = at * 1000;
  const looks: string[] = [];
  return {
    looks,
    look: async ({ hash }: { hash: string }) => {
      looks.push(hash);
      const queue = states[hash] ?? ["missing"];
      return queue.length > 1 ? queue.shift()! : queue[0];
    },
    clock: { now: () => time, wait: async (ms: number) => void (time += ms) },
  };
}

describe("finishing a payment a closed tab left behind", () => {
  it("reports the transfer that landed", async () => {
    const { look, clock } = chain({ a: ["success"] });
    expect(await landedPayment({ quote, expected: 1, sent: [sent("a")] }, look, clock)).toBe("a");
  });

  it("pays again when the transfer failed or ran past its time bound", async () => {
    const failed = chain({ a: ["failed"] });
    expect(await landedPayment({ quote, expected: 1, sent: [sent("a")] }, failed.look, failed.clock)).toBeNull();
    const lost = chain({});
    expect(await landedPayment({ quote, expected: 1, sent: [sent("a")] }, lost.look, lost.clock)).toBeNull();
    expect(lost.clock.now() / 1000).toBeGreaterThan(at + 30);
  });

  it("waits for a transfer still on its way", async () => {
    const { look, clock, looks } = chain({ a: ["missing", "missing", "success"] });
    expect(await landedPayment({ quote, expected: 1, sent: [sent("a")] }, look, clock)).toBe("a");
    expect(looks).toHaveLength(3);
  });

  it("a transfer in two transactions paid only when both landed", async () => {
    const both = chain({ a: ["success"], b: ["success"] });
    expect(await landedPayment({ quote, expected: 2, sent: [sent("a"), sent("b")] }, both.look, both.clock)).toBe("b");
    // The tab closed after the first transaction: nothing reached the payee.
    const first = chain({ a: ["success"] });
    expect(await landedPayment({ quote, expected: 2, sent: [sent("a")] }, first.look, first.clock)).toBeNull();
    const second = chain({ a: ["success"], b: ["failed"] });
    expect(await landedPayment({ quote, expected: 2, sent: [sent("a"), sent("b")] }, second.look, second.clock)).toBeNull();
  });

  it("without the count, the last transaction that landed goes to the auditor", async () => {
    const { look, clock } = chain({ a: ["success"], b: ["failed"] });
    expect(await landedPayment({ quote, expected: null, sent: [sent("a"), sent("b")] }, look, clock)).toBe("a");
  });

  it("a transaction with no time bound is given up five minutes after it was sent", async () => {
    const { look, clock } = chain({});
    expect(await landedPayment({ quote, expected: 1, sent: [sent("a", 0)] }, look, clock)).toBeNull();
    expect(clock.now() / 1000).toBeGreaterThanOrEqual(at + 300);
  });

  it("refuses to pay again when the RPC no longer has the time the transfer was sent", async () => {
    const forgotten = async () => "forgotten" as Landing;
    await expect(landedPayment({ quote, expected: 1, sent: [sent("a")] }, forgotten)).rejects.toThrow(PrivatePayError);
    await expect(landedPayment({ quote, expected: 1, sent: [sent("a")] }, forgotten)).rejects.toMatchObject({ code: "PaymentUnknown" });
  });

  it("the journal keeps the attempt until it is removed", () => {
    const journal = memoryJournal();
    const pending: PendingPayment = { quote, expected: 1, sent: [sent("a")] };
    journal.setItem("k", JSON.stringify(pending));
    expect(JSON.parse(journal.getItem("k")!)).toEqual(pending);
    journal.removeItem("k");
    expect(journal.getItem("k")).toBeNull();
  });
});
