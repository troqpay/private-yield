// The A→B→C run in headless Chrome, each business in a browser of its own:
//   1. A opens its TroqPay account and adds its test USDC to Umbu, as the
//      home's first task offers: the money waits private before any payment.
//   2. B, a supplier on the reference client, opens its account and asks for 250 USDC.
//   3. A opens the link's neutral page, picks "Pay with TroqPay" and pays from
//      its private balance, with the fee shown before it pays.
//   4. B shares a receipt of A's payment; a browser with no account checks it,
//      and a copy with one field changed fails.
//   5. C, on TroqPay, asks B for 100 USDC; B pays from what it received, and C
//      shares its proof of payment the same way.
// The auditor must be running: each payment counts once it is confirmed. The
// receipts and what the verifier saw go to evidence/receipts-<first request>.json.
//
//   node scripts/testnet/abc.ts [service url]   (default http://127.0.0.1:8092)
//   node scripts/testnet/abc.ts --hosted        (the apps and service on Railway)
//
// Locally, start the service with MEMBER_APP_URLS='{"troqpay":"http://127.0.0.1:5181/","reference-client":"http://127.0.0.1:5180/"}'.
import { writeFileSync } from "node:fs";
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
  await page.getByTestId("charge").click();
  await page.getByTestId("amount").fill(amount);
  await page.getByTestId("reference").fill(reference);
  await page.getByTestId("send-request").click();
  const link = await page.getByTestId("link").first().inputValue({ timeout: 60_000 });
  log(who, `asks ${amount} USDC (${reference}): ${link}`);
  return { link, id: link.split("/r/")[1] };
}

/** Adds everything outside the private balance to Umbu from the home's task, all of it as prefilled. */
async function addAll(who: string, page: Page) {
  await page.locator("[data-testid=balance]:not([aria-busy])").waitFor({ timeout: 300_000 });
  await page.getByTestId("add-start").click();
  await page.waitForFunction(() => ((document.querySelector("[data-testid=add-amount]") as HTMLInputElement | null)?.value ?? "") !== "", null, { timeout: 120_000 });
  log(who, `adds ${await page.getByTestId("add-amount").inputValue()} USDC to Umbu`);
  await page.getByTestId("add-confirm").click();
  await until(who, page, "[data-testid=added]");
  await page.getByTestId("done").click();
  await page.locator("[data-testid=balance]:not([aria-busy])").waitFor({ timeout: 300_000 });
  log(who, `balance ${await page.getByTestId("balance").textContent()}, ${await page.getByTestId("private").textContent()}`);
}

/** Waits for the fee the pay screen shows before paying, and logs it. */
async function fee(who: string, page: Page) {
  await page.waitForFunction(() => (document.querySelector("[data-testid=pay-fee]")?.textContent ?? "…") !== "…", null, { timeout: 120_000 });
  const topUp = (await page.getByTestId("pay-topup").isVisible()) ? `, ${await page.getByTestId("pay-topup").textContent()} added to Umbu first` : "";
  log(who, `fee ${await page.getByTestId("pay-fee").textContent()}${topUp}`);
}

async function confirmed(id: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { status } = await (await fetch(new URL(`/v1/requests/${id}`, service))).json();
    if (status === "paid") return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`request ${id} was not confirmed in 5 minutes; is the auditor running?`);
}

/** The payee shares its receipt from the list of requests; returns the link. */
async function shareReceipt(who: string, page: Page, home: string) {
  // One navigation only: two in a row race the wallet's local database.
  await page.goto(home);
  await page.getByTestId("receipt").first().click({ timeout: 120_000 });
  const link = await page.getByTestId("receipt-link").inputValue({ timeout: 300_000 });
  log(who, `receipt link of ${link.length} characters`);
  return link;
}

const bundleOf = (link: string) => JSON.parse(Buffer.from(link.split("#/verify/")[1], "base64url").toString("utf8"));
const linkWith = (link: string, bundle: unknown) => `${link.split("#/verify/")[0]}#/verify/${Buffer.from(JSON.stringify(bundle)).toString("base64url")}`;

