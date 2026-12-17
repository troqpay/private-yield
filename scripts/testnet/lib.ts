// Shared helpers for the testnet v2 deployment scripts.
//
// Every transaction is signed by the Stellar CLI with a named identity, so no
// secret key enters these scripts, their output or the repository. Reads go
// straight to Stellar RPC.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Address,
  Contract,
  Keypair,
  nativeToScVal,
  Networks,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

export const NETWORK = "testnet";
export const PASSPHRASE = Networks.TESTNET;
export const RPC_URL = "https://soroban-testnet.stellar.org";
export const server = new rpc.Server(RPC_URL);

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The deployment the scripts work on: this repository's, or your own (docs/reproduce.md). */
export const CONFIG_DIR = process.env.PP_DEPLOYMENT_DIR ? resolve(process.env.PP_DEPLOYMENT_DIR) : join(ROOT, "deployments", "testnet", "v2");
/** Compiled SPP release (contracts, circuits, gvkey-gen, bootnode), outside the repository. */
export const SPP_HOME = process.env.SPP_HOME ?? join(homedir(), ".local", "share", "privatepay", "spp-0.5.0");
/** View key files, outside the repository and readable by the owner only. */
export const KEYS_DIR = process.env.PP_KEYS_DIR ?? join(homedir(), ".config", "privatepay", "keys");

/** About 180 days of 5-second ledgers: the longest extension the network accepts. */
export const MAX_EXTENSION_LEDGERS = 3_110_399;
export const SECONDS_PER_LEDGER = 5;

export interface CliResult {
  stdout: string;
  /** Hashes of the transactions the command signed, in order. */
  hashes: string[];
}

/** Inclusion fee for every transaction, in stroops: enough to get past brief surges. */
export const INCLUSION_FEE = "10000";

/** The CLI's error on one line. Its transaction results span many, with the reason in the middle. */
function errorIn(log: string): string {
  const start = log.lastIndexOf("error:");
  return log.slice(Math.max(start, 0)).replace(/\s+/g, " ").trim().slice(0, 400);
}

/** Runs the Stellar CLI against testnet. Throws with the CLI's error on failure. */
export function stellar(args: string[]): CliResult {
  const result = spawnSync("stellar", args, {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", STELLAR_NETWORK: NETWORK, STELLAR_INCLUSION_FEE: INCLUSION_FEE },
  });
  if (result.status !== 0) throw new Error(`stellar ${args.slice(0, 3).join(" ")}: ${errorIn(result.stderr || result.stdout)}`);
  return { stdout: result.stdout.trim(), hashes: transactionHashes(result.stderr) };
}

/** The transaction hashes in the CLI's log, once each and in order. */
export function transactionHashes(log: string): string[] {
  const found = [...log.matchAll(/(?:Signing transaction: |\/tx\/)([0-9a-f]{64})/g)].map((m) => m[1]);
  return [...new Set(found)];
}

/** Public address of a CLI identity, or null when the identity does not exist. */
export function identityAddress(name: string): string | null {
  const result = spawnSync("stellar", ["keys", "address", name], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function readJson<T>(file: string, fallback: T): T {
  const path = join(CONFIG_DIR, file);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : fallback;
}

export function writeJson(file: string, data: unknown): void {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, file), `${JSON.stringify(data, null, 2)}\n`);
}

export interface RecordedTransaction {
  step: string;
  hash: string;
  at: string;
}

/** Appends transaction hashes to transactions.json under a step name. */
export function recordTransactions(step: string, hashes: string[]): void {
  if (hashes.length === 0) return;
  const log = readJson<RecordedTransaction[]>("transactions.json", []);
  const at = new Date().toISOString();
  for (const hash of hashes) if (!log.some((entry) => entry.hash === hash)) log.push({ step, hash, at });
  writeJson("transactions.json", log);
}

export const i128 = (value: bigint | number | string) => nativeToScVal(BigInt(value), { type: "i128" });
export const address = (value: string) => Address.fromString(value).toScVal();

/**
 * Simulates a contract call, from a throwaway source unless the call needs
 * someone's authorization. Returns the decoded value and the ledger it was read at.
 */
