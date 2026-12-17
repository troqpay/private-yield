// Signed payment requests (Integration Profile privatepay/1).
//
// The payee signs the request with its Stellar account, as a SEP-53 message.
// The signed text is PREFIX followed by the request in canonical JSON
// (RFC 8785), and the request's id is the SHA-256 of that text, so changing any
// field changes the id and breaks the signature. The prefix keeps a request
// from ever being the text a wallet signs to derive the privacy keys.

import { hash, Keypair, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

import { canonicalize } from "./canonical.ts";

export const PROFILE = "privatepay/1";
export const REQUEST_TYPE = "payment-request";
export const PREFIX = "privatepay/1:payment-request\n";
/** SEP-53: the wallet signs SHA-256 of this prefix and the message. */
export const SEP53_PREFIX = "Stellar Signed Message:\n";
/** The longest a request can stay open. */
export const MAX_VALIDITY_SECONDS = 30 * 24 * 60 * 60;
/** How far ahead of the verifier's clock a request may be dated. */
export const CLOCK_SKEW_SECONDS = 5 * 60;

export interface PaymentRequest {
  profile: typeof PROFILE;
  type: typeof REQUEST_TYPE;
  /** CAIP-2 chain id, "stellar:testnet" for this network. */
  network: string;
  /** The network member whose application created the request. */
  member: string;
  payee: { account: string; name: string; country: string };
  /** USDC with 7 decimals, as text: "250.0000000". */
  amount: string;
  /** The asset the amount is in, "CODE:ISSUER". */
  currency: string;
  /** Where it settles: the private pool and the share token it holds. */
  settlement: { pool: string; asset: string };
  reference: string;
  createdAt: string;
  expiresAt: string;
  nonce: string;
}

export interface SignedRequest {
  request: PaymentRequest;
  /** Base64 Ed25519 signature of the SEP-53 digest of signedText(request). */
  signature: string;
}

/** What the payer's side accepts: one network, one pool, one asset. */
export interface Settlement {
  network: string;
  currency: string;
  pool: string;
  asset: string;
}

export type RequestErrorCode =
  | "Malformed"
  | "BadSignature"
  | "WrongNetwork"
  | "WrongCurrency"
  | "WrongPool"
  | "WrongAsset"
  | "TooLong"
  | "NotYetValid"
  | "Expired";

export class RequestError extends Error {
  readonly code: RequestErrorCode;

  constructor(code: RequestErrorCode, message: string) {
    super(message);
    this.name = "RequestError";
    this.code = code;
  }
}

/** Signs a SEP-53 message and returns the signature in base64, as Freighter's signMessage does. */
export type MessageSigner = (message: string) => Promise<string>;

const AMOUNT = /^(0|[1-9][0-9]{0,10})\.[0-9]{7}$/;
const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const NETWORK = /^stellar:[a-z]+$/;
const MEMBER = /^[a-z0-9][a-z0-9-]{0,62}$/;
const COUNTRY = /^[A-Z]{2}$/;
const CURRENCY = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/;
// Printable text without control characters; names and references are shown to people.
const TEXT = /^[^\p{Cc}\p{Cf}]+$/u;

const KEYS = {
  request: ["amount", "createdAt", "currency", "expiresAt", "member", "network", "nonce", "payee", "profile", "reference", "settlement", "type"],
  payee: ["account", "country", "name"],
  settlement: ["asset", "pool"],
  signed: ["request", "signature"],
} as const;

const malformed = (message: string): never => {
  throw new RequestError("Malformed", message);
};

function object(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return malformed(`${where} must be an object`);
  const found = Object.keys(value).sort().join(",");
  if (found !== [...keys].sort().join(",")) return malformed(`${where} must have exactly ${keys.join(", ")}`);
  return value as Record<string, unknown>;
}

function text(value: unknown, where: string, pattern: RegExp, max = 256): string {
  if (typeof value !== "string") return malformed(`${where} must be text`);
  if (value.length > max || !pattern.test(value)) return malformed(`${where} is not valid`);
  return value;
}

const seconds = (date: string) => Date.parse(date) / 1000;

function date(value: unknown, where: string): string {
  const found = text(value, where, DATE);
  const parsed = new Date(found);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().replace(".000Z", "Z") !== found) malformed(`${where} is not a date`);
  return found;
}

/** Checks the request's shape: every field present, as text, in its format. Throws Malformed. */
export function checkRequest(value: unknown): PaymentRequest {
  const request = object(value, KEYS.request, "request");
  text(request.profile, "profile", /^privatepay\/1$/);
  text(request.type, "type", /^payment-request$/);
  text(request.network, "network", NETWORK, 64);
  text(request.member, "member", MEMBER, 63);
  const payee = object(request.payee, KEYS.payee, "payee");
  if (!StrKey.isValidEd25519PublicKey(text(payee.account, "payee.account", /^G/))) malformed("payee.account is not a Stellar account");
  text(payee.name, "payee.name", TEXT, 100);
  if (payee.name !== (payee.name as string).trim()) malformed("payee.name has spaces around it");
  text(payee.country, "payee.country", COUNTRY);
  const amount = text(request.amount, "amount", AMOUNT);
  if (/^0\.0+$/.test(amount)) malformed("amount must be more than zero");
  const currency = CURRENCY.exec(text(request.currency, "currency", CURRENCY));
  if (!currency || !StrKey.isValidEd25519PublicKey(currency[2])) malformed("currency issuer is not a Stellar account");
  const settlement = object(request.settlement, KEYS.settlement, "settlement");
  if (!StrKey.isValidContract(text(settlement.pool, "settlement.pool", /^C/))) malformed("settlement.pool is not a contract");
  if (!StrKey.isValidContract(text(settlement.asset, "settlement.asset", /^C/))) malformed("settlement.asset is not a contract");
  text(request.reference, "reference", TEXT, 64);
  const created = date(request.createdAt, "createdAt");
  const expires = date(request.expiresAt, "expiresAt");
  if (seconds(expires) <= seconds(created)) malformed("expiresAt must be after createdAt");
  text(request.nonce, "nonce", NONCE, 64);
  return request as unknown as PaymentRequest;
}

