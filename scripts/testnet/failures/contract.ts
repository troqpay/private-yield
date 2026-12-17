// Calls the real contracts to see what they refuse. A simulation runs the same
// contract code on the network's current state and sends nothing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Account, Address, Contract, Keypair, nativeToScVal, rpc, scValToNative, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { CONFIG_DIR, fail, PASSPHRASE, server } from "../lib.ts";
import { assetId, deployments, poolId, vaultId } from "../reconcile/read.ts";
import type { RefusedCase } from "./check.ts";

export interface Call {
  contract: string;
  fn: string;
  args: xdr.ScVal[];
  /** Who calls. The simulation records the authorizations this account would have to sign. */
  source?: string;
}

type ContractRefusal = Exclude<RefusedCase["got"], { by: "wallet" } | null>;

const CONTRACTS = new Map<string, Exclude<ContractRefusal["by"], "other">>([
  [vaultId, "vault"],
  [poolId, "pool"],
  [assetId, "token"],
  ...Object.values(deployments.verifiers).map((id): [string, "verifier"] => [id, "verifier"]),
]);

/**
 * The contract that refused and its error number, from the events of a failed
 * call. The first error event is where it started; the others are the callers
 * it went back through.
 */
export function refusalIn(events: xdr.DiagnosticEvent[]): ContractRefusal | undefined {
  for (const diagnostic of events) {
    const event = diagnostic.event();
    const topics = event.body().v0().topics();
    const id = event.contractId();
    if (!id || topics.length < 2 || topics[0].switch().name !== "scvSymbol" || topics[0].sym().toString() !== "error") continue;
    const error = scValToNative(topics[1]) as { type?: string; code?: number };
    if (error.type !== "contract" || error.code === undefined) continue;
    return { by: CONTRACTS.get(StrKey.encodeContract(id as unknown as Buffer)) ?? "other", error: error.code };
  }
  return undefined;
}

export const transactionFor = ({ contract, fn, args }: Call, source: Account, fee = "100", seconds = 60) =>
  new TransactionBuilder(source, { fee, networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(seconds)
    .build();

/** Simulates a call. `refusal` is missing when the contract accepts it. */
export async function tryCall(call: Call): Promise<{ refusal?: ContractRefusal; value?: unknown; ledger: number }> {
  const source = new Account(call.source ?? Keypair.random().publicKey(), "0");
  const result = await server.simulateTransaction(transactionFor(call, source));
  if (!rpc.Api.isSimulationError(result))
    return { value: result.result && scValToNative(result.result.retval), ledger: result.latestLedger };
  const refusal = refusalIn(result.events);
  if (!refusal) throw new Error(`${call.fn} failed, but not by a contract's refusal: ${result.error.split("\n")[0]}`);
  return { refusal, ledger: result.latestLedger };
}

type Transacts = Record<"deposit" | "payment", { hash: string; args: string[] }>;
/**
 * The arguments of a deposit into the pool and of a private payment that the
 * network accepted in the deployment's full cycle. They are public, and RPC
 * forgets transactions after a week, so full-run.ts keeps them next to the
 * deployment's configuration.
 */
const TRANSACTS = join(CONFIG_DIR, "transact.json");
let recorded: Transacts | undefined;
const recordedCalls = () =>
  (recorded ??= existsSync(TRANSACTS)
    ? (JSON.parse(readFileSync(TRANSACTS, "utf8")) as Transacts)
    : fail("no transact.json in the deployment: run scripts/testnet/full-run.ts first, the refusals reuse its proofs"));

/** The arguments of a confirmed call to the pool's `transact`, read back from RPC. */
async function transactArgs(hash: string): Promise<string[]> {
  const response = await server.getTransaction(hash);
  if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`transaction ${hash} is ${response.status}`);
  const envelope = response.envelopeXdr;
  const transaction =
    envelope.switch().name === "envelopeTypeTxFeeBump" ? envelope.feeBump().tx().innerTx().v1().tx() : envelope.v1().tx();
  const call = transaction.operations()[0].body().invokeHostFunctionOp().hostFunction().invokeContract();
  if (call.functionName().toString() !== "transact") throw new Error(`transaction ${hash} does not call transact`);
  return call.args().map((arg) => arg.toXDR("base64"));
}

/** Keeps the proofs of a pool deposit and of a private payment for the refusals. */
export async function keepTransacts(deposit: string, payment: string): Promise<void> {
  const calls: Transacts = {
    deposit: { hash: deposit, args: await transactArgs(deposit) },
    payment: { hash: payment, args: await transactArgs(payment) },
  };
  writeFileSync(TRANSACTS, `${JSON.stringify(calls, null, 2)}\n`);
  recorded = calls;
}

const withFields = (map: xdr.ScVal, fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    (map.map() ?? []).map((entry) => new xdr.ScMapEntry({ key: entry.key(), val: fields[entry.key().sym().toString()] ?? entry.val() })),
  );

export const u256 = (value: bigint) => nativeToScVal(value, { type: "u256" });
export const i256 = (value: bigint) => nativeToScVal(value, { type: "i256" });

/** A recorded call to the pool, with some fields of its proof or of its public part changed. */
export function poolCall(kind: "deposit" | "payment", source: string, changes: { proof?: Record<string, xdr.ScVal>; public?: Record<string, xdr.ScVal> } = {}): Call {
  const [proof, ext] = recordedCalls()[kind].args.map((arg) => xdr.ScVal.fromXDR(arg, "base64"));
  return {
    contract: poolId,
    fn: "transact",
    args: [withFields(proof, changes.proof ?? {}), withFields(ext, changes.public ?? {}), Address.fromString(source).toScVal()],
    source,
  };
}
