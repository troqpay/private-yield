// The deployment this SDK settles in. It ships with the SDK instead of coming
// from the network service: the wallet signs calls to these contracts, so a
// service that answered with others could take the account's money.
import circuits from "../../../../deployments/testnet/v2/circuits.json" with { type: "json" };
import contracts from "../../../../deployments/testnet/v2/deployments.json" with { type: "json" };
import network from "../../../../deployments/testnet/v2/network.json" with { type: "json" };
import type { Settlement } from "../requests/index.ts";
import { PrivatePayError } from "./errors.ts";

export interface NetworkDeployment {
  settlement: Settlement;
  /** deployments.json, as the SPP SDK reads it. */
  contracts: Record<string, unknown> & { rpcUrl: string; networkPassphrase: string; public_key_registry: string };
  /** circuits.json: the hash of every circuit file the prover loads. */
  circuits: unknown;
}

/** The PrivatePay Network on Stellar Testnet, v2 (deployments/testnet/v2). */
export const TESTNET: NetworkDeployment = {
  settlement: {
    network: "stellar:testnet",
    currency: `${network.usdc.code}:${network.usdc.issuer}`,
    pool: contracts.pools[0].poolContractId,
    asset: contracts.pools[0].tokenContractId,
  },
  contracts,
  circuits,
};

/** The part of /.well-known/privatepay.json a client checks before it trusts the service with anything. */
export interface Announced {
  profiles: string[];
  service: string;
  settlements: Settlement[];
}

/**
 * Refuses a service that speaks another profile, answers for another address
 * (a session proof made for it would open a session somewhere else) or does
 * not settle in this deployment.
 */
export function checkService(service: string, known: Announced, deployment: NetworkDeployment): void {
  if (!known.profiles?.includes("privatepay/1")) throw new PrivatePayError("UnknownProfile", "the service does not speak privatepay/1");
  if (!URL.canParse(known.service) || new URL(known.service).origin !== new URL(service).origin)
    throw new PrivatePayError("WrongService", `the service at ${new URL(service).origin} says it is ${known.service}`);
  const { network, currency, pool, asset } = deployment.settlement;
  const settles = known.settlements?.some((found) => found.network === network && found.currency === currency && found.pool === pool && found.asset === asset);
  if (!settles) throw new PrivatePayError("WrongNetwork", "the service does not settle in the pool this SDK knows");
}
