// The complete cycle on the testnet, recorded (task D1-9): a company deposits
// USDC, the vault invests it, the shares enter the pool, two private payments
// go through relayers, the position earns for a while, the supplier takes a
// part out, and then everyone leaves with everything.
//
//   node scripts/testnet/full-run.ts                  run, record and replay
//   node scripts/testnet/full-run.ts --resume <file>  go on after a failed step
//     --sent <hash>    when that step's transaction did reach the network
//
// The whole deployment is read before the first step and after each one, and
// each transaction is read back from its own record. The run is written to
// evidence/full-run-<ledger>.json after every step, then replayed on the
// accounting model (full-run/replay.ts). Signing stays in the Stellar and SPP
// CLIs: no key enters this script, its output or the evidence.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { xdr } from "@stellar/stellar-sdk";
import type { Op } from "../../packages/sdk/src/accounting/index.ts";
import { fromJson, toJson } from "./json.ts";
import { address, CONFIG_DIR, fail, i128, INCLUSION_FEE, NETWORK, ROOT, simulateAt, SPP_HOME, stellar } from "./lib.ts";
import { recordTransaction } from "./full-run/record.ts";
import { replay, type Run, summary } from "./full-run/replay.ts";
import { units } from "./reconcile/checks.ts";
import { network, poolId, readSnapshot, strategyId, vaultId, type Snapshot } from "./reconcile/read.ts";

const WALLETS_DIR = process.env.PP_WALLETS_DIR ?? join(homedir(), ".local", "share", "privatepay", "wallets");
const UNIT = 10_000_000n;
const POOL_FEE = 100_000n;
const A = "pp-test-a";
const B = "pp-test-b";
const YIELD_MINUTES = 10;

const accountOf = (name: string) => network.accounts[name].address;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Calls the vault or the pool as `signer` and returns the hash of the transaction. */
function invoke(contract: string, signer: string, fn: string, ...args: string[]): string {
  const { hashes } = stellar(["contract", "invoke", "--id", contract, "--source-account", signer, "--network", NETWORK, "--", fn, ...args]);
  if (hashes.length !== 1) fail(`${fn}: expected one transaction, got ${hashes.length}`);
  return hashes[0];
}

