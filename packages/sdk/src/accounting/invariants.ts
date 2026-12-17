// INV-1 to INV-10 of the foundation (SPEC 3.5) on the model. The
// reconciliation checks INV-1 to INV-6 on the network; here INV-1 to INV-5 hold
// in every state, INV-6 to INV-9 across every step, and INV-10 over a whole
// run: what the vault holds is what came in plus what the strategy earned,
// less what went out, give or take the strategy's rounding.

import { mulDivCeil, mulDivFloor, Refusal, SCALAR_12, SCALAR_BPS, sum } from "./math.ts";
import { STRATEGY_LOCKED_SHARES, strategyBalance, type StrategyState } from "./strategy.ts";
import { assetsForShares, VAULT_LOCKED_SHARES } from "./vault.ts";
import type { Op, World } from "./world.ts";

/** What all the vault's shares redeem for, as `get_asset_amounts_per_shares(totalSupply)` reads it. */
export function netFunds(world: World): bigint {
  const { vault, strategy } = world;
  return vault.totalSupply === 0n ? 0n : assetsForShares(vault, strategy, vault.totalSupply);
}

/**
 * `netFunds`, or `undefined` while the vault refuses to read: when the fee it
 * would charge is above the strategy balance, DeFindex refuses reads,
 * deposits and withdrawals alike (`WrongLockedFees`).
 */
export function readableFunds(world: World): bigint | undefined {
  try {
    return netFunds(world);
  } catch (error) {
    if (error instanceof Refusal && error.code === "WrongLockedFees") return undefined;
    throw error;
  }
}

/** What the vault holds: idle USDC plus its strategy balance, the locked fee included. */
export function vaultHoldings(world: World): bigint {
  return world.vault.idle + strategyBalance(world.strategy, world.vault.address);
}

/**
 * Units one move of USDC between the vault and the strategy may cost the
 * vault's holders, or give them: the strategy rounds shares and bTokens down
 * when it credits and up when it debits, so a move can be off by about
 * `(1 + bTokens per share) × rate` twice. Into an empty strategy, the 1,000
 * shares it keeps for good also go.
 */
export function strategyRounding(strategy: StrategyState): bigint {
  if (strategy.totalShares === 0n) return mulDivCeil(STRATEGY_LOCKED_SHARES + 4n, strategy.bRate, SCALAR_12) + 2n;
  const bTokensPerShare = (strategy.totalBTokens + strategy.totalShares - 1n) / strategy.totalShares;
  return 2n * mulDivCeil(1n + bTokensPerShare, strategy.bRate, SCALAR_12) + 2n;
}

/** How many times `op` may move USDC between the vault and the strategy. */
function strategyMoves(op: Op): bigint {
  switch (op.kind) {
    case "deposit":
      return op.invest ? 1n : 0n;
    case "redeem":
    case "distributeFees":
      return 1n;
    case "invest":
    case "unwind":
      return 2n; // the move, and the fee paid out of the strategy
    default:
      return 0n;
  }
}

/** The rounding `op` may cost the vault, from the strategy's state before and after it. */
export function roundingAllowance(before: World, after: World, op: Op): bigint {
  const moves = strategyMoves(op);
  if (moves === 0n) return 0n;
  const a = strategyRounding(before.strategy);
  const b = strategyRounding(after.strategy);
  return moves * (a > b ? a : b);
}

/** A loss Blend's rate already took and the vault has not booked: the strategy balance is below its last report. */
function lossPending(world: World): boolean {
  return strategyBalance(world.strategy, world.vault.address) < world.vault.report.prevBalance;
}

/**
 * Value a step may take from the shares that stay through DeFindex's fee
 * bookkeeping, beyond rounding:
 * - an investment by the manager overwrites the booked result, so a booked
 *   loss is forgotten and the gains that offset it pay the fee at once;
 * - `lock_fees` and `distribute_fees` settle the fee without reporting first,
 *   so a loss since the last report does not offset the gains already booked;
 * - a higher rate set through `lock_fees` applies to the gains not charged yet.
 * Each takes at most the fee on the amount involved.
 */
export function feeBookkeeping(before: World, op: Op): bigint {
  const { vault, strategy } = before;
  const { report, feeBps } = vault;
  const feeOn = (amount: bigint, bps = feeBps) => mulDivCeil(amount, bps, SCALAR_BPS) + 1n;
  if (op.kind === "invest") return report.gainsOrLosses < 0n ? feeOn(-report.gainsOrLosses) : 0n;
  if (op.kind !== "lockFees" && op.kind !== "distributeFees") return 0n;
  let slack = report.gainsOrLosses > 0n && lossPending(before) ? feeOn(report.gainsOrLosses) : 0n;
  if (op.kind === "lockFees" && op.feeBps !== undefined && op.feeBps > feeBps) {
    const balance = strategyBalance(strategy, vault.address);
    const unbooked = report.prevBalance === 0n ? 0n : balance - report.prevBalance;
    const uncharged = (report.gainsOrLosses > 0n ? report.gainsOrLosses : 0n) + (unbooked > 0n ? unbooked : 0n);
    slack += feeOn(uncharged, op.feeBps - feeBps);
  }
  return slack;
}

