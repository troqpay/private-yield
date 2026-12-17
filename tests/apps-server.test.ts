import type { AddressInfo } from "node:net";
import { request } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { server } from "../apps/shared/serve.ts";

let port = 0;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

/** A raw GET, so the path goes out exactly as written. */
const get = (path: string) =>
  new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) =>
    request({ host: "127.0.0.1", port, path, method: "GET" }, (response) => {
      response.resume();
      resolve({ status: response.statusCode!, headers: response.headers });
    })
      .on("error", reject)
      .end(),
  );

describe("the apps server", () => {
  it("answers an address it cannot read with 400 and keeps running", async () => {
    expect((await get("/%")).status).toBe(400);
    expect((await get("//")).status).toBe(400);
    expect((await get("/spp/%E0%A4%A")).status).toBe(400);
    expect([200, 404]).toContain((await get("/")).status);
  });

  it("sends the isolation headers, and pages with a policy that allows only their own scripts", async () => {
    const page = await get("/");
    expect(page.headers["cross-origin-opener-policy"]).toBe("same-origin");
    if (page.status === 200) expect(page.headers["content-security-policy"]).toContain("script-src 'self' 'wasm-unsafe-eval'");
  });
});
