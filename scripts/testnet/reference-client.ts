// Drives the reference client in headless Chrome against a network service,
// as two new businesses would: the payee creates an account, turns on private
// receiving and creates a payment request; the payer, in a browser of its own,
// opens the pay link, creates its account and pays, topping up from test USDC.
//
//   node scripts/testnet/reference-client.ts [service url]   (default http://127.0.0.1:8092)
//
// The page keeps its wallet in its own storage; nothing secret leaves it.
import { chromium } from "playwright-core";
import { createServer } from "vite";

const service = process.argv[2] ?? "http://127.0.0.1:8092";
process.env.VITE_NETWORK_URL = service;
const server = await createServer({ configFile: new URL("../../apps/reference-client/vite.config.ts", import.meta.url).pathname, logLevel: "warn" });
await server.listen();
const url = "http://127.0.0.1:5180/";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const started = Date.now();
const elapsed = () => `${Math.round((Date.now() - started) / 1000)} s`;
/** A browser of its own for each business: its own wallet and storage. */
async function business(who: string, address: string, name: string, country: string, done: string) {
  const page = await (await browser.newContext()).newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`${who} page: ${message.text().slice(0, 300)}`);
  });
  page.on("pageerror", (error) => console.error(`${who} page error: ${error.message.slice(0, 300)}`));
  await page.goto(address);
  await page.getByTestId("name").fill(name);
  await page.getByTestId("country").selectOption(country);
  await page.getByTestId("create").click();
  await until(who, page, done);
  console.log(`${elapsed()}: ${who}: account active`);
  return page;
}

/** Prints each stage the page shows until `selector` or an error appears. */
async function until(who: string, page: import("playwright-core").Page, selector: string) {
  let last = "";
  const stages = setInterval(async () => {
    const text = await page.getByTestId("stage").textContent({ timeout: 1000 }).catch(() => null);
    if (text && text !== last) console.log(`${elapsed()}: ${who}: ${(last = text)}`);
  }, 500);
  await page.locator(`${selector}, [data-testid=error]`).first().waitFor({ timeout: 600_000 });
  clearInterval(stages);
  const failed = await page.getByTestId("error").textContent({ timeout: 100 }).catch(() => null);
  if (failed) throw new Error(`${who}: the page says: ${failed}`);
}

try {
  const page = await business("payee", url, "Northwind Supply Ltd", "DE", "[data-testid=balance]");
  await page.getByTestId("charge").click();
  await page.getByTestId("amount").fill("250");
  await page.getByTestId("reference").fill("INV-2031");
  await page.getByTestId("send-request").click();
  const link = await page.getByTestId("link").first().inputValue({ timeout: 60_000 });
  console.log(`${elapsed()}: request link ${link}`);
  const neutral = await (await fetch(link)).text();
  console.log(`neutral page shows the amount: ${neutral.includes("250.00 USDC")}, the payee: ${neutral.includes("Northwind Supply Ltd")}`);
  const id = link.split("/r/")[1];

  const payer = await business("payer", `${url}#/pay/${id}`, "Atlas Trading", "BR", "[data-testid=pay]");
  console.log(`${elapsed()}: payer sees ${await payer.getByTestId("pay-amount").textContent()} to ${await payer.getByTestId("pay-payee").textContent()}`);
  await payer.getByTestId("pay").click();
  await until("payer", payer, "[data-testid=paid]");
  console.log(`${elapsed()}: paid, transaction ${await payer.getByTestId("paid-tx").textContent()}`);
  const state = await (await fetch(new URL(`/v1/requests/${id}`, service))).json();
  console.log(`request status: ${state.status}`);
  await page.reload();
  await page.locator("[data-testid=balance]:not(:text('…'))").waitFor({ timeout: 300_000 }).catch(() => {});
  console.log(`payee balance shown: ${await page.getByTestId("balance").textContent()}`);
} finally {
  await browser.close();
  await server.close();
}