/** INV-1 to INV-5 on one state. With `allHoldersKnown`, every strategy share has a known owner. */
export function stateProblems(world: World, allHoldersKnown = true): string[] {
  const problems: string[] = [];
  const { vault, strategy, pool } = world;

  const poolShares = vault.balances[pool.address] ?? 0n;
  if (poolShares !== pool.notesTotal + pool.feesTotal)
    problems.push(`INV-1: the pool holds ${poolShares} shares for ${pool.notesTotal} in notes and ${pool.feesTotal} in fees`);
  const notes = sum(Object.values(pool.notes));
  if (notes !== pool.notesTotal) problems.push(`INV-1: the owners' notes add up to ${notes}, the pool counts ${pool.notesTotal}`);

  const held = sum(Object.values(vault.balances));
  if (held !== vault.totalSupply) problems.push(`INV-2: balances add up to ${held} of ${vault.totalSupply} shares`);
  const locked = vault.balances[vault.address] ?? 0n;
  if (vault.totalSupply > 0n && locked !== VAULT_LOCKED_SHARES)
    problems.push(`INV-2: the vault holds ${locked} of its own shares, not ${VAULT_LOCKED_SHARES}`);

  // The read path against the definition: idle plus invested, less the locked fee and the fee on unbooked
  // gains. A loss can leave that fee above the strategy balance; the vault then refuses to read at all.
  const balance = strategyBalance(strategy, vault.address);
  const funds = vault.totalSupply > 0n ? readableFunds(world) : undefined;
  if (vault.idle < 0n) problems.push(`INV-3: idle USDC is ${vault.idle}`);
  if (vault.totalSupply > 0n) {
    const previous = vault.report.prevBalance === 0n ? balance : vault.report.prevBalance;
    const gains = vault.report.gainsOrLosses + balance - previous;
    const due = vault.report.lockedFee + (gains > 0n ? (gains * vault.feeBps) / SCALAR_BPS : 0n);
    if (funds === undefined ? due <= balance : funds !== vault.idle + balance - due)
      problems.push(`INV-3: the vault reads ${funds ?? "nothing"}; idle ${vault.idle}, strategy ${balance}, fee due ${due}`);
  }

  const shares = sum(Object.values(strategy.shares));
  const lockedStrategyShares = strategy.totalShares > 0n ? STRATEGY_LOCKED_SHARES : 0n;
  if (allHoldersKnown ? shares + lockedStrategyShares !== strategy.totalShares : shares > strategy.totalShares)
    problems.push(`INV-4: the strategy's holders have ${shares} of its ${strategy.totalShares} shares`);
  if (strategy.blendBTokens < strategy.totalBTokens)
    problems.push(`INV-4: Blend credits ${strategy.blendBTokens} bTokens, the strategy counts ${strategy.totalBTokens}`);

  if (funds !== undefined) {
    const notesValue = mulDivFloor(funds, pool.notesTotal, vault.totalSupply);
    if (notesValue > funds) problems.push(`INV-5: the notes are worth ${notesValue} of the vault's ${funds}`);
  }
  if (poolShares > vault.totalSupply) problems.push(`INV-5: the pool holds ${poolShares} of ${vault.totalSupply} shares`);
  return problems;
}

const json = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
const change = (book: Record<string, bigint>, after: Record<string, bigint>, who: string) =>
  (after[who] ?? 0n) - (book[who] ?? 0n);

