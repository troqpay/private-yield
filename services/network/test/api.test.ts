import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import { keypairSigner } from "../../../packages/sdk/src/signing.ts";
import { proveSession } from "../../../packages/sdk/src/session.ts";
import { accountRoutes } from "../src/accounts.ts";
import { ownAccount, SESSION_SECONDS } from "../src/app.ts";
import { migrate } from "../src/db.ts";
import { publicRoutes } from "../src/public.ts";
import { receiptRoutes } from "../src/receipts.ts";
import { usageRoutes } from "../src/usage.ts";
import { relayRoutes } from "../src/relay.ts";
import { requestRoutes } from "../src/requests.ts";
import { tagRoutes } from "../src/tags.ts";
import { AUDIENCE, startService } from "./harness.ts";

let service: Awaited<ReturnType<typeof startService>>;
afterEach(() => service?.close());

describe("network service base", () => {
  it("applies each migration once", async () => {
    service = await startService();
    expect(await migrate(service.db, join(import.meta.dirname, "..", "migrations"))).toEqual([]);
    expect(await service.call("GET", "/v1/health")).toEqual({ status: 200, body: { ok: true, network: "stellar:testnet" } });
  });

  it("answers an address it cannot read with 400", async () => {
    service = await startService({ routes: (parts) => requestRoutes(parts, { current: async () => ({ supply: 1n, funds: 1n, ledger: 1 }) }) });
    const response = await fetch(`${service.url}/v1/requests/%E0%A4%A`);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("BadPath");
  });

  it("signs in with a signed proof, once", async () => {
    service = await startService();
    const keypair = Keypair.random();
    const proof = await proveSession(keypair.publicKey(), AUDIENCE, keypairSigner(keypair));
    const first = await service.call("POST", "/v1/sessions", proof);
    expect(first.status).toBe(201);
    expect(first.body.account).toBe(keypair.publicKey());
    expect((await service.call("GET", "/v1/sessions/current", undefined, first.body.token)).body).toEqual({ account: keypair.publicKey() });
    const again = await service.call("POST", "/v1/sessions", proof);
    expect(again).toMatchObject({ status: 401, body: { error: "BadSessionProof", message: "this proof was used already" } });
  });

  it("refuses proofs for another service, out of time or signed by someone else", async () => {
    service = await startService();
    const keypair = Keypair.random();
    const refused = async (proof: unknown) => (await service.call("POST", "/v1/sessions", proof)).body.error;
    expect(await refused(await proveSession(keypair.publicKey(), "https://elsewhere.test", keypairSigner(keypair)))).toBe("BadSessionProof");
    expect(await refused(await proveSession(keypair.publicKey(), AUDIENCE, keypairSigner(keypair), new Date(Date.now() - 6 * 60_000)))).toBe("BadSessionProof");
    expect(await refused(await proveSession(keypair.publicKey(), AUDIENCE, keypairSigner(Keypair.random())))).toBe("BadSessionProof");
    expect(await refused({ session: {}, signature: "" })).toBe("BadSessionProof");
  });

  it("ends sessions after an hour and refuses unknown tokens", async () => {
    service = await startService();
    const { token } = await service.signIn();
    expect((await service.call("GET", "/v1/sessions/current")).body.error).toBe("NoSession");
    expect((await service.call("GET", "/v1/sessions/current", undefined, "x".repeat(43))).body.error).toBe("NoSession");
    service.setClock(new Date(Date.now() + SESSION_SECONDS * 1000 + 1000));
    expect((await service.call("GET", "/v1/sessions/current", undefined, token)).status).toBe(401);
  });

  it("limits sessions per address and changes per account", async () => {
    service = await startService({ limits: { perPeer: 100, perAccount: 2, sessionsPerPeer: 3, windowMs: 60_000 }, routes: () => [touch] });
    const { token } = await service.signIn();
    await service.signIn();
    await service.signIn();
    await expect(service.signIn()).rejects.toThrow(/429/);
    expect((await service.call("POST", "/v1/test/touch", {}, token)).status).toBe(200);
    expect((await service.call("POST", "/v1/test/touch", {}, token)).status).toBe(200);
    expect((await service.call("POST", "/v1/test/touch", {}, token)).body.error).toBe("RateLimited");
  });

  it("a write route refuses an account that is not the session's", async () => {
    service = await startService({ routes: () => [touch] });
    const { account, token } = await service.signIn();
    expect((await service.call("POST", "/v1/test/touch", { account }, token)).status).toBe(200);
    expect(await service.call("POST", "/v1/test/touch", { account: Keypair.random().publicKey() }, token)).toMatchObject({ status: 403, body: { error: "NotYourAccount" } });
  });

  it("answers unknown routes, wrong methods, big bodies and non-JSON with a code", async () => {
    service = await startService();
    expect((await service.call("GET", "/v1/nothing")).status).toBe(404);
    expect((await service.call("GET", "/v1/sessions")).status).toBe(405);
    expect((await service.call("POST", "/v1/sessions", { pad: "x".repeat(70_000) })).status).toBe(413);
    const plain = await fetch(`${service.url}/v1/sessions`, { method: "POST", body: "hi" });
    expect(plain.status).toBe(415);
  });

  it("the OpenAPI document lists exactly the routes the service has", async () => {
    const unused = async () => {
      throw new Error("not called");
    };
    const chain = { accountExists: unused, registeredKeysHash: unused, leafOf: () => "", admit: unused };
    service = await startService({
      routes: (parts) => [...accountRoutes(parts, chain), ...requestRoutes(parts, { current: unused }), ...tagRoutes(parts), ...receiptRoutes(parts, null), ...usageRoutes(parts), ...publicRoutes(parts, { faucet: unused }), ...relayRoutes(parts, [])],
    });
    const { body: openapi } = await service.call("GET", "/v1/openapi.json");
    const documented = Object.entries(openapi.paths as Record<string, Record<string, { security?: unknown }>>)
      .flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => `${method.toUpperCase()} ${path} ${op.security ? "auth" : "open"}`))
      .sort();
    const served = service.app.routes.map((route) => `${route.method} ${route.path} ${route.auth ? "auth" : "open"}`).sort();
    expect(documented).toEqual(served);
  });
});

// A write route for the tests: names an account in the body, like the real ones.
const touch = {
  method: "POST" as const,
  path: "/v1/test/touch",
  auth: true,
  handle: async (ctx: Parameters<typeof ownAccount>[0]) => {
    const body = (await ctx.body()) as { account?: string };
    if (body.account !== undefined) ownAccount(ctx, body.account);
    return { body: { ok: true } };
  },
};
