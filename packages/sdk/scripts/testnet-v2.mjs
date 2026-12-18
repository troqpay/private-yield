// Writes src/client/testnet-v2.ts from deployments/testnet/v2, so the published
// package carries the deployment it settles in without reading files outside
// itself. A test fails when the two drift apart.
//
//   node packages/sdk/scripts/testnet-v2.mjs --write
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (name) => JSON.parse(readFileSync(new URL(`../../../deployments/testnet/v2/${name}`, import.meta.url), "utf8"));

export const TARGET = fileURLToPath(new URL("../src/client/testnet-v2.ts", import.meta.url));

export function testnetModule() {
  const contracts = read("deployments.json");
  const circuits = read("circuits.json");
  const { code, issuer } = read("network.json").usdc;
  const literal = (value) => JSON.stringify(value, null, 2);
  return `// Generated from deployments/testnet/v2 by packages/sdk/scripts/testnet-v2.mjs --write. Do not edit.

/** deployments.json, as the SPP SDK reads it. */
export const contracts = ${literal(contracts)};

/** circuits.json: the hash of every circuit file the prover loads. */
export const circuits = ${literal(circuits)};

/** The test USDC the vault holds. */
export const usdc = ${literal({ code, issuer })};
`;
}

if (process.argv.includes("--write")) {
  writeFileSync(TARGET, testnetModule());
  console.log(`wrote ${TARGET}`);
}
