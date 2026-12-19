// Reads the v2 deployment from the network: the vault, its Blend strategy, the
// SPP pool and the known wallets, all at one ledger, for the reconciliation and
// the recorded run. Needs no key: every read is a simulation or a ledger entry.
import { Asset, Keypair, xdr } from "@stellar/stellar-sdk";
import {
  address,
  codeLiveUntil,
  daysLeft,
  fail,
  i128,
  instance,
  NETWORK,
  persistentEntries,
  readJson,
  server,
  simulateAt,
  storageKey,
} from "../lib.ts";
import type { Readings } from "./checks.ts";

const ATTEMPTS = 6;

export interface Network {
  usdc: { contractId: string; code: string; issuer: string };
  accounts: Record<string, { address: string }>;
  defindex: { factory: string; blendPool: string };
  vault: { address: string; strategy: string };
}
export interface Deployments {
  asp_membership: string;
  asp_non_membership: string;
  public_key_registry: string;
  public_key_registry_verifier: string;
  verifiers: Record<string, string>;
  pools: { poolContractId: string }[];
}

export const network = readJson<Network | null>("network.json", null) ?? fail("run scripts/testnet/accounts.ts and vault.ts first");
export const deployments = readJson<Deployments | null>("deployments.json", null) ?? fail("run scripts/testnet/spp.ts first");
/** Accounts the apps opened that hold vault shares outside the pool. */
const appHolders = readJson<{ accounts: Record<string, { address: string }> }>("holders.json", { accounts: {} });
export const vaultId = network.vault.address;
export const strategyId = network.vault.strategy;
export const assetId = network.usdc.contractId;
export const poolId = deployments.pools[0].poolContractId;
export const allowlistId = deployments.asp_membership;

type Raw = Record<string, unknown>;
const big = (value: unknown) => BigInt(value as bigint | number | string);

/** What `readSnapshot` gives: the readings without the lifetimes, and what only the recorded runs need. */
export type Snapshot = Omit<Readings, "lifetimes" | "entries"> & {
  /** USDC of each account that has a trustline to it. */
  usdc: Record<string, bigint>;
  /** The vault's report as stored at its last transaction. `report()` already adds the change since then. */
  booked: Readings["vault"]["reports"][number];
  /** Whether DeFindex's fee receiver has a trustline to the asset. Without one the vault cannot pay its fee. */
  protocolFeeReceiverCanHold: boolean;
  /** Whether the pool refuses deposits. Missing from the first recorded run, when it did not. */
  depositsPaused?: boolean;
};

/** Who receives DeFindex's part of the vault's fee, fixed when the vault was created. */
export const protocolFeeReceiver = String((await instance(vaultId)).storage.get("DeFindexProtocolFeeReceiver"));
const PROTOCOL = "defindex";

/** USDC of each known account that has a trustline to it, from the trustlines themselves. */
async function usdcBalances(): Promise<{ value: Record<string, bigint>; ledger: number }> {
  const asset = new Asset(network.usdc.code, network.usdc.issuer).toTrustLineXDRObject();
  const holders = [...Object.entries(network.accounts).map(([name, account]) => [name, account.address]), [PROTOCOL, protocolFeeReceiver]];
  const keys = holders.map(([name, holder]) => ({
    name,
    key: xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(holder).xdrAccountId(), asset })),
  }));
  const response = await server.getLedgerEntries(...keys.map(({ key }) => key));
  const found = new Map(response.entries.map((entry) => [entry.key.toXDR("base64"), entry.val.trustLine().balance().toBigInt()]));
  return {
    ledger: response.latestLedger,
    value: Object.fromEntries(
      keys.flatMap(({ name, key }) => {
        const balance = found.get(key.toXDR("base64"));
        return balance === undefined ? [] : [[name, balance]];
      }),
    ),
  };
}

