// Pays a member its part of the pool fees for a period (SPEC 5.3), in one
// transaction, and records the statement it paid against:
//   1. signs in as the member's account and reads its usage statement;
//   2. if pp-fees holds fewer shares than the member's part, pp-admin claims
//      the pool's collected fees to pp-fees;
//   3. pp-fees sends the member's part, in vault shares, to the member's account.
//
//   node scripts/testnet/payout.ts <member> [--from ISO] [--to ISO] [--service URL] [--statement-only]
//
// Writes evidence/payout-<member>-<from>-<to>.json and .csv, and refuses a
// period that overlaps one it has paid already. With --statement-only it records the statement
// as evidence/statement-<member>-<from>-<to>.json and .csv and pays nothing. Every signature comes from the Stellar CLI's
// identities: the session proof with `stellar message sign`, the transactions
// with `stellar contract invoke`.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The member's side goes through the SDK as published on npm, as another member's would.
import { type MembersFile, proveSession, type Statement, statementCsv } from "@umbufi/sdk";
import { address, fail, readJson, recordTransactions, ROOT, simulate, stellar } from "./lib.ts";

const HOSTED = "https://network-testnet.up.railway.app";
const option = (name: string) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const memberId = process.argv[2] ?? fail("usage: payout.ts <member> [--from ISO] [--to ISO] [--service URL]");
const service = option("--service") ?? HOSTED;

const members = readJson<MembersFile>("members.json", { members: [], rules: [] });
const network = readJson<{ accounts: Record<string, { address: string }> }>("network.json", { accounts: {} });
const deployments = readJson<{ pools: { poolContractId: string; tokenContractId: string }[] }>("deployments.json", { pools: [] });
const member = members.members.find((candidate) => candidate.id === memberId) ?? fail(`${memberId} is not in members.json`);
const identity = Object.entries(network.accounts).find(([, account]) => account.address === member.account)?.[0] ?? fail(`no identity in network.json holds ${member.account}`);
const feesAccount = network.accounts["pp-fees"].address;
const { poolContractId: pool, tokenContractId: vault } = deployments.pools[0];

/** SEP-53 signature by a CLI identity, in base64. */
const signAs = (name: string) => async (message: string) => {
  const result = spawnSync("stellar", ["message", "sign", "--sign-with-key", name], { input: message, encoding: "utf8" });
  if (result.status !== 0) fail(`stellar message sign failed for ${name}`);
  return result.stdout.trim();
};

async function call<T>(path: string, token?: string, body?: unknown): Promise<T> {
  const response = await fetch(new URL(path, service), {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const answer = await response.json();
  if (!response.ok) fail(`${path}: ${answer.error ?? response.status} ${answer.message ?? ""}`);
  return answer as T;
}

const known = await call<{ service: string }>("/.well-known/umbu.json");
const proof = await proveSession(member.account, known.service, signAs(identity));
const { token } = await call<{ token: string }>("/v1/sessions", undefined, proof);
const query = new URLSearchParams();
if (option("--from")) query.set("from", option("--from")!);
if (option("--to")) query.set("to", option("--to")!);
const statement = await call<Statement>(`/v1/members/${member.id}/usage${query.size ? `?${query}` : ""}`, token);
const part = BigInt(statement.totals.memberPart);
console.log(`${member.id}: ${statement.totals.payments} payments from ${statement.from} to ${statement.to}, part ${part} of ${statement.totals.poolFees} pool fee units`);
const period = `${member.id}-${statement.from.slice(0, 10)}-${statement.to.slice(0, 10)}`;
if (process.argv.includes("--statement-only")) {
  const only = join(ROOT, "evidence", `statement-${period}`);
  writeFileSync(`${only}.json`, `${JSON.stringify({ service, member: member.id, account: member.account, statement }, null, 2)}\n`);
  writeFileSync(`${only}.csv`, statementCsv(statement));
  console.log(`vault fee: ${statement.vaultFee.fractionBps} bps of the pool's share-seconds; evidence: ${only}.json and .csv`);
  process.exit(0);
}
if (part === 0n) fail("nothing to pay for this period");

const file = join(ROOT, "evidence", `payout-${period}`);
// No payment is shared twice: a period that overlaps one already paid is refused.
for (const name of readdirSync(join(ROOT, "evidence")).filter((name) => name.startsWith(`payout-${member.id}-`) && name.endsWith(".json"))) {
  const paid = (JSON.parse(readFileSync(join(ROOT, "evidence", name), "utf8")) as { statement: Statement }).statement;
  if (paid.from < statement.to && statement.from < paid.to) fail(`evidence/${name} already paid ${paid.from} to ${paid.to}; start at --from ${paid.to}`);
}

const transactions: { step: string; hash: string }[] = [];
const held = BigInt(await simulate<bigint>(vault, "balance", [address(feesAccount)]));
if (held < part) {
  const collected = BigInt(await simulate<bigint>(pool, "get_fees_total"));
  if (held + collected < part) fail(`pp-fees holds ${held} and the pool has collected ${collected}: less than ${part}`);
  const { hashes } = stellar(["contract", "invoke", "--id", pool, "--source-account", "pp-admin", "--send", "yes", "--", "claim_fees", "--to", feesAccount, "--amount", String(collected)]);
  recordTransactions(`claim pool fees for ${member.id}`, hashes);
  transactions.push({ step: `pp-admin claims ${collected} units of pool fees to pp-fees`, hash: hashes.at(-1)! });
  console.log(`claimed ${collected} pool fee units to pp-fees: ${hashes.at(-1)}`);
}
const before = BigInt(await simulate<bigint>(vault, "balance", [address(member.account)]));
const { hashes } = stellar(["contract", "invoke", "--id", vault, "--source-account", "pp-fees", "--send", "yes", "--", "transfer", "--from", feesAccount, "--to", member.account, "--amount", String(part)]);
recordTransactions(`pay ${member.id} its part of the pool fees`, hashes);
transactions.push({ step: `pp-fees pays ${member.id} ${part} vault share units`, hash: hashes.at(-1)! });
const after = BigInt(await simulate<bigint>(vault, "balance", [address(member.account)]));
if (after - before !== part) fail(`the member's balance moved by ${after - before}, not ${part}`);
console.log(`paid ${part} units to ${member.account}: ${hashes.at(-1)}`);

writeFileSync(`${file}.json`, `${JSON.stringify({ service, member: member.id, account: member.account, paid: part.toString(), transactions, statement }, null, 2)}\n`);
writeFileSync(`${file}.csv`, statementCsv(statement));
console.log(`evidence: ${file}.json and .csv`);
