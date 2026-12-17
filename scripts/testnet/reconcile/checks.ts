// Invariants INV-1 to INV-6 of the v2 deployment, checked on one reading of the
// network. Pure: no network and no files, so a recorded reading checks the same
// way it did when it was taken, and an edited one fails.

import { strategyRounding } from "../../../packages/sdk/src/accounting/index.ts";

export const DECIMALS = 7;
/** Units the vault locks for good at its first deposit. */
export const LOCKED_SHARES = 1_000n;
/** Blend keeps the bToken rate with 12 decimals. */
const B_RATE_SCALE = 10n ** 12n;
/** Units a chain of rounded-down divisions may lose. */
const ROUNDING = 2n;
/** Lifetime below which a contract or entry is reported. */
export const WARN_DAYS = 30;
/** Share of a tree's leaves above which it is reported. */
const WARN_FILL = 0.8;

export interface Readings {
  network: string;
  /** The ledger every read below agreed on. */
  ledger: number;
  readAt: string;
  vault: {
    address: string;
    asset: string;
    /** The asset's code, for the summary. */
    assetCode: string;
    totalSupply: bigint;
    /** What all shares redeem for now, after the fee not yet separated (`get_asset_amounts_per_shares`). */
    netFunds: bigint;
    idle: bigint;
    invested: bigint;
    total: bigint;
    allocations: { strategy: string; amount: bigint; paused: boolean }[];
    /** One per allocation, from `report()`: `lockedFee` is the fee already separated. */
    reports: { gainsOrLosses: bigint; lockedFee: bigint; prevBalance: bigint }[];
    /** The vault's own balance of its asset. */
    assetBalance: bigint;
    /** Shares the vault holds itself: the locked units. */
    lockedShares: bigint;
  };
  strategy: {
    address: string;
    blendPool: string;
    reserveId: number;
    /** `balance(vault)`: what the strategy owes the vault, fee included. */
    vaultBalance: bigint;
    /** The vault's strategy shares (`VaultPos`). */
    vaultShares: bigint;
    totalShares: bigint;
    totalBTokens: bigint;
    /** The strategy's position in the Blend pool, in bTokens. */
    blendBTokens: bigint;
    /** Blend's bToken rate at this ledger. */
    blendBRate: bigint;
  };
  pool: {
    address: string;
    /** Vault shares the pool contract holds. */
    shareBalance: bigint;
    notesTotal: bigint;
    feesTotal: bigint;
    nextIndex: bigint;
    levels: number;
  };
  allowlist: { address: string; nextIndex: bigint; levels: number };
  /** Vault shares of each known account. */
  wallets: Record<string, bigint>;
  lifetimes: { label: string; id: string; whose: "ours" | "third party"; instanceDays: number; codeDays: number | null }[];
  entries: { label: string; contract: string; days: number }[];
}

export interface Check {
  id: string;
  ok: boolean;
  detail: string;
}

/** The price point INV-6 compares with: a reading of the same vault at an earlier ledger. */
export interface Previous {
  ledger: number;
  vault: string;
  totalSupply: bigint;
  netFunds: bigint;
}

/** `value` in whole units, without trailing zeros. */
export function units(value: bigint, decimals = DECIMALS): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, -decimals);
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
const abs = (value: bigint) => (value < 0n ? -value : value);
const check = (id: string, problems: string[], detail: string): Check =>
  problems.length === 0 ? { id, ok: true, detail } : { id, ok: false, detail: problems.join("; ") };

/** INV-1: the pool's shares are its notes plus the fees it has not paid out. */
function inv1({ pool }: Readings): Check {
  const owed = pool.notesTotal + pool.feesTotal;
  const gap = pool.shareBalance - owed;
  const problems =
    gap === 0n
      ? []
      : [
          gap > 0n
            ? `the pool holds ${units(gap)} shares more than its notes and fees (sent to it directly?)`
            : `the pool holds ${units(-gap)} shares less than its notes and fees`,
        ];
  return check(
    "INV-1",
    problems,
    `the pool holds ${units(pool.shareBalance)} shares: ${units(pool.notesTotal)} in notes and ${units(pool.feesTotal)} in fees`,
  );
}

/** INV-2: every share is in the pool, in a known wallet or locked in the vault. */
function inv2({ vault, pool, wallets }: Readings): Check {
  const inWallets = sum(Object.values(wallets));
  const accounted = inWallets + pool.shareBalance + vault.lockedShares;
  const problems: string[] = [];
  if (vault.lockedShares !== LOCKED_SHARES)
    problems.push(`the vault holds ${vault.lockedShares} units of its own shares, not ${LOCKED_SHARES}`);
  if (accounted < vault.totalSupply)
    problems.push(
      `${units(vault.totalSupply)} shares issued, ${units(accounted)} found; ${units(vault.totalSupply - accounted)} are outside the known wallets`,
    );
  if (accounted > vault.totalSupply)
    problems.push(`${units(vault.totalSupply)} shares issued, but ${units(accounted)} are counted`);
  return check(
    "INV-2",
    problems,
    `${units(vault.totalSupply)} shares issued = ${units(inWallets)} in known wallets + ${units(pool.shareBalance)} in the pool + ${units(vault.lockedShares)} locked`,
  );
}

