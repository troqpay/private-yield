// Each member's protected balance over time (SPEC 5.3), read with the view
// key: every note the pool makes adds to its owner's balance and every note it
// spends takes away. Owners are matched to the member whose app opened their
// account; the rest count as unattributed. The vault fee splits by it.
import { viewKeyOrder } from "./audit.ts";
import type { AuditedTransact, AuditSource } from "./audit.ts";
import type { Db } from "../../network/src/db.ts";

export const UNATTRIBUTED = "unattributed";

const key = (pk: string) => pk.toLowerCase().replace(/^0x/, "").padStart(64, "0");

/**
 * Member balances after each ledger with a transact, for the members whose
 * balance changed in it. `owners` maps note keys as the view key shows them to members.
 */
export function memberBalances(transacts: AuditedTransact[], owners: Map<string, string>): { ledger: number; member: string; shares: bigint }[] {
  const owner = (pk: string) => owners.get(key(pk)) ?? UNATTRIBUTED;
  const totals = new Map<string, bigint>();
  const samples: { ledger: number; member: string; shares: bigint }[] = [];
  const ordered = [...transacts].sort((a, b) => a.ledger - b.ledger);
  for (let index = 0; index < ordered.length; index++) {
    const { ledger } = ordered[index];
    const changed = new Set<string>();
    for (; index < ordered.length && ordered[index].ledger === ledger; index++) {
      for (const note of ordered[index].outputs) {
        const member = owner(note.pk);
        totals.set(member, (totals.get(member) ?? 0n) + note.amount);
        changed.add(member);
      }
      for (const note of ordered[index].inputs ?? []) {
        const member = owner(note.pk);
        totals.set(member, (totals.get(member) ?? 0n) - note.amount);
        changed.add(member);
      }
    }
    index--;
    for (const member of [...changed].sort()) samples.push({ ledger, member, shares: totals.get(member)! });
  }
  return samples;
}

/** Writes the samples of ledgers not recorded yet, with each ledger's close time. Returns how many. */
export async function recordBalances(db: Db, source: AuditSource): Promise<number> {
  const accounts = await db.query<{ note_key: string; member: string | null }>("SELECT note_key, member FROM accounts WHERE status = 'admitted'");
  const owners = new Map(accounts.map((account) => [key(viewKeyOrder(account.note_key)), account.member ?? UNATTRIBUTED]));
  const [{ last }] = await db.query<{ last: number | null }>("SELECT max(ledger) AS last FROM member_balances");
  const fresh = memberBalances(await source.transacts(), owners).filter((sample) => last === null || sample.ledger > last);
  const ledgers = [...new Set(fresh.map((sample) => sample.ledger))];
  for (const ledger of ledgers) {
    const closedAt = await source.closedAt(ledger);
    // A ledger's samples go in together: the next reading starts after the last ledger recorded.
    await db.transaction(async (tx) => {
      for (const sample of fresh.filter((candidate) => candidate.ledger === ledger))
        await tx.query("INSERT INTO member_balances (ledger, closed_at, member, shares) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
          ledger,
          closedAt,
          sample.member,
          sample.shares.toString(),
        ]);
    });
  }
  return fresh.length;
}
