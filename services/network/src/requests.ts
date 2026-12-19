// Payment requests and their states (SPEC 4.3 and 4.6).
//
//   open → paying → paid
//            └→ open (nothing reported in 10 minutes)
//   open → expired (computed from expiresAt)
//   open → cancelled
//
// Every change is one conditional UPDATE, so two payers or a payer and the
// payee racing each other cannot both win.
import { encodeSignedRequest, RequestError, type SignedRequest, sharesFor, toUnits, verifyRequest } from "../../../packages/sdk/src/requests/index.ts";
import { type AppParts, ownAccount } from "./app.ts";
import type { Db } from "./db.ts";
import { type Context, HttpError, type Route } from "./http.ts";

export const RESERVATION_SECONDS = 10 * 60;
export const QUOTE_SECONDS = 2 * 60;

export interface Prices {
  /** The vault's share supply and what it redeems for, net of fees. */
  current(): Promise<{ supply: bigint; funds: bigint; ledger: number }>;
}

export interface RequestRow {
  id: string;
  payee: string;
  amount: string;
  signed: SignedRequest;
  expires_at: Date;
  status: "open" | "paying" | "paid" | "cancelled";
  payer: string | null;
  reserved_until: Date | null;
  quote: Record<string, string> | null;
  payment_tx: string | null;
  paid_at: Date | null;
  sent_to: string | null;
  sent_at: Date | null;
  declined_at: Date | null;
}

export type RequestStatus = "open" | "paying" | "paid" | "cancelled" | "expired";

export function statusOf(row: RequestRow, now: Date): RequestStatus {
  if (row.status === "paid" || row.status === "cancelled") return row.status;
  if (row.status === "paying" && (row.payment_tx || (row.reserved_until && row.reserved_until > now))) return "paying";
  return now >= row.expires_at ? "expired" : "open";
}

/** What the network shows of a request: never who it was sent to or who pays it. */
export function viewOf(row: RequestRow, at: Date) {
  return {
    id: row.id,
    status: statusOf(row, at),
    request: row.signed,
    link: encodeSignedRequest(row.signed),
    paidAt: row.paid_at?.toISOString() ?? null,
  };
}

export const ID = /^[0-9a-f]{64}$/;
const TX = /^[0-9a-f]{64}$/;

/** Marks a reported payment as paid. The auditor calls it once it has checked the transaction. */
export async function markPaid(db: Db, id: string, transaction: string): Promise<boolean> {
  return (await db.query("UPDATE requests SET status = 'paid', paid_at = now() WHERE id = $1 AND payment_tx = $2 AND status = 'paying' RETURNING id", [id, transaction])).length === 1;
}

/** Opens a request again after the auditor refused its payment. */
export async function reopen(db: Db, id: string, transaction: string): Promise<boolean> {
  const sql = "UPDATE requests SET status = 'open', payer = NULL, reserved_until = NULL, quote = NULL, payment_tx = NULL WHERE id = $1 AND payment_tx = $2 AND status = 'paying' RETURNING id";
  return (await db.query(sql, [id, transaction])).length === 1;
}

