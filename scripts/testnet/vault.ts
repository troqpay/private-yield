// Creates the network's DeFindex vault, reads it back, makes the first deposit
// and invests it in the Blend strategy.
//
//   node scripts/testnet/vault.ts
//
// Safe to run again: a vault already in network.json is read back instead of
// created, the first deposit happens only while the vault has no shares, and
// only idle USDC is invested. Needs the accounts from accounts.ts.
import { address, fail, i128, instance, readJson, recordTransactions, simulate, stellar, writeJson } from "./lib.ts";

export const DEFINDEX = {
  factory: "CDSCWE4GLNBYYTES2OCYDFQA2LLY4RBIAX6ZI32VSUXD7GO6HRPO4A32",
  strategy: "CALLOM5I7XLQPPOPQMYAHUWW4N7O3JKT42KQ4ASEEVBXDJQNJOALFSUY",
  strategyName: "USDC Blend Strategy",
  soroswapRouter: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD",
  blendPool: "CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF",
};
// Short on purpose: the vault prefixes the name with "DeFindex-Vault-", and a long
// name traps the constructor.
const NAME = "Private Yield";
const SYMBOL = "pyUSDC";
/** 20% of the yield, as in October. */
const VAULT_FEE_BPS = 2000;
/** The first deposit: 100 USDC. 1,000 units of its shares stay locked in the vault for good. */
const FIRST_DEPOSIT = 1_000_000_000n;

interface Accounts {
  [name: string]: { address: string };
}
interface Network {
  usdc: { contractId: string };
  accounts: Accounts;
  defindex?: typeof DEFINDEX;
  vault?: Record<string, unknown> & { address: string };
}
interface Allocation {
  asset: string;
  idle_amount: bigint;
  invested_amount: bigint;
  total_amount: bigint;
  strategy_allocations: { amount: bigint; paused: boolean; strategy_address: string }[];
}

const network = readJson<Network>("network.json", {} as Network);
if (!network.accounts) fail("run scripts/testnet/accounts.ts first");
const admin = network.accounts["pp-admin"].address;
const feeReceiver = network.accounts["pp-fees"].address;
const usdc = network.usdc.contractId;

async function exists(contractId: string): Promise<boolean> {
  try {
    await instance(contractId);
    return true;
  } catch {
    return false;
  }
}

let vault = network.vault?.address;
if (vault && (await exists(vault))) {
  console.log(`vault: exists ${vault}`);
} else {
  // Roles: 0 emergency manager, 1 fee receiver, 2 manager, 3 rebalance manager.
  const { stdout, hashes } = stellar([
    "contract", "invoke", "--id", DEFINDEX.factory, "--source-account", "pp-admin", "--network", "testnet", "--",
    "create_defindex_vault",
    "--roles", JSON.stringify({ 0: admin, 1: feeReceiver, 2: admin, 3: admin }),
    "--vault_fee", String(VAULT_FEE_BPS),
    "--assets", JSON.stringify([
      { address: usdc, strategies: [{ address: DEFINDEX.strategy, name: DEFINDEX.strategyName, paused: false }] },
    ]),
    "--soroswap_router", DEFINDEX.soroswapRouter,
    "--name_symbol", JSON.stringify({ name: NAME, symbol: SYMBOL }),
    "--upgradable", "false",
  ]);
  vault = JSON.parse(stdout) as string;
  recordTransactions("create vault", hashes);
  console.log(`vault: created ${vault} ${hashes.join(", ")}`);
}