/** INV-3: the vault's funds are what sits idle plus what is invested, less the fee already separated. */
function inv3({ vault, strategy }: Readings): Check {
  const problems: string[] = [];
  if (vault.total !== vault.idle + vault.invested)
    problems.push(`total ${units(vault.total)} is not idle ${units(vault.idle)} + invested ${units(vault.invested)}`);
  const allocated = sum(vault.allocations.map((allocation) => allocation.amount));
  if (vault.invested !== allocated)
    problems.push(`invested ${units(vault.invested)} is not the ${units(allocated)} allocated to strategies`);
  if (vault.idle !== vault.assetBalance)
    problems.push(`idle ${units(vault.idle)} is not the vault's ${units(vault.assetBalance)} balance of the asset`);
  if (vault.allocations.length !== 1 || vault.allocations[0].strategy !== strategy.address || vault.reports.length !== 1)
    problems.push(`expected one allocation, to ${strategy.address}`);
  else if (vault.allocations[0].amount + vault.reports[0].lockedFee !== strategy.vaultBalance)
    problems.push(
      `the strategy holds ${units(strategy.vaultBalance)} for the vault, not the ${units(vault.allocations[0].amount)} allocated plus the ${units(vault.reports[0].lockedFee)} fee separated`,
    );
  const lockedFee = vault.reports[0]?.lockedFee ?? 0n;
  const code = vault.assetCode;
  return check(
    "INV-3",
    problems,
    `the vault manages ${units(vault.total)} ${code}: ${units(vault.idle)} idle + ${units(vault.invested)} invested; the strategy holds ${units(strategy.vaultBalance)} ${code} for it, of which ${units(lockedFee)} is the fee already separated`,
  );
}

/** INV-4: what the vault has invested is its part of the strategy's position in Blend. */
function inv4({ vault, strategy }: Readings): Check {
  const problems: string[] = [];
  if (strategy.totalBTokens !== strategy.blendBTokens)
    problems.push(
      `the strategy counts ${units(strategy.totalBTokens)} bTokens, Blend holds ${units(strategy.blendBTokens)} for it`,
    );
  if (strategy.vaultShares > strategy.totalShares || strategy.totalShares <= 0n)
    problems.push(`the vault has ${units(strategy.vaultShares)} of ${units(strategy.totalShares)} strategy shares`);
  const bTokens = strategy.totalShares > 0n ? (strategy.vaultShares * strategy.totalBTokens) / strategy.totalShares : 0n;
  const value = (bTokens * strategy.blendBRate) / B_RATE_SCALE;
  if (abs(value - strategy.vaultBalance) > ROUNDING)
    problems.push(
      `the vault's ${units(bTokens)} bTokens are worth ${units(value)} at Blend's rate, the strategy reports ${units(strategy.vaultBalance)}`,
    );
  const part = strategy.totalShares > 0n ? Number((strategy.vaultShares * 1_000_000n) / strategy.totalShares) / 10_000 : 0;
  return check(
    "INV-4",
    problems,
    `the vault has ${part}% of the strategy: ${units(bTokens)} of its ${units(strategy.blendBTokens)} bTokens in Blend, worth ${units(value)} ${vault.assetCode}`,
  );
}

/** INV-5: the notes are never worth more than the vault's funds. */
function inv5({ vault, pool }: Readings): Check {
  const notesValue = vault.totalSupply > 0n ? (vault.netFunds * pool.notesTotal) / vault.totalSupply : 0n;
  const problems: string[] = [];
  if (pool.shareBalance > vault.totalSupply) problems.push(`the pool holds more shares than were issued`);
  if (notesValue > vault.netFunds) problems.push(`the notes are worth ${units(notesValue)}, more than the vault's ${units(vault.netFunds)}`);
  return check(
    "INV-5",
    problems,
    `the notes are worth ${units(notesValue)} ${vault.assetCode} of the vault's ${units(vault.netFunds)} ${vault.assetCode}`,
  );
}

/**
 * INV-6: the share price, net of fees, does not fall without a loss the vault
 * recorded. A move of USDC between the vault and the strategy may cost its
 * holders the strategy's rounding, 8 units on 17 December 2026, so a reading
 * right after one is allowed that much.
 */
