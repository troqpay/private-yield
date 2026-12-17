// Sends transactions for the recorded runs. Signing stays in the Stellar and
// SPP CLIs, with named identities: no key enters these scripts or their output.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR, fail, INCLUSION_FEE, NETWORK, SPP_HOME, stellar } from "./lib.ts";
import { poolId } from "./reconcile/read.ts";

const WALLETS_DIR = process.env.PP_WALLETS_DIR ?? join(homedir(), ".local", "share", "privatepay", "wallets");

/** Calls the vault or the pool as `signer` and returns the hash of the transaction. */
export function invoke(contract: string, signer: string, fn: string, ...args: string[]): string {
  const { hashes } = stellar(["contract", "invoke", "--id", contract, "--source-account", signer, "--network", NETWORK, "--", fn, ...args]);
  if (hashes.length !== 1) fail(`${fn}: expected one transaction, got ${hashes.length}`);
  return hashes[0];
}

/** The local wallet of each account. `pp-admin` has one only to show that an account off the allowlist is refused. */
export const walletOf = (account: string) => join(WALLETS_DIR, account === "pp-admin" ? "outsider" : account.replace(/^pp-(test-)?/, ""));

/**
 * Runs the SPP CLI on one wallet. Returns its JSON, or the message it refused with. `input` goes to its
 * standard input. Some commands, such as `onboard`, print nothing when they succeed.
 */
export function trySpp<T>(account: string, args: string[], input?: string): { value: T } | { refusal: string } {
  // The wallet holds the account's private keys: only its owner may open the folder.
  mkdirSync(walletOf(account), { recursive: true, mode: 0o700 });
  const result = spawnSync(
    "spp",
    ["--deployment", CONFIG_DIR, "--circuits-dir", join(SPP_HOME, "circuits"), "--data-dir", walletOf(account), ...args, "--account", account, "--json"],
    { encoding: "utf8", input, env: { ...process.env, NO_COLOR: "1", STELLAR_INCLUSION_FEE: INCLUSION_FEE }, maxBuffer: 1 << 26 },
  );
  if (result.status !== 0) return { refusal: result.stderr.trim().split("\n").at(-1) ?? "" };
  return { value: (result.stdout.trim() ? JSON.parse(result.stdout) : undefined) as T };
}

function spp<T>(account: string, ...args: string[]): T {
  const result = trySpp<T>(account, args);
  return "refusal" in result ? fail(`spp ${args[0]}: ${result.refusal}`) : result.value;
}

/** A private transaction. Anything that would take more than one transaction stops the run. */
export function transact(account: string, ...args: string[]): string {
  const rows = spp<{ txHash?: string }[]>(account, ...args);
  if (rows.length !== 1 || !rows[0].txHash) fail(`spp ${args[0]}: expected one transaction, got ${JSON.stringify(rows)}`);
  return rows[0].txHash;
}

export const notesOf = (account: string) =>
  spp<{ notes: { amount_base_units: string }[] }>(account, "notes", poolId, "--unspent").notes.reduce(
    (total, note) => total + BigInt(note.amount_base_units),
    0n,
  );

/** Signs a transaction envelope with a named identity. */
export function signed(envelope: string, signer: string): string {
  const result = spawnSync("stellar", ["tx", "sign", "--sign-with-key", signer, "--network", NETWORK], {
    encoding: "utf8",
    input: envelope,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.status !== 0) fail(`sign as ${signer}: ${result.stderr.trim().split("\n").at(-1)}`);
  return result.stdout.trim();
}
