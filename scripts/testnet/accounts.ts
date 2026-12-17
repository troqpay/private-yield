// Creates the testnet accounts of the v2 deployment and the pool's view key.
//
//   node scripts/testnet/accounts.ts
//   node scripts/testnet/accounts.ts --small   test USDC for one full cycle only
//   node scripts/testnet/accounts.ts --only pp-member-troqpay,pp-member-reference
//                                              touch only these; the rest stays as recorded
//
// The testnet exchange has little of Blend's USDC, so a second deployment in the
// same days may not find the 1,150 that the first form buys; --small buys 350.
//
// Safe to run again: an existing identity is reused, a funded account is left
// alone and test USDC is bought only up to each account's target. The Stellar
// CLI keeps the identities in ~/.config/stellar and the view key goes to
// ~/.config/privatepay/keys, both readable by the owner only. Only public
// addresses and the view key's public half reach network.json.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Asset } from "@stellar/stellar-sdk";
import { fail, identityAddress, KEYS_DIR, readJson, recordTransactions, server, SPP_HOME, stellar, writeJson } from "./lib.ts";

// Blend's test USDC: the only USDC the testnet Blend strategy accepts.
export const USDC = {
  code: "USDC",
  issuer: "GATALTGTWIOT6BUDBCZM3Q4OQ4BO2COLOAZ7IYSKPLC2PMSOPPGF5V56",
  contractId: "CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU",
};
const USDC_ASSET = new Asset(USDC.code, USDC.issuer);
const USDC_LINE = `${USDC.code}:${USDC.issuer}`;
// The testnet DEX has no direct XLM market for Blend's USDC. Its liquidity is
// against Circle's test USDC, so the purchase goes XLM -> Circle USDC -> Blend USDC.
const PATH_VIA = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** Most XLM one purchase may spend. Friendbot gives 10,000, worth nothing, so only the fees need to be left. */
const MAX_XLM = 8_000n;
const STROOPS = 10_000_000n;
const SMALL: Record<string, number> = { "pp-treasury": 200, "pp-test-a": 150 };
const targets = process.argv.includes("--small") ? SMALL : {};

interface Plan {
  role: string;
  /** Test USDC the account should hold, in whole USDC; null for no trustline. */
  usdc: number | null;
  /** Where missing USDC comes from: the DEX, or a payment from pp-treasury. The DEX is thin. */
  from?: "dex" | "treasury";
}

export const ACCOUNTS: Record<string, Plan> = {
  "pp-admin": { role: "Pool admin; vault manager, rebalance manager and emergency manager", usdc: 150, from: "dex" },
  "pp-asp": { role: "Admin of the allowlist and the blocklist", usdc: null },
  "pp-fees": { role: "Receives the vault fee and the pool fee", usdc: 0 },
  "pp-treasury": { role: "Test USDC for the demo companies and the test accounts", usdc: 1000, from: "dex" },
  "pp-sponsor": { role: "Pays network fees", usdc: null },
  "pp-relayer-1": { role: "Submits private payments", usdc: null },
  "pp-relayer-2": { role: "Submits private payments", usdc: null },
  "pp-relayer-3": { role: "Submits private payments", usdc: null },
  "pp-attest": { role: "Signs the network receipt", usdc: null },
  "pp-test-a": { role: "Pays in the short cycle and the tests", usdc: 300, from: "treasury" },
  "pp-test-b": { role: "Receives in the short cycle and the tests", usdc: 0 },
  "pp-member-troqpay": { role: "Member TroqPay: signs in for its usage statement and receives its part of the fees", usdc: null },
  "pp-member-reference": { role: "Member reference-client: signs in for its usage statement and receives its part of the fees", usdc: null },
};
const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1]?.split(",") : null;

async function accountExists(address: string): Promise<boolean> {
  try {
    await server.getAccountEntry(address);
    return true;
  } catch {
    return false;
  }
}

async function usdcBalance(address: string): Promise<bigint | null> {
  try {
    return (await server.getTrustline(address, USDC_ASSET)).balance().toBigInt();
  } catch {
    return null;
  }
}