function inv6({ vault, strategy, ledger }: Readings, previous?: Previous): Check {
  if (!previous || previous.vault !== vault.address || previous.ledger >= ledger || previous.totalSupply <= 0n)
    return { id: "INV-6", ok: true, detail: "first reading of this vault: nothing to compare yet" };
  const rounding =
    ROUNDING +
    strategyRounding({
      totalShares: strategy.totalShares,
      totalBTokens: strategy.totalBTokens,
      bRate: strategy.blendBRate,
      blendBTokens: strategy.blendBTokens,
      shares: {},
    });
  // previous.netFunds / previous.totalSupply ≤ (vault.netFunds + rounding) / vault.totalSupply.
  const before = previous.netFunds * vault.totalSupply;
  const now = (vault.netFunds + rounding) * previous.totalSupply;
  const price = (funds: bigint, supply: bigint) => units((funds * 10n ** BigInt(DECIMALS)) / supply);
  const detail = `a share redeemed for ${price(previous.netFunds, previous.totalSupply)} at ledger ${previous.ledger} and for ${price(vault.netFunds, vault.totalSupply)} now`;
  if (now >= before) return { id: "INV-6", ok: true, detail };
  const loss = vault.reports.some((report) => report.gainsOrLosses < 0n);
  return loss
    ? { id: "INV-6", ok: true, detail: `${detail}; the drop matches a loss the vault recorded` }
    : { id: "INV-6", ok: false, detail: `${detail}, and the vault recorded no loss` };
}

export function checkReadings(readings: Readings, previous?: Previous): Check[] {
  return [inv1(readings), inv2(readings), inv3(readings), inv4(readings), inv5(readings), inv6(readings, previous)];
}

/** Lifetimes and tree use worth acting on. They do not fail the reconciliation. */
export function warningsFor(readings: Readings): string[] {
  const warnings: string[] = [];
  for (const item of readings.lifetimes) {
    const days = Math.min(item.instanceDays, item.codeDays ?? Infinity);
    if (days < WARN_DAYS) warnings.push(`${item.label} (${item.whose}) expires in ${days.toFixed(1)} days`);
  }
  for (const entry of readings.entries)
    if (entry.days < WARN_DAYS) warnings.push(`${entry.label} expires in ${entry.days.toFixed(1)} days`);
  for (const [name, tree] of [
    ["the pool's tree", readings.pool],
    ["the allowlist", readings.allowlist],
  ] as const) {
    if (Number(tree.nextIndex) / 2 ** tree.levels > WARN_FILL)
      warnings.push(`${name} has used ${tree.nextIndex} of its ${2 ** tree.levels} leaves`);
  }
  return warnings;
}

/** The reading, the checks and the warnings as a Markdown page. */
export function summary(readings: Readings, checks: Check[], warnings: string[]): string {
  const { vault, strategy, pool, allowlist } = readings;
  const failed = checks.filter((item) => !item.ok).length;
  const fill = (tree: { nextIndex: bigint; levels: number }) =>
    `${tree.nextIndex} of ${(2 ** tree.levels).toLocaleString("en-US")} leaves`;
  const lines = [
    `# Reconciliation at ledger ${readings.ledger}`,
    "",
    `Read on ${readings.readAt} from Stellar ${readings.network}. ${failed === 0 ? "Every invariant holds." : `${failed} invariant${failed === 1 ? "" : "s"} failed.`}`,
    "",
    "| Check | Result | Detail |",
    "|---|---|---|",
    ...checks.map((item) => `| ${item.id} | ${item.ok ? "ok" : "**failed**"} | ${item.detail} |`),
    "",
    "## Position",
    "",
    `- Vault \`${vault.address}\`: ${units(vault.totalSupply)} shares, redeemable for ${units(vault.netFunds)} ${vault.assetCode} after fees.`,
    `- ${units(vault.invested)} ${vault.assetCode} invested through the Blend strategy \`${strategy.address}\`, ${units(vault.idle)} idle.`,
    `- Pool \`${pool.address}\`: ${units(pool.shareBalance)} shares; its tree has used ${fill(pool)}.`,
    `- Allowlist \`${allowlist.address}\`: ${fill(allowlist)} used.`,
    "",
    "## Lifetimes",
    "",
    "| Contract | Whose | Instance (days) | Code (days) |",
    "|---|---|---|---|",
    ...readings.lifetimes.map(
      (item) =>
        `| ${item.label} \`${item.id}\` | ${item.whose} | ${item.instanceDays.toFixed(1)} | ${item.codeDays === null ? "built in" : item.codeDays.toFixed(1)} |`,
    ),
    "",
    "| Entry | Days |",
    "|---|---|",
    ...readings.entries.map((entry) => `| ${entry.label} | ${entry.days.toFixed(1)} |`),
    "",
    "## Warnings",
    "",
    ...(warnings.length > 0 ? warnings.map((warning) => `- ${warning}`) : ["None."]),
    "",
  ];
  return lines.join("\n");
}
