// Payment receipts (Integration Profile privatepay/1, SPEC 4.8). Two receipts
// settle a request, and both name it by its id:
//
// - The network receipt: the network signs, as a SEP-53 message, what its
//   auditor confirmed: the request, the amount, the transaction and the note
//   the payee received. Anyone checks it with the key the network announces
//   in /.well-known/privatepay.json, with no account.
// - The selective receipt: the payee proves with the SPP selective-disclosure
//   circuit that it owns that note and what it holds, revealing no other note.
//   Anyone checks the proof against the pool. It stops verifying once the
//   pool's recent roots move past the one it used (about 90 transactions
//   later), which is why the network signs its own.
//
// Pure functions: the service signs with them and the browser checks with them.

import { StrKey } from "@stellar/stellar-sdk";

import { canonicalize } from "../requests/canonical.ts";
import { PROFILE } from "../requests/request.ts";
import { fromBase64Url, type MessageSigner, toBase64Url, verifyMessage } from "../signing.ts";

export const RECEIPT_TYPE = "payment-receipt";
export const RECEIPT_PREFIX = "privatepay/1:payment-receipt\n";

export interface NetworkReceipt {
  profile: typeof PROFILE;
  type: typeof RECEIPT_TYPE;
  /** CAIP-2 chain id. */
  network: string;
  /** The request it settles: the id of the signed request. */
  request: string;
  /** The member whose application created the request. */
  member: string;
  payee: string;
  /** The payee's name, as the payee signed it in the request. */
  payeeName: string;
  amount: string;
  currency: string;
  reference: string;
  pool: string;
  /** The private transfer that paid it. */
  transaction: string;
  /** The note the payee received, 0x hex: what a selective receipt discloses. */
  commitment: string;
  /** The vault shares quoted for the amount; the note holds at least these. */
  shares: string;
  paidAt: string;
  /** The network's receipt key. */
  issuer: string;
}

export interface SignedReceipt {
  receipt: NetworkReceipt;
  /** Base64 Ed25519 signature of the SEP-53 digest of receiptText(receipt). */
  signature: string;
}

export class ReceiptError extends Error {
  readonly code: "Malformed" | "WrongIssuer" | "BadSignature";

  constructor(code: ReceiptError["code"], message: string) {
    super(message);
    this.name = "ReceiptError";
    this.code = code;
  }
}

const HASH = /^[0-9a-f]{64}$/;
const FORMATS: Record<keyof NetworkReceipt, (value: string) => boolean> = {
  profile: (value) => value === PROFILE,
  type: (value) => value === RECEIPT_TYPE,
  network: (value) => /^stellar:[a-z]+$/.test(value),
  request: (value) => HASH.test(value),
  member: (value) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(value),
  payee: (value) => StrKey.isValidEd25519PublicKey(value),
  payeeName: (value) => value.length <= 100 && /^[^\p{Cc}\p{Cf}]+$/u.test(value),
  amount: (value) => /^(0|[1-9][0-9]{0,10})\.[0-9]{7}$/.test(value),
  currency: (value) => /^[A-Za-z0-9]{1,12}:G[A-Z2-7]{55}$/.test(value),
  reference: (value) => value.length <= 64 && /^[^\p{Cc}\p{Cf}]+$/u.test(value),
  pool: (value) => StrKey.isValidContract(value),
  transaction: (value) => HASH.test(value),
  commitment: (value) => /^0x[0-9a-f]{64}$/.test(value),
  shares: (value) => /^[1-9][0-9]*$/.test(value),
  paidAt: (value) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/.test(value),
  issuer: (value) => StrKey.isValidEd25519PublicKey(value),
};

/** The text the network signs: the prefix, then the receipt in canonical JSON. */
export const receiptText = (receipt: NetworkReceipt) => RECEIPT_PREFIX + canonicalize(receipt);

export async function signReceipt(receipt: NetworkReceipt, sign: MessageSigner): Promise<SignedReceipt> {
  checkShape(receipt);
  return { receipt, signature: await sign(receiptText(receipt)) };
}

function checkShape(value: unknown): asserts value is NetworkReceipt {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ReceiptError("Malformed", "a receipt is an object");
  const record = value as Record<string, unknown>;
  const keys = Object.keys(FORMATS) as (keyof NetworkReceipt)[];
  if (Object.keys(record).length !== keys.length) throw new ReceiptError("Malformed", "a receipt has exactly the profile's fields");
  for (const key of keys) {
    const field = record[key];
    if (typeof field !== "string" || !FORMATS[key](field)) throw new ReceiptError("Malformed", `${key} is missing or malformed`);
  }
}

