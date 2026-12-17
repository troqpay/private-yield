// The vault, its strategy and the share pool together, with the USDC around
// them. `apply` runs one transaction: it returns the next state, or throws a
// `Refusal` and leaves the given state as it was, like a reverted transaction.

import { credit, debit, refuse, Refusal } from "./math.ts";
import { claimFees, type PoolState, poolDeposit, poolTransfer, poolWithdraw } from "./pool.ts";
import { harvest, setRate, type StrategyState, strategyDeposit, strategyWithdraw } from "./strategy.ts";
import {
  distributeFees,
  type FeesPaid,
  lockFees,
  rebalanceInvest,
  rebalanceUnwind,
  releaseFees,
  transferShares,
  vaultDeposit,
  vaultWithdraw,
  type VaultState,
} from "./vault.ts";

export interface World {
  vault: VaultState;
  strategy: StrategyState;
  pool: PoolState;
  /** USDC outside the vault and Blend: depositors, fee receivers, other users of the strategy. */
  usdc: Record<string, bigint>;
  /** Receives the vault's part of the fee. */
  feeReceiver: string;
  /** Receives DeFindex's part of the fee. */
  protocolFeeReceiver: string;
  /**
   * Whether that account has a trustline to the asset. Without one the fee
   * cannot be paid, and every call that pays it reverts: `distribute_fees`,
   * and `rebalance` while there is a locked fee.
   */
  protocolFeeReceiverCanHold: boolean;
}

export type Op =
  /** A depositor puts USDC into the vault. */
  | { kind: "deposit"; from: string; amount: bigint; invest: boolean }
  /** A holder redeems vault shares for USDC, for no less than `minOut`. */
  | { kind: "redeem"; from: string; shares: bigint; minOut?: bigint }
  /** The manager moves idle USDC into the strategy. */
  | { kind: "invest"; amount: bigint }
  /** The manager brings USDC back from the strategy. */
  | { kind: "unwind"; amount: bigint }
  /** The manager charges the fee on booked gains, after setting a new rate if given. */
  | { kind: "lockFees"; feeBps?: bigint }
  /** The manager gives back part of the locked fee. */
  | { kind: "releaseFees"; amount: bigint }
  | { kind: "distributeFees" }
  | { kind: "pauseStrategy"; paused: boolean }
  /** A holder moves vault shares into the pool. */
  | { kind: "poolDeposit"; owner: string; amount: bigint }
  /** A private payment inside the pool. */
  | { kind: "pay"; from: string; to: string; amount: bigint }
  /** A note owner takes shares out of the pool. */
  | { kind: "poolWithdraw"; owner: string; amount: bigint }
  | { kind: "claimPoolFees"; amount: bigint; to: string }
  | { kind: "pausePool"; paused: boolean }
  /** Blend's rate moves: interest, or bad debt when it falls. */
  | { kind: "rate"; bRate: bigint }
  /** The strategy's keeper reinvests rewards worth `amount`. */
  | { kind: "harvest"; amount: bigint }
  /** Another vault deposits into the same strategy. */
  | { kind: "strategyDeposit"; from: string; amount: bigint }
  /** Another vault withdraws from the same strategy. */
  | { kind: "strategyWithdraw"; from: string; amount: bigint };

/** The parameters of the v2 testnet deployment (`deployments/testnet/v2/network.json` and `scripts/testnet/spp.ts`). */
export const TESTNET_PARAMETERS = {
  vaultFeeBps: 2_000n,
  protocolFeeBps: 2_000n,
  poolFee: 100_000n,
  minimumDeposit: 10_000_000n,
  maximumDeposit: 100_000_000_000n,
} as const;

/** An empty vault, strategy and pool with the testnet parameters, and the given USDC balances. */
export function newWorld(bRate: bigint, usdc: Record<string, bigint> = {}): World {
  return {
    vault: {
      address: "vault",
      totalSupply: 0n,
      balances: {},
      idle: 0n,
      report: { prevBalance: 0n, gainsOrLosses: 0n, lockedFee: 0n },
      feeBps: TESTNET_PARAMETERS.vaultFeeBps,
      protocolFeeBps: TESTNET_PARAMETERS.protocolFeeBps,
      strategyPaused: false,
    },
    strategy: { totalShares: 0n, totalBTokens: 0n, bRate, shares: {}, blendBTokens: 0n },
    pool: {
      address: "pool",
      notesTotal: 0n,
      feesTotal: 0n,
      fee: TESTNET_PARAMETERS.poolFee,
      minimumDeposit: TESTNET_PARAMETERS.minimumDeposit,
      maximumDeposit: TESTNET_PARAMETERS.maximumDeposit,
      depositsPaused: false,
      notes: {},
    },
    usdc: { ...usdc },
    feeReceiver: "fees",
    protocolFeeReceiver: "defindex",
    protocolFeeReceiverCanHold: true,
  };
}

