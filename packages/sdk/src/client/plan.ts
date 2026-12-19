// What moves into the private balance, worked out before anything is sent.
// Pure functions: the browser client reads the chain, these do the sums.
import { valueOf } from "../requests/index.ts";

/** Top-ups go up to the next multiple of 100 USDC, so the deposit does not reveal the payment. */
export const TOP_UP_STEP = 1_000_000_000n;

/** One USDC of margin on a top-up: the share price moves between the read and the deposit. */
const TOP_UP_MARGIN = 10_000_000n;

export interface TopUpPlan {
  /** Shares the pool must hold for this wallet: the payment and the fees of its transfers. */
  needed: bigint;
  /** Whether shares must move into the pool before paying. */
  movesIn: boolean;
  /** USDC to deposit in the vault first, rounded up to `TOP_UP_STEP`; 0 when the shares in the wallet cover it. */
  deposit: bigint;
}

/**
 * What a payment of `shares` needs moved into the pool. `fees` is what its
 * transfers pay the pool; `inPool` is the wallet's private balance and
 * `inWallet` the vault shares it holds outside the pool.
 */
export function topUpPlan(input: { shares: bigint; fees: bigint; inPool: bigint; inWallet: bigint; price: { supply: bigint; funds: bigint } }): TopUpPlan {
  const needed = input.shares + input.fees;
  if (input.inPool >= needed) return { needed, movesIn: false, deposit: 0n };
  if (input.inPool + input.inWallet >= needed) return { needed, movesIn: true, deposit: 0n };
  const value = valueOf(needed - input.inPool - input.inWallet, input.price.supply, input.price.funds) + TOP_UP_MARGIN;
  return { needed, movesIn: true, deposit: ((value + TOP_UP_STEP - 1n) / TOP_UP_STEP) * TOP_UP_STEP };
}

/**
 * The pool deposits that put `loose` vault shares into the pool: the pool
 * takes `fee` on top of each one, and each must sit between its minimum and
 * maximum. What is left below the minimum stays in the wallet.
 */
export function poolDeposits(loose: bigint, fee: bigint, minimum: bigint, maximum: bigint): bigint[] {
  if (maximum < minimum || minimum <= 0n || fee < 0n) throw new Error("the pool limits do not make sense");
  const deposits: bigint[] = [];
  let left = loose;
  while (left - fee >= minimum) {
    const amount = left - fee > maximum ? maximum : left - fee;
    deposits.push(amount);
    left -= amount + fee;
  }
  return deposits;
}
