// TroqPay on the PrivatePay Network: a business opens its account, asks for
// payments with a link and pays the links it gets. Everything goes through the
// SDK package; the screens speak of money, never of how it moves.
import { Keypair } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { keypairWallet, PrivatePay, PrivatePayError, type ReceiptBundle, readReceiptLink } from "@troqpay/privatepay";

import "./style.css";

const SERVICE = import.meta.env.VITE_NETWORK_URL ?? "http://127.0.0.1:8092";
const MEMBER = "troqpay";
const STORE = "troqpay";

interface Saved {
  seed: string;
  databaseKey: string;
  name: string;
  country: string;
  ready: boolean;
  requests: { id: string; link: string; amount: string; reference: string }[];
}

const COUNTRIES: [string, string][] = [
  ["BR", "Brazil"], ["AR", "Argentina"], ["MX", "Mexico"], ["CO", "Colombia"], ["CL", "Chile"], ["US", "United States"],
  ["GB", "United Kingdom"], ["DE", "Germany"], ["ES", "Spain"], ["PT", "Portugal"], ["FR", "France"], ["TR", "Türkiye"],
];
/** What the SDK reports, in TroqPay's words. */
const WORDS: Record<string, string> = {
  "Opening your account": "Opening your account",
  "Adding test funds": "Adding test money",
  "Preparing your account": "Preparing your account",
  "Admitting your account": "Checking your business",
  "Ready to receive": "Ready",
  "Checking the request": "Checking the request",
  "Adding to your balance": "Moving money to your private balance",
  Paying: "Sending the payment",
  Paid: "Payment sent",
  "Checking the payment already sent": "Checking the payment you started",
};
const STATUS: Record<string, [string, string]> = {
  open: ["Waiting for payment", ""],
  paying: ["Being confirmed", ""],
  paid: ["Paid", "paid"],
  cancelled: ["Cancelled", ""],
  expired: ["Expired", ""],
};

const app = document.getElementById("app")!;
const html = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const load = (): Saved | null => JSON.parse(localStorage.getItem(STORE) ?? "null");
const save = (saved: Saved) => localStorage.setItem(STORE, JSON.stringify(saved));
const usdc = (units: bigint) => (Number(units) / 1e7).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const trim = (amount: string) => Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 7 });
const country = (code: string) => COUNTRIES.find(([c]) => c === code)?.[1] ?? code;
const status = async (id: string) =>
  fetch(new URL(`/v1/requests/${id}`, SERVICE))
    .then((r) => r.json())
    .then((r) => r.status as string, () => "unknown");

let session: PrivatePay | null = null;
async function connect(saved: Saved) {
  if (session) return session;
  const spp = await import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);
  session = await PrivatePay.connect({
    service: SERVICE,
    member: MEMBER,
    wallet: keypairWallet(Keypair.fromRawEd25519Seed(Buffer.from(saved.seed, "hex"))),
    spp,
    circuitsBaseUrl: `${location.origin}/spp/dist/circuits/`,
    databaseKey: Buffer.from(saved.databaseKey, "hex"),
  });
  return session;
}
const follow = (pay: PrivatePay, target: Element) => {
  pay.options.onStage = (text) => (target.textContent = WORDS[text] ?? text);
};

function showError(error: unknown) {
  console.error(error);
  const message = error instanceof PrivatePayError ? error.message : "Something went wrong. Try again.";
  app.insertAdjacentHTML("beforeend", `<p class="error" data-testid="error">${html(message)}</p>`);
}

