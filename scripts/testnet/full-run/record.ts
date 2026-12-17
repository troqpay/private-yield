// Reads what a transaction did from its own record on Stellar RPC: every
// ledger entry it changed, right before and right after it, at its ledger.
import { Address, rpc, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { server } from "../lib.ts";
import { assetId, network, poolId, protocolFeeReceiver, strategyId, vaultId } from "../reconcile/read.ts";
import type { TxRecord, Written } from "./replay.ts";

const blendPool = network.defindex.blendPool;

/** Names used in the record, by address. */
const NAMES = new Map<string, string>([
  ...Object.entries(network.accounts).map(([name, account]): [string, string] => [account.address, name]),
  [vaultId, "vault"],
  [poolId, "pool"],
  [strategyId, "strategy"],
  [blendPool, "blend"],
  [protocolFeeReceiver, "defindex"],
]);
const nameOf = (address: string) => NAMES.get(address) ?? address;

type Raw = Record<string, unknown>;
const big = (value: unknown) => BigInt(value as bigint | number | string);

/** The values one ledger entry holds, by the names of `valuesOf` in replay.ts. Empty for entries the model does not follow. */
function valuesIn(entry: xdr.LedgerEntry): Record<string, bigint> {
  const data = entry.data();
  if (data.switch().name === "trustline") {
    const line = data.trustLine();
    const asset = line.asset();
    if (asset.switch().name !== "assetTypeCreditAlphanum4") return {};
    const { code, issuer } = { code: asset.alphaNum4().assetCode().toString().replace(/\0+$/, ""), issuer: StrKey.encodeEd25519PublicKey(asset.alphaNum4().issuer().ed25519()) };
    if (code !== network.usdc.code || issuer !== network.usdc.issuer) return {};
    return { [`usdc of ${nameOf(StrKey.encodeEd25519PublicKey(line.accountId().ed25519()))}`]: line.balance().toBigInt() };
  }
  if (data.switch().name !== "contractData") return {};
  const item = data.contractData();
  const contract = Address.fromScAddress(item.contract()).toString();

  if (item.key().switch().name === "scvLedgerKeyContractInstance") {
    const storage = new Map(
      (item.val().instance().storage() ?? []).map((pair) => {
        const key = scValToNative(pair.key());
        return [Array.isArray(key) ? key.map(String).join(":") : String(key), scValToNative(pair.val())] as const;
      }),
    );
    if (contract === vaultId) return { "vault supply": big(storage.get("TotalSupply")) };
    if (contract === poolId) return { "pool notes": big(storage.get("NotesTotal")), "pool fees": big(storage.get("FeesTotal")) };
    if (contract === strategyId) {
      const reserves = storage.get("Reserves") as Raw;
      return { "strategy shares": big(reserves.total_shares), "strategy bTokens": big(reserves.total_b_tokens) };
    }
    return {};
  }

  const key = scValToNative(item.key()) as unknown;
  if (!Array.isArray(key)) return {};
  const [kind, who] = key.map(String);
  const value = scValToNative(item.val()) as unknown;
  if (contract === vaultId && kind === "Balance") return { [`shares of ${nameOf(who)}`]: big(value) };
  if (contract === vaultId && kind === "Report") {
    const report = value as Raw;
    return {
      "vault booked balance": big(report.prev_balance),
      "vault booked gains": big(report.gains_or_losses),
      "vault locked fee": big(report.locked_fee),
    };
  }
  if (contract === strategyId && kind === "VaultPos" && who === vaultId) return { "vault strategy shares": big(value) };
  if (contract === blendPool && kind === "ResData" && who === assetId) return { "blend rate": big((value as Raw).b_rate) };
  if (contract === blendPool && kind === "Positions" && who === strategyId) {
    const { supply, collateral } = value as { supply: Record<string, bigint>; collateral: Record<string, bigint> };
    const total = [...Object.values(supply), ...Object.values(collateral)].reduce((sum, amount) => sum + big(amount), 0n);
    return { "blend bTokens": total };
  }
  if (contract === assetId && kind === "Balance" && who === vaultId) return { "vault idle": big((value as Raw).amount) };
  return {};
}

/** Before and after of every value the transaction's operations wrote. */
function written(meta: xdr.TransactionMeta): Record<string, Written> {
  const wrote: Record<string, Written> = {};
  const value = meta.value() as xdr.TransactionMetaV3 | xdr.TransactionMetaV4;
  for (const operation of value.operations()) {
    let before: Record<string, bigint> = {};
    for (const change of operation.changes()) {
      const kind = change.switch().name;
      if (kind === "ledgerEntryState") {
        before = valuesIn(change.state());
        continue;
      }
      // An update follows the entry's earlier state; a new entry has none.
      if (kind === "ledgerEntryUpdated" || kind === "ledgerEntryCreated" || kind === "ledgerEntryRestored") {
        const entry = change.value() as xdr.LedgerEntry;
        for (const [name, after] of Object.entries(valuesIn(entry))) {
          const first = wrote[name]?.before ?? (kind === "ledgerEntryUpdated" ? before[name] : 0n) ?? 0n;
          wrote[name] = { before: first, after };
        }
      }
      if (kind === "ledgerEntryRemoved")
        for (const [name, held] of Object.entries(before)) wrote[name] = { before: wrote[name]?.before ?? held, after: 0n };
      before = {};
    }
  }
  return wrote;
}

/** The amount a vault call returned: shares minted by `deposit`, USDC by `withdraw`. */
function returnedAmount(fn: "deposit" | "withdraw" | undefined, value: xdr.ScVal | undefined): bigint | undefined {
  if (!fn || !value) return undefined;
  const native = scValToNative(value) as unknown[];
  return big(fn === "deposit" ? native[1] : native[0]);
}

/** Reads a confirmed transaction. `fn` is the vault function it called, when its return value matters. */
export async function recordTransaction(hash: string, fn?: "deposit" | "withdraw"): Promise<TxRecord> {
  let response = await server.getTransaction(hash);
  for (let tries = 0; response.status === rpc.Api.GetTransactionStatus.NOT_FOUND && tries < 15; tries++) {
    await new Promise((done) => setTimeout(done, 2_000));
    response = await server.getTransaction(hash);
  }
  if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`transaction ${hash} is ${response.status}`);
  const envelope = response.envelopeXdr;
  const transaction =
    envelope.switch().name === "envelopeTypeTxFeeBump" ? envelope.feeBump().tx().innerTx().v1().tx() : envelope.v1().tx();
  // Addresses are 32 raw bytes in the XDR, for accounts and contracts alike.
  const bytes = Buffer.concat([envelope.toXDR(), response.resultMetaXdr.toXDR()]);
  const mentions = Object.entries(network.accounts)
    .filter(([, account]) => bytes.includes(StrKey.decodeEd25519PublicKey(account.address)))
    .map(([name]) => name);
  return {
    hash,
    ledger: response.ledger,
    at: new Date(Number(response.createdAt) * 1_000).toISOString().replace(/\.\d+Z$/, "Z"),
    source: nameOf(StrKey.encodeEd25519PublicKey(transaction.sourceAccount().ed25519())),
    feeCharged: response.resultXdr.feeCharged().toBigInt(),
    wrote: written(response.resultMetaXdr),
    returned: returnedAmount(fn, response.returnValue),
    mentions,
  };
}