/** The receipt, when `issuer` signed it as it stands; otherwise a ReceiptError. */
export function verifyNetworkReceipt(value: unknown, issuer: string): NetworkReceipt {
  if (value === null || typeof value !== "object") throw new ReceiptError("Malformed", "a signed receipt is an object");
  const { receipt, signature } = value as Partial<SignedReceipt>;
  checkShape(receipt);
  if (receipt.issuer !== issuer) throw new ReceiptError("WrongIssuer", "another key issued this receipt");
  if (typeof signature !== "string" || !verifyMessage(issuer, receiptText(receipt), signature)) throw new ReceiptError("BadSignature", "the signature does not match the receipt");
  return receipt;
}

/**
 * Verifying-key hashes of the SPP selective-disclosure circuits at cli-v0.5.0
 * (deployments/testnet/circuit_keys/README.md). A receipt's own hash is never trusted.
 */
export const DISCLOSURE_VK_HASHES: Record<string, string> = {
  selectiveDisclosure_1: "0x2a42364021aec5cf50ad9e4208ab46e030e291265034858db1b1b5722595a3f6",
  selectiveDisclosure_2: "0xbbe01e47a2d541a63c27385c1d7fdf190c24b86aa5d66764d6fd9e1b2432cab6",
  selectiveDisclosure_3: "0x83b8ede8385f79021514606e889da1aab2afcaf8fc347b0981bb9ec0ea790e98",
  selectiveDisclosure_4: "0x43b20ff4c51c2c6a665b70f1e7daddd1f1a953d3475cd6ff0de3c621c8de2bba",
};

/** The purpose the selective proof binds: it ties the disclosure to one request. */
export const disclosurePurpose = (request: string) => `privatepay/1:payment-receipt:${request}`;

/** The pinned verifying-key hash for a selective receipt's circuit, or null. */
export function disclosureVkHash(selective: unknown): string | null {
  const name = (selective as { circuit?: { name?: unknown } } | null)?.circuit?.name;
  return typeof name === "string" ? (DISCLOSURE_VK_HASHES[name] ?? null) : null;
}

const asNumber = (value: unknown) => {
  try {
    return typeof value === "string" || typeof value === "number" ? BigInt(value) : null;
  } catch {
    return null;
  }
};

/**
 * What a selective receipt must say, besides a valid proof, to back the
 * network receipt: same pool, the request's purpose, the payee's note and at
 * least the quoted shares. Returns the problems found; none means it matches.
 */
export function selectiveMismatches(selective: unknown, receipt: NetworkReceipt): string[] {
  const value = selective as {
    context?: { poolAddress?: unknown; purpose?: unknown };
    publicInputs?: { noteCommitments?: unknown; amounts?: unknown };
  } | null;
  const problems: string[] = [];
  if (!disclosureVkHash(value)) problems.push("unknown disclosure circuit");
  if (value?.context?.poolAddress !== receipt.pool) problems.push("another pool");
  if (value?.context?.purpose !== disclosurePurpose(receipt.request)) problems.push("made for another request");
  const commitments = Array.isArray(value?.publicInputs?.noteCommitments) ? value.publicInputs.noteCommitments : [];
  const amounts = Array.isArray(value?.publicInputs?.amounts) ? value.publicInputs.amounts : [];
  const index = commitments.findIndex((commitment) => asNumber(commitment) === BigInt(receipt.commitment));
  if (index < 0) problems.push("does not disclose the payee's note");
  else {
    const amount = asNumber(amounts[index]);
    if (amount === null || amount < BigInt(receipt.shares)) problems.push("less than the quoted shares");
  }
  return problems;
}

/** The two receipts a payee shares. */
export interface ReceiptBundle {
  network: SignedReceipt;
  selective?: unknown;
}

/** A verification link; the receipts travel in the fragment, so they never reach a server. */
export function receiptLink(verifyUrl: string, bundle: ReceiptBundle): string {
  return `${verifyUrl}#/verify/${toBase64Url(new TextEncoder().encode(JSON.stringify(bundle)))}`;
}

/** The receipts in a fragment made by receiptLink, or null. */
export function readReceiptLink(hash: string): ReceiptBundle | null {
  const encoded = /^#\/verify\/([A-Za-z0-9_-]+)$/.exec(hash)?.[1];
  if (!encoded) return null;
  try {
    const bundle = JSON.parse(new TextDecoder().decode(fromBase64Url(encoded)));
    return bundle && typeof bundle === "object" && "network" in bundle ? (bundle as ReceiptBundle) : null;
  } catch {
    return null;
  }
}
