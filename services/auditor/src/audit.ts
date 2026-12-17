// The auditor's decision. For each reported payment it opens the transaction
// with the pool's view key and checks three things (SPEC 4.8): a new note is
// the payee's, it carries at least the quoted shares, and it has not settled
// another request. The transfer must also land before the quote ran out. Then
// the request is paid, or open again.
import { type Rules, rulesAt } from "../../../packages/sdk/src/revenue/index.ts";
import type { Db } from "../../network/src/db.ts";
import { markPaid, reopen } from "../../network/src/requests.ts";

/** A transaction as the network shows it. */
export interface Landed {
  status: "success" | "failed" | "missing";
  ledger?: number;
  closedAt?: Date;
  /** The contract and function it called, and the output commitments of the proof, 0x hex. */
  contract?: string;
  fn?: string;
  commitments?: string[];
}

export interface AuditedNote {
  /** Note public key as the view key shows it: 0x hex, bytes reversed from the registry's. */
  pk: string;
  amount: bigint;
  commitment: string;
}

/** One private transact, decrypted with the view key: the notes it made and the ones it spent. */
export interface AuditedTransact {
  ledger: number;
  outputs: AuditedNote[];
  inputs?: AuditedNote[];
}

export interface AuditSource {
  transaction(hash: string): Promise<Landed>;
  /** Every private transact of the pool so far, oldest first. */
  transacts(): Promise<AuditedTransact[]>;
  /** When a ledger closed. */
  closedAt(ledger: number): Promise<Date>;
}

/** What the auditor needs to meter a confirmed payment (SPEC 5.3). */
export interface Metering {
  rules: Rules[];
  /** The pool's fee per transaction, in share units. */
  poolFee: bigint;
}

export type Verdict =
  | { id: string; transaction: string; verdict: "paid"; commitment: string }
  | { id: string; transaction: string; verdict: "refused"; reason: string }
  | { id: string; transaction: string; verdict: "waiting"; reason: string };

const hex = (value: string) => value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
/** The registry keeps note keys in one byte order, the view key shows the other. */
export const viewKeyOrder = (noteKey: string) => `0x${Buffer.from(hex(noteKey), "hex").reverse().toString("hex")}`;

interface Pending {
  id: string;
  payee: string;
  member: string;
  payer_member: string | null;
  amount: string;
  created_at: Date;
  payment_tx: string;
  reserved_until: Date;
  quote: { shares: string; expiresAt: string };
  note_key: string | null;
}

export async function auditPending(db: Db, source: AuditSource, options: { pool: string; now?: () => Date; metering?: Metering }): Promise<Verdict[]> {
  const now = options.now ?? (() => new Date());
  const pending = await db.query<Pending>(
    `SELECT r.id, r.payee, r.member, r.payer_member, r.amount, r.created_at, r.payment_tx, r.reserved_until, r.quote, a.note_key
     FROM requests r LEFT JOIN accounts a ON a.account = r.payee
     WHERE r.status = 'paying' AND r.payment_tx IS NOT NULL ORDER BY r.created_at`,
  );
  if (!pending.length) return [];
  let transacts: AuditedTransact[] | null = null;
  const verdicts: Verdict[] = [];

  for (const row of pending) {
    // A payment that cannot be decided now waits for the next round, and never holds the others back.
    try {
      const verdict = await decide(row);
      if (verdict.verdict !== "waiting") await record(row, verdict);
      verdicts.push(verdict);
    } catch (error) {
      verdicts.push({ id: row.id, transaction: row.payment_tx, verdict: "waiting", reason: (error as Error).message });
    }
  }
  return verdicts;

  /** Writes a verdict. A payment refused once and reported again gets its latest verdict. */
  async function record(row: Pending, verdict: Exclude<Verdict, { verdict: "waiting" }>): Promise<void> {
    const commitment = verdict.verdict === "paid" ? verdict.commitment : null;
    const reason = verdict.verdict === "refused" ? verdict.reason : null;
    await db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO audits (request_id, transaction, verdict, reason, commitment) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (request_id, transaction) DO UPDATE SET verdict = $3, reason = $4, commitment = $5, audited_at = now()`,
        [row.id, row.payment_tx, verdict.verdict, reason, commitment],
      );
      if (verdict.verdict === "paid") {
        await markPaid(tx, row.id, row.payment_tx);
        // One usage event per confirmed payment, in the same transaction as the verdict.
        if (options.metering)
          await tx.query(
            `INSERT INTO usage_events (request_id, transaction, payee_member, payer_member, amount, shares, pool_fee, rules, confirmed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
            [
              row.id,
              row.payment_tx,
              row.member,
              row.payer_member,
              row.amount,
              row.quote.shares,
              options.metering.poolFee.toString(),
              rulesAt(options.metering.rules, row.created_at).version,
              now(),
            ],
          );
      } else await reopen(tx, row.id, row.payment_tx);
    });
  }

  async function decide(row: Pending): Promise<Verdict> {
    const base = { id: row.id, transaction: row.payment_tx };
    const refuse = (reason: string): Verdict => ({ ...base, verdict: "refused", reason });
    const landed = await source.transaction(row.payment_tx);
    if (landed.status === "missing") {
      // The payer reports only after the network confirms; still missing after the reservation means it never landed.
      return now() > row.reserved_until ? refuse("the transaction is not on the network") : { ...base, verdict: "waiting", reason: "not on the network yet" };
    }
    if (landed.status === "failed") return refuse("the transaction failed");
    if (landed.contract !== options.pool || landed.fn !== "transact") return refuse("not a private transfer on the network's pool");
    if (landed.closedAt! > new Date(row.quote.expiresAt)) return refuse("the quote had expired");
    if (!row.note_key) return refuse("the payee was not admitted by this network");

    transacts ??= await source.transacts();
    const commitments = new Set(landed.commitments!.map(hex));
    const opened = transacts.find((item) => item.ledger === landed.ledger && item.outputs.some((note) => commitments.has(hex(note.commitment))));
    if (!opened) return { ...base, verdict: "waiting", reason: "the auditor has not read this transaction yet" };

    const payee = hex(viewKeyOrder(row.note_key));
    const notes = opened.outputs.filter((note) => hex(note.pk) === payee);
    if (!notes.length) return refuse("no note for the payee");
    const enough = notes.filter((note) => note.amount >= BigInt(row.quote.shares));
    if (!enough.length) return refuse("less than the quoted shares");
    for (const note of enough) {
      const used = await db.query("SELECT 1 FROM audits WHERE commitment = $1", [hex(note.commitment)]);
      if (!used.length) return { ...base, verdict: "paid", commitment: hex(note.commitment) };
    }
    return refuse("the note already settled another request");
  }
}
