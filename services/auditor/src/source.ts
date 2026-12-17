// Where the auditor reads from: Stellar RPC for the transaction, and the SPP
// CLI 0.5.0 (`spp gvk audit --json`) to decrypt the pool's transacts with the
// view key. The key stays in its file; the CLI reads it.
import { spawn } from "node:child_process";
import { Address, rpc, scValToBigInt, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";

import type { Deployment } from "../../network/src/config.ts";
import type { AuditedTransact, AuditSource, Landed } from "./audit.ts";

export interface CliOptions {
  bin: string;
  dataDir: string;
  keyFile: string;
  /** A `stellar keys` identity that unlocks the CLI's local storage. */
  storageAccount: string;
  circuitsDir?: string;
}

const toHex = (value: bigint) => `0x${value.toString(16).padStart(64, "0")}`;

export function chainSource(deployment: Deployment, cli: CliOptions): AuditSource {
  const server = new rpc.Server(deployment.rpcUrl);
  return {
    async transaction(hash) {
      const result = await server.getTransaction(hash);
      if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return { status: "missing" };
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) return { status: "failed" };
      const transaction = TransactionBuilder.fromXDR(result.envelopeXdr.toXDR("base64"), deployment.networkPassphrase) as Transaction;
      const landed: Landed = { status: "success", ledger: result.ledger, closedAt: new Date(result.createdAt * 1000) };
      const [operation] = transaction.operations;
      if (transaction.operations.length !== 1 || operation.type !== "invokeHostFunction") return landed;
      if (operation.func.switch() !== xdr.HostFunctionType.hostFunctionTypeInvokeContract()) return landed;
      const call = operation.func.invokeContract();
      const called = { contract: Address.fromScAddress(call.contractAddress()).toString(), fn: call.functionName().toString() };
      // Only the pool's transact has a proof to read; any other call is refused by its name.
      if (called.contract !== deployment.settlement.pool || called.fn !== "transact") return { ...landed, ...called };
      const proof = call.args()[0];
      const field = (name: string) => proof?.map()?.find((entry) => entry.key().sym().toString() === name)?.val();
      return {
        ...landed,
        ...called,
        commitments: ["output_commitment0", "output_commitment1"].map(field).filter((value): value is xdr.ScVal => !!value).map((value) => toHex(scValToBigInt(value))),
      };
    },

    async closedAt(ledger) {
      // The raw call: the SDK's parsed one fails on newer ledger headers, and
      // only the close time is needed.
      const { ledgers } = await server._getLedgers({ startLedger: ledger, pagination: { limit: 1 } });
      const found = ledgers.find((item) => item.sequence === ledger);
      if (!found) throw new Error(`ledger ${ledger} is not on the RPC`);
      return new Date(Number(found.ledgerCloseTime) * 1000);
    },

    transacts: () =>
      new Promise<AuditedTransact[]>((resolve, reject) => {
        const args = ["--deployment", deployment.dir, "--data-dir", cli.dataDir, ...(cli.circuitsDir ? ["--circuits-dir", cli.circuitsDir] : [])];
        args.push("gvk", "audit", "--pool", deployment.settlement.pool, "--key-file", cli.keyFile, "--storage-account", cli.storageAccount, "--json");
        const child = spawn(cli.bin, args, { stdio: ["ignore", "pipe", "ignore"] });
        let out = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) return reject(new Error(`spp gvk audit ended with ${code}`));
          try {
            type Note = { note: { pk: string; amount: string }; commitment?: string } | null;
            type Line = { ledger: number; outputs: { commitment: string; note: Note }[]; inputs?: { note: Note }[] };
            const transacts = out
              .split("\n")
              .filter((line) => line.startsWith("{"))
              .map((line) => JSON.parse(line) as Line)
              .map((item) => ({
                ledger: item.ledger,
                // An output the key cannot open comes as null.
                outputs: item.outputs.flatMap((output) => (output.note ? [{ pk: output.note.note.pk, amount: BigInt(output.note.note.amount), commitment: output.commitment }] : [])),
                inputs: (item.inputs ?? []).flatMap((input) =>
                  input.note ? [{ pk: input.note.note.pk, amount: BigInt(input.note.note.amount), commitment: input.note.commitment ?? "" }] : [],
                ),
              }));
            resolve(transacts);
          } catch (error) {
            reject(error);
          }
        });
      }),
  };
}