export function requestRoutes({ db, deployment, now }: AppParts, prices: Prices): Route[] {
  const find = async (id: string) => {
    if (!ID.test(id)) throw new HttpError(404, "NotFound", "no such request");
    const [row] = await db.query<RequestRow>("SELECT * FROM requests WHERE id = $1", [id]);
    if (!row) throw new HttpError(404, "NotFound", "no such request");
    return row;
  };
  const view = (row: RequestRow) => viewOf(row, now());
  const knownMember = (member: unknown) => deployment.members.members.some((known) => known.id === member);
  const admitted = async (account: string) =>
    (await db.query("SELECT 1 FROM accounts WHERE account = $1 AND status = 'admitted' AND blocked_at IS NULL", [account])).length === 1;
  /** Why a conditional change did not happen. */
  const refusal = (row: RequestRow, ctx: Context) => {
    const status = statusOf(row, now());
    if (status === "paying" && row.payer !== ctx.account) return new HttpError(409, "Reserved", "someone else is paying this request");
    if (status === "paying") return new HttpError(409, "PaymentReported", "the payment was reported; wait for the confirmation");
    return new HttpError(409, status === "expired" ? "Expired" : status === "paid" ? "Paid" : status === "cancelled" ? "Cancelled" : "Conflict", `the request is ${status}`);
  };

  const publish: Route = {
    method: "POST",
    path: "/v1/requests",
    auth: true,
    handle: async (ctx) => {
      const body = await ctx.body();
      let checked;
      try {
        checked = verifyRequest(body, deployment.settlement, now());
      } catch (error) {
        if (error instanceof RequestError) throw new HttpError(400, error.code, error.message);
        throw error;
      }
      const { id, request } = checked;
      ownAccount(ctx, request.payee.account);
      if (!knownMember(request.member)) throw new HttpError(400, "UnknownMember", "member is not a member of this network");
      if (!(await admitted(request.payee.account))) throw new HttpError(409, "PayeeNotAdmitted", "activate the account before asking to be paid");
      const signed = body as SignedRequest;
      const inserted = await db.query(
        "INSERT INTO requests (id, payee, member, amount, signed, expires_at, status) VALUES ($1, $2, $3, $4, $5, $6, 'open') ON CONFLICT DO NOTHING RETURNING id",
        [id, request.payee.account, request.member, request.amount, JSON.stringify({ request: signed.request, signature: signed.signature }), request.expiresAt],
      );
      return { status: inserted.length ? 201 : 200, body: view(await find(id)) };
    },
  };

  const get: Route = { method: "GET", path: "/v1/requests/{id}", auth: false, handle: async (ctx) => ({ body: view(await find(ctx.params.id)) }) };

  const cancel: Route = {
    method: "POST",
    path: "/v1/requests/{id}/cancel",
    auth: true,
    handle: async (ctx) => {
      const row = await find(ctx.params.id);
      ownAccount(ctx, row.payee);
      const done = await db.query(
        `UPDATE requests SET status = 'cancelled', payer = NULL, reserved_until = NULL, quote = NULL
         WHERE id = $1 AND expires_at > $2 AND (status = 'open' OR (status = 'paying' AND payment_tx IS NULL AND reserved_until <= $2)) RETURNING id`,
        [row.id, now()],
      );
      if (!done.length) throw refusal(row, ctx);
      return { body: view(await find(row.id)) };
    },
  };

  const quote: Route = {
    method: "POST",
    path: "/v1/requests/{id}/quote",
    auth: true,
    handle: async (ctx) => {
      const row = await find(ctx.params.id);
      if (row.payee === ctx.account) throw new HttpError(409, "OwnRequest", "a request cannot be paid by its payee");
      // The member whose app pays, for the revenue split. Optional; an unknown one is refused.
      const { member = null } = ((await ctx.body().catch(() => ({}))) ?? {}) as { member?: unknown };
      if (member !== null && !knownMember(member)) throw new HttpError(400, "UnknownMember", "member is not a member of this network");
      if (!(await admitted(ctx.account))) throw new HttpError(409, "PayerNotAdmitted", "activate the account before paying");
      const status = statusOf(row, now());
      if (status !== "open" && !(status === "paying" && row.payer === ctx.account && !row.payment_tx)) throw refusal(row, ctx);
      const price = await prices.current();
      const at = now();
      const shares = sharesFor(toUnits(row.amount), price.supply, price.funds);
      const offer = {
        amount: row.amount,
        shares: shares.toString(),
        supply: price.supply.toString(),
        funds: price.funds.toString(),
        ledger: String(price.ledger),
        quotedAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + QUOTE_SECONDS * 1000).toISOString(),
      };
      const reservedUntil = new Date(at.getTime() + RESERVATION_SECONDS * 1000);
      const reserved = await db.query(
        `UPDATE requests SET status = 'paying', payer = $2, reserved_until = $3, quote = $4, payer_member = $6
         WHERE id = $1 AND expires_at > $5 AND payment_tx IS NULL
           AND (status = 'open' OR (status = 'paying' AND (payer = $2 OR reserved_until <= $5))) RETURNING id`,
        [row.id, ctx.account, reservedUntil, JSON.stringify(offer), at, member],
      );
      if (!reserved.length) throw refusal(await find(row.id), ctx);
      return { body: { id: row.id, status: "paying", reservedUntil: reservedUntil.toISOString(), quote: offer } };
    },
  };

  const payment: Route = {
    method: "POST",
    path: "/v1/requests/{id}/payment",
    auth: true,
    handle: async (ctx) => {
      const row = await find(ctx.params.id);
      const { transaction } = (await ctx.body()) as { transaction?: unknown };
      if (typeof transaction !== "string" || !TX.test(transaction)) throw new HttpError(400, "BadTransaction", "transaction is a 64-digit hex hash");
      if (row.payer === ctx.account && row.payment_tx === transaction) return { body: { id: row.id, status: statusOf(row, now()), transaction } };
      // Only the payer the network relayed the transfer for can settle a request with it.
      if (!(await db.query("SELECT 1 FROM relayed WHERE transaction = $1 AND account = $2", [transaction, ctx.account])).length)
        throw new HttpError(409, "NotRelayed", "the network did not relay this transaction for this account");
      let reported;
      try {
        reported = await db.query(
          `UPDATE requests SET payment_tx = $3 WHERE id = $1 AND payer = $2 AND status = 'paying' AND payment_tx IS NULL AND reserved_until > $4 RETURNING id`,
          [row.id, ctx.account, transaction, now()],
        );
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new HttpError(409, "TransactionUsed", "this transaction already paid another request");
        throw error;
      }
      if (!reported.length) {
        if (row.payer !== ctx.account || statusOf(row, now()) !== "paying") throw new HttpError(409, "NotReserved", "ask for a quote first; the reservation lasts 10 minutes");
        throw refusal(row, ctx);
      }
      return { status: 202, body: { id: row.id, status: "paying", transaction } };
    },
  };

  return [publish, get, cancel, quote, payment];
}
