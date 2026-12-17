// Drives the reference client in headless Chrome against a network service,
// as a new business would: create the account, turn on private receiving and
// create a payment request. Prints the request's link and number.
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
try {
  const page = await browser.newPage();
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`page: ${message.text().slice(0, 300)}`);
  });
  page.on("pageerror", (error) => console.error(`page error: ${error.message.slice(0, 300)}`));
  await page.goto(url);
  await page.getByTestId("name").fill("Northwind Supply Ltd");
  await page.getByTestId("country").selectOption("DE");
  await page.getByTestId("create").click();
  let last = "";
  const stages = setInterval(async () => {
    const text = await page.getByTestId("stage").textContent({ timeout: 1000 }).catch(() => null);
    if (text && text !== last) console.log(`${elapsed()}: ${(last = text)}`);
  }, 500);
  await page.locator("[data-testid=balance], [data-testid=error]").first().waitFor({ timeout: 600_000 });
  clearInterval(stages);
  const failed = await page.getByTestId("error").textContent({ timeout: 100 }).catch(() => null);
  if (failed) throw new Error(`the page says: ${failed}`);
  console.log(`${elapsed()}: account active`);
  await page.getByTestId("amount").fill("250");
  await page.getByTestId("reference").fill("INV-2031");
  await page.getByTestId("send-request").click();
  const link = await page.getByTestId("link").first().inputValue({ timeout: 60_000 });
  console.log(`${elapsed()}: request link ${link}`);
  const neutral = await (await fetch(link)).text();
  console.log(`neutral page shows the amount: ${neutral.includes("250.00 USDC")}, the payee: ${neutral.includes("Northwind Supply Ltd")}`);
  console.log(`balance shown: ${await page.getByTestId("balance").textContent()}`);
} finally {
  await browser.close();
  await server.close();
}
