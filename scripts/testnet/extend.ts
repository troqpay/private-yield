// Keeps the v2 deployment alive: extends every contract it depends on to the
// longest lifetime the network accepts, about 180 days, then checks it.
//
//   node scripts/testnet/extend.ts                       extend and check
//   node scripts/testnet/extend.ts --check               only check; exits 1 below 170 days
//   node scripts/testnet/extend.ts --check --min-days 30 the read-only check CI runs
//
// A new testnet contract lives 7 days and each call extends it by at most a
// day, so without this a quiet pool archives within a week. Follows "Keep a
// deployment alive" in the SPP deploy guide: each SPP contract's instance, its
// State, Admin and NextIndex entries, and its code. Also the vault and the Blend
// strategy behind it, which nobody else is bound to keep alive. Anyone may pay
// for an extension; pp-admin does.
import { Address, xdr } from "@stellar/stellar-sdk";
import {
  codeLiveUntil,
  daysLeft,
  fail,
  instance,
  MAX_EXTENSION_LEDGERS,
  NETWORK,
  readJson,
  recordTransactions,
  server,
  stellar,
} from "./lib.ts";

const minDaysFlag = process.argv.indexOf("--min-days");
const MIN_DAYS = minDaysFlag > 0 ? Number(process.argv[minDaysFlag + 1]) : 170;
if (!(MIN_DAYS > 0)) fail("--min-days takes a positive number of days");
// ScVal keys of the persistent entries the SPP guide extends.
const KEYS = {
  State: "AAAAEAAAAAEAAAABAAAADwAAAAVTdGF0ZQAAAA==",
  Admin: "AAAAEAAAAAEAAAABAAAADwAAAAVBZG1pbgAAAA==",
  NextIndex: "AAAAEAAAAAEAAAABAAAADwAAAAlOZXh0SW5kZXgAAAA=",
};

interface Manifest {
  asp_membership: string;
  asp_non_membership: string;
  verifiers: Record<string, string>;
  public_key_registry: string;
  public_key_registry_verifier: string;
  pools: { poolContractId: string }[];
}
const manifest = readJson<Manifest | null>("deployments.json", null) ?? fail("run scripts/testnet/spp.ts first");
const network = readJson<{ vault: { address: string; strategy: string } }>("network.json", {} as never);

const spp = [
  manifest.asp_membership,
  manifest.asp_non_membership,
  manifest.public_key_registry,
  manifest.public_key_registry_verifier,
  ...Object.values(manifest.verifiers),
  ...manifest.pools.map((pool) => pool.poolContractId),
];
const others = [network.vault.address, network.vault.strategy];
const checkOnly = process.argv.includes("--check");

/** The keys this contract has, with their expiry. The CLI fails on a key the contract does not have. */
async function presentKeys(id: string): Promise<{ key: string; liveUntil: number | null }[]> {
  const ledgerKey = (key: string) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(id).toScAddress(),
        key: xdr.ScVal.fromXDR(key, "base64"),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
  const keys = Object.values(KEYS);
  const { entries } = await server.getLedgerEntries(...keys.map(ledgerKey));
  const found = new Map(entries.map((entry) => [entry.key.toXDR("base64"), entry.liveUntilLedgerSeq ?? null]));
  return keys.flatMap((key) => {
    const liveUntil = found.get(ledgerKey(key).toXDR("base64"));
    return liveUntil === undefined ? [] : [{ key, liveUntil }];
  });
}
const common = ["--ledgers-to-extend", String(MAX_EXTENSION_LEDGERS), "--source-account", "pp-admin", "--network", NETWORK];

if (!checkOnly) {
  for (const id of [...spp, ...others]) {
    const { wasmHash } = await instance(id);
    recordTransactions(`extend ${id}`, stellar(["contract", "extend", "--id", id, ...common]).hashes);
    const keys = spp.includes(id) ? (await presentKeys(id)).map((entry) => entry.key) : [];
    if (keys.length > 0) {
      const args = keys.flatMap((key) => ["--key-xdr", key]);
      recordTransactions(`extend ${id} entries`, stellar(["contract", "extend", "--id", id, ...args, ...common]).hashes);
    }
    recordTransactions(`extend code ${wasmHash}`, stellar(["contract", "extend", "--wasm-hash", wasmHash, ...common]).hashes);
    console.log(`extended ${id}`);
  }
}

let short = false;
for (const id of [...spp, ...others]) {
  const info = await instance(id);
  const instanceDays = daysLeft(info.liveUntilLedger, info.latestLedger);
  const codeDays = daysLeft(await codeLiveUntil(info.wasmHash), info.latestLedger);
  const entries = spp.includes(id) ? await presentKeys(id) : [];
  const entryDays = Math.min(...entries.map((entry) => daysLeft(entry.liveUntil, info.latestLedger)));
  const ok = Math.min(instanceDays, codeDays, entryDays) >= MIN_DAYS;
  short ||= !ok;
  const entryText = entries.length > 0 ? `, entries ${entryDays.toFixed(1)} days` : "";
  console.log(`${ok ? "ok  " : "LOW "} ${id} instance ${instanceDays.toFixed(1)} days, code ${codeDays.toFixed(1)} days${entryText}`);
}
if (short) fail(`a contract expires in less than ${MIN_DAYS} days`);
