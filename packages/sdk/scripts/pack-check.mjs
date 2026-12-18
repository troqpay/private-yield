// Packs the SDK as npm would publish it, installs the tarball in an empty
// project and uses it from there: every request vector gets its answer in
// Node, and TypeScript accepts the package, and the SDK guide's page as a
// reader copies it, under NodeNext and Bundler.
//
//   node packages/sdk/scripts/pack-check.mjs     (after the build)
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const npm = (args, cwd) => execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const project = mkdtempSync(join(tmpdir(), "umbu-sdk-check-"));

try {
  const [{ filename, files }] = JSON.parse(npm(["pack", "--json", "--pack-destination", project], here));
  const shipped = files.map((file) => file.path);
  for (const needed of ["dist/index.js", "dist/index.d.ts", "schemas/payment-request.schema.json", "README.md", "LICENSE", "NOTICE"])
    if (!shipped.includes(needed)) throw new Error(`the tarball has no ${needed}`);
  const stray = shipped.filter((path) => !/^(dist|schemas)\/|^(README\.md|LICENSE|NOTICE|package\.json)$/.test(path));
  if (stray.length) throw new Error(`the tarball carries ${stray.join(", ")}`);
  const typescript = JSON.parse(readFileSync(join(here, "..", "..", "node_modules", "typescript", "package.json"), "utf8")).version;

  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "umbu-sdk-check", private: true, type: "module" }));
  npm(["install", "--no-audit", "--no-fund", "--ignore-scripts", join(project, filename), "stellar-private-payments@0.5.0", `typescript@${typescript}`], project);

  copyFileSync(join(here, "test", "vectors", "payment-requests.json"), join(project, "vectors.json"));
  writeFileSync(
    join(project, "check.mjs"),
    `import { readFileSync } from "node:fs";
import { PROFILE, TESTNET, requestId, verifyRequest } from "@umbufi/sdk";
const suite = JSON.parse(readFileSync("vectors.json", "utf8"));
if (suite.profile !== PROFILE) throw new Error("profile " + PROFILE);
if (TESTNET.settlement.pool !== suite.expect.pool) throw new Error("the shipped deployment is not the vectors' pool");
for (const vector of suite.vectors) {
  let result = "valid";
  try { verifyRequest(vector.signed, suite.expect, new Date(vector.now)); } catch (error) { result = error.code ?? String(error); }
  if (result !== vector.result) throw new Error(vector.name + ": " + result);
  if (vector.id && requestId(vector.signed.request) !== vector.id) throw new Error(vector.name + ": id");
}
console.log(suite.vectors.length + "/" + suite.vectors.length + " vectors agree through the installed package");
`,
  );
  console.log(execFileSync(process.execPath, ["check.mjs"], { cwd: project, encoding: "utf8" }).trim());

  writeFileSync(
    join(project, "check.ts"),
    `import * as spp from "stellar-private-payments";
import { Umbu, UmbuError, keypairWallet, type ConnectOptions, type PaymentRequest } from "@umbufi/sdk";
export const connect = (options: Omit<ConnectOptions, "spp">): Promise<Umbu> => Umbu.connect({ ...options, spp });
export const wallet = keypairWallet;
export const isUmbu = (error: unknown): error is UmbuError => error instanceof UmbuError;
export type Request = PaymentRequest;
`,
  );
  // The page docs/sdk-guide.md builds, from its main.ts blocks in order.
  const guide = readFileSync(join(here, "..", "..", "docs", "sdk-guide.md"), "utf8");
  const page = [...guide.matchAll(/^```ts\n\/\/ main\.ts\n([\s\S]*?)^```/gm)].map((block) => block[1]).join("\n");
  if (!page.includes("Umbu.connect")) throw new Error("docs/sdk-guide.md has no main.ts");
  writeFileSync(join(project, "guide.ts"), page);
  // Library checks stay on so our declarations are checked too. The Stellar
  // packages' own declarations need @types/node, which a browser app may not
  // have; their errors are not ours and are left out.
  const tsc = join(project, "node_modules", "typescript", "bin", "tsc");
  for (const resolution of [["--module", "nodenext", "--moduleResolution", "nodenext"], ["--module", "esnext", "--moduleResolution", "bundler"]]) {
    const run = spawnSync(process.execPath, [tsc, "--noEmit", "--strict", "--target", "es2022", "--lib", "es2022,dom", ...resolution, "check.ts", "guide.ts"], { cwd: project, encoding: "utf8" });
    if (run.error) throw run.error;
    const ours = `${run.stdout}${run.stderr}`.split("\n").filter((line) => line.includes("error TS") && !/^node_modules\/(@stellar\/|stellar-private-payments\/)/.test(line));
    if (ours.length) throw new Error(`types refused with ${resolution[3]} resolution:\n${ours.join("\n")}`);
    console.log(`types accepted with ${resolution[3]} resolution`);
  }
  console.log(`${filename}: ${shipped.length} files`);
} finally {
  rmSync(project, { recursive: true, force: true });
}
