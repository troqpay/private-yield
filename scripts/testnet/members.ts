// Opens the private wallets of the two test companies and admits them to the
// pool: accepts the SPP disclaimer, derives each wallet's keys, registers the
// public ones and adds the company's leaf to the allowlist. Also opens, without
// registering or admitting it, a wallet for pp-admin, which the failure tests
// use as the account that was not admitted.
//
//   node scripts/testnet/members.ts --accept-disclaimer
//
// The flag says that you read the SPP disclaimer (`spp disclaimer`) and accept
// it. Safe to run again: what a company already has is skipped. The bootnode
// is optional while the pool is less than 7 days old: PP_BOOTNODE_URL sets it.
// The secret behind a leaf goes from one SPP command to the next and is never
// printed or kept.
import { fail, readJson, writeJson } from "./lib.ts";
import { trySpp } from "./sign.ts";

const MEMBERS = ["pp-test-a", "pp-test-b"];
const OUTSIDER = "pp-admin";
const bootnode = process.env.PP_BOOTNODE_URL;

if (!process.argv.includes("--accept-disclaimer")) fail("read the SPP disclaimer with `spp disclaimer`, then run with --accept-disclaimer");

/** Runs an SPP command that prints JSON. The message of a refusal may not name a secret, so it is safe to show. */
function spp<T>(account: string, input: string | undefined, ...args: string[]): T {
  const result = trySpp<T>(account, args, input);
  return "refusal" in result ? fail(`spp ${args[0]} for ${account}: ${result.refusal}`) : result.value;
}

const registered = (account: string) => {
  const result = trySpp<{ registered: boolean }>(account, ["overview"]);
  return "value" in result && result.value.registered;
};

function open(account: string, register: boolean) {
  const result = trySpp(account, [
    "onboard", "--accept", register ? "--register" : "--no-register",
    ...(bootnode ? ["--bootnode-url", bootnode] : ["--no-bootnode"]),
    "--explorer-url", "https://stellar.expert/explorer/testnet",
  ]);
  if ("refusal" in result) fail(`spp onboard for ${account}: ${result.refusal}`);
}

// Which companies this machine admitted. The allowlist would take the same leaf twice.
const state = readJson<{ admitted?: string[] } & Record<string, unknown>>("deploy-state.json", {});
const admitted = new Set(state.admitted ?? []);
for (const account of MEMBERS) {
  if (registered(account)) console.log(`${account}: registered already`);
  else {
    open(account, true);
    if (!registered(account)) fail(`${account} did not register its keys`);
    console.log(`${account}: wallet open and keys registered`);
  }
  if (admitted.has(account)) {
    console.log(`${account}: admitted already`);
    continue;
  }
  const { note_public_key: noteKey } = spp<{ note_public_key: string }>(account, undefined, "keys");
  const { asp_secret: secret } = spp<{ asp_secret: string }>(account, undefined, "asp-secret");
  const { leaf } = spp<{ leaf: string }>("pp-asp", secret, "allowlist", "leaf", "--note-key", noteKey, "--asp-secret-file", "-");
  spp("pp-asp", undefined, "allowlist", "add", "--leaf", leaf, "--yes");
  admitted.add(account);
  writeJson("deploy-state.json", { ...state, admitted: [...admitted] });
  console.log(`${account}: admitted`);
}
open(OUTSIDER, false);
console.log(`${OUTSIDER}: wallet open, not registered and not admitted`);
