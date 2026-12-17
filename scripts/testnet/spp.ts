// Deploys the Stellar Private Payments contracts of the v2 deployment and the
// pool whose token is the vault share, then reads every parameter back.
//
//   node scripts/testnet/spp.ts
//
// Uses the contracts compiled from SPP tag cli-v0.5.0 (SPP_HOME/contracts) and
// writes deployments.json in the format the SPP SDK, CLI and bootnode read,
// plus build.json and circuits.json. Safe to run again: a contract already in
// deployments.json that exists on chain is read back, not deployed again.
//
// The upstream deploy.sh refuses a pool whose token is a contract, so this
// script calls the constructors itself, as in October. The vault is not
// upgradable, which is what makes its share acceptable as the pool's token.
import { copyFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  CONFIG_DIR,
  fail,
  instance,
  latestLedger,
  NETWORK,
  PASSPHRASE,
  readJson,
  recordTransactions,
  RPC_URL,
  simulate,
  SPP_HOME,
  stellar,
  writeJson,
} from "./lib.ts";

/** Text every member signs to derive its privacy keys. Fixed for the pool's life. */
export const KDF_DOMAIN = "PrivatePay Testnet";
export const POOL = {
  /** 0.01 share per transaction, in the share's 7 decimals. */
  fee: 100_000n,
  /** 1 share: the least a deposit may leave in notes after the fee. */
  minimumDeposit: 10_000_000n,
  /** 10,000 shares: the most a deposit sends, fee included. */
  maximumDeposit: 100_000_000_000n,
  /** Must match the circuits: 20 for the pool, 10 for the allowlist. */
  levels: 20,
  aspLevels: 10,
  /** Allowlist and blocklist. */
  policyFlags: 3,
  /** Traceable: the view key opens inputs and outputs. */
  gvkMode: 2,
};
const VERIFIER_KEY = "AB_gvk_T";
const FILES = {
  aspMembership: "asp_membership.wasm",
  aspNonMembership: "asp_non_membership.wasm",
  poolVerifier: `circom_groth16_verifier_testnet_${VERIFIER_KEY}.wasm`,
  registryVerifier: "circom_groth16_verifier_testnet_keyOwnership.wasm",
  registry: "public_key_registry.wasm",
  pool: "pool_gvk.wasm",
} as const;
type Part = keyof typeof FILES;

interface Release {
  commit: string;
  bldimg: string;
  source: { file: string; sha256: string };
  contracts: { package: string; file: string; sha256: string; meta: [string, string][] }[];
}
interface Network {
  accounts: Record<string, { address: string }>;
  viewKey: { x: string; y: string };
  vault: { address: string; symbol: string };
}

const releaseDir = join(SPP_HOME, "contracts");
const release = JSON.parse(readFileSync(join(releaseDir, "contracts.json"), "utf8")) as Release;
const sha256 = (file: string) => createHash("sha256").update(readFileSync(join(releaseDir, file))).digest("hex");
const hashes = Object.fromEntries(
  Object.entries(FILES).map(([part, file]) => {
    const listed = release.contracts.find((entry) => entry.file === file)?.sha256;
    const actual = sha256(file);
    if (listed !== actual) fail(`${file} does not match contracts.json; rebuild the release`);
    return [part, actual];
  }),
) as Record<Part, string>;

const network = readJson<Network>("network.json", {} as Network);
if (!network.vault) fail("run scripts/testnet/vault.ts first");
const admin = network.accounts["pp-admin"].address;
const asp = network.accounts["pp-asp"].address;
const vault = network.vault.address;

