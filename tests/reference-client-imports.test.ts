// The member apps (the reference client, which stands for another member, and
// TroqPay's) may use the network only through the SDK package, never the
// network's own folders.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const APPS = ["reference-client", "troqpay"].map((name) => fileURLToPath(new URL(`../apps/${name}/src`, import.meta.url)));
const ALLOWED = new Set(["@troqpay/privatepay", "@stellar/stellar-sdk", "buffer"]);
// The SPP SDK, served untouched by the app's own host (apps/shared/spp-static.ts).
const SPP_AT_RUN_TIME = "${location.origin}/spp/js/index.js";
const allowed = (name: string) => ALLOWED.has(name) || name === SPP_AT_RUN_TIME || (name.startsWith("./") && !name.includes(".."));

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : /\.(ts|tsx|js)$/.test(entry.name) ? [join(dir, entry.name)] : []));

/** Every module a file imports, statically or at run time. */
export const importsOf = (source: string) =>
  [...source.matchAll(/(?:import|export)\s[^"'`]*?from\s*["'`]([^"'`]+)["'`]|import\s*\(\s*(?:\/\*[^*]*\*\/\s*)?["'`]([^"'`]+)["'`]|import\s+["'`]([^"'`]+)["'`]/g)].map(
    (match) => match[1] ?? match[2] ?? match[3],
  );

describe("member apps", () => {
  it.each(APPS)("%s imports the network only through the SDK package", (APP) => {
    const found = files(APP).flatMap((file) => importsOf(readFileSync(file, "utf8")).map((name) => ({ file, name })));
    expect(found.length).toBeGreaterThan(0);
    const wrong = found.filter(({ name }) => !allowed(name));
    expect(wrong).toEqual([]);
  });

  it("the check catches a reach into the network's folders", () => {
    for (const source of ['import { x } from "../../../packages/sdk/src/index.ts";', 'const m = await import("../../services/network/src/app.ts");', 'import "../../packages/sdk/x";'])
      expect(importsOf(source).every(allowed)).toBe(false);
  });
});
