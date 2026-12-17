// The network receipt of a paid request (SPEC 4.8): what the auditor
// confirmed, signed with the network's receipt key. Only the request's payee
// and payer can fetch it; they share it as they see fit, and anyone checks it
// with the key in /.well-known/privatepay.json.
import { type NetworkReceipt, RECEIPT_TYPE, signReceipt } from "../../../packages/sdk/src/receipts/index.ts";
import { PROFILE, type SignedRequest } from "../../../packages/sdk/src/requests/index.ts";
import type { MessageSigner } from "../../../packages/sdk/src/signing.ts";
import type { AppParts } from "./app.ts";
import { HttpError, type Route } from "./http.ts";

export interface ReceiptSigner {
  address: string;
  sign: MessageSigner;
}

interface PaidRow {
  id: string;
  payee: string;
  payer: string | null;
  signed: SignedRequest;
  status: string;
  quote: { shares?: string } | null;
  payment_tx: string | null;
  paid_at: Date | null;
  commitment: string | null;
}

const seconds = (date: Date) => date.toISOString().replace(/\.[0-9]{3}Z$/, "Z");

export function receiptRoutes({ db, deployment }: AppParts, signer: ReceiptSigner | null): Route[] {
  const receipt: Route = {
    method: "GET",
    path: "/v1/requests/{id}/receipt",
    auth: true,
    handle: async (ctx) => {
      if (!/^[0-9a-f]{64}$/.test(ctx.params.id)) throw new HttpError(404, "NotFound", "no such request");
      const [row] = await db.query<PaidRow>(
        `SELECT r.id, r.payee, r.payer, r.signed, r.status, r.quote, r.payment_tx, r.paid_at, a.commitment
         FROM requests r LEFT JOIN audits a ON a.request_id = r.id AND a.transaction = r.payment_tx AND a.verdict = 'paid'
         WHERE r.id = $1`,
        [ctx.params.id],
      );
      if (!row) throw new HttpError(404, "NotFound", "no such request");
      if (ctx.account !== row.payee && ctx.account !== row.payer) throw new HttpError(403, "NotAParty", "only the payee and the payer get the receipt");
      if (row.status !== "paid" || !row.payment_tx || !row.paid_at || !row.commitment || !row.quote?.shares) throw new HttpError(409, "NotPaid", "the request is not paid yet");
      if (!signer) throw new HttpError(503, "NoReceiptKey", "this network does not sign receipts right now");
      const request = row.signed.request;
      const body: NetworkReceipt = {
        profile: PROFILE,
        type: RECEIPT_TYPE,
        network: deployment.settlement.network,
        request: row.id,
        member: request.member,
        payee: row.payee,
        payeeName: request.payee.name,
        amount: request.amount,
        currency: request.currency,
        reference: request.reference,
        pool: request.settlement.pool,
        transaction: row.payment_tx,
        // The auditor keeps it as 64 hex digits; the receipt writes it as SPP does.
        commitment: `0x${row.commitment.replace(/^0x/, "")}`,
        shares: row.quote.shares,
        paidAt: seconds(row.paid_at),
        issuer: signer.address,
      };
      return { body: await signReceipt(body, signer.sign) };
    },
  };
  return [receipt];
}
