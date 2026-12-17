#!/usr/bin/env node
// Checks the payment request vectors without the SDK and without any Stellar
// library: only node:crypto. It shows that the profile can be implemented from
// its description alone.
//
//   node scripts/check-request-vectors.mjs [packages/sdk/test/vectors/payment-requests.json]
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";

const file = process.argv[2] ?? new URL("../packages/sdk/test/vectors/payment-requests.json", import.meta.url);
const suite = JSON.parse(readFileSync(file, "utf8"));

// RFC 8785 for objects, arrays and strings.
const canonical = (value) => {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  throw new Error("not text");
};

// Stellar StrKey: base32 of version byte, 32-byte payload and CRC16-XModem (little endian).
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const crc16 = (bytes) => {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
};
const strkey = (text, version) => {
  if (typeof text !== "string" || text.length !== 56) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const char of text) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const bytes = Buffer.from(out);
  if (bytes.length !== 35 || bytes[0] !== version) return null;
  if (crc16(bytes.subarray(0, 33)) !== bytes.readUInt16LE(33)) return null;
  return bytes.subarray(1, 33);
};
const ACCOUNT = 6 << 3;
const CONTRACT = 2 << 3;

const sha256 = (data) => createHash("sha256").update(data).digest();
const seconds = (date) => Date.parse(date) / 1000;
const is = (value, pattern) => typeof value === "string" && pattern.test(value);
const keys = (value, expected) =>
  value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === [...expected].sort().join();
const date = (value) => is(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/) && new Date(value).toISOString() === value.replace("Z", ".000Z");

function shapeOk(request) {
  if (!keys(request, ["profile", "type", "network", "member", "payee", "amount", "currency", "settlement", "reference", "createdAt", "expiresAt", "nonce"])) return false;
  if (!keys(request.payee, ["account", "name", "country"]) || !keys(request.settlement, ["pool", "asset"])) return false;
  const [code, issuer] = typeof request.currency === "string" ? request.currency.split(":") : [];
  return (
    request.profile === "privatepay/1" &&
    request.type === "payment-request" &&
    is(request.network, /^stellar:[a-z]+$/) &&
    is(request.member, /^[a-z0-9][a-z0-9-]{0,62}$/) &&
    strkey(request.payee.account, ACCOUNT) !== null &&
    is(request.payee.name, /^\S(.{0,98}\S)?$/) &&
    is(request.payee.country, /^[A-Z]{2}$/) &&
    is(request.amount, /^(0|[1-9]\d{0,10})\.\d{7}$/) &&
    !/^0\.0+$/.test(request.amount) &&
    is(code, /^[A-Za-z0-9]{1,12}$/) &&
    strkey(issuer, ACCOUNT) !== null &&
    strkey(request.settlement.pool, CONTRACT) !== null &&
    strkey(request.settlement.asset, CONTRACT) !== null &&
    is(request.reference, /^.{1,64}$/) &&
    date(request.createdAt) &&
    date(request.expiresAt) &&
    seconds(request.expiresAt) > seconds(request.createdAt) &&
    is(request.nonce, /^[A-Za-z0-9_-]{16,64}$/)
  );
}

function check(signed, now) {
  if (!keys(signed, ["request", "signature"]) || !shapeOk(signed.request) || !is(signed.signature, /^[A-Za-z0-9+/]{86}==$/))
    return { result: "Malformed" };
  const { request } = signed;
  const text = suite.prefix + canonical(request);
  const id = sha256(text).toString("hex");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: strkey(request.payee.account, ACCOUNT).toString("base64url") }, format: "jwk" });
  const digest = sha256(Buffer.concat([Buffer.from(suite.sep53Prefix), Buffer.from(text)]));
  const answer = (result) => ({ result, text, id });
  if (!verify(null, digest, key, Buffer.from(signed.signature, "base64"))) return answer("BadSignature");
  if (request.network !== suite.expect.network) return answer("WrongNetwork");
  if (request.currency !== suite.expect.currency) return answer("WrongCurrency");
  if (request.settlement.pool !== suite.expect.pool) return answer("WrongPool");
  if (request.settlement.asset !== suite.expect.asset) return answer("WrongAsset");
  const created = seconds(request.createdAt);
  const expires = seconds(request.expiresAt);
  if (expires - created > Number(suite.maxValiditySeconds)) return answer("TooLong");
  if (created > seconds(now) + Number(suite.clockSkewSeconds)) return answer("NotYetValid");
  if (seconds(now) >= expires) return answer("Expired");
  return answer("valid");
}

let failed = 0;
for (const vector of suite.vectors) {
  const got = check(vector.signed, vector.now);
  const problems = [];
  if (got.result !== vector.result) problems.push(`answered ${got.result}, expected ${vector.result}`);
  if (vector.signedText !== undefined && got.text !== vector.signedText) problems.push("signed text differs");
  if (vector.id !== undefined && got.id !== vector.id) problems.push("id differs");
  if (problems.length) failed++;
  console.log(`${problems.length ? "FAIL" : "ok  "} ${vector.name}: ${problems.join("; ") || got.result}`);
}
console.log(`${suite.vectors.length - failed}/${suite.vectors.length} vectors agree`);
process.exit(failed ? 1 : 0);