function payFees(world: World, fees: FeesPaid) {
  if (fees.vaultFee + fees.protocolFee > 0n && !world.protocolFeeReceiverCanHold) refuse("token", "TrustlineMissing");
  if (fees.vaultFee > 0n) credit(world.usdc, world.feeReceiver, fees.vaultFee);
  if (fees.protocolFee > 0n) credit(world.usdc, world.protocolFeeReceiver, fees.protocolFee);
}

export function cloneWorld(world: World): World {
  return structuredClone(world);
}

/** Runs `op` on a copy of `world` and returns the copy. Throws a `Refusal` if the network would refuse it. */
export function apply(world: World, op: Op): World {
  const next = cloneWorld(world);
  const { vault, strategy, pool, usdc } = next;
  switch (op.kind) {
    case "deposit":
      vaultDeposit(vault, strategy, op.from, op.amount, op.invest);
      debit(usdc, op.from, op.amount, "token", "BalanceError");
      break;
    case "redeem":
      credit(usdc, op.from, vaultWithdraw(vault, strategy, op.from, op.shares, op.minOut).received);
      break;
    case "invest":
      payFees(next, rebalanceInvest(vault, strategy, op.amount));
      break;
    case "unwind":
      payFees(next, rebalanceUnwind(vault, strategy, op.amount));
      break;
    case "lockFees":
      lockFees(vault, op.feeBps);
      break;
    case "releaseFees":
      releaseFees(vault, op.amount);
      break;
    case "distributeFees":
      payFees(next, distributeFees(vault, strategy));
      break;
    case "pauseStrategy":
      vault.strategyPaused = op.paused;
      break;
    case "poolDeposit":
      poolDeposit(pool, op.owner, op.amount);
      transferShares(vault, op.owner, pool.address, op.amount);
      break;
    case "pay":
      poolTransfer(pool, op.from, op.to, op.amount);
      break;
    case "poolWithdraw":
      poolWithdraw(pool, op.owner, op.amount);
      transferShares(vault, pool.address, op.owner, op.amount);
      break;
    case "claimPoolFees":
      claimFees(pool, op.amount);
      transferShares(vault, pool.address, op.to, op.amount);
      break;
    case "pausePool":
      pool.depositsPaused = op.paused;
      break;
    case "rate":
      setRate(strategy, op.bRate);
      break;
    case "harvest":
      harvest(strategy, op.amount);
      break;
    case "strategyDeposit": {
      debit(usdc, op.from, op.amount, "token", "BalanceError");
      credit(usdc, op.from, strategyDeposit(strategy, op.from, op.amount).returned);
      break;
    }
    case "strategyWithdraw":
      credit(usdc, op.from, strategyWithdraw(strategy, op.from, op.amount).paid);
      break;
    default: {
      const unknown: never = op;
      throw new Error(`unknown operation ${JSON.stringify(unknown)}`);
    }
  }
  return next;
}

/** Like `apply`, but returns the refusal instead of throwing it. Other errors still throw. */
export function attempt(world: World, op: Op): { world: World; refusal?: Refusal } {
  try {
    return { world: apply(world, op) };
  } catch (error) {
    if (error instanceof Refusal) return { world, refusal: error };
    throw error;
  }
}

/** A step of `exitAll`, with the states around it. */
export interface Step {
  op: Op;
  before: World;
  after: World;
}

/**
 * The transactions that take everyone out, in order: the locked fee paid out,
 * every note above the fee withdrawn, the pool's fees claimed, every share
 * redeemed except the vault's locked units, and the fee charged meanwhile paid
 * out. Notes no larger than the fee cannot pay for their own withdrawal and
 * stay in the pool.
 *
 * `unstick` decides what to do when the vault refuses a step: the operations
 * to run before trying again, or none to give up. Without it a refusal throws.
 */
export function exitAll(
  world: World,
  unstick?: (world: World, refusal: Refusal) => Op[] | undefined,
): { world: World; steps: Step[] } {
  const steps: Step[] = [];
  let current = world;
  const step = (op: Op) => {
    const after = apply(current, op);
    steps.push({ op, before: current, after });
    current = after;
  };
  const run = (op: Op) => {
    for (let tries = 0; ; tries++) {
      try {
        return step(op);
      } catch (error) {
        const fix = error instanceof Refusal && tries < 3 ? unstick?.(current, error) : undefined;
        if (!fix) throw error;
        fix.forEach(step);
      }
    }
  };
  if (current.vault.report.lockedFee > 0n) run({ kind: "distributeFees" });
  for (const [owner, notes] of Object.entries(current.pool.notes))
    if (notes > current.pool.fee) run({ kind: "poolWithdraw", owner, amount: notes - current.pool.fee });
  if (current.pool.feesTotal > 0n)
    run({ kind: "claimPoolFees", amount: current.pool.feesTotal, to: current.feeReceiver });
  for (const [holder, shares] of Object.entries(current.vault.balances))
    if (holder !== current.vault.address && holder !== current.pool.address && shares > 0n)
      run({ kind: "redeem", from: holder, shares });
  if (current.vault.report.lockedFee > 0n) run({ kind: "distributeFees" });
  return { world: current, steps };
}