/** Runs the SPP CLI on one wallet and returns its JSON. */
function spp<T>(account: string, ...args: string[]): T {
  const result = spawnSync(
    "spp",
    ["--deployment", CONFIG_DIR, "--circuits-dir", join(SPP_HOME, "circuits"), "--data-dir", join(WALLETS_DIR, account.replace("pp-test-", "")),
      ...args, "--account", account, "--json"],
    { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", STELLAR_INCLUSION_FEE: INCLUSION_FEE }, maxBuffer: 1 << 26 },
  );
  if (result.status !== 0) fail(`spp ${args[0]}: ${result.stderr.trim().split("\n").at(-1)}`);
  return JSON.parse(result.stdout) as T;
}

/** A private transaction. Anything that would take more than one transaction stops the run. */
function transact(account: string, ...args: string[]): string {
  const rows = spp<{ txHash?: string }[]>(account, ...args);
  if (rows.length !== 1 || !rows[0].txHash) fail(`spp ${args[0]}: expected one transaction, got ${JSON.stringify(rows)}`);
  return rows[0].txHash;
}

const notesOf = (account: string) =>
  spp<{ notes: { amount_base_units: string }[] }>(account, "notes", poolId, "--unspent").notes.reduce(
    (total, note) => total + BigInt(note.amount_base_units),
    0n,
  );

interface Planned {
  title: string;
  op: Op | { kind: "wait" };
  /** Sends the transaction and returns its hash. None for a wait. */
  send?: () => string;
}

const transfer = (from: string, to: string, amount: bigint, relayer: string, title: string): Planned => ({
  title,
  op: { kind: "pay", from, to, amount },
  send: () => transact(from, "transfer", poolId, units(amount), "--to", accountOf(to), "--sign-as", relayer),
});
const fromPool = (owner: string, amount: bigint, title: string): Planned => ({
  title,
  op: { kind: "poolWithdraw", owner, amount },
  send: () => transact(owner, "withdraw", poolId, units(amount)),
});
const redeem = (from: string, shares: bigint, title: string): Planned => ({
  title,
  op: { kind: "redeem", from, shares },
  send: () =>
    invoke(vaultId, from, "withdraw", "--withdraw_shares", String(shares), "--min_amounts_out", JSON.stringify([String((shares * 99n) / 100n)]), "--from", accountOf(from)),
});
/** Everything `owner` can take out of the pool in one transaction. */
const everythingFromPool = (owner: string, title: string) => fromPool(owner, notesOf(owner) - POOL_FEE, title);

/** The steps in order. Each is built when its turn comes, from the reading before it. */
const PLAN: ((now: Snapshot) => Planned)[] = [
  () => ({
    title: "Company A deposits 60 USDC into the vault, not invested yet",
    op: { kind: "deposit", from: A, amount: 60n * UNIT, invest: false },
    send: () =>
      invoke(vaultId, A, "deposit", "--amounts_desired", JSON.stringify([String(60n * UNIT)]), "--amounts_min", JSON.stringify([String(60n * UNIT)]),
        "--from", accountOf(A), "--invest", "false"),
  }),
  // `rebalance` also pays out the locked fee, and on testnet that fails: DeFindex's
  // receiving account has no trustline to this USDC. With no fee locked it goes through.
  (now) => ({
    title: "The manager gives the holders back the fee locked so far, which testnet cannot pay out",
    op: { kind: "releaseFees", amount: now.booked.lockedFee },
    send: () => invoke(vaultId, "pp-admin", "release_fees", "--strategy", strategyId, "--amount", String(now.booked.lockedFee)),
  }),
  (now) => ({
    title: "The manager invests the idle USDC through the Blend strategy",
    op: { kind: "invest", amount: now.vault.idle },
    send: () =>
      invoke(vaultId, "pp-admin", "rebalance", "--caller", accountOf("pp-admin"), "--instructions",
        JSON.stringify([{ Invest: [strategyId, String(now.vault.idle)] }])),
  }),
  () => ({
    // The pool takes its 0.01 share fee on top of the amount given to the CLI.
    title: "Company A puts 40 shares into the private pool",
    op: { kind: "poolDeposit", owner: A, amount: 40n * UNIT + POOL_FEE },
    send: () => transact(A, "deposit", poolId, "40"),
  }),
  () => transfer(A, B, 25n * UNIT, "pp-relayer-1", "Company A pays supplier B 25 shares, privately"),
  () => transfer(B, A, 8n * UNIT, "pp-relayer-2", "Supplier B pays 8 shares onward from what it received, privately"),
  () => ({ title: `The balances earn for ${YIELD_MINUTES} minutes`, op: { kind: "wait" } }),
  () => fromPool(B, 10n * UNIT, "Supplier B takes 10 shares out of the pool"),
  () => redeem(B, 10n * UNIT, "Supplier B redeems the 10 shares for USDC"),
  () => everythingFromPool(A, "Company A takes everything it has left out of the pool"),
  () => everythingFromPool(B, "Supplier B takes everything it has left out of the pool"),
  (now) => ({
    title: "The operator collects the pool's fees, and the pool is empty",
    op: { kind: "claimPoolFees", amount: now.pool.feesTotal, to: "pp-fees" },
    send: () => invoke(poolId, "pp-admin", "claim_fees", "--to", accountOf("pp-fees"), "--amount", String(now.pool.feesTotal)),
  }),
  (now) => redeem(A, now.wallets[A], "Company A redeems all its shares"),
  (now) => redeem(B, now.wallets[B], "Supplier B redeems all its shares"),
  (now) => redeem("pp-fees", now.wallets["pp-fees"], "The operator redeems the fees it collected"),
];

/**
 * What the vault's first depositor, the last one left, would get for all its
 * shares. Simulated on the contract, not sent, so the vault stays in use. Read
 * again until the simulation and the reading come from the same ledger.
 */
async function lastExit(): Promise<NonNullable<Run["lastExit"]>> {
  const holder = "pp-admin";
  for (let attempt = 1; attempt <= 6; attempt++) {
    const snapshot = await readSnapshot();
    const shares = snapshot.wallets[holder];
    const { value, ledger } = await simulateAt<bigint[]>(
      vaultId,
      "withdraw",
      [i128(shares), xdr.ScVal.scvVec([i128(0)]), address(accountOf(holder))],
      accountOf(holder),
    );
    if (ledger === snapshot.ledger) return { holder, shares, returned: value[0], snapshot };
  }
  return fail("the last exit and its reading never came from the same ledger");
}

const resumeAt = process.argv.indexOf("--resume");
let file: string;
let run: Run;
if (resumeAt > 0) {
  file = resolve(process.argv[resumeAt + 1] ?? fail("--resume takes a full-run file"));
  run = fromJson<Run>(readFileSync(file, "utf8"));
  console.log(`resuming ${file} after ${run.steps.length} steps`);
} else {
  const start = await readSnapshot();
  file = join(ROOT, "evidence", `full-run-${start.ledger}.json`);
  run = { network: NETWORK, notes: { start: { [A]: notesOf(A), [B]: notesOf(B) }, end: {} }, snapshots: [start], steps: [] };
}
const sentAt = process.argv.indexOf("--sent");
let sent = sentAt > 0 ? process.argv[sentAt + 1] : undefined;
const save = () => {
  mkdirSync(join(ROOT, "evidence"), { recursive: true });
  writeFileSync(file, toJson(run));
};

for (const plan of PLAN.slice(run.steps.length)) {
  const now = run.snapshots.at(-1)!;
  const { title, op, send } = plan(now);
  console.log(`${String(run.steps.length + 1).padStart(2)}. ${title}`);
  if (send) {
    const hash = sent ?? send();
    sent = undefined;
    const tx = await recordTransaction(hash, op.kind === "deposit" ? "deposit" : op.kind === "redeem" ? "withdraw" : undefined);
    console.log(`    ${hash}  ledger ${tx.ledger}, ${units(tx.feeCharged)} XLM by ${tx.source}`);
    run.steps.push({ title, op, tx });
    run.snapshots.push(await readSnapshot(tx.ledger));
  } else {
    await pause(YIELD_MINUTES * 60_000);
    run.steps.push({ title, op });
    run.snapshots.push(await readSnapshot(now.ledger + 1));
  }
  save();
}
run.notes.end = { [A]: notesOf(A), [B]: notesOf(B) };
run.lastExit = await lastExit();
save();

const result = replay(run);
writeFileSync(file.replace(/\.json$/, ".md"), summary(run, result));
console.log(`wrote ${file} and .md`);
for (const step of result.steps) for (const problem of step.problems) console.error(`FAILED ${step.title}: ${problem}`);
for (const problem of result.problems) console.error(`FAILED ${problem}`);
console.log(`${result.compared} values compared, largest difference ${result.largest}`);
if (!result.ok) process.exitCode = 1;
