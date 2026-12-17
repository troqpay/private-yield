// Random sequences of deposits, investments, private payments, yield, losses,
// fees and redemptions. After every accepted step INV-1 to INV-10 must hold;
// at the end everyone leaves and INV-10 must still hold. A failure prints the
// seed: ACCOUNTING_SEED=<seed> ACCOUNTING_RUNS=1 npx vitest run accounting.property
// replays it alone.

import { describe, expect, it } from "vitest";

import {
  addFlows,
  apply,
  attempt,
  exitAll,
  exitProblems,
  flowProblems,
  type Flows,
  newWorld,
  noFlows,
  type Op,
  type Refusal,
  SCALAR_12,
  stateProblems,
  stepProblems,
  strategyBalance,
  type World,
} from "../src/accounting/index.ts";

const RUNS = Number(process.env.ACCOUNTING_RUNS ?? 5_000);
const FIRST_SEED = Number(process.env.ACCOUNTING_SEED ?? 20_261_217);
const UNIT = 10_000_000n;
const USERS = ["a", "b", "c"];
const OTHERS = ["other-1", "other-2"];

/** mulberry32: a small seeded generator, so a failing run can be replayed. */
function generator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type Random = () => number;
const below = (random: Random, n: number) => Math.floor(random() * n);
const pick = <T>(random: Random, items: T[]) => items[below(random, items.length)];

/** Up to `max`, spread over orders of magnitude so single units and large sums both come up. */
function amountUpTo(random: Random, max: bigint): bigint {
  if (max <= 0n) return 0n;
  const digits = 1 + below(random, max.toString().length);
  let value = 0n;
  for (let i = 0; i < digits; i++) value = value * 10n + BigInt(below(random, 10));
  return value % (max + 1n);
}

/** Part of `held`: often all of it, sometimes a little more than there is. */
function partOf(random: Random, held: bigint): bigint {
  const roll = random();
  if (roll < 0.15) return held;
  if (roll < 0.2) return held + 1n + amountUpTo(random, 1_000n);
  return amountUpTo(random, held);
}

/** Between `low` and `high`, or anything up to `high` when the range is empty. */
function amountBetween(random: Random, low: bigint, high: bigint): bigint {
  return high < low ? amountUpTo(random, high) : low + amountUpTo(random, high - low);
}

/** Mostly someone who can act, so steps go through; sometimes anyone, so refusals come up too. */
function actor(random: Random, candidates: string[], able: (who: string) => boolean): string {
  const ready = candidates.filter(able);
  return ready.length > 0 && random() < 0.8 ? pick(random, ready) : pick(random, candidates);
}

function startingWorld(random: Random): World {
  const bRate = SCALAR_12 + BigInt(below(random, 200_000)) * 1_000_000n;
  const usdc: Record<string, bigint> = { "other-1": 1_000_000n * UNIT, "other-2": 1_000_000n * UNIT };
  for (const user of USERS) usdc[user] = amountUpTo(random, 20_000n * UNIT);
  let world = newWorld(bRate, usdc);
  // Most runs start like testnet: other vaults already in the strategy, sometimes with rewards reinvested.
  if (random() < 0.8) {
    world = apply(world, { kind: "strategyDeposit", from: "other-1", amount: (1_000n + amountUpTo(random, 100_000n)) * UNIT });
    if (random() < 0.5) world = apply(world, { kind: "harvest", amount: amountUpTo(random, 500n * UNIT) + 1_000_000n });
  }
  return world;
}

const WEIGHTS: [Op["kind"], number][] = [
  ["deposit", 14],
  ["redeem", 10],
  ["invest", 6],
  ["unwind", 4],
  ["lockFees", 2],
  ["releaseFees", 1],
  ["distributeFees", 3],
  ["pauseStrategy", 1],
  ["poolDeposit", 10],
  ["pay", 12],
  ["poolWithdraw", 8],
  ["claimPoolFees", 2],
  ["pausePool", 1],
  ["rate", 12],
  ["harvest", 2],
  ["strategyDeposit", 4],
  ["strategyWithdraw", 3],
];
const TOTAL_WEIGHT = WEIGHTS.reduce((total, [, weight]) => total + weight, 0);

