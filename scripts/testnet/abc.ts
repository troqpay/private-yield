// The A→B→C run in headless Chrome, each business in a browser of its own:
//   1. B, a supplier on the reference client, opens its account and asks for 250 USDC.
//   2. A opens the link's neutral page, picks "Pay with TroqPay", opens its
//      TroqPay account and pays, topping up from test USDC.
//   3. C, on TroqPay, asks B for 100 USDC; B pays from what it received.
// The auditor must be running: each payment counts once it is confirmed.
//
//   node scripts/testnet/abc.ts [service url]   (default http://127.0.0.1:8092)
//   node scripts/testnet/abc.ts --hosted        (the apps and service on Railway)
//
// Locally, the service's MEMBER_APPS must list TroqPay at http://127.0.0.1:5181/.
import { chromium, type Page } from "playwright-core";
import { createServer } from "vite";

const HOSTED = {
  service: "https://network-testnet.up.railway.app",
  reference: "https://reference-client-testnet.up.railway.app/",
  troqpay: "https://troqpay-app-testnet.up.railway.app/",
};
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

async function open(who: string, address: string) {
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  page.on("pageerror", (error) => console.error(`${who} page error: ${error.message.slice(0, 300)}`));
  page.on("console", (message) => {
    if (message.type() === "error") console.error(`${who} page: ${message.text().slice(0, 300)}`);
  });
  await page.goto(address);
  return page;
}

/** Logs each stage the page shows until `selector` or an error appears. */
async function until(who: string, page: Page, selector: string) {
  let last = "";
  const stages = setInterval(async () => {
    const text = await page.getByTestId("stage").textContent({ timeout: 1000 }).catch(() => null);
    if (text && text !== last) log(who, (last = text));
  }, 500);
  try {
    await page.locator(`${selector}, [data-testid=error]`).first().waitFor({ timeout: 600_000 });
  } finally {
    clearInterval(stages);
  }
  const failed = await page.getByTestId("error").textContent({ timeout: 100 }).catch(() => null);
  if (failed) throw new Error(`${who}: the page says: ${failed}`);
}

async function signUp(who: string, page: Page, name: string, country: string, done: string) {
  await page.getByTestId("name").fill(name);
  await page.getByTestId("country").selectOption(country);
  await page.getByTestId("create").click();
  await until(who, page, done);
  log(who, "account open");
}

async function ask(who: string, page: Page, amount: string, reference: string) {
  await page.getByTestId("amount").fill(amount);
  await page.getByTestId("reference").fill(reference);
  await page.getByTestId("send-request").click();
  const link = await page.getByTestId("link").first().inputValue({ timeout: 60_000 });
  log(who, `asks ${amount} USDC (${reference}): ${link}`);
  return { link, id: link.split("/r/")[1] };
}

async function confirmed(id: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { status } = await (await fetch(new URL(`/v1/requests/${id}`, service))).json();
    if (status === "paid") return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`request ${id} was not confirmed in 5 minutes; is the auditor running?`);
}

async function balance(who: string, page: Page) {
  await page.goto(page.url().split("#")[0]);
  await page.locator("[data-testid=balance]:not(:text('…'))").waitFor({ timeout: 300_000 });
  log(who, `balance ${await page.getByTestId("balance").textContent()}`);
}

try {
  const b = await open("B", REFERENCE);
  await signUp("B", b, "Northwind Supply Ltd", "DE", "[data-testid=balance]");
  const first = await ask("B", b, "250", "INV-2031");

  // A gets the link, opens it and picks its app on the neutral page.
  const a = await open("A", first.link);
  const neutral = await a.locator("main").innerText();
  log("A", `neutral page: ${neutral.includes("250.00 USDC") && neutral.includes("Northwind Supply Ltd") ? "amount and payee shown" : "MISSING amount or payee"}`);
  await a.getByText("Pay with TroqPay").click();
  await signUp("A", a, "Atlas Trading", "BR", "[data-testid=pay]");
  log("A", `sees ${await a.getByTestId("pay-amount").textContent()} to ${await a.getByTestId("pay-payee").textContent()}`);
  await a.getByTestId("pay").click();
  await until("A", a, "[data-testid=paid]");
  log("A", `${await a.getByTestId("paid").textContent()}, transaction ${await a.getByTestId("paid-tx").textContent()}`);
  await confirmed(first.id);
  log("auditor", `request ${first.id.slice(0, 12)} paid`);

  const c = await open("C", TROQPAY);
  await signUp("C", c, "Lumen Studio", "MX", "[data-testid=balance]");
  const second = await ask("C", c, "100", "INV-77");

  // B pays C from what A paid it: no new deposit.
  await b.goto(`${REFERENCE}#/pay/${second.id}`);
  await b.getByTestId("pay").waitFor({ timeout: 120_000 });
  await b.getByTestId("pay").click();
  await until("B", b, "[data-testid=paid]");
  log("B", `paid C, transaction ${await b.getByTestId("paid-tx").textContent()}`);
  await confirmed(second.id);
  log("auditor", `request ${second.id.slice(0, 12)} paid`);

  await balance("A", a);
  await balance("B", b);
  await balance("C", c);
} finally {
  await browser.close();
  for (const server of servers) await server.close();
}