/** INV-6 to INV-9 across one accepted step. */
export function stepProblems(before: World, after: World, op: Op): string[] {
  const problems: string[] = [];
  const s0 = before.vault.totalSupply;
  const s1 = after.vault.totalSupply;
  const allowance = roundingAllowance(before, after, op);

  const n0 = s0 > 0n ? readableFunds(before) : undefined;
  const n1 = s1 > 0n ? readableFunds(after) : undefined;
  // Without shares there is no price, and a stuck vault has none either.
  if (n0 !== undefined && n1 !== undefined) {
    if (op.kind === "rate" && op.bRate < before.strategy.bRate) {
      // A loss: the price falls, but by no more than what the strategy lost for the vault.
      const lost = strategyBalance(before.strategy, before.vault.address) - strategyBalance(after.strategy, after.vault.address);
      if (n0 - n1 > lost) problems.push(`INV-6: the vault lost ${lost} and its funds fell ${n0 - n1}`);
    } else {
      const slack = allowance + feeBookkeeping(before, op);
      if ((n1 + slack) * s0 < n0 * s1)
        problems.push(
          `INV-6: the ${s1} shares left were worth ${mulDivFloor(n0, s1, s0)} before ${op.kind} and ${n1} after, beyond the ${slack} rounding and fee bookkeeping allow`,
        );
    }
  }

  if (op.kind === "pay") {
    if (json([before.vault, before.strategy]) !== json([after.vault, after.strategy]))
      problems.push("INV-7: a private payment changed the vault or the strategy");
    const fee = before.pool.fee;
    if (after.pool.notesTotal !== before.pool.notesTotal - fee || after.pool.feesTotal !== before.pool.feesTotal + fee)
      problems.push(`INV-7: the notes total moved ${after.pool.notesTotal - before.pool.notesTotal} for a fee of ${fee}`);
    const paid = change(before.pool.notes, after.pool.notes, op.from);
    const got = change(before.pool.notes, after.pool.notes, op.to);
    if (op.from === op.to ? paid !== -fee : paid !== -(op.amount + fee) || got !== op.amount)
      problems.push(`INV-7: the payer's notes moved ${paid} and the payee's ${got} for ${op.amount}`);
  }

  if (op.kind === "deposit") {
    const minted = s1 - s0;
    const expected = s0 === 0n ? op.amount : mulDivFloor(op.amount, s0, netFunds(before));
    if (minted !== expected) problems.push(`INV-8: a deposit of ${op.amount} minted ${minted} shares, not ${expected}`);
    const credited = change(before.vault.balances, after.vault.balances, op.from);
    if (credited !== minted - (s0 === 0n ? VAULT_LOCKED_SHARES : 0n))
      problems.push(`INV-8: the depositor got ${credited} of the ${minted} shares minted`);
    if (change(before.usdc, after.usdc, op.from) !== -op.amount) problems.push(`INV-8: the depositor did not pay ${op.amount}`);
  }

  if (op.kind === "redeem") {
    const requested = mulDivFloor(netFunds(before), op.shares, s0);
    const received = change(before.usdc, after.usdc, op.from);
    if (received < requested || received > requested + allowance)
      problems.push(`INV-9: redeeming ${op.shares} shares paid ${received}, the price gives ${requested}`);
    if (s0 - s1 !== op.shares) problems.push(`INV-9: redeeming ${op.shares} shares burnt ${s0 - s1}`);
  }
  return problems;
}

/** The money that crossed the vault's edge over a run, for INV-10. */
export interface Flows {
  /** USDC depositors put in. */
  deposited: bigint;
  /** USDC holders took out. */
  received: bigint;
  /** Vault and DeFindex fees paid out. */
  fees: bigint;
  /** What the vault's strategy balance gained or lost from Blend's rate, harvests and other depositors. */
  growth: bigint;
  /** The rounding the vault's own moves in and out of the strategy may add up to. */
  rounding: bigint;
}

export const noFlows = (): Flows => ({ deposited: 0n, received: 0n, fees: 0n, growth: 0n, rounding: 0n });

/** Adds an accepted step to `flows`. */
export function addFlows(flows: Flows, before: World, after: World, op: Op) {
  const fee = (who: string) => change(before.usdc, after.usdc, who);
  switch (op.kind) {
    case "deposit":
      flows.deposited += op.amount;
      break;
    case "redeem":
      flows.received += change(before.usdc, after.usdc, op.from);
      break;
    case "invest":
    case "unwind":
    case "distributeFees":
      flows.fees += fee(after.feeReceiver) + (after.protocolFeeReceiver === after.feeReceiver ? 0n : fee(after.protocolFeeReceiver));
      break;
    case "rate":
    case "harvest":
    case "strategyDeposit":
    case "strategyWithdraw":
      flows.growth +=
        strategyBalance(after.strategy, after.vault.address) - strategyBalance(before.strategy, before.vault.address);
      break;
  }
  flows.rounding += roundingAllowance(before, after, op);
}

/** INV-10 at any point of a run: the vault's holdings match its flows within the rounding they allow. */
export function flowProblems(flows: Flows, world: World): string[] {
  const held = vaultHoldings(world);
  const expected = flows.deposited + flows.growth - flows.received - flows.fees;
  const gap = expected - held;
  return gap > flows.rounding || gap < -flows.rounding
    ? [`INV-10: the vault holds ${held}, ${gap} from the ${expected} its flows give; rounding allows ${flows.rounding}`]
    : [];
}

/**
 * INV-10 after everyone left (`exitAll`): only the vault's locked units and
 * notes too small to pay their own withdrawal remain, and no fee is left in
 * the strategy.
 */
export function exitProblems(world: World): string[] {
  const { vault, pool } = world;
  const problems: string[] = [];
  const dust = sum(Object.values(pool.notes));
  const expected = vault.totalSupply === 0n ? 0n : VAULT_LOCKED_SHARES + dust;
  if (vault.totalSupply !== expected)
    problems.push(`INV-10: ${vault.totalSupply} shares remain after the exit, not the ${expected} locked and stuck in notes`);
  if (pool.feesTotal !== 0n) problems.push(`INV-10: the pool kept ${pool.feesTotal} in fees`);
  if (vault.report.lockedFee !== 0n) problems.push(`INV-10: the vault kept a locked fee of ${vault.report.lockedFee}`);
  return problems;
}