function randomOp(random: Random, world: World): Op {
  let roll = random() * TOTAL_WEIGHT;
  const kind = WEIGHTS.find(([, weight]) => (roll -= weight) < 0)?.[0] ?? "deposit";
  const { vault, strategy, pool, usdc } = world;
  const everyone = [...USERS, world.feeReceiver];
  const shares = (who: string) => vault.balances[who] ?? 0n;
  const notes = (owner: string) => (pool.notes[owner] ?? 0n) - pool.fee;
  switch (kind) {
    case "deposit": {
      const user = actor(random, USERS, (who) => (usdc[who] ?? 0n) > 0n);
      return { kind, from: user, amount: partOf(random, usdc[user] ?? 0n), invest: random() < 0.6 };
    }
    case "redeem": {
      const holder = actor(random, everyone, (who) => shares(who) > 0n);
      return { kind, from: holder, shares: partOf(random, shares(holder)) };
    }
    case "invest":
      return { kind, amount: partOf(random, vault.idle) };
    case "unwind":
      return { kind, amount: partOf(random, strategyBalance(strategy, vault.address) - vault.report.lockedFee) };
    case "pauseStrategy":
      return { kind, paused: random() < 0.4 };
    case "poolDeposit": {
      // Mostly within the pool's limits, sometimes anywhere.
      const lowest = pool.minimumDeposit + pool.fee;
      const owner = actor(random, everyone, (who) => shares(who) >= lowest);
      const highest = shares(owner) < pool.maximumDeposit ? shares(owner) : pool.maximumDeposit;
      return { kind, owner, amount: random() < 0.7 ? amountBetween(random, lowest, highest) : partOf(random, shares(owner)) };
    }
    case "pay": {
      const from = actor(random, everyone, (who) => notes(who) >= 0n);
      return { kind, from, to: pick(random, everyone), amount: partOf(random, notes(from)) };
    }
    case "poolWithdraw": {
      const owner = actor(random, everyone, (who) => notes(who) > 0n);
      return { kind, owner, amount: partOf(random, notes(owner)) };
    }
    case "claimPoolFees":
      return { kind, amount: partOf(random, pool.feesTotal), to: world.feeReceiver };
    case "pausePool":
      return { kind, paused: random() < 0.15 };
    case "rate": {
      // Interest most of the time, bad debt sometimes: up to 3% up or 2% down, and single steps of the rate.
      if (random() < 0.1) return { kind, bRate: strategy.bRate + BigInt(below(random, 3)) - 1n };
      const up = random() < 0.7;
      const ppm = BigInt(below(random, up ? 30_000 : 20_000));
      return { kind, bRate: (strategy.bRate * (up ? 1_000_000n + ppm : 1_000_000n - ppm)) / 1_000_000n };
    }
    case "harvest":
      if (strategy.totalShares === 0n) return { kind: "rate", bRate: strategy.bRate + 1n };
      return { kind, amount: amountUpTo(random, 100n * UNIT) };
    case "strategyDeposit": {
      const other = pick(random, OTHERS);
      return { kind, from: other, amount: partOf(random, usdc[other] ?? 0n) };
    }
    case "strategyWithdraw": {
      const other = pick(random, OTHERS);
      return { kind, from: other, amount: partOf(random, strategyBalance(strategy, other)) };
    }
    case "releaseFees":
      return { kind, amount: partOf(random, vault.report.lockedFee) };
    case "lockFees":
    case "distributeFees":
      return { kind };
  }
}

interface Tally {
  accepted: Record<string, number>;
  refused: Record<string, number>;
  /** Steps after which the vault had a loss booked. */
  lossesBooked: number;
  /** Rate falls while the vault had money in the strategy. */
  lossesTaken: number;
  /** Steps that charged a fee. */
  feesCharged: number;
  feesPaid: bigint;
  /** Runs in which Blend's rate went below 1 and Blend credited the strategy more bTokens than it counts. */
  bTokenSurplus: number;
  /** Refusals by contract error. */
  codes: Record<string, number>;
  /** Exits in which the vault refused everything until the manager gave the locked fee back. */
  unstuck: number;
  /** The largest gap between the vault's holdings and its flows, in units. */
  largestGap: bigint;
  steps: number;
}

const text = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** The parts of a state a failure needs: the vault's books and the strategy. */
const books = (world: World) =>
  text({
    idle: world.vault.idle,
    supply: world.vault.totalSupply,
    report: world.vault.report,
    strategyBalance: strategyBalance(world.strategy, world.vault.address),
    strategy: { ...world.strategy, shares: undefined },
  });

function check(problems: string[], seed: number, step: number, ops: Op[], before?: World, after?: World) {
  if (problems.length === 0) return;
  const states = before && after ? `\nbefore: ${books(before)}\nafter:  ${books(after)}` : "";
  throw new Error(`seed ${seed}, step ${step}:\n${problems.join("\n")}${states}\nsteps:\n  ${ops.map(text).join("\n  ")}`);
}

