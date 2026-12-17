// Share quotes (SPEC 4.6): how many vault shares pay a USDC amount.

const UNITS = 10_000_000n;

/** "250.0000000" to 2_500_000_000n. */
export function toUnits(amount: string): bigint {
  const match = /^([0-9]+)\.([0-9]{7})$/.exec(amount);
  if (!match) throw new Error(`not an amount with 7 decimals: ${amount}`);
  return BigInt(match[1]) * UNITS + BigInt(match[2]);
}

export const fromUnits = (units: bigint) => `${units / UNITS}.${(units % UNITS).toString().padStart(7, "0")}`;

/**
 * Shares that redeem for at least `amount`: amount × supply ÷ funds, rounded up.
 * Redeeming s shares pays ⌊s × funds ÷ supply⌋, which is then at least `amount`.
 */
export function sharesFor(amount: bigint, supply: bigint, funds: bigint): bigint {
  if (amount <= 0n || supply <= 0n || funds <= 0n) throw new Error("amount, supply and funds must be positive");
  return (amount * supply + funds - 1n) / funds;
}

/** What `shares` redeem for: ⌊shares × funds ÷ supply⌋. */
export const valueOf = (shares: bigint, supply: bigint, funds: bigint) => (shares * funds) / supply;
