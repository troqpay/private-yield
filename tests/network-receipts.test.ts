import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import {
  disclosurePurpose,
  disclosureVkHash,
  keypairSigner,
  type NetworkReceipt,
  readReceiptLink,
  receiptLink,
  ReceiptError,
  selectiveMismatches,
  signReceipt,
  verifyNetworkReceipt,
} from "../packages/sdk/src/index.ts";

const issuer = Keypair.random();
const REQUEST = "a".repeat(64);
const COMMITMENT = `0x${"0".repeat(8)}${"1f".repeat(28)}`;
const receipt = (): NetworkReceipt => ({
  profile: "privatepay/1",
  type: "payment-receipt",
  network: "stellar:testnet",
  request: REQUEST,
  member: "reference-client",
  payee: Keypair.random().publicKey(),
  payeeName: "Northwind Supply Ltd",
  amount: "250.0000000",
  currency: "USDC:GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56",
  reference: "INV-2031",
  pool: "CDOZ5P345JQYNLSHJSM7FLCSHSPWPIMMQSZGSLOQKYCYSPEFIZZ5SLAQ",
  transaction: "b".repeat(64),
  commitment: COMMITMENT,
  shares: "2499761427",
  paidAt: "2026-12-17T20:00:00Z",
  issuer: issuer.publicKey(),
});

describe("the network receipt", () => {
  it("verifies with the issuer's key", async () => {
    const signed = await signReceipt(receipt(), keypairSigner(issuer));
    expect(verifyNetworkReceipt(signed, issuer.publicKey())).toEqual(signed.receipt);
  });

  it("fails when any field changes after signing", async () => {
    const signed = await signReceipt(receipt(), keypairSigner(issuer));
    const changes: Partial<NetworkReceipt> = {
      request: "c".repeat(64),
      member: "troqpay",
      payee: Keypair.random().publicKey(),
      payeeName: "Northwind Supply GmbH",
      amount: "2500.0000000",
      reference: "INV-2032",
      transaction: "d".repeat(64),
      commitment: `0x${"2e".repeat(32)}`,
      shares: "2499761428",
      paidAt: "2026-12-18T20:00:00Z",
    };
    for (const [key, value] of Object.entries(changes)) {
      const changed = { ...signed, receipt: { ...signed.receipt, [key]: value } };
      expect(() => verifyNetworkReceipt(changed, issuer.publicKey()), key).toThrow(ReceiptError);
    }
  });

  it("fails with another issuer, a malformed field or an extra field", async () => {
    const signed = await signReceipt(receipt(), keypairSigner(issuer));
    const other = Keypair.random();
    expect(() => verifyNetworkReceipt(signed, other.publicKey())).toThrow("another key issued this receipt");
    const forged = await signReceipt({ ...receipt(), issuer: other.publicKey() }, keypairSigner(other));
    expect(() => verifyNetworkReceipt(forged, issuer.publicKey())).toThrow("another key issued this receipt");
    const reissued = { ...signed, receipt: { ...signed.receipt, issuer: other.publicKey() } };
    expect(() => verifyNetworkReceipt(reissued, other.publicKey())).toThrow("the signature does not match the receipt");
    expect(() => verifyNetworkReceipt({ ...signed, receipt: { ...signed.receipt, shares: "0" } }, issuer.publicKey())).toThrow("shares is missing or malformed");
    expect(() => verifyNetworkReceipt({ ...signed, receipt: { ...signed.receipt, payer: "G" } }, issuer.publicKey())).toThrow("exactly the profile's fields");
  });

  it("refuses to sign a malformed receipt", async () => {
    await expect(signReceipt({ ...receipt(), amount: "250" }, keypairSigner(issuer))).rejects.toThrow("amount is missing or malformed");
  });
});

describe("the selective receipt against the network receipt", () => {
  const selective = (change: { pool?: string; purpose?: string; commitments?: string[]; amounts?: string[]; circuit?: string } = {}) => ({
    circuit: { name: change.circuit ?? "selectiveDisclosure_1" },
    context: { poolAddress: change.pool ?? receipt().pool, purpose: change.purpose ?? disclosurePurpose(REQUEST) },
    // SPP writes commitments as field hex and amounts as decimal text.
    publicInputs: { noteCommitments: change.commitments ?? [COMMITMENT.toUpperCase().replace("0X", "0x")], amounts: change.amounts ?? ["2499761427"] },
  });

  it("matches the payee's note with at least the quoted shares", () => {
    expect(selectiveMismatches(selective(), receipt())).toEqual([]);
    expect(selectiveMismatches(selective({ amounts: ["2499761500"] }), receipt())).toEqual([]);
    expect(disclosureVkHash(selective())).toBe("0x2a42364021aec5cf50ad9e4208ab46e030e291265034858db1b1b5722595a3f6");
  });

  it.each([
    ["another pool", { pool: "CCJYJ2W62XUYFDIFDUUBXBV2R3ULSTDAIOHPFVD3OZIO6QKZLJ3WH47B" }],
    ["made for another request", { purpose: disclosurePurpose("e".repeat(64)) }],
    ["does not disclose the payee's note", { commitments: [`0x${"3d".repeat(32)}`] }],
    ["less than the quoted shares", { amounts: ["2499761426"] }],
    ["unknown disclosure circuit", { circuit: "selectiveDisclosure_9" }],
  ])("finds %s", (problem, change) => {
    expect(selectiveMismatches(selective(change), receipt())).toContain(problem);
  });
});

describe("the receipt link", () => {
  it("carries both receipts in the fragment and reads them back", async () => {
    const bundle = { network: await signReceipt(receipt(), keypairSigner(issuer)), selective: { proofCompressedHex: "ab".repeat(96) } };
    const link = receiptLink("https://verify.example/", bundle);
    expect(link.startsWith("https://verify.example/#/verify/")).toBe(true);
    expect(readReceiptLink(new URL(link).hash)).toEqual(bundle);
    expect(readReceiptLink("#/verify/!!")).toBeNull();
    expect(readReceiptLink("#/pay/abc")).toBeNull();
  });
});
