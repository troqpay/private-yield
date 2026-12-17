// Replays recorded runs on the accounting model. No network and no keys.
//
//   npm run replay                  every evidence/full-run-*.json
//   npm run replay -- <file> ...    the given files
//   npm run replay -- --write       also write each Markdown summary again
//
// Exits 1 when a step differs from the model by more than a unit or breaks an
// invariant, so an edited record fails.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { replay, type Run, summary, TOLERANCE } from "./full-run/replay.ts";
import { fromJson } from "./json.ts";

const EVIDENCE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "evidence");
const write = process.argv.includes("--write");
const given = process.argv.slice(2).filter((item) => item !== "--write").map((file) => resolve(file));
const files =
  given.length > 0
    ? given
    : readdirSync(EVIDENCE_DIR)
        .filter((file) => /^full-run-\d+\.json$/.test(file))
        .map((file) => join(EVIDENCE_DIR, file));
if (files.length === 0) {
  console.error("no recorded run in evidence/");
  process.exitCode = 1;
}

for (const file of files) {
  const run = fromJson<Run>(readFileSync(file, "utf8"));
  const result = replay(run);
  console.log(file);
  result.steps.forEach((step, index) => {
    const ok = step.problems.length === 0;
    console.log(`${ok ? "ok    " : "FAILED"} ${String(index + 1).padStart(2)}. ${step.title} (${step.compared} values, largest difference ${step.largest})`);
    for (const problem of step.problems) console.log(`         ${problem}`);
  });
  for (const problem of result.problems) console.log(`FAILED ${problem}`);
  console.log(
    result.ok
      ? `the model predicts the run: ${result.compared} values, largest difference ${result.largest}, limit ${TOLERANCE}`
      : "the model does not predict this run",
  );
  if (write) writeFileSync(file.replace(/\.json$/, ".md"), summary(run, result));
  if (!result.ok) process.exitCode = 1;
}
