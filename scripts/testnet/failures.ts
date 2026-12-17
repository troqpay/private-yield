// What the v2 deployment must refuse (task D1-10): deposits of nothing, over
// the limit or while paused, an investment by someone who is not the manager,
// redemptions above the balance, a note spent twice, an account that was not
// admitted and the rest of the list in failures/cases.ts.
//
//   npm run failures                            against the live contracts, no key
//   node scripts/testnet/failures.ts --record   also what needs a key, recorded
//
// The first form only simulates. The second also pauses the strategy and then
// the pool's deposits, sends transactions that the network records as failed,
// reads the deployment around each group and writes evidence/failures-<ledger>.
// Both exit 1 when something is not refused as expected.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rpc, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { accountOf, depositCall, investCall, openCases, poolDepositCall, redeemCall, simulated } from "./failures/cases.ts";
import { caseProblems, type AllowedCase, type FailureRecord, problemsOf, type RefusedCase, summary } from "./failures/check.ts";
import { type Call, refusalIn, transactionFor, tryCall } from "./failures/contract.ts";
import { worldFrom } from "./full-run/replay.ts";
import { toJson } from "./json.ts";
import { fail, INCLUSION_FEE, NETWORK, PASSPHRASE, ROOT, server } from "./lib.ts";
import { units } from "./reconcile/checks.ts";
import { poolId, readSnapshot, strategyId, vaultId } from "./reconcile/read.ts";
import { invoke, notesOf, signed, transact, trySpp } from "./sign.ts";

const A = "pp-test-a";
const MANAGER = "pp-admin";
const UNIT = 10_000_000n;
const POOL_FEE = 100_000n;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const show = (item: RefusedCase, problems: string[]) => {
  console.log(`${problems.length === 0 ? "ok    " : "FAILED"} ${item.title}: ${item.expected.by}, ${item.expected.code}${item.hash ? ` ${item.hash}` : ""}`);
  for (const problem of problems) console.log(`         ${problem}`);
};

if (!process.argv.includes("--record")) {
  const now = await readSnapshot();
  const world = worldFrom(now, {});
  const cases = await openCases(now);
  const failed = cases.filter((item) => {
    const problems = caseProblems(item, world);
    show(item, problems);
    return problems.length > 0;
  });
  console.log(failed.length === 0 ? `all ${cases.length} refused as expected at ledger ${now.ledger}` : `${failed.length} of ${cases.length} not refused as expected`);
  process.exit(failed.length === 0 ? 0 : 1);
}

const record: FailureRecord = { network: NETWORK, groups: [] };
type Group = FailureRecord["groups"][number];

/** Signs a call the contract accepts now, `ahead` transactions from the account's next one, to send later. */
async function prepared(call: Call, signer: string, ahead = 0): Promise<Transaction> {
  const source = await server.getAccount(accountOf(signer));
  for (let skipped = 0; skipped < ahead; skipped++) source.incrementSequenceNumber();
  const ready = await server.prepareTransaction(transactionFor(call, source, INCLUSION_FEE, 900));
  return TransactionBuilder.fromXDR(signed(ready.toXDR(), signer), PASSPHRASE) as Transaction;
}

/** Sends a signed transaction and waits for the network's answer. */
async function send(transaction: Transaction): Promise<{ hash: string; response: rpc.Api.GetFailedTransactionResponse | rpc.Api.GetSuccessfulTransactionResponse }> {
  const { hash, status } = await server.sendTransaction(transaction);
  if (status !== "PENDING") fail(`${hash} was not taken by the network: ${status}`);
  for (let tries = 0; tries < 30; tries++) {
    const response = await server.getTransaction(hash);
    if (response.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) return { hash, response };
    await pause(2_000);
  }
  return fail(`${hash} never reached a ledger`);
}

/**
 * Sends a transaction that has to fail. RPC keeps the failure but not always
 * the contract's events, so when they are missing the same call is simulated
 * right after, in the state that made it fail.
 */
async function refusedOnNetwork(title: string, expected: RefusedCase["expected"], transaction: Transaction, call: Call, op: RefusedCase["op"]): Promise<RefusedCase> {
  const { hash, response } = await send(transaction);
  if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) return { title, how: "sent", expected, got: null, op, hash, ledger: response.ledger };
  const got = refusalIn(response.diagnosticEventsXdr ?? []) ?? (await tryCall(call)).refusal ?? null;
  return { title, how: "sent", expected, got, op, hash, ledger: response.ledger };
}

function refusedByWallet(title: string, code: string, account: string, ...args: string[]): RefusedCase {
  const result = trySpp(account, ...args);
  return { title, how: "wallet", expected: { by: "wallet", code }, got: "refusal" in result ? { by: "wallet", message: result.refusal.replace(/^Error: /, "") } : null };
}

async function allowed(title: string, call: Call, op: AllowedCase["op"]): Promise<AllowedCase> {
  const { refusal, ledger } = await tryCall(call);
  return { title, op, accepted: !refusal, ledger };
}

/** Runs the cases between two readings of the whole deployment. */
async function group(title: string, setup: Group["setup"], attempt: (before: Group["before"]) => Promise<{ cases: RefusedCase[]; allowed?: AllowedCase[] }>): Promise<Group> {
  console.log(`\n${title}`);
  const notes = { [A]: notesOf(A) };
  const before = await readSnapshot((await server.getLatestLedger()).sequence);
  const { cases, allowed: working = [] } = await attempt(before);
  const after = await readSnapshot((await server.getLatestLedger()).sequence);
  const world = worldFrom(before, notes);
  for (const item of cases) show(item, caseProblems(item, world));
  const done: Group = { title, notes, setup, before, cases, allowed: working, after, closing: [] };
  record.groups.push(done);
  return done;
}