/** One attempt at reading everything; `ledgers` holds the ledger each read came from. */
async function readOnce() {
  const ledgers: number[] = [];
  const at = async <T>(read: Promise<{ value: T; ledger: number }>) => {
    const { value, ledger } = await read;
    ledgers.push(ledger);
    return value;
  };
  const instanceAt = async (id: string) => {
    const info = await instance(id);
    ledgers.push(info.latestLedger);
    return info;
  };
  const accounts = [...Object.entries(network.accounts), ...Object.entries(appHolders.accounts)];
  const [strategyInstance, poolInstance, allowlistInstance, stored, totalSupply, managed, reports, assetBalance, lockedShares, poolShares, vaultBalance, positions, reserve, walletShares, usdc] =
    await Promise.all([
      instanceAt(strategyId),
      instanceAt(poolId),
      instanceAt(allowlistId),
      at(
        persistentEntries([
          { contractId: strategyId, key: storageKey("VaultPos", address(vaultId)) },
          { contractId: poolId, key: storageKey("State") },
          { contractId: allowlistId, key: storageKey("NextIndex") },
          { contractId: vaultId, key: storageKey("Report", address(strategyId)) },
        ]).then(({ entries, ledger }) => ({ value: entries, ledger })),
      ),
      at(simulateAt<bigint>(vaultId, "total_supply")),
      at(simulateAt<Raw[]>(vaultId, "fetch_total_managed_funds")),
      at(simulateAt<Raw[]>(vaultId, "report")),
      at(simulateAt<bigint>(assetId, "balance", [address(vaultId)])),
      at(simulateAt<bigint>(vaultId, "balance", [address(vaultId)])),
      at(simulateAt<bigint>(vaultId, "balance", [address(poolId)])),
      at(simulateAt<bigint>(strategyId, "balance", [address(vaultId)])),
      at(simulateAt<{ supply: Record<string, bigint>; collateral: Record<string, bigint> }>(network.defindex.blendPool, "get_positions", [address(strategyId)])),
      at(simulateAt<{ data: { b_rate: bigint } }>(network.defindex.blendPool, "get_reserve", [address(assetId)])),
      Promise.all(accounts.map(([, account]) => at(simulateAt<bigint>(vaultId, "balance", [address(account.address)])))),
      at(usdcBalances()),
    ]);
  // Depends on the total supply, so it comes second; the supply is read again beside it.
  const [netFunds, supplyAgain] = await Promise.all([
    at(simulateAt<bigint[]>(vaultId, "get_asset_amounts_per_shares", [i128(totalSupply)])),
    at(simulateAt<bigint>(vaultId, "total_supply")),
  ]);

  const config = strategyInstance.storage.get("Config") as { asset: string; pool: string; reserve_id: number };
  const reserves = strategyInstance.storage.get("Reserves") as { b_rate: bigint; total_b_tokens: bigint; total_shares: bigint };
  const [vaultPosition, poolTree, allowlistNext, booked] = stored;
  const asReport = (report: Raw) => ({
    gainsOrLosses: big(report.gains_or_losses),
    lockedFee: big(report.locked_fee),
    prevBalance: big(report.prev_balance),
  });
  if (config.pool !== network.defindex.blendPool || config.asset !== assetId)
    fail(`the strategy invests ${config.asset} in ${config.pool}, not what network.json says`);
  const reserveKey = String(config.reserve_id);
  const consistent = ledgers.every((ledger) => ledger === ledgers[0]) && big(supplyAgain) === big(totalSupply);

  // Every vault pays DeFindex's receiver, so its balance says nothing about this one.
  const { [PROTOCOL]: protocolBalance, ...accountsUsdc } = usdc;
  const readings: Snapshot = {
    network: NETWORK,
    ledger: ledgers[0],
    readAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    vault: {
      address: vaultId,
      asset: assetId,
      assetCode: network.usdc.code,
      totalSupply: big(totalSupply),
      netFunds: big(netFunds[0]),
      idle: big(managed[0].idle_amount),
      invested: big(managed[0].invested_amount),
      total: big(managed[0].total_amount),
      allocations: (managed[0].strategy_allocations as Raw[]).map((allocation) => ({
        strategy: String(allocation.strategy_address),
        amount: big(allocation.amount),
        paused: Boolean(allocation.paused),
      })),
      reports: reports.map(asReport),
      assetBalance: big(assetBalance),
      lockedShares: big(lockedShares),
    },
    strategy: {
      address: strategyId,
      blendPool: config.pool,
      reserveId: config.reserve_id,
      vaultBalance: big(vaultBalance),
      vaultShares: big(vaultPosition?.value ?? 0n),
      totalShares: big(reserves.total_shares),
      totalBTokens: big(reserves.total_b_tokens),
      blendBTokens: big(positions.supply[reserveKey] ?? 0n) + big(positions.collateral[reserveKey] ?? 0n),
      blendBRate: big(reserve.data.b_rate),
    },
    pool: {
      address: poolId,
      shareBalance: big(poolShares),
      notesTotal: big(poolInstance.storage.get("NotesTotal")),
      feesTotal: big(poolInstance.storage.get("FeesTotal")),
      nextIndex: big((poolTree?.value as { next_index?: bigint } | undefined)?.next_index ?? 0n),
      levels: Number(poolInstance.storage.get("Levels")),
    },
    allowlist: {
      address: allowlistId,
      nextIndex: big(allowlistNext?.value ?? 0n),
      levels: Number(allowlistInstance.storage.get("Levels")),
    },
    wallets: Object.fromEntries(accounts.map(([name], index) => [name, big(walletShares[index])])),
    usdc: accountsUsdc,
    booked: asReport(booked?.value as Raw),
    protocolFeeReceiverCanHold: protocolBalance !== undefined,
    depositsPaused: Boolean(poolInstance.storage.get("DepositsPaused")),
  };
  return { readings, consistent, ledgers };
}

