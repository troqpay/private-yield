// Reads from Stellar RPC that the SDK and the service share.
import { Account, Address, Contract, Keypair, nativeToScVal, type rpc, scValToNative, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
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

type Simulator = Pick<rpc.Server, "simulateTransaction">;

async function simulate<T>(server: Simulator, networkPassphrase: string, contract: string, fn: string, ...args: xdr.ScVal[]): Promise<{ value: T; ledger: number }> {
  const transaction = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), { fee: "100", networkPassphrase })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  const result = await server.simulateTransaction(transaction);
  if (!("result" in result) || !result.result) throw new Error(`${fn} could not be read: ${"error" in result ? result.error : "no result"}`);
  return { value: scValToNative(result.result.retval) as T, ledger: result.latestLedger };
}

/** The vault's shares and what all of them redeem for now, net of fees: the price a deposit gets. */
export async function vaultPrice(server: Simulator, networkPassphrase: string, vault: string): Promise<{ supply: bigint; funds: bigint; ledger: number }> {
  const { value: supply } = await simulate<bigint>(server, networkPassphrase, vault, "total_supply");
  const { value: amounts, ledger } = await simulate<bigint[]>(server, networkPassphrase, vault, "get_asset_amounts_per_shares", nativeToScVal(supply, { type: "i128" }));
  return { supply, funds: amounts[0], ledger };
}

/** What the pool charges on every transaction, in share units. */
export async function poolFee(server: Simulator, networkPassphrase: string, pool: string): Promise<bigint> {
  return BigInt((await simulate<bigint>(server, networkPassphrase, pool, "get_fee")).value);
}

/** A SEP-41 token balance, e.g. the vault shares an account holds outside the pool. */
export async function tokenBalance(server: Simulator, networkPassphrase: string, token: string, account: string): Promise<bigint> {
  const { value } = await simulate<bigint>(server, networkPassphrase, token, "balance", new Address(account).toScVal());
  return BigInt(value);
}
