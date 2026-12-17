// The DeFindex Blend strategy the vault invests through (`CALLOM5I…FSUY` on
// testnet), with the roundings of its source. The strategy issues its own
// shares over the bTokens it holds in Blend and reads Blend's rate live.
// Other vaults use the same strategy.

import { mulDivCeil, mulDivFloor, refuse, SCALAR_12 } from "./math.ts";

/** Shares the strategy keeps for good at its first deposit. */
export const STRATEGY_LOCKED_SHARES = 1_000n;

export interface StrategyState {
  totalShares: bigint;
  totalBTokens: bigint;
  /** Blend's bToken rate, 12 decimals. Interest raises it; bad debt lowers it. */
  bRate: bigint;
  /** Shares per depositor: the vault, and any other depositor the model follows. */
  shares: Record<string, bigint>;
  /** The bTokens Blend credits to the strategy. Blend rounds them its own way. */
  blendBTokens: bigint;
}

const fail = (code: string): never => refuse("strategy", code);

function bTokensToSharesDown(s: StrategyState, bTokens: bigint): bigint {
  if (s.totalShares === 0n || s.totalBTokens === 0n) return bTokens;
  return mulDivFloor(bTokens, s.totalShares, s.totalBTokens);
}

function bTokensToSharesUp(s: StrategyState, bTokens: bigint): bigint {
  if (s.totalShares === 0n || s.totalBTokens === 0n) return bTokens;
  return mulDivCeil(bTokens, s.totalShares, s.totalBTokens);
}

/** What `shares` are worth in the asset: bTokens rounded down, then the rate rounded down. */
export function sharesToUnderlying(s: StrategyState, shares: bigint): bigint {
  if (s.totalShares === 0n || s.totalBTokens === 0n) return 0n;
  return mulDivFloor(mulDivFloor(shares, s.totalBTokens, s.totalShares), s.bRate, SCALAR_12);
}

/** `balance(owner)`: what the strategy holds for `owner`. */
export function strategyBalance(s: StrategyState, owner: string): bigint {
  const shares = s.shares[owner] ?? 0n;
  return shares > 0n ? sharesToUnderlying(s, shares) : 0n;
}

/** The part of `amount` that buys whole shares, and its bTokens. The rest goes back. */
export function optimalDeposit(s: StrategyState, amount: bigint): { amount: bigint; bTokens: bigint } {
  const minted = mulDivFloor(amount, SCALAR_12, s.bRate);
  let bTokens = minted;
  if (s.totalShares !== 0n) {
    const shares = bTokensToSharesDown(s, minted);
    if (shares === 0n) fail("InvalidSharesMinted");
    bTokens = mulDivCeil(shares, s.totalBTokens, s.totalShares);
  }
  if (bTokens <= 0n) fail("BTokensAmountBelowMin");
  return { amount: mulDivCeil(bTokens, s.bRate, SCALAR_12), bTokens };
}

/** What a withdrawal of `amount` pays and the bTokens it takes: shares burnt round up, the payout rounds down. */
export function optimalWithdraw(s: StrategyState, amount: bigint): { amount: bigint; bTokens: bigint } {
  if (s.totalShares === 0n) fail("ArithmeticError");
  const bTokensBurnt = mulDivCeil(amount, SCALAR_12, s.bRate);
  const sharesBurnt = bTokensToSharesUp(s, bTokensBurnt);
  const bTokens = mulDivFloor(sharesBurnt, s.totalBTokens, s.totalShares);
  return { amount: mulDivFloor(bTokens, s.bRate, SCALAR_12), bTokens };
}

/**
 * `deposit(amount, from)`. The strategy takes `amount`, sends back what does
 * not buy a whole share, and supplies the rest to Blend. Returns what it kept,
 * what it sent back and the new balance of `from`.
 */
export function strategyDeposit(
  s: StrategyState,
  from: string,
  amount: bigint,
): { kept: bigint; returned: bigint; balance: bigint } {
  if (amount <= 0n) fail("OnlyPositiveAmountAllowed");
  const optimal = optimalDeposit(s, amount);
  // Blend mints bTokens rounding down.
  s.blendBTokens += mulDivFloor(optimal.amount, SCALAR_12, s.bRate);
  const minted = bTokensToSharesDown(s, optimal.bTokens);
  if (minted <= 0n) fail("InvalidSharesMinted");
  let credited = minted;
  if (s.totalShares === 0n) {
    if (minted <= STRATEGY_LOCKED_SHARES) fail("InvalidSharesMinted");
    credited = minted - STRATEGY_LOCKED_SHARES;
  }
  s.totalShares += minted;
  s.totalBTokens += optimal.bTokens;
  s.shares[from] = (s.shares[from] ?? 0n) + credited;
  return { kept: optimal.amount, returned: amount - optimal.amount, balance: strategyBalance(s, from) };
}

/**
 * `withdraw(amount, from, to)`. Pays the worth of the shares it burns, which
 * is `amount` or a few units more. Returns what it paid and the new balance of
 * `from`.
 */
export function strategyWithdraw(s: StrategyState, from: string, amount: bigint): { paid: bigint; balance: bigint } {
  if (amount <= 0n) fail("OnlyPositiveAmountAllowed");
  const optimal = optimalWithdraw(s, amount);
  // Blend burns bTokens rounding up. It never needs more than the strategy counts.
  const burnt = mulDivCeil(optimal.amount, SCALAR_12, s.bRate);
  if (burnt > s.blendBTokens) throw new Error(`model: Blend would burn ${burnt} of ${s.blendBTokens} bTokens`);
  s.blendBTokens -= burnt;
  if (optimal.bTokens <= 0n) fail("BTokensAmountBelowMin");
  const sharesBurnt = bTokensToSharesUp(s, optimal.bTokens);
  if (s.totalShares < sharesBurnt || s.totalBTokens < optimal.bTokens) fail("InsufficientBalance");
  const held = s.shares[from] ?? 0n;
  if (sharesBurnt > held) fail("InsufficientBalance");
  s.totalShares -= sharesBurnt;
  s.totalBTokens -= optimal.bTokens;
  s.shares[from] = held - sharesBurnt;
  return { paid: optimal.amount, balance: strategyBalance(s, from) };
}

/** Blend's rate moves: up with interest, down with bad debt. */
export function setRate(s: StrategyState, bRate: bigint) {
  if (bRate <= 0n) throw new RangeError(`bRate ${bRate}`);
  s.bRate = bRate;
}

/**
 * `harvest`: the keeper sells the BLND rewards and supplies the proceeds to
 * Blend. The bTokens join the strategy without new shares, so every share is
 * worth more.
 */
export function harvest(s: StrategyState, amount: bigint) {
  // Blend pays rewards on a position, and an empty strategy has none.
  if (s.totalShares === 0n) throw new Error("model: an empty strategy earns no rewards to reinvest");
  const minted = mulDivFloor(amount, SCALAR_12, s.bRate);
  if (minted <= 0n) fail("BTokensAmountBelowMin");
  s.blendBTokens += minted;
  s.totalBTokens += minted;
}
