// Replays a recorded run on the accounting model and compares every step with
// the network. Pure: no network and no files, so the run replays the same way
// on any machine and an edited record fails.
//
// The model starts from the first reading and carries its own state to the
// end. What it takes from the network along the way is only what the vault
// does not control: Blend's rate at each transaction and the size of the
// strategy, which other vaults share. Everything else it has to predict.
import {
  addFlows,
  apply,
  assetsForShares,
  cloneWorld,
  flowProblems,
  mulDivCeil,
  mulDivFloor,
  netFunds,
  newWorld,
  noFlows,
  type Op,
  Refusal,
  SCALAR_12,
  stateProblems,
  stepProblems,
  strategyBalance,
  vaultHoldings,
  type World,
} from "../../../packages/sdk/src/accounting/index.ts";
import type { Snapshot } from "../reconcile/read.ts";
import { checkReadings, units } from "../reconcile/checks.ts";

/** Largest difference, in units of 10⁻⁷, between a predicted value and the network's. */
export const TOLERANCE = 1n;

/** A value a transaction wrote, right before and right after it. */
export interface Written {
  before: bigint;
  after: bigint;
}

export interface TxRecord {
  hash: string;
  ledger: number;
  at: string;
  /** Who signed it and paid for it. */
  source: string;
  /** In stroops, 10⁻⁷ XLM. */
  feeCharged: bigint;
  /** The values it wrote, from the ledger entry changes in its result. Names as in `valuesOf`. */
  wrote: Record<string, Written>;
  /** What the vault returned: shares minted by a deposit, USDC booked for a redemption. */
  returned?: bigint;
  /** Known accounts whose address appears anywhere in the transaction or its result. */
  mentions: string[];
}

export interface Step {
  title: string;
  /** What the transaction did, in the model's terms. `wait` is time passing with no transaction. */
  op: Op | { kind: "wait" };
  tx?: TxRecord;
}

export interface Run {
  network: string;
  /** Wallets whose notes are in the pool, with what each could spend before the first step and after the last. */
  notes: { start: Record<string, bigint>; end: Record<string, bigint> };
  /** One more than the steps: `snapshots[i]` is before step i and `snapshots[i + 1]` after it. */
  snapshots: Snapshot[];
  steps: Step[];
  /** The last holder's exit, simulated on the contract and not sent. */
  lastExit?: { holder: string; shares: bigint; returned: bigint; snapshot: Snapshot };
}

export interface StepResult {
  title: string;
  /** Values compared with the network. */
  compared: number;
  /** The largest difference among them, in units. */
  largest: bigint;
  problems: string[];
}

export interface Replay {
  steps: StepResult[];
  /** Problems of the run as a whole: the wallets' notes, the flows, the last exit. */
  problems: string[];
  compared: number;
  largest: bigint;
  ok: boolean;
  /** The world the model ends with. */
  world: World;
}

const VAULT = "vault";
const POOL = "pool";
const FEES = "pp-fees";
const DEFINDEX = "defindex";
const abs = (value: bigint) => (value < 0n ? -value : value);

/** What the vault does not control: Blend's rate and the whole strategy, shared with other vaults. */
interface Outside {
  totalShares: bigint;
  totalBTokens: bigint;
  blendBTokens: bigint;
  bRate: bigint;
}

const outsideOf = ({ strategy }: Snapshot): Outside => ({
  totalShares: strategy.totalShares,
  totalBTokens: strategy.totalBTokens,
  blendBTokens: strategy.blendBTokens,
  bRate: strategy.blendBRate,
});

const withOutside = (world: World, outside: Outside): World => {
  const next = cloneWorld(world);
  Object.assign(next.strategy, outside);
  return next;
};

/** A reading as a model state. Who owns which note is not public, so `notes` comes from the wallets. */
export function worldFrom(snapshot: Snapshot, notes: Record<string, bigint>, outside = outsideOf(snapshot)): World {
  const { vault, strategy, pool } = snapshot;
  const world = newWorld(outside.bRate, { ...snapshot.usdc });
  world.feeReceiver = FEES;
  world.protocolFeeReceiver = DEFINDEX;
  world.protocolFeeReceiverCanHold = snapshot.protocolFeeReceiverCanHold;
  world.vault.address = VAULT;
  world.vault.totalSupply = vault.totalSupply;
  world.vault.balances = { ...snapshot.wallets, [VAULT]: vault.lockedShares, [POOL]: pool.shareBalance };
  world.vault.idle = vault.idle;
  world.vault.report = { ...snapshot.booked };
  world.vault.strategyPaused = vault.allocations[0].paused;
  world.strategy = { ...outside, shares: { [VAULT]: strategy.vaultShares } };
  world.pool.address = POOL;
  world.pool.notesTotal = pool.notesTotal;
  world.pool.feesTotal = pool.feesTotal;
  world.pool.notes = { ...notes };
  world.pool.depositsPaused = snapshot.depositsPaused ?? false;
  return world;
}

