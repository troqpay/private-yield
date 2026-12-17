// The deployment folder against its schema (packages/sdk/schemas) and against
// itself: the pool holds the vault's shares, the contracts are the ones compiled
// in build.json, and the view key and the roles agree across files.
//
// Checks deployments/testnet/v2, or your own deployment with PP_DEPLOYMENT_DIR
// (docs/reproduce.md).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = process.env.PP_DEPLOYMENT_DIR ? resolve(process.env.PP_DEPLOYMENT_DIR) : join(ROOT, "deployments", "testnet", "v2");
const SCHEMA = JSON.parse(readFileSync(join(ROOT, "packages", "sdk", "schemas", "deployment.schema.json"), "utf8"));
const FILES = ["deployments", "network", "build", "circuits", "transactions"] as const;

const ajv = new Ajv2020({ allErrors: true, strict: true });
ajv.addSchema(SCHEMA);
const validate = (file: (typeof FILES)[number], data: unknown) => {
  const check = ajv.getSchema(`${SCHEMA.$id}#/$defs/${file}`);
  if (!check) throw new Error(`no schema for ${file}`);
  return check(data) ? [] : (check.errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message}`);
};

// Untyped on purpose: the first tests check every file against the schema.
const read = (file: string): any => JSON.parse(readFileSync(join(DIR, `${file}.json`), "utf8"));
const config = Object.fromEntries(FILES.map((file) => [file, read(file)]));
const { deployments, network, build, circuits, transactions } = config;
const pool = deployments.pools[0];

/** Every string and every key in a JSON value. */
function* walk(value: unknown, key = ""): Generator<{ key: string; text?: string }> {
  if (typeof value === "string") yield { key, text: value };
  else if (Array.isArray(value)) for (const item of value) yield* walk(item, key);
  else if (value && typeof value === "object")
    for (const [name, inner] of Object.entries(value)) {
      yield { key: name };
      yield* walk(inner, name);
    }
}

describe(`deployment in ${DIR.slice(ROOT.length) || DIR}`, () => {
  it.each(FILES)("%s.json follows the schema", (file) => {
    expect(validate(file, config[file])).toEqual([]);
  });

  it("names only valid testnet addresses and keeps no secret", () => {
    const strings = FILES.flatMap((file) => [...walk(config[file])]);
    const addresses = strings.flatMap(({ text }) => (text && /^[GC][A-Z2-7]{55}$/.test(text) ? [text] : []));
    expect(addresses.length).toBeGreaterThan(30);
    expect(addresses.filter((a) => !(a.startsWith("G") ? StrKey.isValidEd25519PublicKey(a) : StrKey.isValidContract(a)))).toEqual([]);
    expect(strings.filter(({ key }) => /secret|private|seed|mnemonic/i.test(key)).map(({ key }) => key)).toEqual([]);
    expect(strings.filter(({ text }) => text && /^S[A-Z2-7]{55}$/.test(text))).toEqual([]);
  });

  it("puts the vault's shares in the pool", () => {
    expect(pool.tokenContractId).toBe(network.vault.address);
    expect(pool.asset.contractId).toBe(network.vault.address);
    expect(pool.asset.symbol).toBe(network.vault.symbol);
    expect(network.vault.asset).toBe(network.usdc.contractId);
    expect(network.vault.strategy).toBe(network.defindex.strategy);
  });

  it("gives each role to the account network.json names", () => {
    const admin = network.accounts["pp-admin"].address;
    expect(deployments.admin).toBe(admin);
    expect(deployments.deployer).toBe(admin);
    const { roles } = network.vault;
    expect([roles.manager, roles.rebalanceManager, roles.emergencyManager]).toEqual([admin, admin, admin]);
    expect(roles.feeReceiver).toBe(network.accounts["pp-fees"].address);
    const addresses = Object.values(network.accounts).map((account) => (account as { address: string }).address);
    expect(new Set(addresses).size).toBe(addresses.length);
  });

  it("states the same view key in both files", () => {
    expect(pool.gvkAuthorityPubKey).toEqual(network.viewKey);
  });

  it("runs the contracts compiled in build.json", () => {
    const compiled = (name: string) => build.contracts[name] ?? { sha256: undefined, contractId: undefined };
    const expected: [string, string, string | undefined][] = [
      ["asp_membership.wasm", deployments.asp_membership, deployments.asp_membership_wasm_hash],
      ["asp_non_membership.wasm", deployments.asp_non_membership, deployments.asp_non_membership_wasm_hash],
      ["public_key_registry.wasm", deployments.public_key_registry, undefined],
      ["circom_groth16_verifier_testnet_keyOwnership.wasm", deployments.public_key_registry_verifier, deployments.public_key_registry_verifier_wasm_hash],
      // The pool proves with the allowlist, the blocklist and a traceable view key: circuit AB_gvk_T.
      ["circom_groth16_verifier_testnet_AB_gvk_T.wasm", deployments.verifiers.AB_gvk_T, undefined],
      ["pool_gvk.wasm", pool.poolContractId, undefined],
    ];
    for (const [name, contractId, hash] of expected) {
      expect(compiled(name).contractId, name).toBe(contractId);
      if (hash) expect(compiled(name).sha256, name).toBe(hash);
    }
    expect(Object.keys(build.contracts)).toHaveLength(expected.length);
  });

  it("has the fingerprints of the circuits the wallets prove with", () => {
    expect(Object.keys(circuits)).toEqual(expect.arrayContaining(["policy_tx_2_2_AB_gvk_T", "keyOwnership"]));
  });

  it("records each transaction once", () => {
    const hashes = transactions.map((tx: { hash: string }) => tx.hash);
    expect(new Set(hashes).size).toBe(hashes.length);
  });
});

describe("the deployment schema", () => {
  const changed = (edit: (copy: typeof deployments) => void) => {
    const copy = structuredClone(deployments);
    edit(copy);
    return validate("deployments", copy);
  };

  it("refuses any network but testnet", () => {
    expect(changed((d) => (d.networkPassphrase = "Public Global Stellar Network ; September 2015"))).not.toEqual([]);
    expect(changed((d) => (d.network = "mainnet"))).not.toEqual([]);
    expect(changed((d) => (d.rpcUrl = "https://mainnet.sorobanrpc.com/"))).not.toEqual([]);
  });

  it("refuses a pool without the allowlist or with a view key that cannot trace", () => {
    expect(changed((d) => (d.pools[0].policyFlags = ["blocklist"]))).not.toEqual([]);
    expect(changed((d) => (d.pools[0].gvkMode = "viewOnly"))).not.toEqual([]);
  });

  it("refuses a field it does not know, such as a key", () => {
    expect(changed((d) => (d.adminSecret = "x"))).not.toEqual([]);
    const accounts = structuredClone(network);
    accounts.accounts["pp-admin"].secret = "x";
    expect(validate("network", accounts)).not.toEqual([]);
  });

  it("refuses an address of the wrong kind", () => {
    expect(changed((d) => (d.pools[0].poolContractId = d.admin))).not.toEqual([]);
  });
});
