// A member's usage statement (SPEC 5.3): its confirmed payments, its part of
// their pool fees and its weight in the vault fee, in JSON or CSV. Only the
// member's own account (members.json) can read it.
import { type BalanceSample, NETWORK, shareSeconds, statement, statementCsv, type UsageEvent } from "../../../packages/sdk/src/revenue/index.ts";
import type { AppParts } from "./app.ts";
import { HttpError, type Route } from "./http.ts";

interface EventRow {
  request_id: string;
  transaction: string;
  payee_member: string;
  payer_member: string | null;
  amount: string;
  shares: string;
  pool_fee: string;
  rules: string;
  confirmed_at: Date;
}

const DAY = 86_400_000;
const seconds = (date: Date) => date.toISOString().replace(/\.[0-9]{3}Z$/, "Z");

export function usageRoutes({ db, deployment, now }: AppParts): Route[] {
  const usage: Route = {
    method: "GET",
    path: "/v1/members/{member}/usage",
    auth: true,
    handle: async (ctx) => {
      const member = deployment.members.members.find((known) => known.id === ctx.params.member);
      if (!member || ctx.params.member === NETWORK) throw new HttpError(404, "NotFound", "no such member");
      if (ctx.account !== member.account) throw new HttpError(403, "NotTheMember", "sign in with the member's account to read its statement");
      const query = new URL(ctx.request.url ?? "/", "http://service").searchParams;
      const date = (name: string, fallback: Date) => {
        const value = query.get(name);
        if (value === null) return fallback;
        const parsed = new Date(value);
        if (Number.isNaN(parsed.getTime())) throw new HttpError(400, "BadDate", `${name} is not a date`);
        return parsed;
      };
      const to = date("to", now());
      const from = date("from", new Date(to.getTime() - 30 * DAY));
      if (from >= to) throw new HttpError(400, "BadPeriod", "from must come before to");

      const rows = await db.query<EventRow>(
        `SELECT * FROM usage_events WHERE confirmed_at >= $1 AND confirmed_at < $2 AND (payee_member = $3 OR payer_member = $3) ORDER BY confirmed_at, request_id`,
        [from, to, member.id],
      );
      const events: UsageEvent[] = rows.map((row) => ({
        request: row.request_id,
        transaction: row.transaction,
        payeeMember: row.payee_member,
        payerMember: row.payer_member,
        amount: row.amount,
        shares: row.shares,
        poolFee: row.pool_fee,
        rules: row.rules,
        confirmedAt: seconds(row.confirmed_at),
      }));
      // Balances up to the end of the period; the last one before it still counts from `from`.
      const samples = (await db.query<{ closed_at: Date; member: string; shares: string }>("SELECT closed_at, member, shares FROM member_balances WHERE closed_at < $1", [to])).map(
        (row): BalanceSample => ({ at: row.closed_at, member: row.member, shares: BigInt(row.shares) }),
      );
      const time = shareSeconds(samples, from, to);
      const result = statement({
        member: member.id,
        from,
        to,
        events,
        rules: deployment.members.rules,
        memberShareSeconds: time[member.id] ?? 0n,
        poolShareSeconds: Object.values(time).reduce((sum, value) => sum + value, 0n),
      });
      return query.get("format") === "csv" ? { csv: statementCsv(result) } : { body: result };
    },
  };
  return [usage];
}