// Read back everything the configuration promises.
const info = await instance(vault);
const assets = await simulate<{ address: string; strategies: { address: string; name: string; paused: boolean }[] }[]>(
  vault,
  "get_assets",
);
const [vaultFee, defindexFee] = await simulate<[number, number]>(vault, "get_fees");
const roles = {
  emergencyManager: await simulate<string>(vault, "get_emergency_manager"),
  feeReceiver: await simulate<string>(vault, "get_fee_receiver"),
  manager: await simulate<string>(vault, "get_manager"),
  rebalanceManager: await simulate<string>(vault, "get_rebalance_manager"),
};
const metadata = {
  name: await simulate<string>(vault, "name"),
  symbol: await simulate<string>(vault, "symbol"),
  decimals: await simulate<number>(vault, "decimals"),
};
const checks: [string, boolean][] = [
  ["one asset, Blend USDC", assets.length === 1 && assets[0].address === usdc],
  ["one strategy, the Blend strategy, not paused",
    assets[0].strategies.length === 1 && assets[0].strategies[0].address === DEFINDEX.strategy && !assets[0].strategies[0].paused],
  ["vault fee 20%", vaultFee === VAULT_FEE_BPS],
  ["managers are pp-admin", roles.emergencyManager === admin && roles.manager === admin && roles.rebalanceManager === admin],
  ["fee receiver is pp-fees", roles.feeReceiver === feeReceiver],
  ["not upgradable", info.storage.get("Upgradable") === false],
  ["symbol", metadata.symbol === SYMBOL],
  ["7 decimals", metadata.decimals === 7],
];
for (const [label, ok] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
if (checks.some(([, ok]) => !ok)) fail("the vault does not match its configuration");

// First deposit, only into an empty vault.
const supply = await simulate<bigint>(vault, "total_supply");
if (supply === 0n) {
  const { hashes } = stellar([
    "contract", "invoke", "--id", vault, "--source-account", "pp-admin", "--network", "testnet", "--",
    "deposit",
    "--amounts_desired", JSON.stringify([FIRST_DEPOSIT.toString()]),
    "--amounts_min", JSON.stringify([FIRST_DEPOSIT.toString()]),
    "--from", admin,
    "--invest", "true",
  ]);
  recordTransactions("first deposit", hashes);
  console.log(`deposit: ${Number(FIRST_DEPOSIT) / 1e7} USDC ${hashes.join(", ")}`);
}

// The first deposit stays idle even with invest on; invest whatever is idle.
const [before] = await simulate<Allocation[]>(vault, "fetch_total_managed_funds");
if (before.idle_amount > 0n) {
  const { hashes } = stellar([
    "contract", "invoke", "--id", vault, "--source-account", "pp-admin", "--network", "testnet", "--",
    "rebalance",
    "--caller", admin,
    "--instructions", JSON.stringify([{ Invest: [DEFINDEX.strategy, before.idle_amount.toString()] }]),
  ]);
  recordTransactions("invest idle", hashes);
  console.log(`invest: ${Number(before.idle_amount) / 1e7} USDC ${hashes.join(", ")}`);
}

const [funds] = await simulate<Allocation[]>(vault, "fetch_total_managed_funds");
const shares = await simulate<bigint>(vault, "total_supply");
const [net] = await simulate<bigint[]>(vault, "get_asset_amounts_per_shares", [i128(shares)]);
const adminShares = await simulate<bigint>(vault, "balance", [address(admin)]);
if (funds.invested_amount <= 0n) fail("nothing is invested in the strategy");
console.log(
  `funds: ${Number(funds.total_amount) / 1e7} USDC, ${Number(funds.invested_amount) / 1e7} invested, ` +
    `${Number(funds.idle_amount) / 1e7} idle; ${Number(shares) / 1e7} shares worth ${Number(net) / 1e7} USDC`,
);

writeJson("network.json", {
  ...network,
  defindex: DEFINDEX,
  vault: {
    address: vault,
    wasmHash: info.wasmHash,
    name: metadata.name,
    symbol: metadata.symbol,
    decimals: metadata.decimals,
    asset: usdc,
    strategy: DEFINDEX.strategy,
    vaultFeeBps: vaultFee,
    defindexFeeBps: defindexFee,
    upgradable: false,
    roles,
    firstDeposit: FIRST_DEPOSIT.toString(),
    lockedShares: "1000",
    adminShares: adminShares.toString(),
  },
});
console.log("network.json: vault written");