/** Every value of the model a transaction can write, by name. */
export function valuesOf({ vault, strategy, pool, usdc }: World): Record<string, bigint> {
  return {
    "vault supply": vault.totalSupply,
    "vault idle": vault.idle,
    "vault booked balance": vault.report.prevBalance,
    "vault booked gains": vault.report.gainsOrLosses,
    "vault locked fee": vault.report.lockedFee,
    "vault strategy shares": strategy.shares[VAULT] ?? 0n,
    "strategy shares": strategy.totalShares,
    "strategy bTokens": strategy.totalBTokens,
    "blend bTokens": strategy.blendBTokens,
    "pool notes": pool.notesTotal,
    "pool fees": pool.feesTotal,
    ...Object.fromEntries(Object.entries(vault.balances).map(([holder, shares]) => [`shares of ${holder}`, shares])),
    ...Object.fromEntries(Object.entries(usdc).map(([holder, amount]) => [`usdc of ${holder}`, amount])),
  };
}

/** Values that belong to other vaults too, so only the transaction itself can be compared. */
const SHARED = new Set(["strategy shares", "strategy bTokens", "blend bTokens"]);
/** DeFindex receives fees from every vault, so only what a transaction moved counts. */
const isMove = (name: string) => name === `usdc of ${DEFINDEX}`;

/**
 * The outside world at the moment of a step. A transaction that moves money in
 * or out of the strategy writes Blend's rate and the strategy's totals. A
 * deposit that stays idle only reads them: there the totals are those of the
 * reading before it, and the rate is the one that gives the balance the vault
 * booked. Nothing else depends on the rate.
 */
function outsideDuring(step: Step, before: Snapshot, after: Snapshot): { before: Outside; after: Outside } {
  const wrote = step.tx?.wrote;
  const rate = wrote?.["blend rate"]?.after;
  if (wrote && rate !== undefined) {
    const at = (when: keyof Written): Outside => ({
      totalShares: wrote["strategy shares"][when],
      totalBTokens: wrote["strategy bTokens"][when],
      blendBTokens: wrote["blend bTokens"][when],
      bRate: rate,
    });
    return { before: at("before"), after: at("after") };
  }
  const booked = wrote?.["vault booked balance"]?.after;
  if (booked !== undefined) {
    const { strategy } = before;
    const bTokens = mulDivFloor(strategy.vaultShares, strategy.totalBTokens, strategy.totalShares);
    const lowest = mulDivCeil(booked, SCALAR_12, bTokens);
    const outside = { ...outsideOf(before), bRate: lowest > strategy.blendBRate ? lowest : strategy.blendBRate };
    return { before: outside, after: outside };
  }
  return { before: outsideOf(after), after: outsideOf(after) };
}

class Comparison {
  compared = 0;
  largest = 0n;
  readonly problems: string[] = [];

  value(name: string, predicted: bigint | undefined, network: bigint) {
    this.compared++;
    const gap = abs(network - (predicted ?? 0n));
    if (gap > this.largest) this.largest = gap;
    if (gap > TOLERANCE) this.problems.push(`${name}: the model gives ${predicted ?? "nothing"}, the network ${network}`);
  }
}

