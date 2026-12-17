// The DeFindex vault (`CCJYJ2W6…H47B` on testnet), with one asset and one
// strategy and the roundings of its source. Its shares are claims on the idle
// USDC plus what the strategy holds for it, less the fee locked from gains.

import { credit, debit, mulDivFloor, refuse, Refusal, SCALAR_BPS } from "./math.ts";
import { type StrategyState, strategyBalance, strategyDeposit, strategyWithdraw } from "./strategy.ts";

/** Vault shares minted to the vault itself at its first deposit, for good. */
export const VAULT_LOCKED_SHARES = 1_000n;

/** The vault's record of its strategy, as `report()` returns it. */
export interface Report {
  /** The strategy balance at the last report. */
  prevBalance: bigint;
  /** Gains (or losses) reported and not yet charged. */
  gainsOrLosses: bigint;
  /** Fee charged on gains and not yet paid out. It stays in the strategy until then. */
  lockedFee: bigint;
}

export interface VaultState {
  address: string;
  totalSupply: bigint;
  /** Share balances, the vault's own locked units and the pool's included. */
  balances: Record<string, bigint>;
  /** The vault's own USDC: what is not in the strategy. */
  idle: bigint;
  report: Report;
  /** Part of each gain charged as fee, in basis points: 2000 on testnet. */
  feeBps: bigint;
  /** DeFindex's part of that fee, in basis points: 2000 on testnet. */
  protocolFeeBps: bigint;
  strategyPaused: boolean;
}

export interface ManagedFunds {
  idle: bigint;
  /** The strategy balance less the locked fee. */
  invested: bigint;
  total: bigint;
  strategyBalance: bigint;
}

/** Fees a call paid out: the vault's to its fee receiver, DeFindex's to the protocol. */
export interface FeesPaid {
  vaultFee: bigint;
  protocolFee: bigint;
}

const fail = (code: string): never => refuse("vault", code);
const NO_FEES: FeesPaid = { vaultFee: 0n, protocolFee: 0n };

/** `Report::report`: books the change since the last report. A first report books nothing. */
function reportBalance(report: Report, current: bigint) {
  const previous = report.prevBalance === 0n ? current : report.prevBalance;
  report.gainsOrLosses += current - previous;
  report.prevBalance = current;
}

/** `Report::lock_fee`: charges the fee on booked gains. Losses stay booked. */
function lockFee(report: Report, feeBps: bigint) {
  if (report.gainsOrLosses <= 0n) return;
  report.lockedFee += (report.gainsOrLosses * feeBps) / SCALAR_BPS;
  report.gainsOrLosses = 0n;
}

/**
 * `fetch_total_managed_funds`. With `lockFees`, as deposits and withdrawals
 * call it, it first reports the strategy balance and charges the fee on any
 * gain.
 */
export function managedFunds(vault: VaultState, strategy: StrategyState, lockFees: boolean): ManagedFunds {
  const balance = strategyBalance(strategy, vault.address);
  if (lockFees) {
    reportBalance(vault.report, balance);
    lockFee(vault.report, vault.feeBps);
  }
  if (vault.report.lockedFee > balance) fail("WrongLockedFees");
  const invested = balance - vault.report.lockedFee;
  return { idle: vault.idle, invested, total: vault.idle + invested, strategyBalance: balance };
}

/**
 * `get_asset_amounts_per_shares(shares)`: what `shares` redeem for now, the fee
 * on unreported gains already taken out. A read: the state does not change.
 */
export function assetsForShares(vault: VaultState, strategy: StrategyState, shares: bigint): bigint {
  const funds = managedFunds({ ...vault, report: { ...vault.report } }, strategy, true);
  if (shares > vault.totalSupply || vault.totalSupply === 0n) fail("AmountOverTotalSupply");
  return mulDivFloor(funds.total, shares, vault.totalSupply);
}

/** The vault token's `transfer`, which the pool uses to take and pay shares. */
export function transferShares(vault: VaultState, from: string, to: string, amount: bigint) {
  debit(vault.balances, from, amount, "vault", "InsufficientBalance");
  credit(vault.balances, to, amount);
}

function mint(vault: VaultState, to: string, shares: bigint) {
  credit(vault.balances, to, shares);
  vault.totalSupply += shares;
}

/** Moves `amount` of idle USDC into the strategy. Overwrites the booked gains, as `invest_in_strategy` does. */
function investInStrategy(vault: VaultState, strategy: StrategyState, amount: bigint) {
  if (vault.idle < amount) refuse("token", "BalanceError");
  const result = strategyDeposit(strategy, vault.address, amount);
  vault.idle -= result.kept;
  vault.report.gainsOrLosses = result.balance - vault.report.prevBalance - amount;
  vault.report.prevBalance = result.balance;
  return result;
}

/** `unwind_from_strategy` to the vault itself. The strategy pays `amount` or a few units more. */
function unwindToVault(vault: VaultState, strategy: StrategyState, amount: bigint) {
  const result = unwind(strategy, vault.address, amount);
  vault.idle += result.paid;
  return result;
}

function unwind(strategy: StrategyState, owner: string, amount: bigint) {
  try {
    return strategyWithdraw(strategy, owner, amount);
  } catch (error) {
    if (error instanceof Refusal) fail("StrategyWithdrawError");
    throw error;
  }
}

