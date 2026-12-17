// Builds the payment request test vectors (payment-requests.json).
//
//   node packages/sdk/test/vectors/build.ts --write
//
// The keys are derived from public phrases, so anyone can rebuild the file
// byte for byte; they hold nothing and are never funded. Ed25519 signatures
// are deterministic, so the output only changes when the profile does.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hash, Keypair, StrKey } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

import {
  keypairSigner,
  type PaymentRequest,
  PREFIX,
  requestId,
  SEP53_PREFIX,
  type Settlement,
  signedText,
  signRequest,
} from "../../src/requests/index.ts";

const phrase = (text: string) => hash(Buffer.from(`privatepay test vector: ${text}`));
const key = (name: string) => Keypair.fromRawEd25519Seed(phrase(name));
const contract = (name: string) => StrKey.encodeContract(phrase(name));

/** The v2 testnet deployment (deployments/testnet/v2). */
export const TESTNET: Settlement = {
  network: "stellar:testnet",
  currency: "USDC:GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56",
  pool: "CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ",
  asset: "CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B",
};

const payee = key("payee");
const NOW = "2026-12-20T12:00:00Z";

const base: PaymentRequest = {
  profile: "privatepay/1",
  type: "payment-request",
  network: TESTNET.network,
  member: "reference-client",
  payee: { account: payee.publicKey(), name: "Northwind Supply Ltd", country: "DE" },
  amount: "250.0000000",
  currency: TESTNET.currency,
  settlement: { pool: TESTNET.pool, asset: TESTNET.asset },
  reference: "INV-2031",
  createdAt: "2026-12-20T10:00:00Z",
  expiresAt: "2026-12-27T10:00:00Z",
  nonce: "q3Jm0xV8cQ2aT5nL1wE7rA",
};

const with_ = (change: Partial<PaymentRequest>): PaymentRequest => ({ ...base, ...change });

interface Vector {
  name: string;
  now: string;
  signed: unknown;
  /** "valid", or the error code a verifier must answer. */
  result: string;
  signedText?: string;
  id?: string;
}

export async function buildVectors() {
  const sign = (request: PaymentRequest, by = payee) => signRequest(request, keypairSigner(by));
  const valid = await sign(base);
  const vectors: Vector[] = [
    { name: "valid", now: NOW, signed: valid, result: "valid" },
    { name: "amount changed after signing", now: NOW, signed: { ...valid, request: with_({ amount: "2500.0000000" }) }, result: "BadSignature" },
    { name: "signed by another account", now: NOW, signed: await sign(base, key("someone else")), result: "BadSignature" },
    { name: "expired", now: "2026-12-27T10:00:00Z", signed: valid, result: "Expired" },
    { name: "another network", now: NOW, signed: await sign(with_({ network: "stellar:pubnet" })), result: "WrongNetwork" },
    {
      name: "another currency",
      now: NOW,
      signed: await sign(with_({ currency: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" })),
      result: "WrongCurrency",
    },
    { name: "another pool", now: NOW, signed: await sign(with_({ settlement: { pool: contract("another pool"), asset: TESTNET.asset } })), result: "WrongPool" },
    { name: "another share", now: NOW, signed: await sign(with_({ settlement: { pool: TESTNET.pool, asset: contract("another share") } })), result: "WrongAsset" },
    { name: "open for 31 days", now: NOW, signed: await sign(with_({ expiresAt: "2027-01-20T10:00:00Z" })), result: "TooLong" },
    { name: "dated in the future", now: NOW, signed: await sign(with_({ createdAt: "2026-12-20T12:10:00Z" })), result: "NotYetValid" },
    { name: "amount as a number", now: NOW, signed: { ...valid, request: { ...base, amount: 250 } }, result: "Malformed" },
    { name: "an unknown field", now: NOW, signed: { ...valid, request: { ...base, memo: "x" } }, result: "Malformed" },
  ];
  for (const vector of vectors) {
    if (vector.result === "Malformed") continue;
    const request = (vector.signed as { request: PaymentRequest }).request;
    vector.signedText = signedText(request);
    vector.id = requestId(request);
  }
  return {
    profile: "privatepay/1",
    description:
      "Payment request vectors. The signed text is `prefix` + the request in RFC 8785 canonical JSON; the id is its SHA-256 in hex; " +
      "the signature is Ed25519 over SHA-256(`sep53Prefix` + signed text) by payee.account (SEP-53). A verifier checks shape, " +
      "signature, then network, currency, pool and asset against `expect`, then the validity window at `now`.",
    prefix: PREFIX,
    sep53Prefix: SEP53_PREFIX,
    maxValiditySeconds: 30 * 24 * 60 * 60,
    clockSkewSeconds: 5 * 60,
    expect: TESTNET,
    vectors,
  };
}

/** The file's text. The order is fixed by buildVectors, so the file is stable. */
export const vectorsFile = async () => `${JSON.stringify(await buildVectors(), null, 2)}\n`;

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
  writeFileSync(new URL("payment-requests.json", import.meta.url), await vectorsFile());
}