/** The recovery file opens this account in another browser: the wallet's seed and the app's own list. */
const RECOVERY = "privatepay-recovery/1";
const randomHex = (size: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString("hex");
function saveRecovery() {
  const saved = load()!;
  const file = { format: RECOVERY, app: MEMBER, seed: saved.seed, name: saved.name, country: saved.country, requests: saved.requests };
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(file, null, 2)}\n`], { type: "application/json" }));
  Object.assign(document.createElement("a"), { href: url, download: `${MEMBER}-recovery.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/** A new local database: the keys come back from the wallet's signature and the money from the pool's history. */
function readRecovery(text: string): Saved | null {
  try {
    const file = JSON.parse(text);
    if (file.format !== RECOVERY || !/^[0-9a-f]{64}$/.test(file.seed) || typeof file.name !== "string" || typeof file.country !== "string") return null;
    const requests = (Array.isArray(file.requests) ? file.requests : []).filter(
      (item: Saved["requests"][number]) => /^[0-9a-f]{64}$/.test(item?.id) && [item.link, item.amount, item.reference].every((value) => typeof value === "string"),
    );
    return { seed: file.seed, databaseKey: randomHex(32), name: file.name, country: file.country, ready: false, requests };
  } catch {
    return null;
  }
}
function listenForRestore() {
  document.querySelector<HTMLInputElement>("[data-testid=restore]")!.addEventListener("change", async (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    const restored = file && readRecovery(await file.text());
    if (!restored) return showError(new PrivatePayError("NotRecoveryFile", "This is not a recovery file."));
    save(restored);
    void route();
  });
}

function renderCreate() {
  app.innerHTML = `
    <h1>Pay and get paid by companies abroad</h1>
    <p class="muted">Open your business account. What you send and receive stays private.</p>
    <form id="create" class="card">
      <label>Business name<input name="name" required maxlength="100" autocomplete="organization" data-testid="name"></label>
      <label>Country<select name="country" data-testid="country">${COUNTRIES.map(([code, name]) => `<option value="${code}">${html(name)}</option>`).join("")}</select></label>
      <button data-testid="create">Open account</button>
    </form>
    <p class="muted small">Already have an account? <label class="file">Open it with your recovery file<input type="file" accept=".json,application/json" data-testid="restore" hidden></label></p>`;
  listenForRestore();
  document.getElementById("create")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.target as HTMLFormElement);
    save({ seed: randomHex(32), databaseKey: randomHex(32), name: String(form.get("name")).trim(), country: String(form.get("country")), ready: false, requests: [] });
    void renderActivate();
  });
}

async function renderActivate() {
  const saved = load()!;
  app.innerHTML = `<h1>${html(saved.name)}</h1><div class="card"><p class="stage" data-testid="stage">Preparing your account</p><p class="muted small">About a minute, only the first time.</p></div>`;
  try {
    const pay = await connect(saved);
    follow(pay, app.querySelector(".stage")!);
    await pay.activate();
    save({ ...saved, ready: true });
    await route();
  } catch (error) {
    showError(error);
    app.insertAdjacentHTML("beforeend", `<button id="retry">Try again</button>`);
    document.getElementById("retry")!.addEventListener("click", () => void renderActivate());
  }
}