/**
 * Reads until every value comes from the same ledger, so the checks compare
 * like with like, and from `minLedger` or later.
 */
export async function readSnapshot(minLedger = 0): Promise<Snapshot> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const { readings, consistent, ledgers } = await readOnce();
    if (consistent && readings.ledger >= minLedger) return readings;
    console.error(`reads spanned ledgers ${Math.min(...ledgers)} to ${Math.max(...ledgers)}; reading again`);
    await new Promise((done) => setTimeout(done, 1_500));
  }
  return fail(`no consistent reading in ${ATTEMPTS} attempts`);
}

/** Lifetimes of every contract the deployment depends on, ours and third parties', and of the entries that matter. */
export async function readLifetimes(ledger: number): Promise<Pick<Readings, "lifetimes" | "entries">> {
  const contracts: [string, string, "ours" | "third party"][] = [
    ["pool", poolId, "ours"],
    ["allowlist", allowlistId, "ours"],
    ["blocklist", deployments.asp_non_membership, "ours"],
    ["key registry", deployments.public_key_registry, "ours"],
    ["registry verifier", deployments.public_key_registry_verifier, "ours"],
    ...Object.entries(deployments.verifiers).map(([name, id]): [string, string, "ours"] => [`pool verifier ${name}`, id, "ours"]),
    ["vault", vaultId, "ours"],
    ["Blend strategy", strategyId, "third party"],
    ["DeFindex factory", network.defindex.factory, "third party"],
    ["Blend pool", network.defindex.blendPool, "third party"],
    ["USDC", assetId, "third party"],
  ];
  const lifetimes = await Promise.all(
    contracts.map(async ([label, id, whose]) => {
      const info = await instance(id);
      const code = info.wasmHash === "asset" ? null : await codeLiveUntil(info.wasmHash);
      return {
        label,
        id,
        whose,
        instanceDays: Number(daysLeft(info.liveUntilLedger, ledger).toFixed(1)),
        codeDays: info.wasmHash === "asset" ? null : Number(daysLeft(code, ledger).toFixed(1)),
      };
    }),
  );
  const registered = Object.entries(network.accounts);
  const wanted = [
    { label: "pool tree (State)", contractId: poolId, key: storageKey("State") },
    { label: "pool admin", contractId: poolId, key: storageKey("Admin") },
    { label: "allowlist tree (State)", contractId: allowlistId, key: storageKey("State") },
    { label: "allowlist next index", contractId: allowlistId, key: storageKey("NextIndex") },
    { label: "vault position in the strategy (VaultPos)", contractId: strategyId, key: storageKey("VaultPos", address(vaultId)) },
    ...registered.map(([name, account]) => ({
      label: `key registration of ${name}`,
      contractId: deployments.public_key_registry,
      key: storageKey("Registration", address(account.address)),
    })),
  ];
  const { entries } = await persistentEntries(wanted);
  return {
    lifetimes,
    entries: wanted.flatMap((item, index) => {
      const entry = entries[index];
      return entry ? [{ label: item.label, contract: item.contractId, days: Number(daysLeft(entry.liveUntilLedger, ledger).toFixed(1)) }] : [];
    }),
  };
}

