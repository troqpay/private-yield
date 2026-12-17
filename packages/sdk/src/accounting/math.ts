// Integer arithmetic as the contracts do it. Amounts are bigints in the
// smallest unit of the asset: USDC and the vault's shares both have 7 decimals.

/** Blend's bToken rate has 12 decimals. */
export const SCALAR_12 = 10n ** 12n;
/** Fee rates are in basis points. */
export const SCALAR_BPS = 10_000n;

/** Who refused: one of the contracts, or the wallet that could not build the transaction. */
export type RefusedBy = "vault" | "strategy" | "pool" | "token" | "wallet";

/**
 * A call that does not go through. On the network the whole transaction
 * reverts, so the model keeps the state it had. `code` is the contract's
 * error name.
 */
export class Refusal extends Error {
  readonly by: RefusedBy;
  readonly code: string;

  constructor(by: RefusedBy, code: string) {
    super(`${by} refused: ${code}`);
    this.name = "Refusal";
    this.by = by;
    this.code = code;
  }
}

export function refuse(by: RefusedBy, code: string): never {
  throw new Refusal(by, code);
}

// The contracts only divide non-negative amounts, where flooring and
// truncating agree. A negative operand here is a bug in the model.
function checkOperands(a: bigint, b: bigint, c: bigint) {
  if (a < 0n || b < 0n) throw new RangeError(`negative operand: ${a}, ${b}`);
  if (c <= 0n) throw new RangeError(`divisor ${c}`);
}

/** ⌊a × b ÷ c⌋, as `fixed_mul_floor` and i128 division give it. */
export function mulDivFloor(a: bigint, b: bigint, c: bigint): bigint {
  checkOperands(a, b, c);
  return (a * b) / c;
}

/** ⌈a × b ÷ c⌉, as `fixed_mul_ceil` gives it. */
export function mulDivCeil(a: bigint, b: bigint, c: bigint): bigint {
  checkOperands(a, b, c);
  return (a * b + c - 1n) / c;
}

export function sum(values: Iterable<bigint>): bigint {
  let total = 0n;
  for (const value of values) total += value;
  return total;
}

export function credit(book: Record<string, bigint>, who: string, amount: bigint) {
  book[who] = (book[who] ?? 0n) + amount;
}

/** Takes `amount` from `who`, or refuses as `by` would when the balance is short. */
export function debit(book: Record<string, bigint>, who: string, amount: bigint, by: RefusedBy, code: string) {
  const held = book[who] ?? 0n;
  if (amount < 0n || held < amount) refuse(by, code);
  book[who] = held - amount;
}
