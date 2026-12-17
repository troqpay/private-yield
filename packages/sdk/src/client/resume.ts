// A payment the SDK has sent but not yet reported to the network. Each
// transaction of the transfer is written down before it goes out, so a tab
// closed in the middle never pays twice: on the next try the SDK looks the
// transactions up and reports the one that paid, or pays again when none did.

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

export type Landing = "success" | "failed" | "missing";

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
 * bound passes; after that it can no longer land.
 */
export async function landedPayment(
  pending: PendingPayment,
  look: (hash: string) => Promise<Landing>,
  clock: { now: () => number; wait: (ms: number) => Promise<void> } = { now: Date.now, wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
): Promise<string | null> {
  let last: string | null = null;
  let landed = 0;
  for (const sent of pending.sent) {
    const deadline = (sent.maxTime || sent.sentAt + UNBOUNDED_WAIT_SECONDS) + 5;
    let state = await look(sent.hash);
    while (state === "missing" && clock.now() / 1000 <= deadline) {
      await clock.wait(2000);
      state = await look(sent.hash);
    }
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