export async function simulateAt<T = unknown>(
  contractId: string,
  fn: string,
  args: xdr.ScVal[] = [],
  source = Keypair.random().publicKey(),
): Promise<{ value: T; ledger: number }> {
  const transaction = new TransactionBuilder(new Account(source, "0"), {
    fee: "100",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(60)
    .build();
  const result = await server.simulateTransaction(transaction);
  if (rpc.Api.isSimulationError(result)) throw new Error(`${fn}: ${result.error.split("\n")[0]}`);
  if (!result.result) throw new Error(`${fn}: no return value`);
  return { value: scValToNative(result.result.retval) as T, ledger: result.latestLedger };
}

/** Simulates a contract call from a throwaway source. Returns the decoded value or throws. */
export async function simulate<T = unknown>(contractId: string, fn: string, args: xdr.ScVal[] = []): Promise<T> {
  return (await simulateAt<T>(contractId, fn, args)).value;
}

/** A contract storage key such as `VaultPos(address)`: the variant's symbol, then its fields. */
export const storageKey = (variant: string, ...fields: xdr.ScVal[]) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(variant), ...fields]);

export interface StoredEntry {
  value: unknown;
  liveUntilLedger: number | null;
}

/**
 * Reads persistent contract entries in one request, so they all come from the
 * same ledger. An entry the contract does not have comes back as null.
 */
export async function persistentEntries(
  requests: { contractId: string; key: xdr.ScVal }[],
): Promise<{ entries: (StoredEntry | null)[]; ledger: number }> {
  const ledgerKeys = requests.map(({ contractId, key }) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(contractId).toScAddress(),
        key,
        durability: xdr.ContractDataDurability.persistent(),
      }),
    ),
  );
  const response = await server.getLedgerEntries(...ledgerKeys);
  const found = new Map(response.entries.map((entry) => [entry.key.toXDR("base64"), entry]));
  return {
    ledger: response.latestLedger,
    entries: ledgerKeys.map((ledgerKey) => {
      const entry = found.get(ledgerKey.toXDR("base64"));
      if (!entry) return null;
      return { value: scValToNative(entry.val.contractData().val()), liveUntilLedger: entry.liveUntilLedgerSeq ?? null };
    }),
  };
}

export interface InstanceInfo {
  /** SHA-256 of the contract's Wasm, or "asset" for a Stellar asset contract. */
  wasmHash: string;
  liveUntilLedger: number | null;
  latestLedger: number;
  storage: Map<string, unknown>;
}

/** Reads a contract's instance entry: its code, its lifetime and the values it keeps there. */
export async function instance(contractId: string): Promise<InstanceInfo> {
  const response = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const entry = response.entries[0];
  if (!entry) throw new Error(`${contractId} has no instance on ${NETWORK}`);
  const data = entry.val.contractData().val().instance();
  const executable = data.executable();
  const storage = new Map<string, unknown>();
  for (const pair of data.storage() ?? []) storage.set(keyName(pair.key()), scValToNative(pair.val()));
  return {
    wasmHash:
      executable.switch().name === "contractExecutableWasm" ? executable.wasmHash().toString("hex") : "asset",
    liveUntilLedger: entry.liveUntilLedgerSeq ?? null,
    latestLedger: response.latestLedger,
    storage,
  };
}

/** Lifetime left on a contract's code, from its Wasm hash. */
export async function codeLiveUntil(wasmHash: string): Promise<number | null> {
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") }));
  const response = await server.getLedgerEntries(key);
  return response.entries[0]?.liveUntilLedgerSeq ?? null;
}

export function daysLeft(liveUntilLedger: number | null, latestLedger: number): number {
  if (!liveUntilLedger) return 0;
  return ((liveUntilLedger - latestLedger) * SECONDS_PER_LEDGER) / 86_400;
}

function keyName(key: xdr.ScVal): string {
  const native = scValToNative(key);
  return Array.isArray(native) ? native.map(String).join(":") : String(native);
}

export async function latestLedger(): Promise<number> {
  return (await server.getLatestLedger()).sequence;
}

/** Stops the script with a readable message. */
export function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}
