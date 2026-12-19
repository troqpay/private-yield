// What the browser client moves into the private balance: the top-up before a
// payment and the deposits that put vault shares into the pool.
import { describe, expect, it } from "vitest";

import { poolDeposits, TOP_UP_STEP, topUpPlan } from "../src/client/plan.ts";

const USDC = 10_000_000n;
// A share worth 1.08 USDC.
const price = { supply: 100n * USDC, funds: 108n * USDC };
const FEE = 100_000n;

describe("the top-up before a payment", () => {
  it("moves nothing when the private balance covers the payment and its fees", () => {
    expect(topUpPlan({ shares: 200n * USDC, fees: FEE, inPool: 200n * USDC + FEE, inWallet: 0n, price })).toEqual({ needed: 200n * USDC + FEE, movesIn: false, deposit: 0n });
  });

  it("uses vault shares already in the wallet before buying more", () => {
    const plan = topUpPlan({ shares: 200n * USDC, fees: FEE, inPool: 50n * USDC, inWallet: 160n * USDC, price });
    expect(plan).toEqual({ needed: 200n * USDC + FEE, movesIn: true, deposit: 0n });
  });

  it("deposits up to the next 100 USDC, so the deposit does not reveal the payment", () => {
    const plan = topUpPlan({ shares: 231n * USDC, fees: 2n * FEE, inPool: 0n, inWallet: 0n, price });
    expect(plan.movesIn).toBe(true);
    expect(plan.deposit % TOP_UP_STEP).toBe(0n);
    // 231.002 shares are worth about 249.48 USDC: with a 1 USDC margin, 300.
    expect(plan.deposit).toBe(300n * USDC);
  });

  it("covers what is missing at the vault's price, never less", () => {
    for (const shares of [1n, 99n * USDC, 92_592_592_593n, 1_000n * USDC]) {
      const plan = topUpPlan({ shares, fees: 2n * FEE, inPool: 3n * USDC, inWallet: 1n, price });
      const bought = (plan.deposit * price.supply) / price.funds;
      expect(3n * USDC + 1n + bought).toBeGreaterThanOrEqual(plan.needed);
    }
  });
});

describe("the deposits into the pool", () => {
  const MIN = USDC;
  const MAX = 10_000n * USDC;

  it("puts everything in one deposit, the fee on top", () => {
    expect(poolDeposits(925n * USDC, FEE, MIN, MAX)).toEqual([925n * USDC - FEE]);
  });

  it("splits what is above the pool's maximum", () => {
    const deposits = poolDeposits(25_000n * USDC, FEE, MIN, MAX);
    expect(deposits).toEqual([MAX, MAX, 5_000n * USDC - 3n * FEE]);
    expect(deposits.reduce((a, b) => a + b, 0n) + BigInt(deposits.length) * FEE).toBe(25_000n * USDC);
  });

  it("leaves in the wallet what is below the minimum after the fee", () => {
    expect(poolDeposits(MIN + FEE - 1n, FEE, MIN, MAX)).toEqual([]);
    expect(poolDeposits(MIN + FEE, FEE, MIN, MAX)).toEqual([MIN]);
    expect(poolDeposits(MAX + FEE + MIN, FEE, MIN, MAX)).toEqual([MAX]);
  });

  it("refuses limits that do not make sense", () => {
    expect(() => poolDeposits(USDC, FEE, MAX, MIN)).toThrow();
    expect(() => poolDeposits(USDC, FEE, 0n, MAX)).toThrow();
  });
});
