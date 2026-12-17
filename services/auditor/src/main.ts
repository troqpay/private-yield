// Runs the auditor: no port, the only holder of the pool's view key. Every few
// seconds it decides the reported payments and writes the verdicts.
//
//   DATABASE_URL=postgres://... GVK_KEY_FILE=... SPP_STORAGE_ACCOUNT=... node services/auditor/src/main.ts
import { homedir } from "node:os";
import { join } from "node:path";
import pg from "pg";

import { readDeployment } from "../../network/src/config.ts";
import { pgDb } from "../../network/src/db.ts";
import { auditPending } from "./audit.ts";
import { chainSource } from "./source.ts";

const need = (name: string) => process.env[name] || (console.error(`[auditor] set ${name}`), process.exit(1));

const db = pgDb(new pg.Pool({ connectionString: need("DATABASE_URL"), max: 2 }));
const deployment = readDeployment();
const source = chainSource(deployment, {
  bin: process.env.SPP_BIN ?? "spp",
  dataDir: process.env.SPP_DATA_DIR ?? join(homedir(), ".local", "share", "privatepay", "wallets", "auditor"),
  keyFile: need("GVK_KEY_FILE"),
  storageAccount: need("SPP_STORAGE_ACCOUNT"),
  circuitsDir: process.env.SPP_CIRCUITS_DIR,
});
const every = Number(process.env.AUDIT_INTERVAL_SECONDS ?? 15) * 1000;
const once = process.argv.includes("--once");

for (;;) {
  try {
    for (const verdict of await auditPending(db, source, { pool: deployment.settlement.pool })) {
      const why = "reason" in verdict ? `: ${verdict.reason}` : "";
      console.log(`[auditor] ${verdict.id.slice(0, 12)} ${verdict.transaction.slice(0, 12)} ${verdict.verdict}${why}`);
    }
  } catch (error) {
    console.error(`[auditor] ${(error as Error).message}`);
  }
  if (once) process.exit(0);
  await new Promise((resolve) => setTimeout(resolve, every));
}
