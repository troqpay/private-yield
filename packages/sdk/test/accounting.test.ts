import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  apply,
  attempt,
  exitAll,
  exitProblems,
  managedFunds,
  netFunds,
  newWorld,
  type Op,
  Refusal,
  SCALAR_12,
  stateProblems,
  stepProblems,
  strategyBalance,
  strategyDeposit,
  type StrategyState,
  strategyWithdraw,
  vaultHoldings,
  type World,
} from "../src/accounting/index.ts";

const UNIT = 10_000_000n; // 1 USDC, 1 share
const RATE = 1_079_543_061_833n; // Blend's USDC rate on testnet, 17 December 2026

const run = (world: World, ...ops: Op[]) =>
  ops.reduce((current, op) => {
    const next = apply(current, op);
    expect([...stateProblems(next), ...stepProblems(current, next, op)]).toEqual([]);
    return next;
  }, world);

const refusal = (world: World, op: Op) => {
  const result = attempt(world, op);
  if (result.refusal) expect(result.world).toBe(world);
  return result.refusal && `${result.refusal.by}: ${result.refusal.code}`;
};

const strategy = (totalShares: bigint, totalBTokens: bigint, bRate: bigint, held: bigint): StrategyState => ({
  totalShares,
  totalBTokens,
  bRate,
  shares: { vault: held },
  blendBTokens: totalBTokens,
});