async function renderHome() {
  const saved = load()!;
  app.innerHTML = `
    <h1>${html(saved.name)}</h1>
    <div class="card">
      <p class="muted">Balance</p>
      <p class="amount" data-testid="balance">…</p>
      <p class="muted small" data-testid="private"></p>
    </div>
    <p class="muted small"><button type="button" class="quiet inline" id="recovery" data-testid="recovery">Save recovery file</button>
      Opens this account in another browser. Keep it safe: anyone with it can use the account.</p>
    <form id="request" class="card">
      <h2>Ask for a payment</h2>
      <label>Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" data-testid="amount"></label>
      <label>Reference<input name="reference" required maxlength="64" placeholder="Invoice number" data-testid="reference"></label>
      <label>Valid for<select name="days" data-testid="days"><option value="1">1 day</option><option value="7" selected>7 days</option><option value="30">30 days</option></select></label>
      <button data-testid="send-request">Create payment link</button>
    </form>
    <div id="links"></div>`;
  document.getElementById("recovery")!.addEventListener("click", saveRecovery);
  const pay = await connect(saved);
  const links = document.getElementById("links")!;
  const drawLinks = async () => {
    const rows = await Promise.all(
      load()!.requests.map(async (item) => {
        const now = await status(item.id);
        const [label, tone] = STATUS[now] ?? ["", ""];
        return `<li><div><strong>${html(trim(item.amount))} USDC</strong> · ${html(item.reference)} <span class="badge ${tone}">${html(label)}</span></div>
          <div class="link"><input readonly value="${html(item.link)}" data-testid="link"><button type="button" class="quiet" data-copy="${html(item.link)}">Copy</button></div>
          ${now === "paid" ? `<div class="receipt"><button type="button" class="quiet" data-receipt="${item.id}" data-testid="receipt">Share proof of payment</button></div>` : ""}</li>`;
      }),
    );
    links.innerHTML = rows.length ? `<div class="card"><h2>Payment links</h2><ul>${rows.join("")}</ul></div>` : "";
    links.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) =>
      button.addEventListener("click", () => void navigator.clipboard.writeText(button.dataset.copy!).then(() => (button.textContent = "Copied"))),
    );
    links.querySelectorAll<HTMLButtonElement>("[data-receipt]").forEach((button) =>
      button.addEventListener("click", async () => {
        button.disabled = true;
        button.textContent = "Preparing the proof…";
        try {
          const { link } = await pay.receipts.share(button.dataset.receipt!, `${location.origin}/`);
          button.parentElement!.innerHTML = `<p class="muted small">Anyone with this link can check the payment. It shows only this payment.</p>
            <div class="link"><input readonly value="${html(link)}" data-testid="receipt-link"><button type="button" class="quiet" data-copy-receipt>Copy</button></div>`;
          const copy = links.querySelector<HTMLButtonElement>("[data-copy-receipt]")!;
          copy.addEventListener("click", () => void navigator.clipboard.writeText(link).then(() => (copy.textContent = "Copied")));
        } catch (error) {
          button.disabled = false;
          button.textContent = "Share proof of payment";
          showError(error);
        }
      }),
    );
  };
  void drawLinks();
  pay.balance().then(
    ({ usdc: kept, cash }) => {
      document.querySelector("[data-testid=balance]")!.textContent = `${usdc(kept + cash)} USDC`;
      if (kept > 0n) document.querySelector("[data-testid=private]")!.textContent = `${usdc(kept)} USDC in your private balance`;
    },
    () => (document.querySelector("[data-testid=balance]")!.textContent = "—"),
  );
  document.getElementById("request")!.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target as HTMLFormElement);
    const button = (event.target as HTMLFormElement).querySelector("button")!;
    button.disabled = true;
    try {
      const created = await pay.requests.create({
        amount: String(form.get("amount")),
        reference: String(form.get("reference")).trim(),
        expiresIn: Number(form.get("days")) * 86_400,
        payee: { name: saved.name, country: saved.country },
      });
      const now = load()!;
      save({ ...now, requests: [{ id: created.id, link: created.link, amount: created.signed.request.amount, reference: created.signed.request.reference }, ...now.requests] });
      (event.target as HTMLFormElement).reset();
      await drawLinks();
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
    }
  });
}

