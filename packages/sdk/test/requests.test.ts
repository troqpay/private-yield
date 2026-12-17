import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

import {
  canonicalize,
  decodeSignedRequest,
  encodeSignedRequest,
  keypairSigner,
  newRequest,
  type PaymentRequest,
  PREFIX,
  RequestError,
  requestId,
  type SignedRequest,
  signedText,
  signRequest,
  verifyRequest,
} from "../src/requests/index.ts";
import { buildVectors, TESTNET, vectorsFile } from "./vectors/build.ts";

const VECTORS = new URL("./vectors/payment-requests.json", import.meta.url);
const suite = JSON.parse(readFileSync(VECTORS, "utf8"));
const SCHEMA = JSON.parse(readFileSync(new URL("../schemas/payment-request.schema.json", import.meta.url), "utf8"));

const codeOf = (run: () => unknown) => {
  try {
    run();
    return "valid";
  } catch (error) {
    if (error instanceof RequestError) return error.code;
    throw error;
  }
};

const payee = Keypair.random();
const fresh = (change: Partial<Parameters<typeof newRequest>[0]> = {}) =>
  newRequest({
    member: "troqpay",
    payee: { account: payee.publicKey(), name: "Acme Trading GmbH", country: "AT" },
    amount: "120.5",
    reference: "PO-77",
    settlement: TESTNET,
    expiresIn: 7 * 24 * 60 * 60,
    ...change,
  });

/** Every leaf of a JSON value with its path. */
const leaves = (value: unknown, path: string[] = []): string[][] =>
  value !== null && typeof value === "object" ? Object.entries(value).flatMap(([key, inner]) => leaves(inner, [...path, key])) : [path];

const setAt = (value: any, path: string[], leaf: unknown): any =>
  path.length === 0 ? leaf : { ...value, [path[0]]: setAt(value[path[0]], path.slice(1), leaf) };

