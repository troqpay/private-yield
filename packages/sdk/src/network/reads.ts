// Reads from Stellar RPC that the SDK and the service share.
import { Address, Keypair, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";

type Rpc = Pick<rpc.Server, "getLedgerEntries">;

export async function accountExists(server: Rpc, account: string): Promise<boolean> {
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(account).xdrAccountId() }));
  return (await server.getLedgerEntries(key)).entries.length === 1;
}

/**
 * What the SPP key registry keeps for an account: sha256(note key || encryption key), in hex.
 * Null when the account never registered, or its entry expired.
 */
export async function registeredKeysHash(server: Rpc, registry: string, account: string): Promise<string | null> {
  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(registry).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Registration"), Address.fromString(account).toScVal()]),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
  const [entry] = (await server.getLedgerEntries(key)).entries;
  if (!entry) return null;
  return Buffer.from((scValToNative(entry.val.contractData().val()) as { keys_hash: Uint8Array }).keys_hash).toString("hex");
}