describe("accounting model", () => {
  it("reads the reconciliation recorded on the testnet the way the contracts did", () => {
    const path = fileURLToPath(new URL("../../../evidence/reconciliation-6299899.json", import.meta.url));
    const { vault, strategy: s } = JSON.parse(readFileSync(path, "utf8")).readings;
    const world = newWorld(BigInt(s.blendBRate));
    world.vault.address = vault.address;
    world.vault.totalSupply = BigInt(vault.totalSupply);
    world.vault.idle = BigInt(vault.idle);
    const report = vault.reports[0];
    world.vault.report = {
      prevBalance: BigInt(report.prevBalance),
      gainsOrLosses: BigInt(report.gainsOrLosses),
      lockedFee: BigInt(report.lockedFee),
    };
    world.strategy = strategy(BigInt(s.totalShares), BigInt(s.totalBTokens), BigInt(s.blendBRate), 0n);
    world.strategy.shares = { [vault.address]: BigInt(s.vaultShares) };

    expect(strategyBalance(world.strategy, vault.address)).toBe(BigInt(s.vaultBalance));
    expect(managedFunds(world.vault, world.strategy, false).total).toBe(BigInt(vault.total));
    // get_asset_amounts_per_shares charges the fee on the 21,711 units booked and not yet charged.
    expect(netFunds(world)).toBe(BigInt(vault.netFunds));
  });

  it("keeps 1,000 units of the first deposit and leaves it idle even when asked to invest", () => {
    const world = run(newWorld(RATE, { admin: 100n * UNIT }), { kind: "deposit", from: "admin", amount: 100n * UNIT, invest: true });
    // pp-admin held 999,999,000 units after the same deposit on testnet.
    expect(world.vault.balances).toEqual({ vault: 1_000n, admin: 999_999_000n });
    expect(world.vault.idle).toBe(100n * UNIT);
    expect(world.strategy.totalShares).toBe(0n);
  });

  it("sends back what does not buy a whole strategy share", () => {
    const s = strategy(1_000_000n, 1_000_000n, 1_300_000_000_000n, 0n);
    // 100 units buy 76 bTokens (98.8 units' worth): the strategy keeps 99 and sends 1 back.
    expect(strategyDeposit(s, "vault", 100n)).toEqual({ kept: 99n, returned: 1n, balance: 98n });
    expect(s.blendBTokens).toBe(s.totalBTokens);
  });

  it("pays a withdrawal in whole bTokens, which can be a unit more than asked", () => {
    const s = strategy(2_000n, 3_000n, SCALAR_12, 1_000n);
    expect(strategyWithdraw(s, "vault", 101n)).toEqual({ paid: 102n, balance: 1_398n });
    expect([s.totalShares, s.totalBTokens]).toEqual([1_932n, 2_898n]);
  });

  describe("share pool", () => {
    const funded = () =>
      run(newWorld(RATE, { a: 20_000n * UNIT }), {
        kind: "deposit",
        from: "a",
        amount: 20_000n * UNIT,
        invest: false,
      });

    it("takes deposits from 1 share after the fee up to 10,000 shares with it", () => {
      const world = funded();
      expect(refusal(world, { kind: "poolDeposit", owner: "a", amount: 10_099_999n })).toBe("pool: WrongExtAmount");
      expect(refusal(world, { kind: "poolDeposit", owner: "a", amount: 10_000n * UNIT + 1n })).toBe("pool: WrongExtAmount");
      const after = run(
        world,
        { kind: "poolDeposit", owner: "a", amount: 10_100_000n },
        { kind: "poolDeposit", owner: "a", amount: 10_000n * UNIT },
      );
      expect(after.pool.notes.a).toBe(UNIT + 10_000n * UNIT - world.pool.fee);
      const paused = run(after, { kind: "pausePool", paused: true });
      expect(refusal(paused, { kind: "poolDeposit", owner: "a", amount: UNIT * 2n })).toBe("pool: DepositsPaused");
    });

    it("moves no shares in a private payment and takes only the fee from the notes", () => {
      const world = run(funded(), { kind: "poolDeposit", owner: "a", amount: 50n * UNIT });
      const paid = run(world, { kind: "pay", from: "a", to: "b", amount: 20n * UNIT });
      expect(paid.vault).toEqual(world.vault);
      expect(paid.pool.notes).toEqual({ a: 299_800_000n, b: 20n * UNIT });
      expect(paid.pool.feesTotal).toBe(2n * world.pool.fee);
      expect(refusal(paid, { kind: "pay", from: "b", to: "a", amount: 20n * UNIT })).toBe("wallet: InsufficientNotes");
      expect(refusal(paid, { kind: "claimPoolFees", amount: paid.pool.feesTotal + 1n, to: "fees" })).toBe(
        "pool: InvalidClaimAmount",
      );
    });
  });

  describe("DeFindex behaviours the model keeps", () => {
    // 1,000 USDC invested; other vaults hold 50,000 USDC in the same strategy.
    const invested = () =>
      run(
        newWorld(RATE, { other: 50_000n * UNIT, a: 1_000n * UNIT, b: 1_000n * UNIT }),
        { kind: "strategyDeposit", from: "other", amount: 50_000n * UNIT },
        { kind: "deposit", from: "a", amount: 1_000n * UNIT, invest: true },
        { kind: "invest", amount: 1_000n * UNIT },
      );
    const at = (bRate: bigint): Op => ({ kind: "rate", bRate });
    // A deposit reports the strategy balance and charges the fee on any gain.
    const touch = (amount = UNIT): Op => ({ kind: "deposit", from: "b", amount, invest: false });

    it("forgets a booked loss when it invests, so the recovery pays the fee again", () => {
      const lost = (world: World) => run(world, at((RATE * 95n) / 100n), touch());
      const recovered = (world: World) => run(world, at(RATE), touch());

      expect(recovered(lost(invested())).vault.report.lockedFee).toBe(0n);

      const booked = lost(invested());
      expect(booked.vault.report.gainsOrLosses).toBeLessThan(-49n * UNIT);
      const forgotten = recovered(run(booked, { kind: "invest", amount: UNIT }));
      // 20% of the 50 USDC the rate gave back.
      expect(forgotten.vault.report.lockedFee).toBeGreaterThan(99n * UNIT / 10n);
    });

    it("charges the fee on booked gains in lock_fees even after a loss took them", () => {
      // An investment books the interest since the last report as a gain, without charging it.
      const world = run(invested(), touch(10n * UNIT), at((RATE * 101n) / 100n), { kind: "invest", amount: UNIT }, at((RATE * 99n) / 100n));
      expect(world.vault.report.gainsOrLosses).toBeGreaterThan(9n * UNIT);
      const locked = run(world, { kind: "lockFees" });
      expect(locked.vault.report.lockedFee).toBe(world.vault.report.gainsOrLosses / 5n);
      expect(netFunds(locked)).toBe(netFunds(world) - locked.vault.report.lockedFee);
    });
  });

  it("cannot pay the fee, or invest with one locked, while DeFindex's receiver cannot hold the asset", () => {
    // The testnet deployment is in this state: the receiver has no trustline to Blend's test USDC.
    let world = run(
      newWorld(RATE, { other: 50_000n * UNIT, a: 1_010n * UNIT }),
      { kind: "strategyDeposit", from: "other", amount: 50_000n * UNIT },
      { kind: "deposit", from: "a", amount: 1_000n * UNIT, invest: true },
      { kind: "invest", amount: 1_000n * UNIT },
      { kind: "rate", bRate: (RATE * 101n) / 100n },
      { kind: "deposit", from: "a", amount: 10n * UNIT, invest: false },
    );
    world = { ...world, protocolFeeReceiverCanHold: false };
    const { lockedFee } = world.vault.report;
    expect(lockedFee).toBeGreaterThan(0n);
    expect(refusal(world, { kind: "distributeFees" })).toBe("token: TrustlineMissing");
    expect(refusal(world, { kind: "invest", amount: 10n * UNIT })).toBe("token: TrustlineMissing");

    // Deposits that invest and redemptions do not pay the fee out, so they go on.
    expect(refusal(world, { kind: "redeem", from: "a", shares: UNIT })).toBeUndefined();
    const released = run(world, { kind: "releaseFees", amount: lockedFee }, { kind: "invest", amount: 10n * UNIT });
    expect(released.vault.idle).toBeLessThan(10n);
  });

  it("returns the deposit and the net yield over a full cycle, less fees, rounding and the locked units", () => {
    const deposit = 100n * UNIT;
    let world = run(
      newWorld(RATE, { other: 50_000n * UNIT, business: deposit }),
      { kind: "strategyDeposit", from: "other", amount: 50_000n * UNIT },
      { kind: "deposit", from: "business", amount: deposit, invest: true },
      { kind: "invest", amount: deposit },
    );
    // What the strategy's rounding took from the investment: a few units.
    const investRounding = deposit - vaultHoldings(world);
    expect(investRounding >= 0n && investRounding < 10n).toBe(true);
    // The vault books that rounding, and any change the strategy sent back, as a loss.
    const booked = world.vault.report.gainsOrLosses;
    world = run(
      world,
      { kind: "poolDeposit", owner: "business", amount: 99n * UNIT },
      { kind: "pay", from: "business", to: "supplier", amount: 20n * UNIT },
    );
    const before = vaultHoldings(world);
    world = run(world, { kind: "rate", bRate: (RATE * 102n) / 100n });
    const growth = vaultHoldings(world) - before;
    expect(growth).toBeGreaterThan((199n * UNIT) / 100n);

    const exit = exitAll(world);
    for (const step of exit.steps) expect(stepProblems(step.before, step.after, step.op)).toEqual([]);
    expect([...stateProblems(exit.world), ...exitProblems(exit.world)]).toEqual([]);
    const received = (who: string) => exit.world.usdc[who] ?? 0n;

    // 20% of the booked gain, of which DeFindex takes 20%.
    const charged = (growth + booked) / 5n;
    expect(received("defindex")).toBe(charged / 5n);
    // The fee receiver also redeemed the pool's fees: four transactions of 0.01 share.
    const poolFees = received("fees") - (charged - charged / 5n);

    // A share redeems for the deposit plus the net growth, over the 100 shares issued.
    const value = (shares: bigint) => (shares * (deposit - investRounding + growth - charged)) / deposit;
    const close = (actual: bigint, expected: bigint) => {
      const gap = actual - expected;
      expect(gap >= -10n && gap <= 10n, `${actual} vs ${expected}`).toBe(true);
    };
    // The business paid 20 shares and three pool fees, the supplier one fee; 1,000 units stay locked.
    close(received("business"), value(deposit - 1_000n - 20n * UNIT - 3n * world.pool.fee));
    close(received("supplier"), value(20n * UNIT - world.pool.fee));
    close(poolFees, value(4n * world.pool.fee));
    expect(exit.world.vault.totalSupply).toBe(1_000n);
    close(vaultHoldings(exit.world), value(1_000n));
  });

  it("leaves the state untouched when the network would refuse", () => {
    const world = newWorld(RATE, { a: UNIT });
    expect(refusal(world, { kind: "deposit", from: "a", amount: 1_000n, invest: false })).toBe("vault: InsufficientAmount");
    expect(refusal(world, { kind: "deposit", from: "a", amount: 2n * UNIT, invest: false })).toBe("token: BalanceError");
    expect(refusal(world, { kind: "redeem", from: "a", shares: 1n })).toBe("vault: AmountOverTotalSupply");
    expect(() => apply(world, { kind: "invest", amount: 0n })).toThrow(Refusal);
  });
});