/**
 * `deposit([amount], [min], from, invest)`. Mints `amount × supply ÷ funds`
 * shares, rounding down; the first deposit mints `amount` and keeps 1,000 of
 * them. With `invest`, the amount goes on to the strategy, but only once the
 * vault has something invested. The caller moves the USDC from `from`.
 */
export function vaultDeposit(
  vault: VaultState,
  strategy: StrategyState,
  from: string,
  amount: bigint,
  invest: boolean,
  minAmount = 0n,
): { shares: bigint; invested: boolean } {
  const funds = managedFunds(vault, strategy, true);
  if (amount < 0n) fail("AmountNotAllowed");
  const supply = vault.totalSupply;
  let shares = amount;
  if (supply > 0n) {
    if (funds.total === 0n) fail("ArithmeticError");
    shares = mulDivFloor(supply, amount, funds.total);
  }
  if (amount < minAmount) fail("NoOptimalAmounts");
  vault.idle += amount;
  if (shares <= 0n) fail("InsufficientAmount");
  if (supply === 0n) {
    if (shares <= VAULT_LOCKED_SHARES) fail("InsufficientAmount");
    mint(vault, vault.address, VAULT_LOCKED_SHARES);
    mint(vault, from, shares - VAULT_LOCKED_SHARES);
  } else {
    mint(vault, from, shares);
  }
  const invested = invest && amount > 0n && funds.invested > 0n && !vault.strategyPaused;
  if (invested) investInStrategy(vault, strategy, amount);
  return { shares, invested };
}

/**
 * `withdraw(shares, [minOut], from)`. Books `funds × shares ÷ supply`, rounding
 * down, and pays it from idle USDC first, then from the strategy straight to
 * `from`. The strategy may pay a few units more than booked, so the result
 * gives both. The caller credits `received` to `from`.
 */
export function vaultWithdraw(
  vault: VaultState,
  strategy: StrategyState,
  from: string,
  shares: bigint,
  minOut = 0n,
): { requested: bigint; received: bigint } {
  if (shares <= 0n) fail("AmountNotAllowed");
  const funds = managedFunds(vault, strategy, true);
  if (minOut < 0n) fail("AmountNotAllowed");
  const supply = vault.totalSupply;
  if (shares > supply) fail("AmountOverTotalSupply");
  debit(vault.balances, from, shares, "vault", "InsufficientBalance");
  vault.totalSupply -= shares;
  const requested = mulDivFloor(funds.total, shares, supply);
  if (requested < minOut) fail("InsufficientOutputAmount");
  if (requested === 0n) return { requested, received: 0n };
  if (funds.idle >= requested) {
    vault.idle -= requested;
    return { requested, received: requested };
  }
  vault.idle -= funds.idle;
  const rest = requested - funds.idle;
  const result = unwind(strategy, vault.address, rest);
  vault.report.prevBalance = result.balance;
  return { requested, received: funds.idle + result.paid };
}

/**
 * `distribute_fees` for the one strategy: takes the locked fee out of the
 * strategy and pays the vault's and DeFindex's parts.
 */
export function distributeFees(vault: VaultState, strategy: StrategyState): FeesPaid {
  const fees = vault.report.lockedFee;
  if (fees <= 0n) return NO_FEES;
  const protocolFee = (fees * vault.protocolFeeBps) / SCALAR_BPS;
  const result = unwindToVault(vault, strategy, fees);
  if (vault.idle < fees) refuse("token", "BalanceError");
  vault.idle -= fees;
  vault.report.prevBalance = result.balance;
  vault.report.lockedFee = 0n;
  return { vaultFee: fees - protocolFee, protocolFee };
}

/**
 * `lock_fees(newFeeBps)`: the manager charges the fee on gains already
 * booked, after setting a new rate if given. It does not report first.
 */
export function lockFees(vault: VaultState, newFeeBps?: bigint) {
  if (newFeeBps !== undefined) vault.feeBps = newFeeBps;
  if (vault.report.gainsOrLosses > 0n) lockFee(vault.report, vault.feeBps);
}

/**
 * `release_fees(strategy, amount)`: the manager gives back part of the locked
 * fee. It returns to the booked gains, so the next report charges it again
 * unless the rate is 0 by then.
 */
export function releaseFees(vault: VaultState, amount: bigint) {
  if (amount < 0n) fail("AmountNotAllowed");
  if (vault.report.lockedFee < amount) fail("InsufficientFeesToRelease");
  vault.report.lockedFee -= amount;
  vault.report.gainsOrLosses += amount;
}

/** `rebalance([Invest(strategy, amount)])` by the manager, which also pays out the locked fee. */
export function rebalanceInvest(vault: VaultState, strategy: StrategyState, amount: bigint): FeesPaid {
  if (vault.strategyPaused) fail("StrategyPaused");
  if (amount <= 0n) fail("AmountNotAllowed");
  investInStrategy(vault, strategy, amount);
  return distributeFees(vault, strategy);
}

/**
 * `rebalance([Unwind(strategy, amount)])` by the manager: reports, pays out the
 * locked fee, then brings `amount` back to idle.
 */
export function rebalanceUnwind(vault: VaultState, strategy: StrategyState, amount: bigint): FeesPaid {
  const available = managedFunds(vault, strategy, true).invested;
  if (amount <= 0n) fail("AmountNotAllowed");
  if (amount > available) fail("UnwindMoreThanAvailable");
  const fees = distributeFees(vault, strategy);
  unwindToVault(vault, strategy, amount);
  vault.report.prevBalance = available - amount;
  return fees;
}
