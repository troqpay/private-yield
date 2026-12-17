// What the service settles in, read from the versioned deployment folder.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Settlement } from "../../../packages/sdk/src/requests/index.ts";
import { checkMembers, type MembersFile } from "../../../packages/sdk/src/revenue/index.ts";

export const ROOT = resolve(import.meta.dirname, "..", "..", "..");

export interface Deployment {
  /** The folder it was read from. */
  dir: string;
  settlement: Settlement;
  rpcUrl: string;
  networkPassphrase: string;
  /** deployments.json as the SPP SDK reads it. */
  contracts: Record<string, unknown> & { asp_membership: string; asp_non_membership: string; public_key_registry: string };
  /** The network's members and the revenue split rules (members.json). */
  members: MembersFile;
}

export function readDeployment(dir = process.env.PP_DEPLOYMENT_DIR ? resolve(process.env.PP_DEPLOYMENT_DIR) : join(ROOT, "deployments", "testnet", "v2")): Deployment {
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const contracts = read("deployments.json");
  const network = read("network.json");
  if (contracts.network !== "testnet") throw new Error("this service runs on testnet only");
  const pool = contracts.pools[0];
  return {
    dir,
    settlement: {
      network: "stellar:testnet",
      currency: `${network.usdc.code}:${network.usdc.issuer}`,
      pool: pool.poolContractId,
      asset: pool.tokenContractId,
    },
    rpcUrl: contracts.rpcUrl,
    networkPassphrase: contracts.networkPassphrase,
    contracts,
    members: checkMembers(read("members.json")),
  };
}