function runOnce(seed: number, tally: Tally) {
  const random = generator(seed);
  let world = startingWorld(random);
  const flows: Flows = noFlows();
  const ops: Op[] = [];
  let rateBelowOne = world.strategy.bRate < SCALAR_12;

  const accept = (before: World, after: World, op: Op, step: number) => {
    addFlows(flows, before, after, op);
    rateBelowOne ||= after.strategy.bRate < SCALAR_12;
    const problems = [...stateProblems(after), ...stepProblems(before, after, op), ...flowProblems(flows, after)];
    // While Blend's rate stays at or above 1, its rounding and the strategy's agree to the unit.
    if (!rateBelowOne && after.strategy.blendBTokens !== after.strategy.totalBTokens)
      problems.push(`INV-4: Blend credits ${after.strategy.blendBTokens} bTokens, the strategy counts ${after.strategy.totalBTokens}`);
    check(problems, seed, step, ops, before, after);
    tally.accepted[op.kind] = (tally.accepted[op.kind] ?? 0) + 1;
    if (after.vault.report.gainsOrLosses < 0n) tally.lossesBooked++;
    if (op.kind === "rate" && op.bRate < before.strategy.bRate && strategyBalance(before.strategy, before.vault.address) > 0n)
      tally.lossesTaken++;
    if (after.vault.report.lockedFee > before.vault.report.lockedFee) tally.feesCharged++;
    tally.steps++;
  };

  const steps = 30 + below(random, 60);
  for (let step = 0; step < steps; step++) {
    const op = randomOp(random, world);
    ops.push(op);
    const result = attempt(world, op);
    if (result.refusal) {
      tally.refused[op.kind] = (tally.refused[op.kind] ?? 0) + 1;
      tally.codes[result.refusal.code] = (tally.codes[result.refusal.code] ?? 0) + 1;
      continue;
    }
    accept(world, result.world, op, step);
    world = result.world;
  }

  // Everyone leaves. When a loss or the strategy's rounding left the locked fee above the
  // strategy balance, the vault refuses everything; the manager gives the fee back with
  // the rate at 0 for a moment, so it is not charged again.
  const unstick = (stuck: World, refusal: Refusal): Op[] | undefined => {
    if (refusal.code !== "WrongLockedFees" && refusal.code !== "StrategyWithdrawError") return undefined;
    tally.unstuck++;
    return [
      { kind: "releaseFees", amount: stuck.vault.report.lockedFee },
      { kind: "lockFees", feeBps: 0n },
      { kind: "lockFees", feeBps: stuck.vault.feeBps },
    ];
  };
  const exit = exitAll(world, unstick);
  for (const [index, step] of exit.steps.entries()) {
    ops.push(step.op);
    accept(step.before, step.after, step.op, steps + index);
  }
  check(exitProblems(exit.world), seed, steps + exit.steps.length, ops);

  const held = exit.world.vault.idle + strategyBalance(exit.world.strategy, exit.world.vault.address);
  const gap = flows.deposited + flows.growth - flows.received - flows.fees - held;
  const size = gap < 0n ? -gap : gap;
  if (size > tally.largestGap) tally.largestGap = size;
  tally.feesPaid += flows.fees;
  if (exit.world.strategy.blendBTokens > exit.world.strategy.totalBTokens) tally.bTokenSurplus++;
}

describe("accounting model, random sequences", () => {
  it(`keeps INV-1 to INV-10 over ${RUNS} sequences with losses and fees`, { timeout: 120_000 }, () => {
    const tally: Tally = {
      accepted: {},
      refused: {},
      lossesBooked: 0,
      lossesTaken: 0,
      feesCharged: 0,
      feesPaid: 0n,
      bTokenSurplus: 0,
      codes: {},
      unstuck: 0,
      largestGap: 0n,
      steps: 0,
    };
    for (let run = 0; run < RUNS; run++) runOnce(FIRST_SEED + run, tally);

    console.info(
      `${RUNS} sequences, ${tally.steps} accepted steps; losses taken ${tally.lossesTaken}, booked after ${tally.lossesBooked} steps; ` +
        `fees charged ${tally.feesCharged} times, ${tally.feesPaid} units paid; largest flow gap ${tally.largestGap} units; ` +
        `bToken surplus in ${tally.bTokenSurplus} runs; vault stuck on its locked fee ${tally.codes.WrongLockedFees ?? 0} times, ` +
        `given back at ${tally.unstuck} exits\n` +
        `accepted/refused: ${WEIGHTS.map(([kind]) => `${kind} ${tally.accepted[kind] ?? 0}/${tally.refused[kind] ?? 0}`).join(", ")}`,
    );
    if (RUNS < 1_000) return;
    // Every kind of step went through, and the runs did have losses and fees.
    for (const [kind] of WEIGHTS) expect(tally.accepted[kind] ?? 0, kind).toBeGreaterThan(50);
    expect(tally.lossesTaken).toBeGreaterThan(1_000);
    expect(tally.lossesBooked).toBeGreaterThan(1_000);
    expect(tally.feesCharged).toBeGreaterThan(1_000);
  });
});
