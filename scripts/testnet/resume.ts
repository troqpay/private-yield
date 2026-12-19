// Closing the tab in the middle of a payment, and moving to another browser
// (SPEC 4.9), in headless Chrome:
//   1. B, on the reference client, asks for 250 and 100 USDC.
//   2. A pays the first on TroqPay. The transfer lands, but the page never
//      reports it: the script blocks the report and closes the tab, as if it
//      closed right then.
//   3. A opens the link again: the button says "Finish the payment", and the
//      SDK reports the transfer that landed, with no second transfer.
//   4. A saves its recovery file; a browser with nothing stored opens it, shows
//      the same balance and pays the second request.
// The recovery file holds the test wallet's seed: it goes to a temporary folder
// and is deleted at the end. The auditor must be running.
//
//   node scripts/testnet/resume.ts [service url]   (default http://127.0.0.1:8092)
//   node scripts/testnet/resume.ts --hosted        (the apps and service on Railway)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserContext, chromium, type Page } from "playwright-core";
import { createServer } from "vite";

const HOSTED = {
  service: "https://network-testnet.up.railway.app",
  reference: "https://reference-client-testnet.up.railway.app/",
  troqpay: "https://troqpay-app-testnet.up.railway.app/",
};
const RPC = "https://soroban-testnet.stellar.org";
const hosted = process.argv.includes("--hosted");
const service = hosted ? HOSTED.service : (process.argv[2] ?? "http://127.0.0.1:8092");
process.env.VITE_NETWORK_URL = service;
const config = (app: string) => new URL(`../../apps/${app}/vite.config.ts`, import.meta.url).pathname;
const servers = hosted ? [] : [await createServer({ configFile: config("reference-client"), logLevel: "warn" }), await createServer({ configFile: config("troqpay"), logLevel: "warn" })];
for (const server of servers) await server.listen();
const REFERENCE = hosted ? HOSTED.reference : "http://127.0.0.1:5180/";
const TROQPAY = hosted ? HOSTED.troqpay : "http://127.0.0.1:5181/";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const started = Date.now();
const log = (who: string, text: string) => console.log(`${String(Math.round((Date.now() - started) / 1000)).padStart(4)} s  ${who}: ${text}`);
const folder = mkdtempSync(join(tmpdir(), "umbu-recovery-"));

