// What the v2 deployment must refuse with everything open: each case is tried
// on the real contract by simulation, so it needs no key and sends nothing.
import { xdr } from "@stellar/stellar-sdk";
import type { Op } from "../../../packages/sdk/src/accounting/index.ts";
import { address, i128, simulateAt } from "../lib.ts";
import { allowlistId, network, poolId, strategyId, vaultId, type Snapshot } from "../reconcile/read.ts";
import type { RefusedCase } from "./check.ts";
import { type Call, i256, poolCall, tryCall, u256 } from "./contract.ts";

const UNIT = 10_000_000n;
/** From `scripts/testnet/spp.ts`: the pool's fee, and its limits for a deposit. */
const POOL = { fee: 100_000n, minimum: UNIT, maximum: 10_000n * UNIT };
const COMPANY = "pp-test-a";
/** The vault's first depositor, which keeps shares. */
const HOLDER = "pp-admin";
const RELAYER = "pp-relayer-1";

export const accountOf = (name: string) => network.accounts[name].address;
const amounts = (amount: bigint) => xdr.ScVal.scvVec([i128(amount)]);

export const depositCall = (from: string, amount: bigint, invest = false): Call => ({
  contract: vaultId,
  fn: "deposit",
  args: [amounts(amount), amounts(0n), address(accountOf(from)), xdr.ScVal.scvBool(invest)],
  source: accountOf(from),
});
export const redeemCall = (from: string, shares: bigint, minOut = 0n): Call => ({
  contract: vaultId,
  fn: "withdraw",
  args: [i128(shares), amounts(minOut), address(accountOf(from))],
  source: accountOf(from),
});
export const investCall = (caller: string, amount: bigint): Call => ({
  contract: vaultId,
  fn: "rebalance",
  args: [
    address(accountOf(caller)),
    xdr.ScVal.scvVec([xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Invest"), address(strategyId), i128(amount)])]),
  ],
  source: accountOf(caller),
});
export const poolDepositCall = (amount: bigint) => poolCall("deposit", accountOf(COMPANY), { public: { ext_amount: i256(amount) } });

type Planned = { title: string; expected: RefusedCase["expected"]; call: Call; op?: Op };

/** The cases, sized from the reading: what each account holds changes from run to run. */
async function plan(now: Snapshot): Promise<Planned[]> {
  const wallet = now.usdc[COMPANY];
  const shares = now.wallets[HOLDER];
  const supply = now.vault.totalSupply;
  // With the pool's latest root, so a payment recorded long ago still gets past that check.
  const root = u256((await simulateAt<bigint>(poolId, "get_root")).value);
  // And with the allowlist's latest root: each account admitted since the recording moves it,
  // and once the recorded one is too old the pool refuses before the verifier is asked.
  const allowlist = u256((await simulateAt<bigint>(allowlistId, "get_root")).value);
  const unspent = xdr.ScVal.scvVec([u256(1n), u256(2n)]);
  return [
    {
      title: "Deposit nothing into the vault",
      expected: { by: "vault", code: "InsufficientAmount" },
      call: depositCall(COMPANY, 0n),
      op: { kind: "deposit", from: COMPANY, amount: 0n, invest: false },
    },
    {
      title: "Deposit a negative amount",
      expected: { by: "vault", code: "AmountNotAllowed" },
      call: depositCall(COMPANY, -1n),
      op: { kind: "deposit", from: COMPANY, amount: -1n, invest: false },
    },
    {
      title: "Deposit so little that it is worth no share",
      expected: { by: "vault", code: "InsufficientAmount" },
      call: depositCall(COMPANY, 1n),
      op: { kind: "deposit", from: COMPANY, amount: 1n, invest: false },
    },
    {
      title: "Deposit more USDC than the wallet holds",
      expected: { by: "token", code: "BalanceError" },
      call: depositCall(COMPANY, wallet + 1n),
      op: { kind: "deposit", from: COMPANY, amount: wallet + 1n, invest: false },
    },
    {
      title: "Invest the vault's funds without being its manager",
      expected: { by: "vault", code: "Unauthorized" },
      call: investCall(COMPANY, UNIT),
    },
    {
      title: "Redeem nothing",
      expected: { by: "vault", code: "AmountNotAllowed" },
      call: redeemCall(HOLDER, 0n),
      op: { kind: "redeem", from: HOLDER, shares: 0n },
    },
    {
      title: "Redeem one unit more than the wallet holds",
      expected: { by: "vault", code: "InsufficientBalance" },
      call: redeemCall(HOLDER, shares + 1n),
      op: { kind: "redeem", from: HOLDER, shares: shares + 1n },
    },
    {
      title: "Redeem more shares than exist",
      expected: { by: "vault", code: "AmountOverTotalSupply" },
      call: redeemCall(HOLDER, supply + 1n),
      op: { kind: "redeem", from: HOLDER, shares: supply + 1n },
    },
    {
      title: "Redeem a share for no less than 2 USDC, when it is worth about 1",
      expected: { by: "vault", code: "InsufficientOutputAmount" },
      call: redeemCall(HOLDER, UNIT, 2n * UNIT),
      op: { kind: "redeem", from: HOLDER, shares: UNIT, minOut: 2n * UNIT },
    },
    // Only while there is a fee to pay and DeFindex's account cannot receive it, as on testnet today.
    ...(now.booked.lockedFee > 0n && !now.protocolFeeReceiverCanHold
      ? [
          {
            title: "Pay out the vault's fee, which DeFindex's account cannot receive on testnet",
            expected: { by: "token", code: "TrustlineMissing" },
            call: { contract: vaultId, fn: "distribute_fees", args: [address(accountOf(HOLDER))], source: accountOf(HOLDER) },
            op: { kind: "distributeFees" },
          } satisfies Planned,
        ]
      : []),
    {
      title: "Put more into the pool than one deposit may carry (10,000 shares)",
      expected: { by: "pool", code: "WrongExtAmount" },
      call: poolDepositCall(POOL.maximum + 1n),
      op: { kind: "poolDeposit", owner: COMPANY, amount: POOL.maximum + 1n },
    },
    {
      title: "Put less into the pool than the smallest deposit (1 share after the fee)",
      expected: { by: "pool", code: "WrongExtAmount" },
      call: poolDepositCall(POOL.minimum + POOL.fee - 1n),
      op: { kind: "poolDeposit", owner: COMPANY, amount: POOL.minimum + POOL.fee - 1n },
    },
    {
      title: "Spend again the notes of a past private payment",
      expected: { by: "pool", code: "AlreadySpentNullifier" },
      call: poolCall("payment", accountOf(RELAYER), { proof: { root } }),
    },
    {
      title: "Pay with notes that do not exist",
      expected: { by: "verifier", code: "InvalidProof" },
      call: poolCall("payment", accountOf(RELAYER), { proof: { root, input_nullifiers: unspent, asp_membership_root: allowlist } }),
    },
    // The same call, but the pool refuses it by itself, before it asks the verifier.
    {
      title: "Pay with a proof made for an allowlist other than the pool's",
      expected: { by: "pool", code: "InvalidProof" },
      call: poolCall("payment", accountOf(RELAYER), { proof: { root, input_nullifiers: unspent, asp_membership_root: u256(3n) } }),
    },
    {
      title: "As the relayer, turn a payment it carries into a withdrawal to itself",
      expected: { by: "pool", code: "WrongExtHash" },
      call: poolCall("payment", accountOf(RELAYER), {
        proof: { root, input_nullifiers: unspent, asp_membership_root: allowlist },
        public: { ext_amount: i256(-UNIT), recipient: address(accountOf(RELAYER)) },
      }),
    },
  ];
}

/** Tries one case by simulation. */
export async function simulated({ title, expected, call, op }: Planned): Promise<RefusedCase> {
  const { refusal, ledger } = await tryCall(call);
  return { title, how: "simulated", expected, got: refusal ?? null, ...(op && { op }), ledger };
}

/** Tries everything that must be refused with the vault and the pool open. */
export async function openCases(now: Snapshot): Promise<RefusedCase[]> {
  const cases: RefusedCase[] = [];
  for (const planned of await plan(now)) cases.push(await simulated(planned));
  return cases;
}
