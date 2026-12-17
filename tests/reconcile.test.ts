import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { checkReadings, type Previous, type Readings, units } from "../scripts/testnet/reconcile/checks";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
// The reconciliation recorded on the testnet on 17 December 2026.
const RECORDED = join(ROOT, "evidence", "reconciliation-6299899.json");

const revive = (text: string) =>
  JSON.parse(text, (_key, value) => (typeof value === "string" && /^-?\d+$/.test(value) ? BigInt(value) : value));
const recorded = () => revive(readFileSync(RECORDED, "utf8")).readings as Readings;
const failed = (readings: Readings, previous?: Previous) =>
  checkReadings(readings, previous)
    .filter((check) => !check.ok)
    .map((check) => check.id);

describe("reconciliation", () => {
  it("passes on the reading recorded on the testnet", () => {
    expect(failed(recorded())).toEqual([]);
  });

  const edits: [string, (readings: Readings) => void, string[]][] = [
    ["the notes total", (r) => void (r.pool.notesTotal += 1n), ["INV-1"]],
    ["a wallet's shares", (r) => void (r.wallets["pp-test-a"] += 1n), ["INV-2"]],
    ["the locked units", (r) => void (r.vault.lockedShares -= 1n), ["INV-2"]],
    ["the idle funds", (r) => void (r.vault.idle += 1n), ["INV-3"]],
    ["what the strategy holds for the vault", (r) => void (r.strategy.vaultBalance += 10n), ["INV-3", "INV-4"]],
    ["the strategy's position in Blend", (r) => void (r.strategy.blendBTokens -= 1n), ["INV-4"]],
    ["the pool's shares", (r) => void (r.pool.shareBalance = r.vault.totalSupply + 1n), ["INV-1", "INV-2", "INV-5"]],
  ];
  it.each(edits)("fails when %s is edited", (_name, edit, expected) => {
    const readings = recorded();
    edit(readings);
    expect(failed(readings)).toEqual(expected);
  });

  it("fails when the share price falls without a loss the vault recorded", () => {
    const readings = recorded();
    const before = (netFunds: bigint): Previous => ({
      ledger: readings.ledger - 100,
      vault: readings.vault.address,
      totalSupply: readings.vault.totalSupply,
      netFunds,
    });
    expect(failed(readings, before(readings.vault.netFunds))).toEqual([]);
    // Right after a move of USDC, the strategy's rounding of 8 units and 2 from the reads.
    expect(failed(readings, before(readings.vault.netFunds + 10n))).toEqual([]);
    expect(failed(readings, before(readings.vault.netFunds + 11n))).toEqual(["INV-6"]);
    expect(failed(readings, before(readings.vault.netFunds + 1_000n))).toEqual(["INV-6"]);
    readings.vault.reports[0].gainsOrLosses = -1_000n;
    expect(failed(readings, before(readings.vault.netFunds + 1_000n))).toEqual([]);
  });

  it("exits with an error when a recorded reading is edited", { timeout: 30_000 }, () => {
    const run = (file: string) =>
      spawnSync(process.execPath, ["scripts/testnet/reconcile.ts", "--from", file], { cwd: ROOT, encoding: "utf8" });
    expect(run(RECORDED).status).toBe(0);

    const raw = JSON.parse(readFileSync(RECORDED, "utf8"));
    raw.readings.pool.notesTotal = String(BigInt(raw.readings.pool.notesTotal) + 1n);
    const edited = join(mkdtempSync(join(tmpdir(), "reconcile-")), "edited.json");
    writeFileSync(edited, JSON.stringify(raw));
    const result = run(edited);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("FAILED INV-1");
  });

  it("writes amounts in whole units", () => {
    expect(units(0n)).toBe("0");
    expect(units(1n)).toBe("0.0000001");
    expect(units(400_100_000n)).toBe("40.01");
    expect(units(-5n)).toBe("-0.0000005");
  });
});
