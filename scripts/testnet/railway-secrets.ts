// Puts the hosted network's testnet secrets into its Railway services, from
// the local Stellar CLI identities and keys directory, without printing them:
//   network: ASP_ADMIN_SECRET (pp-asp), RELAYER_SECRETS (pp-relayer-1..3) and
//            RECEIPT_SIGNER_SECRET (the receipt key, made here the first time)
//   auditor: GVK_PRIVATE_KEY_JSON (the view key)
//
//   node scripts/testnet/railway-secrets.ts <project id> <environment id> <network service id> <auditor service id>
//   node scripts/testnet/railway-secrets.ts --check    (derive and compare only)
//
// Each key is derived from its identity's seed phrase as the Stellar CLI does
// (SEP-5, m/44'/148'/0') and checked against the public address in
// network.json before it goes anywhere. Uses the Railway CLI's login. Prints
// variable names and public addresses only.
import { createHmac, pbkdf2Sync } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

import { fail, KEYS_DIR, readJson } from "./lib.ts";

const check = process.argv.includes("--check");
const [project, environment, networkService, auditorService] = process.argv.slice(2);
if (!check && !auditorService) fail("usage: railway-secrets.ts <project id> <environment id> <network service id> <auditor service id>");

const network = readJson<{ accounts: Record<string, { address: string }> }>("network.json", { accounts: {} });

/** SEP-5: BIP-39 seed, then SLIP-10 ed25519 along m/44'/148'/0'. */
function sep5(mnemonic: string): Keypair {
  const seed = pbkdf2Sync(mnemonic.normalize("NFKD"), "mnemonic", 2048, 64, "sha512");
  let node = createHmac("sha512", "ed25519 seed").update(seed).digest();
  for (const index of [44, 148, 0]) {
    const at = Buffer.alloc(4);
    at.writeUInt32BE((index | 0x80000000) >>> 0);
    node = createHmac("sha512", node.subarray(32)).update(Buffer.concat([Buffer.alloc(1), node.subarray(0, 32), at])).digest();
  }
  return Keypair.fromRawEd25519Seed(node.subarray(0, 32));
}

function identity(name: string): Keypair {
  const file = readFileSync(join(homedir(), ".config", "stellar", "identity", `${name}.toml`), "utf8");
  const phrase = /^seed_phrase\s*=\s*"([^"]+)"/m.exec(file)?.[1];
  if (!phrase) fail(`${name} has no seed phrase`);
  const keypair = sep5(phrase);
  const expected = network.accounts[name]?.address;
  if (keypair.publicKey() !== expected) fail(`${name}: the derived key is not the address in network.json`);
  return keypair;
}

/** The key that signs the network's receipts. It holds no funds, so a random key in the keys directory does. */
function receiptKey(): Keypair {
  const file = join(KEYS_DIR, "receipt-signer.secret");
  if (!existsSync(file)) writeFileSync(file, `${Keypair.random().secret()}\n`, { mode: 0o600, flag: "wx" });
  return Keypair.fromSecret(readFileSync(file, "utf8").trim());
}

const asp = identity("pp-asp");
const relayers = ["pp-relayer-1", "pp-relayer-2", "pp-relayer-3"].map(identity);
const receipts = receiptKey();
console.log(`pp-asp ${asp.publicKey()}; relayers ${relayers.map((keypair) => keypair.publicKey().slice(0, 8)).join(", ")}: match network.json`);
console.log(`receipt key ${receipts.publicKey()}`);
if (check) process.exit(0);

const config = JSON.parse(readFileSync(join(homedir(), ".railway", "config.json"), "utf8"));
const token = config.user?.accessToken ?? config.user?.token;
if (!token) fail("log in with the Railway CLI first");
if (config.user?.tokenExpiresAt && config.user.tokenExpiresAt * 1000 < Date.now()) fail("the Railway login expired: run `railway whoami` to refresh it");

async function upsert(service: string, label: string, variables: Record<string, string>) {
  const response = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      query: "mutation ($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }",
      variables: { input: { projectId: project, environmentId: environment, serviceId: service, variables, skipDeploys: true } },
    }),
  });
  const answer = (await response.json()) as { errors?: { message: string }[] };
  if (!response.ok || answer.errors) fail(`Railway refused the variables for ${label}: ${answer.errors?.map((error) => error.message).join("; ") ?? response.status}`);
  console.log(`set ${Object.keys(variables).join(", ")} on ${label}`);
}

const viewKey = readFileSync(join(KEYS_DIR, "gvk-private.json"), "utf8").trim();
if (!JSON.parse(viewKey).privateKey) fail("gvk-private.json has no privateKey");

await upsert(networkService, "network", {
  ASP_ADMIN_SECRET: asp.secret(),
  RELAYER_SECRETS: relayers.map((keypair) => keypair.secret()).join(","),
  RECEIPT_SIGNER_SECRET: receipts.secret(),
});
await upsert(auditorService, "auditor", { GVK_PRIVATE_KEY_JSON: viewKey });
