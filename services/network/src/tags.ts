// Umbu tags and the requests sent to them.
//
// A tag (`@atlas`) is the name an account picks so a payee can send it a
// request: the request then shows in the list of that account, in whichever
// member's app it uses, and the payer approves it there. Sending to a tag
// tells the payee nothing about the account behind it. A payer can decline a
// request and block its payee, and a request from a payee it never paid comes
// marked as a new contact. The request stays payable from its link as before.
import { parseTag } from "../../../packages/sdk/src/tags.ts";
import { type AppParts, ownAccount } from "./app.ts";
import { HttpError, type Route } from "./http.ts";
import { ID, type RequestRow, statusOf, viewOf } from "./requests.ts";

/** How many requests one payee can send to tags in a day. */
export const SENDS_PER_DAY = 100;
/** The most requests a list shows, newest first. */
export const LIST_SIZE = 50;

const BAD_TAG = "a tag is 3 to 20 lowercase letters, digits or _, starting with a letter";

export function tagRoutes({ db, now }: AppParts): Route[] {
  const find = async (id: string) => {
    if (!ID.test(id)) throw new HttpError(404, "NotFound", "no such request");
    const [row] = await db.query<RequestRow>("SELECT * FROM requests WHERE id = $1", [id]);
    if (!row) throw new HttpError(404, "NotFound", "no such request");
    return row;
  };
  const tagOf = async (account: string) => (await db.query<{ tag: string }>("SELECT tag FROM tags WHERE account = $1", [account]))[0]?.tag ?? null;

  const read: Route = {
    method: "GET",
    path: "/v1/accounts/{account}/tag",
    auth: true,
    handle: async (ctx) => {
      const account = ownAccount(ctx, ctx.params.account);
      return { body: { account, tag: await tagOf(account) } };
    },
  };

  const choose: Route = {
    method: "POST",
    path: "/v1/accounts/{account}/tag",
    auth: true,
    handle: async (ctx) => {
      const account = ownAccount(ctx, ctx.params.account);
      const tag = parseTag(((await ctx.body()) as { tag?: unknown } | null)?.tag);
      if (!tag) throw new HttpError(400, "BadTag", BAD_TAG);
      const admitted = await db.query("SELECT 1 FROM accounts WHERE account = $1 AND status = 'admitted' AND blocked_at IS NULL", [account]);
      if (!admitted.length) throw new HttpError(409, "NotAdmitted", "activate the account before choosing a tag");
      try {
        // A new tag replaces the account's old one, which anyone can then take.
        await db.query("INSERT INTO tags (tag, account) VALUES ($1, $2) ON CONFLICT (account) DO UPDATE SET tag = EXCLUDED.tag, created_at = now()", [tag, account]);
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new HttpError(409, "TagTaken", "another account has this tag");
        throw error;
      }
      return { body: { account, tag } };
    },
  };

  const release: Route = {
    method: "POST",
    path: "/v1/accounts/{account}/tag/release",
    auth: true,
    handle: async (ctx) => {
      const account = ownAccount(ctx, ctx.params.account);
      await db.query("DELETE FROM tags WHERE account = $1", [account]);
      return { body: { account, tag: null } };
    },
  };

  const send: Route = {
    method: "POST",
    path: "/v1/requests/{id}/send",
    auth: true,
    handle: async (ctx) => {
      const row = await find(ctx.params.id);
      ownAccount(ctx, row.payee);
      const tag = parseTag(((await ctx.body()) as { to?: unknown } | null)?.to);
      if (!tag) throw new HttpError(400, "BadTag", BAD_TAG);
      const at = now();
      const status = statusOf(row, at);
      if (status !== "open") throw new HttpError(409, status === "expired" ? "Expired" : status === "paid" ? "Paid" : status === "cancelled" ? "Cancelled" : "Conflict", `the request is ${status}`);
      const payee = await db.query("SELECT 1 FROM accounts WHERE account = $1 AND status = 'admitted' AND blocked_at IS NULL", [row.payee]);
      if (!payee.length) throw new HttpError(409, "PayeeNotAdmitted", "this account can no longer ask to be paid");
      const [holder] = await db.query<{ account: string }>("SELECT account FROM tags WHERE tag = $1", [tag]);
      if (!holder) throw new HttpError(404, "UnknownTag", "no account has this tag");
      if (holder.account === row.payee) throw new HttpError(409, "OwnRequest", "a request cannot be sent to its payee");
      if (row.sent_to === holder.account) return { body: { id: row.id, sentTo: tag } };
      const [{ count }] = await db.query<{ count: number }>("SELECT count(*)::int AS count FROM requests WHERE payee = $1 AND sent_at > $2", [
        row.payee,
        new Date(at.getTime() - 86_400_000),
      ]);
      if (count >= SENDS_PER_DAY) throw new HttpError(429, "TooManySent", `a payee can send ${SENDS_PER_DAY} requests a day`);
      // One request goes to one tag. Whether the payer blocked this payee is not told.
      const sent = await db.query("UPDATE requests SET sent_to = $2, sent_at = $3 WHERE id = $1 AND sent_to IS NULL RETURNING id", [row.id, holder.account, at]);
      if (!sent.length) throw new HttpError(409, "AlreadySent", "this request was sent to another tag; make a new request");
      return { status: 201, body: { id: row.id, sentTo: tag } };
    },
  };

  const list: Route = {
    method: "GET",
    path: "/v1/accounts/{account}/requests",
    auth: true,
    handle: async (ctx) => {
      const account = ownAccount(ctx, ctx.params.account);
      const at = now();
      const rows = await db.query<RequestRow & { new_contact: boolean }>(
        `SELECT r.*, NOT EXISTS (SELECT 1 FROM requests p WHERE p.payee = r.payee AND p.payer = $1 AND p.status = 'paid') AS new_contact
         FROM requests r
         WHERE r.sent_to = $1 AND r.declined_at IS NULL AND r.status IN ('open', 'paying') AND r.expires_at > $2
           AND NOT EXISTS (SELECT 1 FROM blocked_payees b WHERE b.account = $1 AND b.payee = r.payee)
         ORDER BY r.sent_at DESC LIMIT ${LIST_SIZE}`,
        [account, at],
      );
      // Someone else paying it from the link takes it off the list.
      const shown = rows.filter((row) => {
        const status = statusOf(row, at);
        return status === "open" || (status === "paying" && row.payer === account);
      });
      return { body: { requests: shown.map((row) => ({ ...viewOf(row, at), sentAt: row.sent_at!.toISOString(), newContact: row.new_contact })) } };
    },
  };

  const decline: Route = {
    method: "POST",
    path: "/v1/requests/{id}/decline",
    auth: true,
    handle: async (ctx) => {
      const row = await find(ctx.params.id);
      if (row.sent_to !== ctx.account) throw new HttpError(403, "NotSentToYou", "only the account a request was sent to can decline it");
      const block = ((await ctx.body().catch(() => ({}))) as { block?: unknown } | null)?.block === true;
      await db.query("UPDATE requests SET declined_at = $2 WHERE id = $1 AND declined_at IS NULL", [row.id, now()]);
      if (block) await db.query("INSERT INTO blocked_payees (account, payee) VALUES ($1, $2) ON CONFLICT DO NOTHING", [ctx.account, row.payee]);
      return { body: { id: row.id, declined: true, blocked: block } };
    },
  };

  return [read, choose, release, send, list, decline];
}
