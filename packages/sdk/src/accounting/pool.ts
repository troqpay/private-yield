// The share pool (`pool-gvk` of Stellar Private Payments, `CDOZ5P34…SLAQ` on
// testnet), as far as amounts go. The contract keeps two totals, notes and
// fees, and every transaction pays the fee. Who owns which note is private;
// the model follows it per owner so a test knows what each one can spend.

import { credit, debit, refuse } from "./math.ts";

export interface PoolState {
  address: string;
  notesTotal: bigint;
  feesTotal: bigint;
  /** Paid by every transaction, in shares: 0.01 on testnet. */
  fee: bigint;
  /** Smallest deposit after the fee: 1 share on testnet. */
  minimumDeposit: bigint;
  /** Largest deposit, fee included: 10,000 shares on testnet. */
  maximumDeposit: bigint;
  depositsPaused: boolean;
  /** What each owner's unspent notes add up to. Only the owner and the view key know it. */
  notes: Record<string, bigint>;
}

const fail = (code: string): never => refuse("pool", code);

/** `totals::record`: notes take the net amount, fees take the fee. */
function record(pool: PoolState, net: bigint, fee: bigint) {
  const notes = pool.notesTotal + net;
  if (notes < 0n) fail("NotesTotalExceeded");
  pool.notesTotal = notes;
  pool.feesTotal += fee;
}

/** A wallet without enough notes cannot build the proof, so nothing reaches the pool. */
function spend(pool: PoolState, owner: string, amount: bigint) {
  debit(pool.notes, owner, amount, "wallet", "InsufficientNotes");
}

/** A deposit of `amount` shares. The depositor's new note is `amount` less the fee. The caller moves the shares. */
export function poolDeposit(pool: PoolState, owner: string, amount: bigint): bigint {
  if (amount <= 0n) refuse("wallet", "NothingToDeposit");
  if (pool.depositsPaused) fail("DepositsPaused");
  if (amount > pool.maximumDeposit) fail("WrongExtAmount");
  const net = amount - pool.fee;
  if (net < pool.minimumDeposit) fail("WrongExtAmount");
  record(pool, net, pool.fee);
  credit(pool.notes, owner, net);
  return net;
}

/** A private payment. `from` spends `amount` plus the fee and `to` gets a note of `amount`. No shares move. */
export function poolTransfer(pool: PoolState, from: string, to: string, amount: bigint) {
  if (amount < 0n) refuse("wallet", "NegativeAmount");
  spend(pool, from, amount + pool.fee);
  record(pool, -pool.fee, pool.fee);
  credit(pool.notes, to, amount);
}

/** A withdrawal. `owner` spends `amount` plus the fee and the pool pays `amount` shares. The caller moves them. */
export function poolWithdraw(pool: PoolState, owner: string, amount: bigint) {
  if (amount <= 0n) refuse("wallet", "NothingToWithdraw");
  spend(pool, owner, amount + pool.fee);
  record(pool, -(amount + pool.fee), pool.fee);
}

/** `claim_fees(to, amount)` by the admin. The caller moves the shares. */
export function claimFees(pool: PoolState, amount: bigint) {
  if (amount < 0n || amount > pool.feesTotal) fail("InvalidClaimAmount");
  pool.feesTotal -= amount;
}
