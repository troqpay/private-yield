// A payment the SDK has sent and the network has not confirmed yet. Each
// transaction of the transfer is written down before it goes out, and kept
// until the request is paid, so neither a tab closed in the middle nor a
// payment the auditor refused for being late is ever paid twice: on the next
// try the SDK looks the transactions up and reports the one that paid, or pays
// again when none did.
import { PrivatePayError } from "./errors.ts";

/** Where the notes live: the page's localStorage by default. */
export interface Journal {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SentTransaction {
  hash: string;
  /** The transaction's time bound, in Unix seconds; 0 when it has none. */
  maxTime: number;
  /** When it was handed over, in Unix seconds. */
  sentAt: number;
}

export interface PendingPayment {
  quote: { amount: string; shares: string; expiresAt: string };
  /** How many transactions the transfer takes, when the estimate said. */
  expected: number | null;
  sent: SentTransaction[];
}

/** forgotten: sent before the oldest ledger the RPC still has, so it cannot say. */
export type Landing = "success" | "failed" | "missing" | "forgotten";

/** A transaction with no time bound is given up five minutes after it was sent. */
export const UNBOUNDED_WAIT_SECONDS = 300;

export const journalKey = (account: string, request: string) => `privatepay:payment:${account}:${request}`;

export function memoryJournal(): Journal {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/**
 * The transaction that paid, or null when the payment did not land and paying
 * again is safe. A transaction not found yet is waited for until its time
 * bound passes; after that it can no longer land. When the RPC no longer keeps
 * the time it was sent, nobody here can tell, and it refuses to pay again.
 */
export async function landedPayment(
  pending: PendingPayment,
  look: (sent: SentTransaction) => Promise<Landing>,
  clock: { now: () => number; wait: (ms: number) => Promise<void> } = { now: Date.now, wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
): Promise<string | null> {
  let last: string | null = null;
  let landed = 0;
  for (const sent of pending.sent) {
    const deadline = (sent.maxTime || sent.sentAt + UNBOUNDED_WAIT_SECONDS) + 5;
    let state = await look(sent);
    while (state === "missing" && clock.now() / 1000 <= deadline) {
      await clock.wait(2000);
      state = await look(sent);
    }
    if (state === "forgotten")
      throw new PrivatePayError("PaymentUnknown", "this payment was sent too long ago to check; ask who was to receive it before paying again");
    if (state === "success") {
      landed += 1;
      last = sent.hash;
    }
  }
  // A transfer can take more than one transaction, the payment being the last.
  // Fewer landed than it takes: the payment itself did not.
  if (pending.expected !== null && landed < pending.expected) return null;
  return last;
}
