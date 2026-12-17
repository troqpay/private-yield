// Activation and discovery (SPEC 4.4 and 4.5).
//
// An account that registered its privacy keys on the network sends them with
// its membership blinding. The service checks that they are the keys the
// registry holds for that account, computes the allowlist leaf itself and adds
// it, once. The registration already proves the account holds the note key's
// private key.
import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";

import { MAX_VALIDITY_SECONDS } from "../../../packages/sdk/src/requests/index.ts";
import { type AppParts, ownAccount } from "./app.ts";
import type { Chain } from "./chain.ts";
import { HttpError, type Route } from "./http.ts";

const FIELD = /^0x[0-9a-f]{64}$/;
const BYTES = /^0x(?:[0-9a-f]{2}){1,4096}$/;

interface AccountRow {
  account: string;
  status: "admitting" | "admitted";
  admitted_tx: string | null;
  blocked_at: Date | null;
}

const answer = (row: AccountRow) => ({ account: row.account, status: row.status, transaction: row.admitted_tx });

export function accountRoutes({ db, deployment, audience }: AppParts, chain: Chain, options: { bootnode?: string; receiptSigner?: string } = {}): Route[] {
  const read = async (account: string) => (await db.query<AccountRow>("SELECT * FROM accounts WHERE account = $1", [account]))[0];

  const activate: Route = {
    method: "POST",
    path: "/v1/accounts/activate",
    auth: true,
    handle: async (ctx) => {
      const body = (await ctx.body()) as Record<string, unknown>;
      const account = ownAccount(ctx, body.account);
      const { noteKey, encryptionKey, membershipBlinding } = body;
      // The member whose app opens the account, for the revenue split. Optional; an unknown one is refused.
      const member = body.member === undefined ? null : body.member;
      if (member !== null && !deployment.members.members.some((known) => known.id === member)) throw new HttpError(400, "UnknownMember", "member is not a member of this network");
      if (typeof noteKey !== "string" || !FIELD.test(noteKey)) throw new HttpError(400, "BadNoteKey", "noteKey is 0x and 64 hex digits");
      if (typeof encryptionKey !== "string" || !BYTES.test(encryptionKey)) throw new HttpError(400, "BadEncryptionKey", "encryptionKey is 0x and hex bytes");
      if (typeof membershipBlinding !== "string" || !FIELD.test(membershipBlinding))
        throw new HttpError(400, "BadBlinding", "membershipBlinding is 0x and 64 hex digits");

      const existing = await read(account);
      if (existing?.status === "admitted") return { body: answer(existing) };
      if (existing) throw new HttpError(409, "InProgress", "this account is being admitted");

      const registered = await chain.registeredKeysHash(account);
      if (registered === null) throw new HttpError(409, "NotRegistered", "register the account's privacy keys on the network first");
      const sent = createHash("sha256")
        .update(Buffer.concat([Buffer.from(noteKey.slice(2), "hex"), Buffer.from(encryptionKey.slice(2), "hex")]))
        .digest("hex");
      if (sent !== registered) throw new HttpError(403, "KeysNotRegistered", "these are not the keys this account registered");

      const leaf = chain.leafOf(noteKey, membershipBlinding);
      const claimed = await db.query(
        "INSERT INTO accounts (account, note_key, leaf, status, member) VALUES ($1, $2, $3, 'admitting', $4) ON CONFLICT DO NOTHING RETURNING account",
        [account, noteKey, leaf, member],
      );
      if (claimed.length === 0) {
        const now = await read(account);
        if (now?.status === "admitted") return { body: answer(now) };
        throw new HttpError(409, "InProgress", "this account is being admitted");
      }
      let transaction: string;
      try {
        transaction = await chain.admit(leaf);
      } catch (error) {
        await db.query("DELETE FROM accounts WHERE account = $1 AND status = 'admitting'", [account]);
        console.error("[network] admission failed", error);
        throw new HttpError(502, "AdmissionFailed", "the network did not take the admission; try again");
      }
      await db.query("UPDATE accounts SET status = 'admitted', admitted_tx = $2, admitted_at = now() WHERE account = $1", [account, transaction]);
      return { status: 201, body: { account, status: "admitted", transaction } };
    },
  };

  const capabilities: Route = {
    method: "GET",
    path: "/v1/accounts/{account}/capabilities",
    auth: false,
    handle: async (ctx) => {
      const { account } = ctx.params;
      if (!StrKey.isValidEd25519PublicKey(account)) throw new HttpError(400, "BadAccount", "not a Stellar account");
      const row = await read(account);
      let state: "missing" | "unregistered" | "registered" | "admitted" | "blocked";
      if (row?.blocked_at) state = "blocked";
      else if (row?.status === "admitted") state = "admitted";
      else if (!(await chain.accountExists(account))) state = "missing";
      else state = (await chain.registeredKeysHash(account)) === null ? "unregistered" : "registered";
      return { body: { account, state, accepts: state === "admitted" ? [deployment.settlement] : [] } };
    },
  };

  const wellKnown: Route = {
    method: "GET",
    path: "/.well-known/privatepay.json",
    auth: false,
    handle: async () => ({
      body: {
        profiles: ["privatepay/1"],
        networks: [deployment.settlement.network],
        service: audience,
        settlements: [deployment.settlement],
        limits: { maxValiditySeconds: MAX_VALIDITY_SECONDS },
        // The pool's event archive, for wallets whose RPC no longer has the early history.
        bootnode: options.bootnode ?? null,
        // The key that signs the network's payment receipts.
        receipts: { signer: options.receiptSigner ?? null },
        contracts: {
          publicKeyRegistry: deployment.contracts.public_key_registry,
          allowlist: deployment.contracts.asp_membership,
          blocklist: deployment.contracts.asp_non_membership,
        },
      },
    }),
  };

  return [activate, capabilities, wellKnown];
}
