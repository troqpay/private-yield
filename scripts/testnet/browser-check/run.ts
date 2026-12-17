// Browser check of the v2 deployment (task D1-6): serves main.ts with the
// cross-origin isolation headers the SDK needs, opens it in headless Chrome,
// hands it the view key and checks that the browser sees the short cycle's
// private payment: 20 shares to pp-test-b, with change to pp-test-a.
//
//   npm install && node run.ts     (from scripts/testnet/browser-check)
//
// Needs the bootnode on http://127.0.0.1:18099 and Google Chrome. The view key
// goes from its file straight into the page and is never printed.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { CONFIG_DIR, KEYS_DIR, readJson } from "../lib.ts";

const PORT = 5199;
type Slot = { owner: string | null; amount: string } | null;
const SHARE = 10_000_000n;
const here = dirname(fileURLToPath(import.meta.url));
const accounts = readJson<{ accounts: Record<string, { address: string }> }>("network.json", { accounts: {} }).accounts;
const nameOf = (address: string | null) =>
  Object.entries(accounts).find(([, account]) => account.address === address)?.[0] ?? address ?? "unknown";

const server = await createServer({
  root: here,
  publicDir: CONFIG_DIR,
  configFile: false,
  logLevel: "warn",
  server: {
    host: "127.0.0.1",
    port: PORT,
    strictPort: true,
    headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
  },
  // The SDK finds its workers and Wasm next to its own files, so serve it untouched.
  optimizeDeps: { exclude: ["stellar-private-payments"] },
  worker: { format: "es" },
});
await server.listen();
const viewKey = (JSON.parse(readFileSync(join(KEYS_DIR, "gvk-private.json"), "utf8")) as { privateKey: string }).privateKey;
// Nothing the page says reaches the terminal with the key in it: any case, either byte order.
const bare = viewKey.replace(/^0x/i, "");
const keyForms = [bare, (bare.match(/../g) ?? []).reverse().join("")].flatMap((hex) => [hex.toLowerCase(), hex.toUpperCase()]);
const redact = (text: string) => keyForms.reduce((out, form) => out.split(form).join("[view key]"), text);

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`page: ${redact(message.text()).slice(0, 300)}`);
  });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForFunction(() => "auditPool" in window, null, { timeout: 60_000 });
  const result = (await page
    .evaluate((key) => (window as unknown as { auditPool: (key: string) => Promise<unknown> }).auditPool(key), viewKey)
    .catch((error: unknown) => {
      throw new Error(redact(error instanceof Error ? error.message : String(error)));
    })) as { pool: string; registryFullySynced: boolean; txs: { ledger: number; outputs: Slot[]; inputs: Slot[] }[] };

  console.log(`pool ${result.pool}, registry fully synced: ${result.registryFullySynced}`);
  const show = (slots: Slot[]) =>
    slots.map((slot) => (slot ? `${Number(BigInt(slot.amount)) / Number(SHARE)} to ${nameOf(slot.owner)}` : "empty")).join(", ");
  for (const tx of result.txs) console.log(`ledger ${tx.ledger}: spends [${show(tx.inputs)}], creates [${show(tx.outputs)}]`);
  const payment = result.txs.find((tx) =>
    tx.outputs.some((output) => output && nameOf(output.owner) === "pp-test-b" && BigInt(output.amount) === 20n * SHARE),
  );
  const change = payment?.outputs.some((output) => output && nameOf(output.owner) === "pp-test-a");
  if (!payment || !change) {
    console.error("FAIL: the browser does not show the short cycle's payment");
    process.exitCode = 1;
  } else {
    console.log(`ok: the browser shows the private payment of 20 shares to pp-test-b at ledger ${payment.ledger}`);
  }
} finally {
  await browser.close();
  await server.close();
}
