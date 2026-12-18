// Builds the package in packages/sdk/dist and copies the license files next
// to it. The SPP SDK is a type-only import, published as
// stellar-private-payments; in this repository it is installed as spp-sdk.
// Declarations get .js specifiers like the JavaScript.
import { spawnSync } from "node:child_process";
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const dist = join(here, "dist");
rmSync(dist, { recursive: true, force: true });

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const run = spawnSync(process.execPath, [tsc, "-p", join(here, "tsconfig.build.json")], { stdio: "inherit" });
if (run.status !== 0) process.exit(run.status ?? 1);

const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((file) => /\.(js|d\.ts|map)$/.test(file));
let changed = 0;
for (const file of files) {
  const path = join(dist, file);
  const text = readFileSync(path, "utf8");
  let next = text.replaceAll('from "spp-sdk"', 'from "stellar-private-payments"');
  // tsc rewrites .ts to .js in the JavaScript but not in the declarations.
  if (file.endsWith(".d.ts")) next = next.replace(/((?:from |import\()")(\.{1,2}\/[^"]*)\.ts"/g, '$1$2.js"');
  if (next !== text) {
    writeFileSync(path, next);
    changed++;
  }
}
const left = files.filter((file) => readFileSync(join(dist, file), "utf8").includes('"spp-sdk"'));
if (left.length) throw new Error(`spp-sdk is still imported in ${left.join(", ")}`);

for (const name of ["LICENSE", "NOTICE"]) copyFileSync(join(here, "..", "..", name), join(here, name));
console.log(`built ${dist} (${changed} files adjusted)`);