const step = (title: string, hash: string) => {
  console.log(`  ${title}: ${hash}`);
  return { title, hash };
};
/** Undoes the pause in force. Also runs if the script stops halfway, so nothing stays paused. */
let undo: (() => string) | undefined;
process.on("exit", () => {
  if (undo) console.error(`stopped while paused; undone by ${undo()}`);
});
function resume(title: string) {
  const hash = undo!();
  undo = undefined;
  return step(title, hash);
}
const strategyPause = (fn: "pause_strategy" | "unpause_strategy") =>
  invoke(vaultId, MANAGER, fn, "--strategy_address", strategyId, "--caller", accountOf(MANAGER));
const redeemAll = (now: Group["before"]) => ({ shares: now.wallets[A], call: redeemCall(A, now.wallets[A]) });

// 1. Everything open.
await group("With everything open", [], async (before) => ({
  cases: [
    ...(await openCases(before)),
    refusedByWallet("Put shares into the pool from an account that was not admitted", "NotAdmitted", MANAGER, "deposit", poolId, "5"),
    refusedByWallet("Pay privately with no notes", "InsufficientNotes", A, "transfer", poolId, "1", "--to", accountOf("pp-test-b")),
  ],
}));

// 2. The strategy paused. The investment is signed while it is still allowed.
const deposit = 5n * UNIT;
const strategySetup = [
  step("Company A deposits 5 USDC into the vault, not invested yet",
    invoke(vaultId, A, "deposit", "--amounts_desired", JSON.stringify([String(deposit)]), "--amounts_min", JSON.stringify([String(deposit)]), "--from", accountOf(A), "--invest", "false")),
];
const ready = await readSnapshot((await server.getLatestLedger()).sequence);
if (ready.booked.lockedFee > 0n)
  strategySetup.push(step("The manager gives the holders back the fee locked so far, which testnet cannot pay out",
    invoke(vaultId, MANAGER, "release_fees", "--strategy", strategyId, "--amount", String(ready.booked.lockedFee))));
const idle = ready.vault.idle;
const investment = await prepared(investCall(MANAGER, idle), MANAGER, 1);
undo = () => strategyPause("unpause_strategy");
strategySetup.push(step("The manager pauses the Blend strategy", strategyPause("pause_strategy")));
const strategyPaused = await group("With the strategy paused", strategySetup, async (before) => ({
  cases: [
    await refusedOnNetwork("Invest the idle USDC, signed before the pause", { by: "vault", code: "StrategyPaused" }, investment, investCall(MANAGER, idle), { kind: "invest", amount: idle }),
  ],
  allowed: [
    await allowed("Company A can redeem all its shares", redeemAll(before).call, { kind: "redeem", from: A, shares: redeemAll(before).shares }),
    await allowed("The vault's first depositor can redeem all its shares, invested in the strategy", redeemCall(MANAGER, before.wallets[MANAGER]), { kind: "redeem", from: MANAGER, shares: before.wallets[MANAGER] }),
    await allowed("Company A can deposit, and its USDC waits in the vault", depositCall(A, deposit, true), { kind: "deposit", from: A, amount: deposit, invest: true }),
  ],
}));
strategyPaused.closing.push(resume("The manager resumes the strategy"));

// 3. The pool's deposits paused, with shares inside.
const poolSetup = [step("Company A puts 2 shares into the private pool", transact(A, "deposit", poolId, "2"))];
undo = () => invoke(poolId, MANAGER, "unpause_deposits");
poolSetup.push(step("The operator pauses the pool's deposits", invoke(poolId, MANAGER, "pause_deposits")));
const amount = 2n * UNIT + POOL_FEE;
const poolPaused = await group("With the pool's deposits paused", poolSetup, async () => ({
  cases: [
    await simulated({ title: "Put 2 more shares into the pool", expected: { by: "pool", code: "DepositsPaused" }, call: poolDepositCall(amount), op: { kind: "poolDeposit", owner: A, amount } }),
    refusedByWallet("The same, from company A's wallet", "DepositsPaused", A, "deposit", poolId, "2"),
  ],
}));
const out = notesOf(A) - POOL_FEE;
poolPaused.closing.push(step("Still paused, company A takes all its shares out of the pool", transact(A, "withdraw", poolId, units(out))));
poolPaused.closing.push(resume("The operator resumes the pool's deposits"));

// 4. The same redemption signed twice, while both are still allowed.
const holding = redeemAll(await readSnapshot((await server.getLatestLedger()).sequence));
const [once, twice] = [await prepared(holding.call, A), await prepared(holding.call, A, 1)];
const { hash: redeemed, response } = await send(once);
if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) fail(`the first redemption failed: ${redeemed}`);
await group("With the shares already redeemed", [step("Company A redeems all its shares", redeemed)], async () => ({
  cases: [
    await refusedOnNetwork("Redeem the same shares again, signed before the first redemption", { by: "vault", code: "InsufficientBalance" }, twice, holding.call, { kind: "redeem", from: A, shares: holding.shares }),
  ],
}));

const file = join(ROOT, "evidence", `failures-${record.groups[0].before.ledger}.json`);
mkdirSync(join(ROOT, "evidence"), { recursive: true });
writeFileSync(file, toJson(record));
writeFileSync(file.replace(/\.json$/, ".md"), summary(record));
console.log(`\nwrote ${file} and .md`);
const problems = problemsOf(record);
for (const problem of problems) console.error(`FAILED ${problem}`);
if (problems.length > 0) process.exitCode = 1;
