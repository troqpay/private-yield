// Reconciliation of the v2 deployment (task D1-7). Reads the vault, its Blend
// strategy, the SPP pool and the known wallets at one ledger, checks INV-1 to
// INV-6 (reconcile/checks.ts) and writes evidence/reconciliation-<ledger>.json
// with a Markdown summary next to it. Exits 1 when an invariant fails. Needs no
// key: every read is a simulation or a ledger entry.
//
//   npm run reconcile                     read the network now
//   npm run reconcile -- --from <file>    check a recorded reading again
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fromJson, toJson } from "./json.ts";
import { fail, ROOT } from "./lib.ts";
import { checkReadings, type Previous, type Readings, summary, warningsFor } from "./reconcile/checks.ts";
import { readLifetimes, readSnapshot } from "./reconcile/read.ts";

const EVIDENCE_DIR = join(ROOT, "evidence");
type Recorded = { readings: Readings };

/** The latest earlier reading of the same vault in evidence/, for INV-6. */
function previousReading(readings: Readings, skip?: string): Previous | undefined {
  if (!existsSync(EVIDENCE_DIR)) return undefined;
  const earlier = readdirSync(EVIDENCE_DIR)
    .filter((file) => /^reconciliation-\d+\.json$/.test(file))
    .map((file) => join(EVIDENCE_DIR, file))
    .filter((file) => file !== skip)
    .map((file) => fromJson<Recorded>(readFileSync(file, "utf8")).readings)
    .filter((item) => item.vault.address === readings.vault.address && item.ledger < readings.ledger)
    .sort((a, b) => b.ledger - a.ledger)[0];
  return earlier && { ledger: earlier.ledger, vault: earlier.vault.address, totalSupply: earlier.vault.totalSupply, netFunds: earlier.vault.netFunds };
}

const fromIndex = process.argv.indexOf("--from");
let readings: Readings;
let source: string | undefined;
if (fromIndex > 0) {
  source = resolve(process.argv[fromIndex + 1] ?? fail("--from takes a reconciliation file"));
  readings = fromJson<Recorded>(readFileSync(source, "utf8")).readings;
} else {
  const { usdc: _usdc, booked: _booked, protocolFeeReceiverCanHold: _canHold, ...snapshot } = await readSnapshot();
  readings = { ...snapshot, ...(await readLifetimes(snapshot.ledger)) };
}

const checks = checkReadings(readings, previousReading(readings, source));
const warnings = warningsFor(readings);
const ok = checks.every((item) => item.ok);
for (const item of checks) console.log(`${item.ok ? "ok    " : "FAILED"} ${item.id}  ${item.detail}`);
for (const warning of warnings) console.log(`warn   ${warning}`);

if (source) {
  console.log(`${ok ? "the recorded reading still checks" : "the recorded reading does not check"}: ${source}`);
} else {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const base = join(EVIDENCE_DIR, `reconciliation-${readings.ledger}`);
  writeFileSync(`${base}.json`, toJson({ readings, checks, warnings, ok }));
  writeFileSync(`${base}.md`, summary(readings, checks, warnings));
  console.log(`wrote ${base}.json and .md`);
}
if (!ok) process.exitCode = 1;