function replayStep(step: Step, start: World, before: Snapshot, after: Snapshot) {
  const { op, tx } = step;
  const compare = new Comparison();
  const outside = outsideDuring(step, before, after);
  if (outside.before.bRate < before.strategy.blendBRate || outside.after.bRate > after.strategy.blendBRate)
    compare.problems.push(
      `Blend's rate at the transaction, ${outside.before.bRate}, is not between the readings around it, ${before.strategy.blendBRate} and ${after.strategy.blendBRate}`,
    );

  const from = withOutside(start, outside.before);
  let to: World;
  try {
    to = op.kind === "wait" ? from : apply(from, op);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    compare.problems.push(`the model refuses what the network accepted: ${error.message}`);
    to = from;
  }

  // The transaction itself: each value it wrote, before and after.
  if (tx) {
    if (tx.ledger < before.ledger || tx.ledger > after.ledger)
      compare.problems.push(`ledger ${tx.ledger} is not between the readings at ${before.ledger} and ${after.ledger}`);
    const held = valuesOf(from);
    const predicted = valuesOf(to);
    for (const [name, value] of Object.entries(tx.wrote)) {
      if (name === "blend rate") continue;
      if (isMove(name)) {
        compare.value(`${name}, moved`, (predicted[name] ?? 0n) - (held[name] ?? 0n), value.after - value.before);
        continue;
      }
      if (!(name in predicted) && !(name in held)) {
        compare.problems.push(`the transaction wrote ${name}, which the model does not know`);
        continue;
      }
      compare.value(`${name}, before`, held[name], value.before);
      compare.value(name, predicted[name], value.after);
    }
    // And nothing it should have written is missing.
    for (const [name, value] of Object.entries(predicted))
      if (value !== (held[name] ?? 0n) && !(name in tx.wrote))
        compare.problems.push(`the model changes ${name}, and the transaction did not write it`);
    if (op.kind === "deposit") compare.value("shares returned", to.vault.totalSupply - from.vault.totalSupply, tx.returned ?? -1n);
    if (op.kind === "redeem") compare.value("USDC returned", assetsForShares(from.vault, from.strategy, op.shares), tx.returned ?? -1n);
    if (op.kind === "pay") {
      const companies = tx.mentions.filter((name) => name === op.from || name === op.to);
      if (companies.length > 0) compare.problems.push(`the private payment names ${companies.join(" and ")}`);
    }
  }

  // The whole deployment after it, at the next reading's rate.
  const at = withOutside(to, outsideOf(after));
  const predicted = valuesOf(at);
  const read = worldFrom(after, to.pool.notes);
  for (const [name, value] of Object.entries(valuesOf(read))) if (!SHARED.has(name)) compare.value(`${name}, read`, predicted[name], value);
  compare.value("strategy balance, read", strategyBalance(at.strategy, VAULT), after.strategy.vaultBalance);
  compare.value("value of all shares, read", netFunds(at), after.vault.netFunds);

  // The invariants, on what the network showed rather than on the model.
  compare.problems.push(...stateProblems(read, false));
  if (op.kind !== "wait") {
    const shown = worldFrom(before, start.pool.notes, outside.before);
    const shownAfter = worldFrom(after, to.pool.notes, outside.after);
    compare.problems.push(...stepProblems(shown, shownAfter, op));
  }
  for (const check of checkReadings({ ...after, lifetimes: [], entries: [] }, {
    ledger: before.ledger,
    vault: before.vault.address,
    totalSupply: before.vault.totalSupply,
    netFunds: before.vault.netFunds,
  }))
    if (!check.ok) compare.problems.push(`${check.id}: ${check.detail}`);

  return { compare, from, to };
}

/** Follows the run on the model, step by step. */
export function replay(run: Run): Replay {
  const problems: string[] = [];
  if (run.snapshots.length !== run.steps.length + 1)
    throw new Error(`${run.steps.length} steps need ${run.steps.length + 1} readings, not ${run.snapshots.length}`);

  let world = worldFrom(run.snapshots[0], run.notes.start);
  problems.push(...stateProblems(world, false));
  const flows = { ...noFlows(), deposited: vaultHoldings(world) };
  let largest = 0n;
  let compared = 0;
  const steps = run.steps.map((step, index): StepResult => {
    const { compare, from, to } = replayStep(step, world, run.snapshots[index], run.snapshots[index + 1]);
    // Between steps the strategy balance moves with Blend's rate; the step itself moves the rest.
    addFlows(flows, world, from, { kind: "rate", bRate: from.strategy.bRate });
    if (step.op.kind !== "wait") addFlows(flows, from, to, step.op);
    world = to;
    compared += compare.compared;
    if (compare.largest > largest) largest = compare.largest;
    return { title: step.title, compared: compare.compared, largest: compare.largest, problems: compare.problems };
  });
  problems.push(...flowProblems(flows, world));

  const whole = new Comparison();
  for (const holder of new Set([...Object.keys(run.notes.end), ...Object.keys(world.pool.notes)]))
    whole.value(`notes of ${holder}`, world.pool.notes[holder] ?? 0n, run.notes.end[holder] ?? 0n);
  if (run.lastExit) {
    const { holder, shares, returned, snapshot } = run.lastExit;
    const at = withOutside(world, outsideOf(snapshot));
    whole.value(`shares of ${holder}`, at.vault.balances[holder], shares);
    whole.value(`USDC for the last ${units(shares)} shares`, assetsForShares(at.vault, at.strategy, shares), returned);
  }
  problems.push(...whole.problems);
  compared += whole.compared;
  if (whole.largest > largest) largest = whole.largest;

  return { steps, problems, compared, largest, world, ok: problems.length === 0 && steps.every((step) => step.problems.length === 0) };
}

const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

