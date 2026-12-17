// Starts the service on a free port over an in-memory Postgres (PGlite).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { Keypair } from "@stellar/stellar-sdk";

import { keypairSigner } from "../../../packages/sdk/src/signing.ts";
import { proveSession } from "../../../packages/sdk/src/session.ts";
import { type AppOptions, createApp } from "../src/app.ts";
import { readDeployment } from "../src/config.ts";
import { type Db, migrate } from "../src/db.ts";

export const AUDIENCE = "https://network.test";

export function pgliteDb(database: PGlite | Transaction): Db {
  return {
    query: async (sql, params) => (await database.query(sql, params)).rows as never,
    exec: async (sql) => {
      await database.exec(sql);
    },
    transaction: (run) => ("transaction" in database ? database.transaction((tx) => run(pgliteDb(tx))) : run(pgliteDb(database))),
  };
}

export async function startService(options: Partial<AppOptions> = {}) {
  const database = new PGlite();
  const db = pgliteDb(database);
  await migrate(db, join(import.meta.dirname, "..", "migrations"));
  let clock = new Date();
  const app = createApp({ db, deployment: readDeployment(), audience: AUDIENCE, now: () => clock, ...options });
  const server = createServer((request, response) => void app.handle(request, response));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const response = await fetch(url + path, {
      method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as any };
  };

  const signIn = async (keypair = Keypair.random()) => {
    const proof = await proveSession(keypair.publicKey(), AUDIENCE, keypairSigner(keypair), clock);
    const { status, body } = await call("POST", "/v1/sessions", proof);
    if (status !== 201) throw new Error(`sign in: ${status} ${JSON.stringify(body)}`);
    return { keypair, account: keypair.publicKey(), token: body.token as string };
  };

  return {
    app,
    db,
    url,
    call,
    signIn,
    setClock: (when: Date) => {
      clock = when;
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      await database.close();
    },
  };
}
