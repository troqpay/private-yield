// Discovery: what an account can do on the network. The service answers, and
// the SDK checks the parts the network can show (the account and its keys)
// instead of trusting the answer.
import { type rpc, StrKey } from "@stellar/stellar-sdk";

import type { Settlement } from "../requests/index.ts";
import { accountExists, registeredKeysHash } from "./reads.ts";

/** missing: no Stellar account. unregistered: no privacy keys. registered: keys, not admitted. */
export type AccountState = "missing" | "unregistered" | "registered" | "admitted" | "blocked";

export interface Capabilities {
  account: string;
  state: AccountState;
  /** What the account can be paid in. Empty unless admitted. */
  accepts: Settlement[];
}

export interface WellKnown {
  profiles: string[];
  networks: string[];
  service: string;
  settlements: Settlement[];
  limits: { maxValiditySeconds: number };
  /** The pool's event archive, or null when the service names none. */
  bootnode?: string | null;
  contracts: { publicKeyRegistry: string; allowlist: string; blocklist: string };
}

export class DiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscoveryError";
  }
}

async function getJson<T>(url: string, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new DiscoveryError(`${url} answered ${response.status}`);
  return (await response.json()) as T;
}

export const wellKnown = (service: string, fetcher: typeof fetch = fetch) =>
  getJson<WellKnown>(new URL("/.well-known/privatepay.json", service).toString(), fetcher);

/**
 * Asks `service` about `account`, then checks on the network that the account
 * exists and has registered keys whenever the service says so.
 */
export async function capabilities(
  service: string,
  account: string,
  network: { rpc: Pick<rpc.Server, "getLedgerEntries">; registry: string },
  fetcher: typeof fetch = fetch,
): Promise<Capabilities> {
  if (!StrKey.isValidEd25519PublicKey(account)) throw new DiscoveryError("not a Stellar account");
  const answer = await getJson<Capabilities>(new URL(`/v1/accounts/${account}/capabilities`, service).toString(), fetcher);
  if (answer.account !== account) throw new DiscoveryError("the service answered for another account");
  const claimsAccount = answer.state !== "missing";
  const claimsKeys = answer.state === "registered" || answer.state === "admitted" || answer.state === "blocked";
  if (claimsAccount && !(await accountExists(network.rpc, account))) throw new DiscoveryError("the account does not exist on the network");
  if (claimsKeys && (await registeredKeysHash(network.rpc, network.registry, account)) === null)
    throw new DiscoveryError("the account has no keys registered on the network");
  return answer;
}