async function renderPay(id: string) {
  const saved = load()!;
  app.innerHTML = `<h1>${html(saved.name)}</h1><div class="card"><p class="muted">Opening the payment link…</p></div>`;
  try {
    const pay = await connect(saved);
    const { request, status: now } = await pay.requests.open(id);
    const payable = now === "open" || now === "paying";
    app.innerHTML = `
      <h1>Pay ${html(request.payee.name)}</h1>
      <div class="card">
        <p class="muted">Amount</p>
        <p class="amount" data-testid="pay-amount">${html(trim(request.amount))} USDC</p>
        <div class="row"><span class="muted">To</span><strong data-testid="pay-payee">${html(request.payee.name)}</strong></div>
        <div class="row"><span class="muted">Country</span><span>${html(country(request.payee.country))}</span></div>
        <div class="row"><span class="muted">Reference</span><span>${html(request.reference)}</span></div>
        <div class="row"><span class="muted">Valid until</span><span>${html(new Date(request.expiresAt).toLocaleString())}</span></div>
      </div>
      <button id="pay" data-testid="pay" ${payable ? "" : "disabled"}>${payable ? (pay.sentNotReported(id) ? "Finish the payment" : `Pay ${html(trim(request.amount))} USDC`) : html(STATUS[now]?.[0] ?? now)}</button>
      <div class="card" id="progress" hidden><p class="stage" data-testid="stage"></p></div>`;
    document.getElementById("pay")!.addEventListener("click", async (event) => {
      const button = event.target as HTMLButtonElement;
      button.disabled = true;
      const progress = document.getElementById("progress")!;
      progress.hidden = false;
      const stage = progress.querySelector(".stage")!;
      follow(pay, stage);
      try {
        const paid = await pay.pay(id);
        stage.textContent = "Payment sent. Confirming…";
        for (let attempt = 0; attempt < 60 && (await status(id)) !== "paid"; attempt++) await new Promise((resolve) => setTimeout(resolve, 3000));
        const done = (await status(id)) === "paid";
        progress.innerHTML = `<p class="stage ${done ? "ok" : ""}" data-testid="paid">${done ? "Paid" : "Payment sent. The confirmation is on its way."}</p>
          <details><summary>Details</summary><p data-testid="paid-tx">${html(paid.transaction)}</p></details>`;
        button.hidden = true;
      } catch (error) {
        button.disabled = false;
        showError(error);
      }
    });
  } catch (error) {
    showError(error);
  }
}

/** Checks a proof of payment with no account. */
async function renderVerify(bundle: ReceiptBundle) {
  app.innerHTML = `<h1>Proof of payment</h1><div class="card"><p class="muted" data-testid="verify-stage">Checking…</p></div>`;
  try {
    const spp = await import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);
    const check = await PrivatePay.verifyReceipt({ service: SERVICE, spp, circuitsBaseUrl: `${location.origin}/spp/dist/circuits/` }, bundle);
    const { receipt, selective } = check;
    if (!receipt) {
      app.innerHTML = `<h1>Proof of payment</h1><div class="card"><p class="stage" data-testid="verify-result">This proof is not valid</p><p class="muted small">It was changed or was not issued by the network.</p></div>`;
      return;
    }
    const proved = !!selective && selective.proof && selective.context && selective.root && selective.mismatches.length === 0;
    const failed = !!selective && (!selective.proof || !selective.context || selective.mismatches.length > 0);
    app.innerHTML = `
      <h1>Proof of payment</h1>
      <div class="card">
        <p class="muted">Amount</p>
        <p class="amount" data-testid="verify-amount">${html(trim(receipt.amount))} USDC</p>
        <div class="row"><span class="muted">Paid to</span><strong data-testid="verify-payee">${html(receipt.payeeName)}</strong></div>
        <div class="row"><span class="muted">Reference</span><span>${html(receipt.reference)}</span></div>
        <div class="row"><span class="muted">Date</span><span>${html(new Date(receipt.paidAt).toLocaleString())}</span></div>
        <p class="stage ${failed ? "" : "ok"}" data-testid="verify-result">${failed ? "This proof is not valid" : "Payment confirmed"}</p>
        <div class="row"><span class="muted">Confirmed by the network</span><span data-testid="verify-network">Yes</span></div>
        <div class="row"><span class="muted">Confirmed by the receiver</span><span data-testid="verify-selective">${proved ? "Yes" : failed ? "No" : "Not available"}</span></div>
        <details><summary>Verification details</summary><p class="small">Request ${html(receipt.request)}</p><p class="small">Transaction ${html(receipt.transaction)}</p></details>
      </div>`;
  } catch (error) {
    showError(error);
  }
}

/** Proof links open #/verify/<proof>, payment links #/pay/<id>; everything else is home. */
async function route() {
  const receipts = readReceiptLink(location.hash);
  if (receipts) return renderVerify(receipts);
  const saved = load();
  if (!saved) return renderCreate();
  if (!saved.ready) return renderActivate();
  const paying = /^#\/pay\/([0-9a-f]{64})$/.exec(location.hash);
  return paying ? renderPay(paying[1]) : renderHome();
}

window.addEventListener("hashchange", () => void route());
void route();
