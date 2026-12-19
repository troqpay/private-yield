// Umbu tags: what counts as one, and which sent requests a payer is shown.
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { keypairSigner, newRequest, signRequest, verifyRequest } from "../src/requests/index.ts";
import { checkSentRequests, parseTag } from "../src/tags.ts";
import { readDeployment } from "../../../services/network/src/config.ts";

const settlement = readDeployment().settlement;
const T0 = new Date("2026-12-20T10:00:00Z");

describe("a tag", () => {
  it.each([
    ["atlas", "atlas"],
    ["@atlas", "atlas"],
    ["  @Atlas_Trading ", "atlas_trading"],
    ["ana2", "ana2"],
  ])("reads %j as %j", (text, tag) => {
    expect(parseTag(text)).toBe(tag);
  });

  // Never a document number, a phone or an e-mail address.
  it.each(["ab", "1atlas", "_atlas", "atlas corp", "a".repeat(21), "12345678901", "+5511999990000", "ana@example.com", "@@atlas", "", null, 42])("refuses %j", (text) => {
    expect(parseTag(text)).toBeNull();
  });
});

describe("the requests a payer is shown", () => {
  const payee = Keypair.random();
  const view = (request: unknown, id: string) => ({ id, status: "open", request, sentAt: T0.toISOString(), newContact: false });

  it("keeps a request its payee signed, under the id of what was signed", async () => {
    const signed = await signRequest(
      newRequest({ member: "reference-client", payee: { account: payee.publicKey(), name: "Northwind Supply Ltd", country: "DE" }, amount: "250", reference: "INV-2031", settlement, expiresIn: 3600, now: T0 }),
      keypairSigner(payee),
    );
    const { id } = verifyRequest(signed, settlement, T0);
    expect(checkSentRequests([view(signed, id)], settlement, T0)).toMatchObject([{ id, request: { amount: "250.0000000" }, newContact: false }]);
    // Left out: another id, a changed amount, and the same request once expired.
    expect(checkSentRequests([view(signed, "0".repeat(64))], settlement, T0)).toEqual([]);
    expect(checkSentRequests([view({ ...signed, request: { ...signed.request, amount: "2500.0000000" } }, id)], settlement, T0)).toEqual([]);
    expect(checkSentRequests([view(signed, id)], settlement, new Date(T0.getTime() + 3_600_000))).toEqual([]);
  });
});
