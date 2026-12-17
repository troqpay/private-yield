// Public balances of the v2 deployment: XLM, test USDC and vault shares of each
// account, the pool's share balance and the pool fees collected.
//
//   node scripts/testnet/balances.ts [--json]
//
// Read-only. Run it before and after a transaction to measure what it cost.
import { Asset } from "@stellar/stellar-sdk";
import { address, readJson, server, simulate } from "./lib.ts";

interface Network {
  usdc: { code: string; issuer: string };
  accounts: Record<string, { address: string }>;
  vault: { address: string };
}
const network = readJson<Network>("network.json", {} as Network);
const manifest = readJson<{ pools: { poolContractId: string }[] }>("deployments.json", { pools: [] });
const usdc = new Asset(network.usdc.code, network.usdc.issuer);
const vault = network.vault.address;
const units = (value: bigint) => Number(value) / 1e7;

async function xlm(account: string): Promise<number> {
  return units((await server.getAccountEntry(account)).balance().toBigInt());
}
async function usdcOf(account: string): Promise<number | null> {
  try {
    return units((await server.getTrustline(account, usdc)).balance().toBigInt());
  } catch {
    return null;
  }
}
const shares = async (holder: string) => units(await simulate<bigint>(vault, "balance", [address(holder)]));

const rows: Record<string, unknown>[] = [];
for (const [name, { address: account }] of Object.entries(network.accounts)) {
  rows.push({ name, xlm: await xlm(account), usdc: await usdcOf(account), shares: await shares(account) });
}
for (const { poolContractId } of manifest.pools) {
  rows.push({
    name: `pool ${poolContractId.slice(0, 6)}`,
    shares: await shares(poolContractId),
    feesCollected: units(await simulate<bigint>(poolContractId, "get_fees_total")),
  });
}
rows.push({ name: "vault", totalShares: units(await simulate<bigint>(vault, "total_supply")) });

if (process.argv.includes("--json")) console.log(JSON.stringify(rows, null, 2));
else console.table(rows);
