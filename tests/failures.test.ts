import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { type FailureRecord, nameOf, problemsOf, summary } from "../scripts/testnet/failures/check";
import { fromJson } from "../scripts/testnet/json";

const EVIDENCE = fileURLToPath(new URL("../evidence", import.meta.url));
// Every record of refused transactions made on the testnet.
const recorded = readdirSync(EVIDENCE)
  .filter((file) => /^failures-\d+\.json$/.test(file))
  .map((file) => join(EVIDENCE, file));
const load = (file: string) => fromJson<FailureRecord>(readFileSync(file, "utf8"));

describe("recorded refusals", () => {
  it("has a record", () => expect(recorded).not.toEqual([]));

  describe.each(recorded)("%s", (file) => {
    const find = (record: FailureRecord, title: RegExp) => record.groups.flatMap((group) => group.cases).find((item) => title.test(item.title))!;

    it("were refused as expected, as the model refuses them, with every balance unchanged", () => {
      expect(problemsOf(load(file))).toEqual([]);
    });

    it("cover what the plan asks for", () => {
      const errors = load(file).groups.flatMap((group) => group.cases.map((item) => `${item.got!.by}: ${nameOf(item.got!)}`));
      for (const error of [
        "vault: InsufficientAmount", // zero deposit
        "pool: WrongExtAmount", // above the limit
        "pool: DepositsPaused",
        "vault: Unauthorized", // not the manager
        "vault: InsufficientBalance", // redemption above the balance
        "wallet: NotAdmitted",
        "pool: AlreadySpentNullifier",
        "vault: InsufficientOutputAmount",
        "vault: StrategyPaused",
      ])
        expect(errors).toContain(error);
    });

    it("leave people able to take their money out while something is paused", () => {
      const { groups } = load(file);
      const strategyPaused = groups.find((group) => group.before.vault.allocations[0].paused)!;
      expect(strategyPaused.allowed.filter((item) => item.op.kind === "redeem" && item.accepted)).toHaveLength(2);
      const poolPaused = groups.find((group) => group.before.depositsPaused)!;
      expect(poolPaused.closing[0].title).toMatch(/Still paused, .* takes all its shares out/);
    });

    it("has the summary that the record gives", () => {
      expect(readFileSync(file.replace(/\.json$/, ".md"), "utf8")).toBe(summary(load(file)));
    });

    const edits: [string, (record: FailureRecord) => void, RegExp][] = [
      ["a refusal turned into an acceptance", (record) => void (find(record, /Redeem nothing/).got = null), /nothing refused it/],
      ["another error number", (record) => void (find(record, /Deposit nothing/).got = { by: "vault", error: 110 }), /expected vault: InsufficientAmount, got vault: AmountNotAllowed/],
      ["another contract refusing", (record) => void (find(record, /allowlist other than/).got = { by: "verifier", error: 0 }), /expected pool: InvalidProof, got verifier/],
      ["the amount tried", (record) => void ((find(record, /one unit more/).op as { shares: bigint }).shares -= 1n), /the model accepts it/],
      ["the error the model gives", (record) => void ((find(record, /one unit more/).op as { shares: bigint }).shares = 0n), /the model refuses it with vault: AmountNotAllowed/],
      ["a failed transaction without its hash", (record) => void delete find(record, /signed before the pause/).hash, /no transaction hash/],
      ["a wallet's message", (record) => void (find(record, /not admitted/).got = { by: "wallet", message: "timed out" }), /got wallet: timed out/],
      ["a balance after the attempts", (record) => void (record.groups[0].after.usdc["pp-test-a"] -= 1n), /usdc of pp-test-a went from/],
      ["the pool's notes after the attempts", (record) => void (record.groups[2].after.pool.notesTotal += 1n), /pool notes went from/],
      ["a pause that was not in force", (record) => void (record.groups[2].before.depositsPaused = false), /the model accepts it/],
      ["a redemption refused while paused", (record) => void (record.groups[1].allowed[0].accepted = false), /the contract refuses it/],
    ];
    it.each(edits)("fail the check when the record has %s", (_name, edit, expected) => {
      const record = load(file);
      edit(record);
      expect(problemsOf(record).join("\n")).toMatch(expected);
    });
  });
});
