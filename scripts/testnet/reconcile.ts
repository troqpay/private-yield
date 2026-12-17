// Reconciliation of the v2 deployment (task D1-7). Reads the vault, its Blend
// strategy, the SPP pool and the known wallets at one ledger, checks INV-1 to
// INV-6 (reconcile/checks.ts) and writes evidence/reconciliation-<ledger>.json
// with a Markdown summary next to it. Exits 1 when an invariant fails. Needs no
// key: every read is a simulation or a ledger entry.
//
//   npm run reconcile                     read the network now
//   npm run reconcile -- --from <file>    check a recorded reading again
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  ROOT,
  simulateAt,
  storageKey,
} from "./lib.ts";
import { checkReadings, type Previous, type Readings, summary, warningsFor } from "./reconcile/checks.ts";

const EVIDENCE_DIR = join(ROOT, "evidence");
const ATTEMPTS = 6;

interface Network {
  usdc: { contractId: string; code: string };
  accounts: Record<string, { address: string }>;
  defindex: { factory: string; blendPool: string };
  vault: { address: string; strategy: string };
}
interface Deployments {
  asp_membership: string;
  asp_non_membership: string;
  public_key_registry: string;
  public_key_registry_verifier: string;
  verifiers: Record<string, string>;
  pools: { poolContractId: string }[];
}

const network = readJson<Network | null>("network.json", null) ?? fail("run scripts/testnet/accounts.ts and vault.ts first");
const deployments = readJson<Deployments | null>("deployments.json", null) ?? fail("run scripts/testnet/spp.ts first");
const vaultId = network.vault.address;
const strategyId = network.vault.strategy;
const assetId = network.usdc.contractId;
const poolId = deployments.pools[0].poolContractId;
const allowlistId = deployments.asp_membership;

type Raw = Record<string, unknown>;
const big = (value: unknown) => BigInt(value as bigint | number | string);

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
  const accounts = Object.entries(network.accounts);
  const [strategyInstance, poolInstance, allowlistInstance, stored, totalSupply, managed, reports, assetBalance, lockedShares, poolShares, vaultBalance, positions, reserve, walletShares] =
    await Promise.all([
      instanceAt(strategyId),
      instanceAt(poolId),
      instanceAt(allowlistId),
      at(
        persistentEntries([
          { contractId: strategyId, key: storageKey("VaultPos", address(vaultId)) },
          { contractId: poolId, key: storageKey("State") },
          { contractId: allowlistId, key: storageKey("NextIndex") },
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
    ]);
  // Depends on the total supply, so it comes second; the supply is read again beside it.
  const [netFunds, supplyAgain] = await Promise.all([
    at(simulateAt<bigint[]>(vaultId, "get_asset_amounts_per_shares", [i128(totalSupply)])),
    at(simulateAt<bigint>(vaultId, "total_supply")),
  ]);

  const config = strategyInstance.storage.get("Config") as { asset: string; pool: string; reserve_id: number };
  const reserves = strategyInstance.storage.get("Reserves") as { b_rate: bigint; total_b_tokens: bigint; total_shares: bigint };
  const [vaultPosition, poolTree, allowlistNext] = stored;
  if (config.pool !== network.defindex.blendPool || config.asset !== assetId)
    fail(`the strategy invests ${config.asset} in ${config.pool}, not what network.json says`);
  const reserveKey = String(config.reserve_id);
  const consistent = ledgers.every((ledger) => ledger === ledgers[0]) && big(supplyAgain) === big(totalSupply);

  const readings: Omit<Readings, "lifetimes" | "entries"> = {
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
      reports: reports.map((report) => ({
        gainsOrLosses: big(report.gains_or_losses),
        lockedFee: big(report.locked_fee),
        prevBalance: big(report.prev_balance),
      })),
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
  };
  return { readings, consistent, ledgers };
}

/** Reads until every value comes from the same ledger, so the checks compare like with like. */
async function readSnapshot() {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const { readings, consistent, ledgers } = await readOnce();
    if (consistent) return readings;
    console.error(`reads spanned ledgers ${Math.min(...ledgers)} to ${Math.max(...ledgers)}; reading again`);
    await new Promise((done) => setTimeout(done, 1_500));
  }
  return fail(`no consistent reading in ${ATTEMPTS} attempts`);
}

/** Lifetimes of every contract the deployment depends on, ours and third parties', and of the entries that matter. */
async function readLifetimes(ledger: number): Promise<Pick<Readings, "lifetimes" | "entries">> {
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

// JSON keeps every amount as a string of digits; reading it back turns them into bigints.
const toJson = (value: unknown) => `${JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item), 2)}\n`;
const fromJson = (text: string) =>
  JSON.parse(text, (_key, item) => (typeof item === "string" && /^-?\d+$/.test(item) ? BigInt(item) : item)) as Record<string, unknown>;

/** The latest earlier reading of the same vault in evidence/, for INV-6. */
function previousReading(readings: Readings, skip?: string): Previous | undefined {
  if (!existsSync(EVIDENCE_DIR)) return undefined;
  const earlier = readdirSync(EVIDENCE_DIR)
    .filter((file) => /^reconciliation-\d+\.json$/.test(file))
    .map((file) => join(EVIDENCE_DIR, file))
    .filter((file) => file !== skip)
    .map((file) => fromJson(readFileSync(file, "utf8")).readings as Readings)
    .filter((item) => item.vault.address === readings.vault.address && item.ledger < readings.ledger)
    .sort((a, b) => b.ledger - a.ledger)[0];
  return earlier && { ledger: earlier.ledger, vault: earlier.vault.address, totalSupply: earlier.vault.totalSupply, netFunds: earlier.vault.netFunds };
}

const fromIndex = process.argv.indexOf("--from");
let readings: Readings;
let source: string | undefined;
if (fromIndex > 0) {
  source = resolve(process.argv[fromIndex + 1] ?? fail("--from takes a reconciliation file"));
  readings = fromJson(readFileSync(source, "utf8")).readings as Readings;
} else {
  const snapshot = await readSnapshot();
  readings = { ...snapshot, ...(await readLifetimes(snapshot.ledger)) };
}

const checks = checkReadings(readings, previousReading(readings, source));
const warnings = warningsFor(readings);
const ok = checks.every((item) => item.ok);
for (const item of checks) console.log(`${item.ok ? "ok    " : "FAILED"} ${item.id}  ${item.detail}`);
for (const warning of warnings) console.log(`warn   ${warning}`);

if (source) {
  console.log(`${ok ? "the recorded reading still checks" : "the recorded reading does not check"}: ${source}`);
} else {
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  const base = join(EVIDENCE_DIR, `reconciliation-${readings.ledger}`);
  writeFileSync(`${base}.json`, toJson({ readings, checks, warnings, ok }));
  writeFileSync(`${base}.md`, summary(readings, checks, warnings));
  console.log(`wrote ${base}.json and .md`);
}
if (!ok) process.exitCode = 1;