describe("payment request vectors", () => {
  it("the committed file is what build.ts makes", async () => {
    expect(readFileSync(VECTORS, "utf8")).toBe(await vectorsFile());
  });

  it.each(suite.vectors as any[])("$name", (vector) => {
    expect(codeOf(() => verifyRequest(vector.signed, suite.expect, new Date(vector.now)))).toBe(vector.result);
    if (vector.id) {
      expect(signedText(vector.signed.request)).toBe(vector.signedText);
      expect(requestId(vector.signed.request)).toBe(vector.id);
    }
  });

  it("a script with no SDK and no Stellar library agrees on every vector", () => {
    const script = fileURLToPath(new URL("../../../scripts/check-request-vectors.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [script, fileURLToPath(VECTORS)], { encoding: "utf8" });
    expect(run.stdout).toContain(`${suite.vectors.length}/${suite.vectors.length} vectors agree`);
    expect(run.status).toBe(0);
  });

  it("the schema accepts the well-formed vectors and refuses the malformed ones", async () => {
    const validate = new Ajv2020({ strict: true }).compile(SCHEMA);
    for (const vector of (await buildVectors()).vectors) expect(validate(vector.signed), vector.name).toBe(vector.result !== "Malformed");
  });
});

describe("signed payment requests", () => {
  it("round trip: build, sign, encode, decode, verify", async () => {
    const request = fresh();
    expect(request.amount).toBe("120.5000000");
    expect(request.expiresAt > request.createdAt).toBe(true);
    const signed = await signRequest(request, keypairSigner(payee));
    const { id } = verifyRequest(decodeSignedRequest(encodeSignedRequest(signed)), TESTNET);
    expect(id).toBe(requestId(request));
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changing any field breaks the signature", async () => {
    const signed = await signRequest(fresh(), keypairSigner(payee));
    const shift = (date: string, hours: number) => new Date(Date.parse(date) + hours * 3_600_000).toISOString().replace(".000Z", "Z");
    // Another valid value for each field, so the shape holds and only the signature can fail.
    const other: Record<string, string> = {
      network: "stellar:futurenet",
      member: "another-member",
      "payee.account": Keypair.random().publicKey(),
      "payee.name": "Another Name",
      "payee.country": "BR",
      amount: "120.5000001",
      currency: `EURC:${Keypair.random().publicKey()}`,
      "settlement.pool": TESTNET.asset,
      "settlement.asset": TESTNET.pool,
      reference: "PO-78",
      createdAt: shift(signed.request.createdAt, -1),
      expiresAt: shift(signed.request.expiresAt, 1),
      nonce: "AAAAAAAAAAAAAAAAAAAAAA",
    };
    const paths = leaves(signed.request).filter((path) => !["profile", "type"].includes(path[0]));
    expect(paths.map((path) => path.join(".")).sort()).toEqual(Object.keys(other).sort());
    for (const path of paths) {
      const changed: SignedRequest = { ...signed, request: setAt(signed.request, path, other[path.join(".")]) };
      expect(codeOf(() => verifyRequest(changed, TESTNET)), path.join(".")).toBe("BadSignature");
    }
  });

  it("refuses another profile version or another message type, even when signed", async () => {
    for (const change of [{ profile: "privatepay/2" }, { type: "payment-receipt" }]) {
      const request = { ...fresh(), ...change } as unknown as PaymentRequest;
      const signature = await keypairSigner(payee)(PREFIX + canonicalize(request));
      expect(codeOf(() => verifyRequest({ request, signature }, TESTNET)), JSON.stringify(change)).toBe("Malformed");
    }
  });

  it("expires, and refuses other networks and pools", async () => {
    const sign = (request: PaymentRequest) => signRequest(request, keypairSigner(payee));
    const now = new Date("2026-12-20T10:00:00Z");
    const signed = await sign(fresh({ now, expiresIn: 3600 }));
    expect(codeOf(() => verifyRequest(signed, TESTNET, new Date("2026-12-20T10:59:59Z")))).toBe("valid");
    expect(codeOf(() => verifyRequest(signed, TESTNET, new Date("2026-12-20T11:00:00Z")))).toBe("Expired");
    expect(codeOf(() => verifyRequest(signed, { ...TESTNET, network: "stellar:futurenet" }, now))).toBe("WrongNetwork");
    expect(codeOf(() => verifyRequest(signed, { ...TESTNET, pool: TESTNET.asset }, now))).toBe("WrongPool");
  });

  it("refuses bad input when building", () => {
    expect(codeOf(() => fresh({ amount: "0" }))).toBe("Malformed");
    expect(codeOf(() => fresh({ amount: "-5" }))).toBe("Malformed");
    expect(codeOf(() => fresh({ amount: "1.00000001" }))).toBe("Malformed");
    expect(codeOf(() => fresh({ expiresIn: 30 * 24 * 60 * 60 + 1 }))).toBe("TooLong");
    expect(codeOf(() => fresh({ member: "Not A Member" }))).toBe("Malformed");
    expect(codeOf(() => fresh({ reference: "x".repeat(65) }))).toBe("Malformed");
    expect(codeOf(() => fresh({ payee: { account: payee.publicKey(), name: " padded", country: "AT" } }))).toBe("Malformed");
    expect(fresh({ amount: "007.25" }).amount).toBe("7.2500000");
  });

  it("refuses text that is not an encoded request", () => {
    expect(codeOf(() => decodeSignedRequest("not base64url!"))).toBe("Malformed");
    expect(codeOf(() => verifyRequest(decodeSignedRequest(Buffer.from("[]").toString("base64url")), TESTNET))).toBe("Malformed");
  });

  it("signs a text no other message can be", () => {
    expect(signedText(fresh()).startsWith(PREFIX)).toBe(true);
  });
});

describe("canonical JSON (RFC 8785)", () => {
  it("orders keys by UTF-16 code units and adds no spaces", () => {
    expect(canonicalize({ b: "2", a: { d: "4", c: "3" }, "€": "5", "\u{1F600}": "6", A: ["x", "y"] })).toBe(
      '{"A":["x","y"],"a":{"c":"3","d":"4"},"b":"2","€":"5","\u{1F600}":"6"}',
    );
  });

  it("escapes text the way JSON does", () => {
    expect(canonicalize({ k: 'line\n"quote"\u0001' })).toBe('{"k":"line\\n\\"quote\\"\\u0001"}');
  });

  it("refuses numbers, booleans and null", () => {
    for (const value of [1, true, null, { a: 1 }, [undefined]]) expect(() => canonicalize(value)).toThrow(TypeError);
  });
});
