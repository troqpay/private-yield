import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// @ts-expect-error plain JavaScript script, no types
import { TARGET, testnetModule } from "../scripts/testnet-v2.mjs";

describe("the deployment shipped in the package", () => {
  it("matches deployments/testnet/v2 (node packages/sdk/scripts/testnet-v2.mjs --write)", () => {
    expect(readFileSync(TARGET, "utf8")).toBe(testnetModule());
  });
});
