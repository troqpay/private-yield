// Runs the service: migrates the database, then listens on $PORT.
//
//   DATABASE_URL=postgres://... NETWORK_AUDIENCE=https://network.example node services/network/src/main.ts
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import pg from "pg";

import { Keypair, rpc } from "@stellar/stellar-sdk";

import { vaultPrice } from "../../../packages/sdk/src/network/reads.ts";
import { keypairSigner } from "../../../packages/sdk/src/signing.ts";

import { accountRoutes } from "./accounts.ts";
import { createApp } from "./app.ts";
import { type AdminSigner, cliAdmin, keypairAdmin, stellarChain } from "./chain.ts";
import { readDeployment } from "./config.ts";
import { migrate, pgDb } from "./db.ts";
import { publicRoutes } from "./public.ts";
import { receiptRoutes, type ReceiptSigner } from "./receipts.ts";
import { type Relayer, relayRoutes } from "./relay.ts";
import { requestRoutes } from "./requests.ts";
import { tagRoutes } from "./tags.ts";
import { usageRoutes } from "./usage.ts";

const need = (name: string) => process.env[name] || (console.error(`[network] set ${name}`), process.exit(1));

const db = pgDb(new pg.Pool({ connectionString: need("DATABASE_URL"), max: 10 }));
const applied = await migrate(db, join(import.meta.dirname, "..", "migrations"));
if (applied.length) console.log(`[network] migrations applied: ${applied.join(", ")}`);

const deployment = readDeployment();
// The allowlist admin signs admissions: a secret in the host's variables, or a
// Stellar CLI identity on a developer's machine. Without either, activation answers 502.
const admin: AdminSigner = process.env.ASP_ADMIN_SECRET
  ? keypairAdmin(Keypair.fromSecret(process.env.ASP_ADMIN_SECRET), deployment.networkPassphrase)
  : process.env.ASP_ADMIN_IDENTITY
    ? cliAdmin(process.env.ASP_ADMIN_IDENTITY)
    : async () => {
        throw new Error("no allowlist admin configured");
      };
const chain = stellarChain(deployment, admin);
// Relayers pay the fee of private transfers: secrets in the host's variables
// (RELAYER_SECRETS, comma separated), or Stellar CLI identities (RELAYER_IDENTITIES).
const relayers: Relayer[] = process.env.RELAYER_SECRETS
  ? process.env.RELAYER_SECRETS.split(",").map((secret) => {
      const keypair = Keypair.fromSecret(secret.trim());
      return { address: keypair.publicKey(), sign: keypairAdmin(keypair, deployment.networkPassphrase) };
    })
  : (process.env.RELAYER_IDENTITIES ?? "")
      .split(",")
      .filter(Boolean)
      .map((identity) => ({
        address: spawnSync("stellar", ["keys", "address", identity.trim()], { encoding: "utf8" }).stdout.trim(),
        sign: cliAdmin(identity.trim()),
      }));
// A request's page shows a button for each member's app in members.json. For runs on one
// machine: MEMBER_APP_URLS='{"troqpay":"http://127.0.0.1:5181/","reference-client":"http://127.0.0.1:5180/"}'.
const appUrls = JSON.parse(process.env.MEMBER_APP_URLS || "{}") as Record<string, string>;
// The key that signs receipts: a secret in the host's variables, or a file
// holding one on a developer's machine. Without either, receipts answer 503.
const receiptSecret = process.env.RECEIPT_SIGNER_SECRET || (process.env.RECEIPT_SIGNER_KEY_FILE ? readFileSync(process.env.RECEIPT_SIGNER_KEY_FILE, "utf8").trim() : "");
const receiptKey = receiptSecret ? Keypair.fromSecret(receiptSecret) : null;
const receiptSigner: ReceiptSigner | null = receiptKey ? { address: receiptKey.publicKey(), sign: keypairSigner(receiptKey) } : null;
const rpcServer = new rpc.Server(deployment.rpcUrl);
const prices = { current: () => vaultPrice(rpcServer, deployment.networkPassphrase, deployment.settlement.asset) };

const app = createApp({
  db,
  deployment,
  audience: need("NETWORK_AUDIENCE"),
  peerHeader: process.env.PEER_HEADER,
  routes: (parts) => [
    ...accountRoutes(parts, chain, { bootnode: process.env.BOOTNODE_URL, receiptSigner: receiptSigner?.address }),
    ...requestRoutes(parts, prices),
    ...tagRoutes(parts),
    ...receiptRoutes(parts, receiptSigner),
    ...usageRoutes(parts),
    ...publicRoutes(parts, { appUrls }),
    ...relayRoutes(parts, relayers),
  ],
});
const port = Number(process.env.PORT ?? 8090);
createServer((request, response) => void app.handle(request, response)).listen(port, () => console.log(`[network] listening on ${port}`));
