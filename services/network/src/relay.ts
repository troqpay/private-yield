// The relayer: it signs and pays the network fee for a private transfer, so the
// transaction on the network shows the relayer and not the payer. It signs one
// thing only: a `transact` call on our pool that moves nothing in or out
// (ext_amount 0), sent by the relayer itself, under a fee ceiling. Deposits and
// withdrawals are the payer's own transactions.
//
// A relayer is only lent to an account with a request reserved to pay, for a
// few transactions at a time, and what it signs can land for two minutes. Each
// signed transfer is kept with its payer: that is the only one who can report it.
import { Address, scValToBigInt, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import type { AppParts } from "./app.ts";
import type { AdminSigner } from "./chain.ts";
import { HttpError, type Route } from "./http.ts";

export const LEASE_SECONDS = 180;
/** 2 XLM. The SPP SDK prepares a private transfer with about 0.65 XLM of maximum fee; it pays about 0.02. */
export const MAX_FEE_STROOPS = 20_000_000;
/** How long a signed transfer can still land. */
export const RELAYED_SECONDS = 120;
/** Transfers signed for one account in RELAY_WINDOW_SECONDS. A payment made of many small notes takes several. */
export const MAX_RELAYED = 20;
export const RELAY_WINDOW_SECONDS = 600;

export interface Relayer {
  address: string;
  sign: AdminSigner;
}

/** Why the relayer will not sign this envelope, or null when it will. */
export function relayRefusal(envelope: string, relayer: string, pool: string, networkPassphrase: string): string | null {
  let transaction: Transaction;
  try {
    const parsed = TransactionBuilder.fromXDR(envelope, networkPassphrase);
    if (!("operations" in parsed) || "innerTransaction" in parsed) return "not a plain transaction";
    transaction = parsed as Transaction;
  } catch {
    return "not a transaction envelope";
  }
  if (transaction.source !== relayer) return "the relayer is not the source";
  if (Number(transaction.fee) > MAX_FEE_STROOPS) return "fee above the ceiling";
  if (transaction.operations.length !== 1) return "one operation only";
  const [operation] = transaction.operations;
  if (operation.type !== "invokeHostFunction" || (operation.source && operation.source !== relayer)) return "not a contract call";
  const fn = operation.func;
  if (fn.switch() !== xdr.HostFunctionType.hostFunctionTypeInvokeContract()) return "not a contract call";
  const call = fn.invokeContract();
  if (Address.fromScAddress(call.contractAddress()).toString() !== pool) return "another contract";
  if (call.functionName().toString() !== "transact") return "another function";
  const args = call.args();
  if (args.length !== 3) return "unexpected arguments";
  const sender = args[2];
  if (sender.switch() !== xdr.ScValType.scvAddress() || Address.fromScVal(sender).toString() !== relayer) return "the relayer is not the sender";
  const extData = args[1];
  if (extData.switch() !== xdr.ScValType.scvMap()) return "unexpected payment data";
  const amount = extData.map()?.find((entry) => entry.key().switch() === xdr.ScValType.scvSymbol() && entry.key().sym().toString() === "ext_amount");
  if (!amount) return "unexpected payment data";
  if (scValToBigInt(amount.val()) !== 0n) return "deposits and withdrawals are not relayed";
  return null;
}

/** The same transaction, unsigned, that can land until `maxTime` (Unix seconds) and has no other precondition. */
export function boundUntil(envelope: string, maxTime: number): string {
  const parsed = xdr.TransactionEnvelope.fromXDR(envelope, "base64");
  const bounds = new xdr.TimeBounds({ minTime: xdr.Uint64.fromString("0"), maxTime: xdr.Uint64.fromString(String(maxTime)) });
  parsed.v1().tx().cond(xdr.Preconditions.precondTime(bounds));
  parsed.v1().signatures([]);
  return parsed.toXDR("base64");
}

export function relayRoutes({ db, deployment, now }: AppParts, relayers: Relayer[]): Route[] {
  const byAddress = new Map(relayers.map((relayer) => [relayer.address, relayer]));
  const isPaying = async (account: string) =>
    (await db.query("SELECT 1 FROM requests WHERE payer = $1 AND status = 'paying' AND payment_tx IS NULL AND reserved_until > $2 LIMIT 1", [account, now()])).length === 1;

  const lease: Route = {
    method: "POST",
    path: "/v1/relay/lease",
    auth: true,
    handle: async (ctx) => {
      if (!(await isPaying(ctx.account))) throw new HttpError(409, "NotReserved", "ask for a quote first: a relayer is for paying a request");
      const at = now();
      const until = new Date(at.getTime() + LEASE_SECONDS * 1000);
      // Keep the relayer this account already holds, or take a free one.
      for (const relayer of relayers) {
        const taken = await db.query<{ relayer: string }>(
          `INSERT INTO relay_leases (relayer, account, until) VALUES ($1, $2, $3)
           ON CONFLICT (relayer) DO UPDATE SET account = $2, until = $3
             WHERE relay_leases.account = $2 OR relay_leases.until <= $4
           RETURNING relayer`,
          [relayer.address, ctx.account, until, at],
        );
        if (taken.length) {
          await db.query("DELETE FROM relay_leases WHERE account = $1 AND relayer <> $2", [ctx.account, relayer.address]);
          return { body: { relayer: relayer.address, until: until.toISOString() } };
        }
      }
      throw new HttpError(503, "RelayersBusy", "every relayer is busy; try again in a minute");
    },
  };

  const sign: Route = {
    method: "POST",
    path: "/v1/relay",
    auth: true,
    handle: async (ctx) => {
      const { transaction } = (await ctx.body()) as { transaction?: unknown };
      if (typeof transaction !== "string") throw new HttpError(400, "Malformed", "send { transaction } as base64 XDR");
      let source: string;
      try {
        source = (TransactionBuilder.fromXDR(transaction, deployment.networkPassphrase) as Transaction).source;
      } catch {
        throw new HttpError(400, "Malformed", "not a transaction envelope");
      }
      const relayer = byAddress.get(source);
      const held = relayer && (await db.query("SELECT 1 FROM relay_leases WHERE relayer = $1 AND account = $2 AND until > $3", [source, ctx.account, now()]));
      if (!relayer || !held?.length) throw new HttpError(409, "NoLease", "ask for a relayer first");
      const refusal = relayRefusal(transaction, relayer.address, deployment.settlement.pool, deployment.networkPassphrase);
      if (refusal) throw new HttpError(422, "NotRelayed", refusal);
      const at = now();
      const [{ signed }] = await db.query<{ signed: number }>("SELECT count(*)::int AS signed FROM relayed WHERE account = $1 AND relayed_at > $2", [
        ctx.account,
        new Date(at.getTime() - RELAY_WINDOW_SECONDS * 1000),
      ]);
      if (signed >= MAX_RELAYED) throw new HttpError(429, "RateLimited", "too many transfers from this account; try again in a few minutes");
      const envelope = await relayer.sign(boundUntil(transaction, Math.floor(at.getTime() / 1000) + RELAYED_SECONDS));
      const hash = TransactionBuilder.fromXDR(envelope, deployment.networkPassphrase).hash().toString("hex");
      await db.query("INSERT INTO relayed (transaction, account, relayed_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [hash, ctx.account, at]);
      return { body: { transaction: envelope } };
    },
  };

  const release: Route = {
    method: "POST",
    path: "/v1/relay/release",
    auth: true,
    handle: async (ctx) => {
      await db.query("DELETE FROM relay_leases WHERE account = $1", [ctx.account]);
      return { body: { released: true } };
    },
  };

  return [lease, sign, release];
}