/** The exact text the payee signs. */
export const signedText = (request: PaymentRequest) => PREFIX + canonicalize(checkRequest(request));

const sha256 = (data: string | Uint8Array) => hash(typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));

/** The request's number: SHA-256 of the signed text, in hex. */
export const requestId = (request: PaymentRequest) => sha256(signedText(request)).toString("hex");

/** SEP-53 digest of a message: what the account's key actually signs. */
export const sep53Digest = (message: string) => sha256(Buffer.concat([Buffer.from(SEP53_PREFIX), Buffer.from(message)]));

/** A SEP-53 signer over a local key, for servers, scripts and tests. Wallets bring their own. */
export const keypairSigner =
  (keypair: Keypair): MessageSigner =>
  async (message) =>
    keypair.sign(sep53Digest(message)).toString("base64");

const decimals = (amount: string) => {
  const match = /^([0-9]+)(?:\.([0-9]{1,7}))?$/.exec(amount.trim());
  if (!match) return malformed("amount must be a positive number with at most 7 decimals");
  return `${match[1].replace(/^0+(?=[0-9])/, "")}.${(match[2] ?? "").padEnd(7, "0")}`;
};

const isoSeconds = (when: Date) => when.toISOString().replace(/\.[0-9]{3}Z$/, "Z");

const randomNonce = () => {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
};

export interface NewRequest {
  member: string;
  payee: PaymentRequest["payee"];
  /** "250", "250.5" or "250.0000000". */
  amount: string;
  reference: string;
  settlement: Settlement;
  /** How long it stays open, in seconds. At most 30 days. */
  expiresIn: number;
  now?: Date;
  nonce?: string;
}

/** Builds an unsigned request for the given settlement. */
export function newRequest(input: NewRequest): PaymentRequest {
  if (!Number.isInteger(input.expiresIn) || input.expiresIn <= 0 || input.expiresIn > MAX_VALIDITY_SECONDS)
    throw new RequestError("TooLong", "a request stays open for 1 second to 30 days");
  const now = new Date(Math.floor((input.now ?? new Date()).getTime() / 1000) * 1000);
  return checkRequest({
    profile: PROFILE,
    type: REQUEST_TYPE,
    network: input.settlement.network,
    member: input.member,
    payee: { ...input.payee },
    amount: decimals(input.amount),
    currency: input.settlement.currency,
    settlement: { pool: input.settlement.pool, asset: input.settlement.asset },
    reference: input.reference,
    createdAt: isoSeconds(now),
    expiresAt: isoSeconds(new Date(now.getTime() + input.expiresIn * 1000)),
    nonce: input.nonce ?? randomNonce(),
  });
}

export async function signRequest(request: PaymentRequest, sign: MessageSigner): Promise<SignedRequest> {
  const signature = await sign(signedText(request));
  return { request, signature };
}

/**
 * Checks a signed request the way a payer must before paying: its shape, the
 * payee's signature, that it settles on the expected network, currency, pool
 * and share asset, and that it is open at `now`. Returns the request's number.
 */
export function verifyRequest(value: unknown, expected: Settlement, now = new Date()): { id: string; request: PaymentRequest } {
  const signed = object(value, KEYS.signed, "signed request");
  const request = checkRequest(signed.request);
  const signature = text(signed.signature, "signature", SIGNATURE);
  const message = signedText(request);
  const payee = Keypair.fromPublicKey(request.payee.account);
  if (!payee.verify(sep53Digest(message), Buffer.from(signature, "base64")))
    throw new RequestError("BadSignature", "the payee did not sign this request");
  if (request.network !== expected.network) throw new RequestError("WrongNetwork", `the request is for ${request.network}`);
  if (request.currency !== expected.currency) throw new RequestError("WrongCurrency", "the request is in another asset");
  if (request.settlement.pool !== expected.pool) throw new RequestError("WrongPool", "the request settles in another pool");
  if (request.settlement.asset !== expected.asset) throw new RequestError("WrongAsset", "the request settles in another share");
  const created = seconds(request.createdAt);
  const expires = seconds(request.expiresAt);
  if (expires - created > MAX_VALIDITY_SECONDS) throw new RequestError("TooLong", "a request stays open for 30 days at most");
  const at = now.getTime() / 1000;
  if (created > at + CLOCK_SKEW_SECONDS) throw new RequestError("NotYetValid", "the request is dated in the future");
  if (at >= expires) throw new RequestError("Expired", "the request has expired");
  return { id: sha256(message).toString("hex"), request };
}

/** A signed request as one URL-safe string, for links. */
export const encodeSignedRequest = (signed: SignedRequest) => Buffer.from(canonicalize(signed)).toString("base64url");

/** The other way. The result still has to go through verifyRequest. */
export function decodeSignedRequest(encoded: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length > 8192) return malformed("not an encoded request");
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return malformed("not an encoded request");
  }
}