async function watch(who: string, page: Page) {
  page.on("pageerror", (error) => console.error(`${who} page error: ${error.message.slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`${who} page: ${message.text().slice(0, 300)}`);
  });
  return page;
}
const context = () => browser.newContext({ viewport: { width: 390, height: 844 } });

/** Logs each stage the page shows until `selector` or an error appears. */
async function until(who: string, page: Page, selector: string, errors = true) {
  let last = "";
  const stages = setInterval(async () => {
    const text = await page.getByTestId("stage").textContent({ timeout: 1000 }).catch(() => null);
    if (text && text !== last) log(who, (last = text));
  }, 500);
  try {
    await page.locator(errors ? `${selector}, [data-testid=error]` : selector).first().waitFor({ timeout: 600_000 });
  } finally {
    clearInterval(stages);
  }
  const failed = errors && (await page.getByTestId("error").textContent({ timeout: 100 }).catch(() => null));
  if (failed) throw new Error(`${who}: the page says: ${failed}`);
}

async function ask(page: Page, amount: string, reference: string) {
  // From the last charge's screen, back home first.
  if (await page.getByTestId("done").isVisible()) await page.getByTestId("done").click();
  await page.getByTestId("charge").click();
  await page.getByTestId("amount").fill(amount);
  await page.getByTestId("reference").fill(reference);
  await page.getByTestId("send-request").click();
  const link = await page.getByTestId("link").inputValue({ timeout: 60_000 });
  log("B", `asks ${amount} USDC (${reference})`);
  return { link, id: link.split("/r/")[1] };
}

const statusOf = async (id: string) => ((await (await fetch(new URL(`/v1/requests/${id}`, service))).json()) as { status: string }).status;
async function confirmed(id: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if ((await statusOf(id)) === "paid") return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`request ${id} was not confirmed in 5 minutes; is the auditor running?`);
}
async function onChain(hash: string) {
  const response = await fetch(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: { hash } }) });
  return ((await response.json()) as { result: { status: string } }).result.status;
}
async function balance(who: string, page: Page) {
  await page.locator("[data-testid=balance]:not([aria-busy])").waitFor({ timeout: 300_000 });
  const text = (await page.getByTestId("balance").textContent())!;
  log(who, `balance ${text}`);
  return text;
}
/** Counts the calls a page makes to the service, by path. */
function calls(page: Page) {
  const seen: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(service) && request.method() === "POST") seen.push(new URL(request.url()).pathname);
  });
  return seen;
}

const evidence: Record<string, unknown> = { service, startedAt: new Date(started).toISOString() };
let contexts: BrowserContext[] = [];
try {
  const b = await watch("B", await (await context()).newPage());
  await b.goto(REFERENCE);
  await b.getByTestId("name").fill("Northwind Supply Ltd");
  await b.getByTestId("country").selectOption("DE");
  await b.getByTestId("create").click();
  await until("B", b, "[data-testid=balance]");
  const first = await ask(b, "250", "INV-3101");
  const second = await ask(b, "100", "INV-3102");

  // A opens TroqPay from the link and pays; the report never leaves the page.
  const aContext = await context();
  contexts.push(aContext);
  const a = await watch("A", await aContext.newPage());
  await a.goto(first.link);
  await a.getByText("Pay with TroqPay").click();
  await a.getByTestId("name").fill("Atlas Trading");
  await a.getByTestId("country").selectOption("BR");
  await a.getByTestId("create").click();
  await until("A", a, "[data-testid=pay]");
  let blocked = false;
  await a.route(`${service}/v1/requests/${first.id}/payment`, async (route) => {
    blocked = true;
    await route.abort();
  });
  await a.getByTestId("pay").click();
  await until("A", a, "[data-testid=error]", false);
  if (!blocked) throw new Error("A: the page failed before reporting the payment");
  const journal = await a.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("umbu:payment:")).map(([, value]) => JSON.parse(value)));
  const sent: string[] = journal[0]?.sent.map((item: { hash: string }) => item.hash) ?? [];
  const lastSent = sent.at(-1);
  if (!lastSent) throw new Error("A: nothing was written down before the transfer");
  await a.close();
  const landed = await onChain(lastSent);
  const before = await statusOf(first.id);
  log("A", `tab closed; transfer ${lastSent.slice(0, 12)} is ${landed} on the network, the request is ${before}`);
  evidence.closedTab = { request: first.id, written: sent, expected: journal[0].expected, onChain: landed, requestStatus: before };

  // Same browser, the link again: the SDK finishes instead of paying twice.
  const again = await watch("A", await aContext.newPage());
  const made = calls(again);
  await again.goto(`${TROQPAY}#/pay/${first.id}`);
  await again.getByTestId("pay").waitFor({ timeout: 300_000 });
  const label = (await again.getByTestId("pay").textContent())!.trim();
  log("A", `button: ${label}`);
  await again.getByTestId("pay").click();
  await until("A", again, "[data-testid=paid]");
  const reported = (await again.getByTestId("paid-tx").textContent())!.trim();
  await confirmed(first.id);
  const transfers = made.filter((path) => path === "/v1/relay").length;
  const quotes = made.filter((path) => path.endsWith("/quote")).length;
  log("auditor", `request ${first.id.slice(0, 12)} paid with ${reported.slice(0, 12)}; ${transfers} new transfers, ${quotes} new quotes`);
  if (reported !== lastSent || transfers !== 0 || quotes !== 0) throw new Error("A: the payment was not finished with the transfer that landed");
  evidence.finished = { button: label, reported, newTransfers: transfers, newQuotes: quotes, status: "paid" };

  // The recovery file, opened in a browser with nothing stored.
  await again.goto(TROQPAY);
  const kept = await balance("A", again);
  await again.evaluate(() => (location.hash = "#/account"));
  const [download] = await Promise.all([again.waitForEvent("download"), again.getByTestId("recovery").click()]);
  const file = join(folder, "recovery.json");
  await download.saveAs(file);
  await aContext.close();
  contexts = [];
  log("A", "recovery file saved; the first browser is closed");

  const fresh = await context();
  contexts.push(fresh);
  const moved = await watch("A2", await fresh.newPage());
  await moved.goto(TROQPAY);
  await moved.getByTestId("restore").setInputFiles(file);
  rmSync(folder, { recursive: true, force: true });
  await until("A2", moved, "[data-testid=balance]");
  const restored = await balance("A2", moved);
  if (restored !== kept) throw new Error(`A2: the balance is ${restored}, not ${kept}`);
  await moved.evaluate((id) => (location.hash = `#/pay/${id}`), second.id);
  await moved.getByTestId("pay").waitFor({ timeout: 300_000 });
  await moved.getByTestId("pay").click();
  await until("A2", moved, "[data-testid=paid]");
  const paid = (await moved.getByTestId("paid-tx").textContent())!.trim();
  await confirmed(second.id);
  log("auditor", `request ${second.id.slice(0, 12)} paid from the restored browser with ${paid.slice(0, 12)}`);
  evidence.recovery = { balanceBefore: kept, balanceRestored: restored, request: second.id, transaction: paid, status: "paid" };

  const out = new URL(`../../evidence/resume-${first.id.slice(0, 12)}.json`, import.meta.url).pathname;
  writeFileSync(out, `${JSON.stringify({ ...evidence, endedAt: new Date().toISOString() }, null, 2)}\n`);
  log("evidence", out);
} finally {
  rmSync(folder, { recursive: true, force: true });
  for (const open of contexts) await open.close().catch(() => {});
  await browser.close();
  for (const server of servers) await server.close();
}