// Progress of an interrupted run (local, not versioned), else what deployments.json records.
interface Manifest {
  asp_membership: string;
  asp_non_membership: string;
  verifiers: Record<string, string>;
  public_key_registry: string;
  public_key_registry_verifier: string;
  pools: { poolContractId: string; deploymentLedger: number }[];
}
const manifest = readJson<Manifest | null>("deployments.json", null);
const state = readJson<Partial<Record<Part, string>> & { deploymentLedger?: number }>(
  "deploy-state.json",
  manifest
    ? {
        aspMembership: manifest.asp_membership,
        aspNonMembership: manifest.asp_non_membership,
        poolVerifier: manifest.verifiers[VERIFIER_KEY],
        registryVerifier: manifest.public_key_registry_verifier,
        registry: manifest.public_key_registry,
        pool: manifest.pools[0]?.poolContractId,
        deploymentLedger: manifest.pools[0]?.deploymentLedger,
      }
    : {},
);

async function deployed(part: Part): Promise<string | null> {
  const id = state[part];
  if (!id) return null;
  try {
    await instance(id);
    return id;
  } catch {
    return null;
  }
}

async function deploy(part: Part, args: string[]): Promise<string> {
  const existing = await deployed(part);
  if (existing) {
    console.log(`${part}: exists ${existing}`);
    return existing;
  }
  const result = stellar([
    "contract", "deploy", "--wasm", join(releaseDir, FILES[part]),
    "--source-account", "pp-admin", "--network", NETWORK,
    ...(args.length ? ["--", ...args] : []),
  ]);
  const id = result.stdout.split("\n").at(-1)?.trim() ?? "";
  if (!/^C[A-Z2-7]{55}$/.test(id)) fail(`${part}: unexpected deploy output`);
  recordTransactions(`deploy ${part}`, result.hashes);
  state[part] = id;
  writeJson("deploy-state.json", state);
  console.log(`${part}: deployed ${id} ${result.hashes.join(", ")}`);
  return id;
}

const aspMembership = await deploy("aspMembership", ["--admin", asp, "--levels", String(POOL.aspLevels)]);
const aspNonMembership = await deploy("aspNonMembership", ["--admin", asp]);
const poolVerifier = await deploy("poolVerifier", []);
const registryVerifier = await deploy("registryVerifier", []);
const registry = await deploy("registry", ["--kdf-domain", KDF_DOMAIN, "--verifier", registryVerifier]);
if (!(await deployed("pool"))) {
  // The bootnode and every new wallet replay the pool's events from here.
  state.deploymentLedger = await latestLedger();
  writeJson("deploy-state.json", state);
}
const pool = await deploy("pool", [
  "--admin", admin,
  "--token", vault,
  "--verifier", poolVerifier,
  "--asp-membership", aspMembership,
  "--asp-non-membership", aspNonMembership,
  "--asp-membership-wasm-hash", hashes.aspMembership,
  "--asp-non-membership-wasm-hash", hashes.aspNonMembership,
  "--fee", POOL.fee.toString(),
  "--minimum-deposit-amount", POOL.minimumDeposit.toString(),
  "--maximum-deposit-amount", POOL.maximumDeposit.toString(),
  "--levels", String(POOL.levels),
  "--policy-flags", String(POOL.policyFlags),
  "--kdf-domain", KDF_DOMAIN,
  "--admin-view-key", JSON.stringify(network.viewKey),
  "--gvk-mode", String(POOL.gvkMode),
]);
const deploymentLedger = state.deploymentLedger ?? fail("the pool's deployment ledger is missing");

