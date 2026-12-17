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

/** How far above the payer's own reading of the share price a quote may be: 0.1%. */
export const QUOTE_TOLERANCE_BPS = 10n;

/**
 * Why a payer refuses a quote, or null. The quote must be for the signed
 * amount, and ask for no more shares than the payer's own reading of the
 * vault's price gives, plus the tolerance for the price moving in between.
 */
export function quoteProblem(quote: { amount: string; shares: string }, amount: string, price: { supply: bigint; funds: bigint }): string | null {
  if (quote.amount !== amount) return "the quote is for another amount";
  if (!/^[1-9][0-9]*$/.test(quote.shares)) return "the quote is malformed";
  const fair = sharesFor(toUnits(amount), price.supply, price.funds);
  return BigInt(quote.shares) > fair + (fair * QUOTE_TOLERANCE_BPS) / 10_000n + 1n ? "the quote asks for more than the amount is worth" : null;
}
