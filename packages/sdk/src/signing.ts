// SEP-53 message signing: the wallet signs SHA-256 of a fixed prefix and the
// message with the account's Ed25519 key. Requests and sessions use it, each
// with its own text prefix, so a signature for one can never pass as the other.

import { hash, Keypair, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

export const SEP53_PREFIX = "Stellar Signed Message:\n";

/** Signs a SEP-53 message and returns the signature in base64, as Freighter's signMessage does. */
export type MessageSigner = (message: string) => Promise<string>;

export const sha256 = (data: string | Uint8Array): Buffer => hash(typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));

/** SEP-53 digest of a message: what the account's key actually signs. */
export const sep53Digest = (message: string): Buffer => sha256(Buffer.concat([Buffer.from(SEP53_PREFIX), Buffer.from(message)]));

/** A SEP-53 signer over a local key, for servers, scripts and tests. Wallets bring their own. */
export const keypairSigner =
  (keypair: Keypair): MessageSigner =>
  async (message) =>
    keypair.sign(sep53Digest(message)).toString("base64");

/** Whether `account` signed `message`, with the signature in base64. */
export function verifyMessage(account: string, message: string, signature: string): boolean {
  if (!StrKey.isValidEd25519PublicKey(account) || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  return Keypair.fromPublicKey(account).verify(sep53Digest(message), Buffer.from(signature, "base64"));
}

/** Base64url without padding. The browser build of `buffer` has no "base64url" encoding. */
export const toBase64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export const fromBase64Url = (text: string): Buffer => Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
