// What anyone can read or ask without being a member: the deployment the SDK
// needs, test funds for a new account, and the neutral page of a request.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Networks, type Operation, Transaction } from "@stellar/stellar-sdk";

import type { Member } from "../../../packages/sdk/src/revenue/index.ts";
import type { AppParts } from "./app.ts";
import { escapeHtml, HttpError, type Route } from "./http.ts";
import { statusOf } from "./requests.ts";

/** Blend's testnet faucet: trustlines and 1,000 test USDC (with BLND, wETH and wBTC), signed by the issuer. */
export const BLEND_FAUCET = "https://ewqw4hx7oa.execute-api.us-east-1.amazonaws.com";

export interface MemberApp {
  name: string;
  /** Opens a request: `${url}#/pay/${id}`. */
  url: string;
}

/**
 * The apps a payer can pick on a request's page: each member in members.json
 * with an app address, in the file's order. `urls` points members at other
 * addresses, for runs on one machine.
 */
export function memberApps(members: Member[], urls: Record<string, string> = {}): MemberApp[] {
  return members.flatMap((member) => {
    const url = urls[member.id] ?? member.app;
    return url ? [{ name: member.name, url }] : [];
  });
}

/**
 * Checks a faucet transaction before a wallet signs it: only trustlines for the
 * account and payments into it. Anything else could spend the account's money.
 */
export function checkFaucetEnvelope(envelope: string, account: string): Transaction {
  const transaction = new Transaction(envelope, Networks.TESTNET);
  const own = (operation: Operation) => (operation.source ?? transaction.source) === account;
  for (const operation of transaction.operations) {
    if (operation.type === "changeTrust" && own(operation)) continue;
    if (operation.type === "payment" && !own(operation) && operation.destination === account) continue;
    throw new Error(`the faucet transaction has an operation that is not for ${account}: ${operation.type}`);
  }
  if (transaction.source === account) throw new Error("the faucet transaction would be paid by the account");
  return transaction;
}

export function publicRoutes({ db, deployment, now }: AppParts, options: { appUrls?: Record<string, string>; faucet?: (account: string) => Promise<string> } = {}): Route[] {
  const apps = memberApps(deployment.members.members, options.appUrls);
  const read = (file: string) => JSON.parse(readFileSync(join(deployment.dir, file), "utf8"));
  const config = { deployments: read("deployments.json"), circuits: read("circuits.json") };
  const faucet =
    options.faucet ??
    (async (account: string) => {
      const response = await fetch(`${BLEND_FAUCET}/getAssets?userId=${account}`);
      if (!response.ok) throw new HttpError(502, "FaucetFailed", `the testnet faucet answered ${response.status}`);
      return (await response.text()).trim();
    });

  const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title><link rel="icon" href="data:,">
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; background: #f4f5f7; color: #111; }
  main { max-width: 420px; margin: 0 auto; padding: 40px 20px; }
  .card { background: #fff; border-radius: 16px; padding: 28px 24px; box-shadow: 0 1px 3px rgba(0,0,0,.08); }
  .label { color: #666; font-size: 14px; margin: 0 0 4px; }
  .amount { font-size: 36px; font-weight: 650; margin: 0 0 20px; letter-spacing: -0.02em; }
  dl { display: grid; grid-template-columns: auto 1fr; gap: 10px 16px; margin: 0 0 24px; font-size: 15px; }
  dt { color: #666; } dd { margin: 0; text-align: right; overflow-wrap: anywhere; }
  .ok { color: #0a7d32; } .off { color: #a3261b; }
  a.button { display: block; text-align: center; background: #111; color: #fff; text-decoration: none; padding: 14px; border-radius: 12px; font-weight: 600; margin-top: 10px; }
  a.button.secondary { background: #fff; color: #111; border: 1px solid #ddd; }
  footer { color: #888; font-size: 13px; text-align: center; margin-top: 20px; }
</style></head><body><main>${body}<footer>Stellar testnet. Test funds only.</footer></main></body></html>`;

  return [
    { method: "GET", path: "/v1/deployment", auth: false, handle: async () => ({ body: config }) },
    {
      method: "POST",
      path: "/v1/faucet",
      auth: true,
      handle: async (ctx) => {
        const envelope = await faucet(ctx.account);
        try {
          checkFaucetEnvelope(envelope, ctx.account);
        } catch (error) {
          throw new HttpError(502, "FaucetFailed", (error as Error).message);
        }
        return { body: { envelope } };
      },
    },
    {
      method: "GET",
      path: "/r/{id}",
      auth: false,
      handle: async (ctx) => {
        const [row] = /^[0-9a-f]{64}$/.test(ctx.params.id) ? await db.query<any>("SELECT * FROM requests WHERE id = $1", [ctx.params.id]) : [];
        if (!row) return { status: 404, html: page("Request not found", `<div class="card"><p class="amount">Not found</p><p>This payment request does not exist.</p></div>`) };
        const { request } = row.signed;
        const status = statusOf(row, now());
        const open = status === "open";
        const amount = Number(request.amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 7 });
        const until = new Date(request.expiresAt).toUTCString().replace(" GMT", " UTC");
        const shown: Record<string, string> = { open: "Open", paying: "Being paid", paid: "Paid", cancelled: "Cancelled", expired: "Expired" };
        const buttons = open
          ? apps
              .map((app, index) => `<a class="button${index ? " secondary" : ""}" href="${escapeHtml(`${app.url}#/pay/${row.id}`)}">Pay with ${escapeHtml(app.name)}</a>`)
              .join("")
          : "";
        return {
          html: page(
            `Payment request from ${request.payee.name}`,
            `<div class="card">
  <p class="label">${escapeHtml(request.payee.name)} asks you to pay</p>
  <p class="amount">${escapeHtml(amount)} USDC</p>
  <dl>
    <dt>To</dt><dd>${escapeHtml(request.payee.name)}, ${escapeHtml(request.payee.country)}</dd>
    <dt>Reference</dt><dd>${escapeHtml(request.reference)}</dd>
    <dt>Valid until</dt><dd>${escapeHtml(until)}</dd>
    <dt>Status</dt><dd class="${open ? "ok" : "off"}">${escapeHtml(shown[status])}</dd>
    <dt>Signature</dt><dd class="ok">Checked: signed by the payee's account</dd>
  </dl>
  ${buttons}
</div>`,
          ),
        };
      },
    },
  ];
}