// Read every parameter back from the network.
const checks: [string, boolean][] = [];
const check = (label: string, ok: boolean) => checks.push([label, ok]);
const ids: Record<Part, string> = { aspMembership, aspNonMembership, poolVerifier, registryVerifier, registry, pool };
for (const part of Object.keys(FILES) as Part[]) {
  check(`${part} runs the compiled ${FILES[part]}`, (await instance(ids[part])).wasmHash === hashes[part]);
}
check("allowlist admin is pp-asp", (await simulate<string>(aspMembership, "get_admin")) === asp);
check("blocklist admin is pp-asp", (await simulate<string>(aspNonMembership, "get_admin")) === asp);
check("registry domain", (await simulate<string>(registry, "get_kdf_domain")) === KDF_DOMAIN);
check("registry verifier", (await simulate<string>(registry, "get_verifier")) === registryVerifier);
const poolInstance = (await instance(pool)).storage;
const hex = (value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("hex") : String(value));
const [membershipHash, nonMembershipHash] = await simulate<[Uint8Array, Uint8Array]>(pool, "get_asp_wasm_hashes");
const viewKey = await simulate<{ x: bigint; y: bigint }>(pool, "get_admin_view_key");
check("pool admin is pp-admin", (await simulate<string>(pool, "get_admin")) === admin);
check("pool token is the vault share", poolInstance.get("Token") === vault);
check("pool verifier", poolInstance.get("Verifier") === poolVerifier);
check("pool allowlist", poolInstance.get("ASPMembership") === aspMembership);
check("pool blocklist", poolInstance.get("ASPNonMembership") === aspNonMembership);
check("pool tree code hashes",
  hex(membershipHash) === hashes.aspMembership && hex(nonMembershipHash) === hashes.aspNonMembership);
check("pool fee 0.01 share", (await simulate<bigint>(pool, "get_fee")) === POOL.fee);
check("smallest deposit 1 share", BigInt(String(poolInstance.get("MinimumDepositAmount"))) === POOL.minimumDeposit);
check("largest deposit 10,000 shares", BigInt(String(poolInstance.get("MaximumDepositAmount"))) === POOL.maximumDeposit);
check("allowlist and blocklist on", (await simulate<number>(pool, "get_policy_flags")) === POOL.policyFlags);
check("pool domain", (await simulate<string>(pool, "get_kdf_domain")) === KDF_DOMAIN);
check("traceable view key mode", (await simulate<number>(pool, "get_gvk_mode")) === POOL.gvkMode);
check("pool view key is ours",
  viewKey.x === BigInt(network.viewKey.x) && viewKey.y === BigInt(network.viewKey.y));
check("deposits open", (await simulate<boolean>(pool, "deposits_paused")) === false);
for (const [label, ok] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
if (checks.some(([, ok]) => !ok)) fail("the deployment does not match its configuration");

writeJson("deployments.json", {
  network: NETWORK,
  kdf_domain: KDF_DOMAIN,
  deployer: admin,
  admin,
  asp_membership: aspMembership,
  added_asp_memberships: [],
  asp_non_membership: aspNonMembership,
  asp_membership_wasm_hash: hashes.aspMembership,
  asp_non_membership_wasm_hash: hashes.aspNonMembership,
  verifiers: { [VERIFIER_KEY]: poolVerifier },
  public_key_registry: registry,
  public_key_registry_verifier: registryVerifier,
  public_key_registry_verifier_wasm_hash: hashes.registryVerifier,
  pools: [
    {
      poolContractId: pool,
      tokenContractId: vault,
      deploymentLedger,
      enabled: true,
      policyFlags: ["allowlist", "blocklist"],
      asset: { kind: "contract", contractId: vault, symbol: network.vault.symbol },
      gvkMode: "traceable",
      gvkAuthorityPubKey: network.viewKey,
    },
  ],
  rpcUrl: `${RPC_URL}/`,
  networkPassphrase: PASSPHRASE,
});
writeJson("build.json", {
  spp: { repository: "NethermindEth/stellar-private-payments", tag: "cli-v0.5.0", commit: release.commit },
  image: release.bldimg,
  source: release.source,
  contracts: Object.fromEntries(
    (Object.keys(FILES) as Part[]).map((part) => [FILES[part], { sha256: hashes[part], contractId: ids[part] }]),
  ),
  check: "scripts/build-contracts.sh --rebuild <release dir>, in the SPP checkout at the tag",
});
copyFileSync(join(SPP_HOME, "circuits", "circuits.json"), join(CONFIG_DIR, "circuits.json"));
console.log("deployments.json, build.json and circuits.json written");
