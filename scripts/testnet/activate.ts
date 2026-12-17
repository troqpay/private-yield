// Activates a test company through the network service, as an application
// would: signs in with a session proof, registers the account's privacy keys
// if it has none, sends them with its membership blinding, and reads the
// account's state before and after.
//
//   node scripts/testnet/activate.ts <identity> <service url> --accept-disclaimer
//
// Signing stays in the Stellar CLI (SEP-53 messages) and the SPP CLI (keys);
// the membership blinding goes from the SPP CLI to the service and is never
// printed or kept. The flag says you read and accept the SPP disclaimer
// (`spp disclaimer`).
import { spawnSync } from "node:child_process";
import { rpc } from "@stellar/stellar-sdk";

import { capabilities } from "../../packages/sdk/src/network/index.ts";
import { type MessageSigner, proveSession } from "../../packages/sdk/src/index.ts";
import { fail, readJson } from "./lib.ts";
import { trySpp } from "./sign.ts";

const [identity, service] = process.argv.slice(2);
if (!identity || !service || !process.argv.includes("--accept-disclaimer"))
  fail("usage: node scripts/testnet/activate.ts <identity> <service url> --accept-disclaimer");

const deployments = readJson<{ rpcUrl: string; public_key_registry: string } | null>("deployments.json", null) ?? fail("no deployments.json");
const network = { rpc: new rpc.Server(deployments.rpcUrl), registry: deployments.public_key_registry };

const cli = (args: string[], input?: string) => {
  const result = spawnSync("stellar", args, { encoding: "utf8", input });
  if (result.status !== 0) fail(`stellar ${args[0]} ${args[1]}: ${result.stderr.trim().split("\n").at(-1)}`);
  return result.stdout.trim();
};
const account = cli(["keys", "address", identity]);
const signer: MessageSigner = async (message) => cli(["message", "sign", "--sign-with-key", identity, "-q"], message);

function spp<T>(args: string[]): T {
  const result = trySpp<T>(identity, args);
  return "refusal" in result ? fail(`spp ${args[0]}: ${result.refusal}`) : result.value;
}

const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const response = await fetch(new URL(path, service), {
    method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
};

const state = async () => (await capabilities(service, account, network)).state;
console.log(`${identity} ${account}: ${await state()}`);

const proof = await proveSession(account, (await (await fetch(new URL("/.well-known/privatepay.json", service))).json()).service, signer);
const session = await call("POST", "/v1/sessions", proof);
if (session.status !== 201) fail(`sign in: ${JSON.stringify(session.body)}`);
const token = session.body.token as string;

if ((await state()) === "unregistered") {
  spp(["onboard", "--accept", "--register", "--no-bootnode", "--explorer-url", "https://stellar.expert/explorer/testnet"]);
  console.log(`keys registered: ${await state()}`);
}
const keys = spp<{ note_public_key: string; encryption_public_key: string }>(["keys"]);
const { asp_secret: membershipBlinding } = spp<{ asp_secret: string }>(["asp-secret"]);
const activation = { account, noteKey: keys.note_public_key, encryptionKey: keys.encryption_public_key, membershipBlinding };

const first = await call("POST", "/v1/accounts/activate", activation, token);
console.log(`activate: ${first.status} ${JSON.stringify(first.body)}`);
const again = await call("POST", "/v1/accounts/activate", activation, token);
console.log(`activate again: ${again.status} ${JSON.stringify(again.body)}`);
console.log(`now: ${await state()}`);
if (![200, 201].includes(first.status) || again.status !== 200 || again.body.transaction !== first.body.transaction) process.exit(1);