async function ensureAccount(name: string, plan: Plan): Promise<string> {
  let address = identityAddress(name);
  if (!address) {
    stellar(["keys", "generate", name, "--network", "testnet", "--fund"]);
    address = identityAddress(name) ?? fail(`identity ${name} was not created`);
    console.log(`${name}: created and funded ${address}`);
  } else if (!(await accountExists(address))) {
    stellar(["keys", "fund", name, "--network", "testnet"]);
    console.log(`${name}: funded ${address}`);
  } else {
    console.log(`${name}: exists ${address}`);
  }

  if (plan.usdc === null) return address;
  let balance = await usdcBalance(address);
  if (balance === null) {
    const { hashes } = stellar(["tx", "new", "change-trust", "--source-account", name, "--line", USDC_LINE]);
    recordTransactions(`trustline ${name}`, hashes);
    balance = 0n;
    console.log(`${name}: USDC trustline ${hashes.join(", ")}`);
  }
  const missing = BigInt(targets[name] ?? plan.usdc) * STROOPS - balance;
  if (missing > 0n && plan.from === "treasury") {
    const { hashes } = stellar([
      "tx", "new", "payment",
      "--source-account", "pp-treasury",
      "--destination", address,
      "--asset", USDC_LINE,
      "--amount", String(missing),
    ]);
    recordTransactions(`usdc from treasury ${name}`, hashes);
    console.log(`${name}: received ${Number(missing) / 1e7} USDC from pp-treasury ${hashes.join(", ")}`);
  } else if (missing > 0n && plan.from === "dex") {
    const { hashes } = stellar([
      "tx", "new", "path-payment-strict-receive",
      "--source-account", name,
      "--send-asset", "native",
      "--send-max", String(MAX_XLM * STROOPS),
      "--destination", address,
      "--dest-asset", USDC_LINE,
      "--dest-amount", String(missing),
      "--path", PATH_VIA,
    ]);
    recordTransactions(`buy usdc ${name}`, hashes);
    console.log(`${name}: bought ${Number(missing) / 1e7} USDC ${hashes.join(", ")}`);
  }
  return address;
}

/** The pool's view key: generated once, never printed. Returns its public half. */
function ensureViewKey(): { x: string; y: string } {
  mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  chmodSync(KEYS_DIR, 0o700);
  const privateFile = join(KEYS_DIR, "gvk-private.json");
  const publicFile = join(KEYS_DIR, "gvk-public.json");
  const gvkeyGen = join(SPP_HOME, "bin", "gvkey-gen");
  if (!existsSync(privateFile)) {
    const result = spawnSync(gvkeyGen, ["generate", "--out-file", privateFile], { encoding: "utf8" });
    if (result.status !== 0) fail("gvkey-gen generate failed");
    writeFileSync(publicFile, result.stdout, { mode: 0o600 });
    console.log("view key: generated");
  } else {
    console.log("view key: exists");
  }
  chmodSync(privateFile, 0o600);
  chmodSync(publicFile, 0o600);
  const check = spawnSync(gvkeyGen, ["validate", "--file", publicFile], { encoding: "utf8" });
  if (check.status !== 0) fail("the view key's public half does not validate");
  const key = JSON.parse(readFileSync(publicFile, "utf8")) as { x: string; y: string };
  return { x: key.x, y: key.y };
}

process.umask(0o077);
const network = readJson<{ accounts?: Record<string, { address: string; role: string }> }>("network.json", {});
const accounts: Record<string, { address: string; role: string }> = {};
for (const [name, plan] of Object.entries(ACCOUNTS)) {
  const recorded = network.accounts?.[name];
  accounts[name] = only && !only.includes(name) && recorded ? recorded : { address: await ensureAccount(name, plan), role: plan.role };
}
writeJson("network.json", { ...network, usdc: USDC, accounts, viewKey: ensureViewKey() });
console.log("network.json: accounts and view key written");