/** The run and its replay as a Markdown page. */
export function summary(run: Run, result: Replay): string {
  const first = run.snapshots[0];
  const last = run.snapshots[run.snapshots.length - 1];
  const code = first.vault.assetCode;
  const people = Object.keys(run.notes.start);
  const transactions = run.steps.filter((step) => step.tx);
  const fees = transactions.reduce((total, step) => total + (step.tx?.feeCharged ?? 0n), 0n);
  const holdings = (snapshot: Snapshot, notes: Record<string, bigint>, name: string) =>
    `${units(snapshot.usdc[name] ?? 0n)} | ${units(snapshot.wallets[name])} | ${units(notes[name] ?? 0n)}`;
  const price = (snapshot: Snapshot) => units((snapshot.vault.netFunds * 10_000_000n) / snapshot.vault.totalSupply);
  const waited = run.steps.findIndex((step) => step.op.kind === "wait");
  const payments = transactions.filter((step) => step.op.kind === "pay");
  const problems = [...result.steps.flatMap((step) => step.problems.map((problem) => `${step.title}: ${problem}`)), ...result.problems];
  const lines = [
    `# Full cycle on Stellar Testnet, ledgers ${first.ledger} to ${last.ledger}`,
    "",
    `Run on ${first.readAt.slice(0, 10)}, ${first.readAt.slice(11, 16)} to ${last.readAt.slice(11, 16)} UTC, with test assets: deposit, investment, two private`,
    "payments, yield, a partial withdrawal and everyone's full exit.",
    "",
    result.ok
      ? `The accounting model predicted every step: ${result.compared} values compared with the network, largest difference ${result.largest} unit${result.largest === 1n ? "" : "s"} of 0.0000001. Every invariant holds after each one.`
      : `**The replay found ${problems.length} problem${problems.length === 1 ? "" : "s"}**, listed at the end.`,
    "",
    "| # | What happened | Transaction | Signed by | Fee (XLM) | Values compared | Largest difference |",
    "|---|---|---|---|---|---|---|",
    ...run.steps.map(({ title, tx }, index) => {
      const step = result.steps[index];
      const link = tx ? `[\`${tx.hash.slice(0, 8)}…\`](${EXPLORER}${tx.hash})` : "none";
      return `| ${index + 1} | ${title} | ${link} | ${tx ? `\`${tx.source}\`` : ""} | ${tx ? units(tx.feeCharged) : ""} | ${step.compared} | ${step.largest} |`;
    }),
    "",
    "## Who had what",
    "",
    `| Account | When | ${code} in the wallet | Vault shares in the wallet | Shares in the private pool |`,
    "|---|---|---|---|---|",
    ...people.flatMap((name) => [
      `| \`${name}\` | before | ${holdings(first, run.notes.start, name)} |`,
      `| \`${name}\` | after | ${holdings(last, run.notes.end, name)} |`,
    ]),
    "",
    "Only each company and the holder of the view key can see the last column.",
    "",
    "## What it shows",
    "",
    `- **The private payments do not name the companies.** ${payments
      .map((step) => `\`${step.tx?.hash.slice(0, 8)}…\` is signed by \`${step.tx?.source}\``)
      .join(" and ")}. Neither company's address appears anywhere in them, and no share moves.`,
    ...(waited >= 0
      ? [
          `- **The balances kept earning.** While they waited, a share went from ${price(run.snapshots[waited])} to ${price(run.snapshots[waited + 1])} ${code}. This is Blend's testnet rate on test assets, not real yield.`,
        ]
      : []),
    ...(last.protocolFeeReceiverCanHold
      ? []
      : [
          `- **The vault's fee stays in the vault.** ${units(last.booked.lockedFee)} ${code} of the yield is set aside for it. On testnet it cannot be paid out, because the account that receives DeFindex's part has no trustline to this ${code}; an investment by the manager tries to pay it too, so step ${run.steps.findIndex((step) => step.op.kind === "releaseFees") + 1} gives it back first. Deposits, payments and redemptions do not depend on it.`,
        ]),
    `- **The pool emptied.** It ends with ${units(last.pool.notesTotal)} shares in notes and ${units(last.pool.feesTotal)} in fees.`,
    ...(run.lastExit
      ? [
          `- **The last holder could leave too.** The vault's first depositor keeps ${units(run.lastExit.shares)} shares there so the deployment stays in use. Simulated on the contract at ledger ${run.lastExit.snapshot.ledger}, redeeming all of them pays ${units(run.lastExit.returned)} ${code}, as the model predicts.`,
        ]
      : []),
    `- **Network cost:** ${units(fees)} XLM for ${transactions.length} transactions.`,
    "",
    "## Check it again",
    "",
    "The JSON file next to this page holds every reading and every value each",
    "transaction wrote. No network and no key needed:",
    "",
    "```bash",
    `npm run replay -- evidence/full-run-${first.ledger}.json`,
    "```",
    "",
    "The model takes from the network only what the vault does not control: Blend's",
    "rate at each transaction and the size of the strategy, which other vaults",
    "share. The first deposit does not write the rate, so there it comes from the",
    "strategy balance the vault booked.",
    "",
    ...(problems.length > 0 ? ["## Problems", "", ...problems.map((problem) => `- ${problem}`), ""] : []),
  ];
  return lines.join("\n");
}
