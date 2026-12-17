// What the service reads from and writes to the network for admission: an
// account's existence and registered note key, and the allowlist entry. The
// tests replace it with a fake; this is the one over Stellar RPC and the SPP
// SDK 0.5.0.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { type Keypair, rpc, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { AllowlistOperator, initSync } from "spp-sdk/wasm";

import { accountExists, registeredKeysHash } from "../../../packages/sdk/src/network/reads.ts";
import type { Deployment } from "./config.ts";

export interface Chain {
  accountExists(account: string): Promise<boolean>;
  /** What the key registry keeps for the account, sha256(note key || encryption key) in hex, or null. */
  registeredKeysHash(account: string): Promise<string | null>;
  /** The allowlist leaf of a note key and membership blinding, as the pool's circuits compute it. */
  leafOf(noteKey: string, blinding: string): string;
  /** Adds a leaf to the allowlist, signed by its admin. Returns the transaction hash. */
  admit(leaf: string): Promise<string>;
}

/** Signs a transaction envelope (base64 XDR) as the allowlist admin. */
export type AdminSigner = (envelope: string) => Promise<string>;

export const keypairAdmin =
  (keypair: Keypair, networkPassphrase: string): AdminSigner =>
  async (envelope) => {
    const transaction = TransactionBuilder.fromXDR(envelope, networkPassphrase);
    transaction.sign(keypair);
    return transaction.toXDR();
  };

/** Signs with a named identity of the Stellar CLI, for runs on a developer's machine. The key stays in the CLI. */
export const cliAdmin =
  (identity: string): AdminSigner =>
  async (envelope) => {
    const result = spawnSync("stellar", ["tx", "sign", "--sign-with-key", identity, "--network", "testnet"], { encoding: "utf8", input: envelope });
    if (result.status !== 0) throw new Error(`stellar tx sign as ${identity} failed`);
    return result.stdout.trim();
  };

let wasmReady = false;
function loadWasm() {
  if (wasmReady) return;
  const module = new URL(import.meta.resolve("spp-sdk/wasm").replace(/\.js$/, "_bg.wasm"));
  initSync({ module: readFileSync(module) });
  wasmReady = true;
}

export function stellarChain(deployment: Deployment, signAsAdmin: AdminSigner): Chain {
  loadWasm();
  const server = new rpc.Server(deployment.rpcUrl);
  const registry = deployment.contracts.public_key_registry;

  async function waitFor(hash: string) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await server.getTransaction(hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return;
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`transaction ${hash} failed`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`transaction ${hash} not confirmed in 30 s`);
  }

  async function insert(leaf: string): Promise<string> {
    const operator = AllowlistOperator.open(deployment.rpcUrl, deployment.contracts, deployment.contracts.asp_membership);
    const call = await operator.insertLeaf(leaf);
    let transaction = TransactionBuilder.fromXDR(call.envelopeXdr, deployment.networkPassphrase) as Transaction;
    // Without Soroban resources the envelope still needs a simulation.
    if (transaction.toEnvelope().v1().tx().ext().switch() === 0) transaction = await server.prepareTransaction(transaction);
    const signed = TransactionBuilder.fromXDR(await signAsAdmin(transaction.toXDR()), deployment.networkPassphrase);
    const sent = await server.sendTransaction(signed);
    if (sent.status === "ERROR") throw new Error(`allowlist insert refused: ${sent.errorResult?.result().switch().name ?? "unknown"}`);
    await waitFor(sent.hash);
    return sent.hash;
  }
  // One admission at a time: they share the admin's sequence number.
  let last: Promise<unknown> = Promise.resolve();

  return {
    accountExists: (account) => accountExists(server, account),
    registeredKeysHash: (account) => registeredKeysHash(server, registry, account),
    leafOf: (noteKey, blinding) => AllowlistOperator.deriveUserLeaf(noteKey, blinding),
    admit(leaf) {
      const admission = last.then(() => insert(leaf));
      last = admission.catch(() => {});
      return admission;
    },
  };
}
