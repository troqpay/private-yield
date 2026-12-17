// A session proof: the account signs, as a SEP-53 message, that it wants a
// session with one service now. The service checks the signature, the audience
// and the time, keeps the nonce so the proof works once, and answers with a
// short session token.

import { StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

import { canonicalize } from "./requests/canonical.ts";
import { type MessageSigner, verifyMessage } from "./signing.ts";

export const SESSION_PREFIX = "privatepay/1:session\n";
/** How far a proof's time may be from the service's clock. */
export const SESSION_WINDOW_SECONDS = 5 * 60;

export interface SessionClaim {
  account: string;
  /** The service the proof is for, so it cannot be used at another one. */
  audience: string;
  issuedAt: string;
  nonce: string;
}

export interface SessionProof {
  session: SessionClaim;
  signature: string;
}

export class SessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionError";
  }
}

export const sessionText = (claim: SessionClaim) => SESSION_PREFIX + canonicalize(claim);

export async function proveSession(account: string, audience: string, sign: MessageSigner, now = new Date()): Promise<SessionProof> {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const session = { account, audience, issuedAt: now.toISOString().replace(/\.[0-9]{3}Z$/, "Z"), nonce: Buffer.from(bytes).toString("base64url") };
  return { session, signature: await sign(sessionText(session)) };
}

/** Checks a proof for `audience` at `now` and returns the claim. The caller still has to spend the nonce. */
export function checkSessionProof(value: unknown, audience: string, now = new Date()): SessionClaim {
  const proof = value as SessionProof;
  const claim = proof?.session;
  const keys = claim && typeof claim === "object" ? Object.keys(claim).sort().join() : "";
  if (keys !== "account,audience,issuedAt,nonce" || typeof proof.signature !== "string") throw new SessionError("not a session proof");
  if (!StrKey.isValidEd25519PublicKey(String(claim.account))) throw new SessionError("not a Stellar account");
  if (claim.audience !== audience) throw new SessionError("the proof is for another service");
  if (typeof claim.nonce !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(claim.nonce)) throw new SessionError("bad nonce");
  const issued = typeof claim.issuedAt === "string" && /^[0-9-]{10}T[0-9:]{8}Z$/.test(claim.issuedAt) ? Date.parse(claim.issuedAt) : Number.NaN;
  if (!(Math.abs(issued - now.getTime()) <= SESSION_WINDOW_SECONDS * 1000)) throw new SessionError("the proof is too old or dated ahead");
  if (!verifyMessage(claim.account, sessionText(claim), proof.signature)) throw new SessionError("the account did not sign this proof");
  return claim;
}