/** Opens a receipt link in a browser with no account and reads what it says. */
async function verify(who: string, link: string) {
  const page = await open(who, link);
  await page.getByTestId("verify-result").waitFor({ timeout: 300_000 });
  const read = async (id: string) => (await page.getByTestId(id).textContent({ timeout: 1000 }).catch(() => null))?.trim() ?? null;
  const seen = { result: await read("verify-result"), network: await read("verify-network"), selective: await read("verify-selective"), amount: await read("verify-amount") };
  log(who, JSON.stringify(seen));
  await page.context().close();
  return seen;
}

async function balance(who: string, page: Page) {
  await page.goto(page.url().split("#")[0]);
  await page.locator("[data-testid=balance]:not([aria-busy])").waitFor({ timeout: 300_000 });
  log(who, `balance ${await page.getByTestId("balance").textContent()}`);
}

try {
  const a = await open("A", TROQPAY);
  await signUp("A", a, "Atlas Trading", "BR", "[data-testid=balance]");
  await addAll("A", a);

  const b = await open("B", REFERENCE);
  await signUp("B", b, "Northwind Supply Ltd", "DE", "[data-testid=balance]");
  const first = await ask("B", b, "250", "INV-2031");

  // A gets the link, opens it and picks its app on the neutral page.
  await a.goto(first.link);
  const neutral = await a.locator("main").innerText();
  log("A", `neutral page: ${neutral.includes("250.00 USDC") && neutral.includes("Northwind Supply Ltd") ? "amount and payee shown" : "MISSING amount or payee"}`);
  await a.getByText("Pay with TroqPay").click();
  await a.getByTestId("pay").waitFor({ timeout: 120_000 });
  log("A", `sees ${await a.getByTestId("pay-amount").textContent()} to ${await a.getByTestId("pay-payee").textContent()}`);
  await fee("A", a);
  await a.getByTestId("pay").click();
  await until("A", a, "[data-testid=paid]");
  log("A", `${await a.getByTestId("paid").textContent()}, transaction ${await a.getByTestId("paid-tx").textContent()}`);
  await confirmed(first.id);
  log("auditor", `request ${first.id.slice(0, 12)} paid`);

  // B proves what it received; a stranger checks it, then two changed copies.
  const bLink = await shareReceipt("B", b, REFERENCE);
  const bBundle = bundleOf(bLink);
  const honest = await verify("verifier", bLink);
  const changedAmount = await verify("verifier", linkWith(bLink, { ...bBundle, network: { ...bBundle.network, receipt: { ...bBundle.network.receipt, amount: "2500.0000000" } } }));
  const changedNote = await verify(
    "verifier",
    linkWith(bLink, { ...bBundle, selective: { ...bBundle.selective, publicInputs: { ...bBundle.selective.publicInputs, amounts: bBundle.selective.publicInputs.amounts.map((amount: string) => String(BigInt(amount) * 10n)) } } }),
  );

  const c = await open("C", TROQPAY);
  await signUp("C", c, "Lumen Studio", "MX", "[data-testid=balance]");
  const second = await ask("C", c, "100", "INV-77");

  // B pays C from what A paid it: no new deposit.
  await b.goto(`${REFERENCE}#/pay/${second.id}`);
  await b.getByTestId("pay").waitFor({ timeout: 120_000 });
  await fee("B", b);
  await b.getByTestId("pay").click();
  await until("B", b, "[data-testid=paid]");
  log("B", `paid C, transaction ${await b.getByTestId("paid-tx").textContent()}`);
  await confirmed(second.id);
  log("auditor", `request ${second.id.slice(0, 12)} paid`);

  const cLink = await shareReceipt("C", c, TROQPAY);
  const cBundle = bundleOf(cLink);
  const cChecked = await verify("verifier", cLink);
  const file = new URL(`../../evidence/receipts-${first.id.slice(0, 12)}.json`, import.meta.url);
  writeFileSync(
    file,
    `${JSON.stringify(
      {
        service,
        recordedAt: new Date().toISOString(),
        runs: [
          { payee: "B (reference client)", receipts: bBundle, verifier: { honest, changedAmount, changedNote } },
          { payee: "C (TroqPay)", receipts: cBundle, verifier: { honest: cChecked } },
        ],
      },
      null,
      2,
    )}\n`,
  );
  log("evidence", file.pathname);

  await balance("A", a);
  await balance("B", b);
  await balance("C", c);
} finally {
  await browser.close();
  for (const server of servers) await server.close();
}
