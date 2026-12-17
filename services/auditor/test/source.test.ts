import { Account, Address, Contract, Keypair, nativeToScVal, Networks, rpc, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readDeployment } from "../../network/src/config.ts";
import { chainSource } from "../src/source.ts";

const deployment = readDeployment();
const cli = { bin: "spp", dataDir: "/nowhere", keyFile: "/nowhere", storageAccount: "none" };

/** What the RPC answers for a successful transaction with this one call. */
function landed(contract: string, fn: string, ...args: xdr.ScVal[]) {
  const transaction = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 7, createdAt: 1_797_000_000, envelopeXdr: transaction.toEnvelope() } as never;
}

afterEach(() => vi.restoreAllMocks());

describe("what the auditor reads of a reported transaction", () => {
  it("names any other call without reading it as a proof", async () => {
    // A vault deposit: its first argument is a list, not a proof.
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
      landed(deployment.settlement.asset, "deposit", xdr.ScVal.scvVec([nativeToScVal(1n, { type: "i128" })]), xdr.ScVal.scvVec([]), new Address(Keypair.random().publicKey()).toScVal(), xdr.ScVal.scvBool(true)),
    );
    const read = await chainSource(deployment, cli).transaction("a".repeat(64));
    expect(read).toMatchObject({ status: "success", contract: deployment.settlement.asset, fn: "deposit" });
    expect(read.commitments).toBeUndefined();
  });

  it("reads the output commitments of a transact on the pool", async () => {
    const proof = xdr.ScVal.scvMap(
      ["output_commitment0", "output_commitment1"].map((name, index) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val: nativeToScVal(BigInt(index + 1), { type: "u256" }) })),
    );
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(landed(deployment.settlement.pool, "transact", proof, xdr.ScVal.scvMap([]), new Address(Keypair.random().publicKey()).toScVal()));
    const read = await chainSource(deployment, cli).transaction("b".repeat(64));
    expect(read.commitments).toEqual([`0x${"0".repeat(63)}1`, `0x${"0".repeat(63)}2`]);
  });
});
