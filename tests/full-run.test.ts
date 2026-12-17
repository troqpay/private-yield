import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { replay, type Run, TOLERANCE } from "../scripts/testnet/full-run/replay";
import { fromJson, toJson } from "../scripts/testnet/json";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EVIDENCE = join(ROOT, "evidence");
// Every full cycle recorded on the testnet.
const recorded = readdirSync(EVIDENCE)
  .filter((file) => /^full-run-\d+\.json$/.test(file))
  .map((file) => join(EVIDENCE, file));
const load = (file: string) => fromJson<Run>(readFileSync(file, "utf8"));
const problems = (run: Run) => {
  const result = replay(run);
  return [...result.steps.flatMap((step) => step.problems), ...result.problems];
};

describe("recorded full cycle", () => {
  it("has a recorded run", () => expect(recorded).not.toEqual([]));

  describe.each(recorded)("%s", (file) => {
    const step = (run: Run, kind: string) => run.steps.find((item) => item.op.kind === kind)!;
    const wrote = (run: Run, kind: string) => step(run, kind).tx!.wrote;

    it("is predicted by the accounting model, step by step", () => {
      const result = replay(load(file));
      expect(problems(load(file))).toEqual([]);
      expect(result.largest).toBeLessThanOrEqual(TOLERANCE);
      expect(result.compared).toBeGreaterThan(300);
    });

    it("covers the whole cycle", () => {
      const run = load(file);
      const kinds = run.steps.map((item) => item.op.kind);
      expect(new Set(kinds)).toEqual(
        new Set(["deposit", "releaseFees", "invest", "poolDeposit", "pay", "wait", "poolWithdraw", "redeem", "claimPoolFees"]),
      );
      expect(kinds.filter((kind) => kind === "pay")).toHaveLength(2);
      const end = run.snapshots.at(-1)!;
      expect([end.pool.shareBalance, end.pool.notesTotal, end.pool.feesTotal]).toEqual([0n, 0n, 0n]);
      expect(Object.values(run.notes.end)).toEqual(Object.values(run.notes.end).map(() => 0n));
    });

    it("names no company in the private payments, and moves nothing but the fee", () => {
      for (const { op, tx } of load(file).steps) {
        if (op.kind !== "pay") continue;
        expect(tx!.source).toMatch(/^pp-relayer-\d$/);
        expect(tx!.mentions).toEqual([tx!.source]);
        expect(Object.keys(tx!.wrote).sort()).toEqual(["pool fees", "pool notes"]);
      }
    });

    const edits: [string, (run: Run) => void, RegExp][] = [
      ["the shares a deposit minted", (run) => void (wrote(run, "deposit")["vault supply"].after += 2n), /vault supply: the model gives/],
      ["the USDC a redemption paid", (run) => void (wrote(run, "redeem")["usdc of pp-test-b"].after += 5n), /usdc of pp-test-b: the model gives/],
      ["what the vault returned", (run) => void (step(run, "redeem").tx!.returned! += 3n), /USDC returned/],
      ["the notes after a private payment", (run) => void (wrote(run, "pay")["pool notes"].after -= 2n), /pool notes: the model gives/],
      ["the amount of a private payment", (run) => void ((step(run, "pay").op as { amount: bigint }).amount += 10n), /notes of pp-test-/],
      ["the fee locked on the yield", (run) => void (wrote(run, "redeem")["vault locked fee"].after += 2n), /vault locked fee: the model gives/],
      ["what the strategy took", (run) => void (wrote(run, "invest")["vault strategy shares"].after -= 2n), /vault strategy shares: the model gives/],
      ["Blend's rate during a redemption", (run) => void (wrote(run, "redeem")["blend rate"].after *= 2n), /Blend's rate at the transaction/],
      ["the vault's idle funds in a reading", (run) => void (run.snapshots[1].vault.idle -= 2n), /vault idle, read/],
      ["the value of the shares in the last reading", (run) => void (run.snapshots.at(-1)!.vault.netFunds += 2n), /value of all shares, read/],
      ["the pool's shares in a reading", (run) => void (run.snapshots[4].pool.shareBalance += 2n), /INV-1/],
      ["the notes a wallet ends with", (run) => void (run.notes.end["pp-test-a"] += 2n), /notes of pp-test-a/],
      ["who signed a private payment", (run) => void step(run, "pay").tx!.mentions.push("pp-test-a"), /the private payment names pp-test-a/],
      ["the last holder's exit", (run) => void (run.lastExit!.returned += 2n), /USDC for the last/],
    ];
    it.each(edits)("fails when %s is edited", (_name, edit, expected) => {
      const run = load(file);
      edit(run);
      expect(problems(run).join("\n")).toMatch(expected);
    });

    it("exits with an error from the command line when the record is edited", { timeout: 30_000 }, () => {
      const check = (path: string) => spawnSync(process.execPath, ["scripts/testnet/replay.ts", path], { cwd: ROOT, encoding: "utf8" });
      expect(check(file).status).toBe(0);
      const run = load(file);
      wrote(run, "redeem")["vault supply"].after += 2n;
      const edited = join(mkdtempSync(join(tmpdir(), "full-run-")), "edited.json");
      writeFileSync(edited, toJson(run));
      const result = check(edited);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("FAILED");
    });
  });
});
