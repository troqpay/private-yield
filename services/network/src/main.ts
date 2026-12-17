// Runs the service: migrates the database, then listens on $PORT.
//
//   DATABASE_URL=postgres://... NETWORK_AUDIENCE=https://network.example node services/network/src/main.ts
import { createServer } from "node:http";
import { join } from "node:path";
import pg from "pg";

import { createApp } from "./app.ts";
import { readDeployment } from "./config.ts";
import { migrate, pgDb } from "./db.ts";

const need = (name: string) => process.env[name] || (console.error(`[network] set ${name}`), process.exit(1));

const db = pgDb(new pg.Pool({ connectionString: need("DATABASE_URL"), max: 10 }));
const applied = await migrate(db, join(import.meta.dirname, "..", "migrations"));
if (applied.length) console.log(`[network] migrations applied: ${applied.join(", ")}`);

const app = createApp({ db, deployment: readDeployment(), audience: need("NETWORK_AUDIENCE"), peerHeader: process.env.PEER_HEADER });
const port = Number(process.env.PORT ?? 8090);
createServer((request, response) => void app.handle(request, response)).listen(port, () => console.log(`[network] listening on ${port}`));
