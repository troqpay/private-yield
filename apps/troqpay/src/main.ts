// TroqPay on the Umbu network: a business opens its account, asks for
// payments and pays what it is asked. Everything goes through the SDK
// package; the screens speak of money, never of how it moves. A charge sent to
// this account's Umbu tag shows under "Requests for you" and is paid with
// Umbu after the customer approves it; a payment link from any member app can
// also be pasted here.
import { Keypair } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { keypairWallet, parseTag, Umbu, UmbuError, type ReceiptBundle, readReceiptLink, type SentRequest } from "@umbufi/sdk";

import { requestIdOf } from "./links";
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
  requests: { id: string; link: string; amount: string; reference: string; at?: number; sentTo?: string }[];
  /** Payments made from here, for the activity list. */
  payments?: { id: string; amount: string; payee: string; reference: string; at: number; confirmed: boolean }[];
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

// Icons from Lucide (ISC license, lucide.dev), the set the TroqPay App uses.
const ICONS = {
  in: '<path d="M17 7 7 17"/><path d="M17 17H7V7"/>',
  out: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  charge: '<rect width="5" height="5" x="3" y="3" rx="1"/><rect width="5" height="5" x="16" y="3" rx="1"/><rect width="5" height="5" x="3" y="16" rx="1"/><path d="M21 16h-3a2 2 0 0 0-2 2v3"/><path d="M21 21v.01"/><path d="M12 7v3a2 2 0 0 1-2 2H7"/><path d="M3 12h.01"/><path d="M12 3h.01"/><path d="M12 16v.01"/><path d="M16 12h1"/><path d="M21 12v.01"/><path d="M12 21v-1"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  check: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  cross: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
};
const icon = (name: keyof typeof ICONS, extra = "") =>
  `<svg class="icon ${extra}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

const app = document.getElementById("app")!;
const html = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const load = (): Saved | null => JSON.parse(localStorage.getItem(STORE) ?? "null");
const save = (saved: Saved) => localStorage.setItem(STORE, JSON.stringify(saved));
const usdc = (units: bigint) => (Number(units) / 1e7).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const trim = (amount: string) => Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 7 });
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const country = (code: string) => COUNTRIES.find(([c]) => c === code)?.[1] ?? code;
const status = async (id: string) =>
  fetch(new URL(`/v1/requests/${id}`, SERVICE))
    .then((r) => r.json())
    .then((r) => r.status as string, () => "unknown");

let session: Umbu | null = null;
async function connect(saved: Saved) {
  if (session) return session;
  const spp = await import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);
  session = await Umbu.connect({
    service: SERVICE,
    member: MEMBER,
    wallet: keypairWallet(Keypair.fromRawEd25519Seed(Buffer.from(saved.seed, "hex"))),
    spp,
    circuitsBaseUrl: `${location.origin}/spp/dist/circuits/`,
    databaseKey: Buffer.from(saved.databaseKey, "hex"),
  });
  return session;
}
const follow = (pay: Umbu, target: Element) => {
  pay.options.onStage = (text) => (target.textContent = WORDS[text] ?? text);
};

function showError(error: unknown) {
  console.error(error);
  const message = error instanceof UmbuError ? error.message : "Something went wrong. Try again.";
  // The message is escaped by html().
  // nosemgrep: typescript.react.security.audit.react-unsanitized-method.react-unsanitized-method
  app.insertAdjacentHTML("beforeend", `<p class="error" data-testid="error">${html(message)}</p>`);
}

/** The recovery file opens this account in another browser: the wallet's seed and the app's own list. */
const RECOVERY = "umbu-recovery/1";
const randomHex = (size: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(size))).toString("hex");
function saveRecovery() {
  const saved = load()!;
  const file = { format: RECOVERY, app: MEMBER, seed: saved.seed, name: saved.name, country: saved.country, requests: saved.requests, payments: saved.payments ?? [] };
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
    const payments = (Array.isArray(file.payments) ? file.payments : []).filter(
      (item: NonNullable<Saved["payments"]>[number]) =>
        /^[0-9a-f]{64}$/.test(item?.id) && [item.amount, item.payee, item.reference].every((value) => typeof value === "string") && typeof item.at === "number",
    );
    return { seed: file.seed, databaseKey: randomHex(32), name: file.name, country: file.country, ready: false, requests, payments };
  } catch {
    return null;
  }
}
function listenForRestore() {
  document.querySelector<HTMLInputElement>("[data-testid=restore]")!.addEventListener("change", async (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    const restored = file && readRecovery(await file.text());
    if (!restored) return showError(new UmbuError("NotRecoveryFile", "This is not a recovery file."));
    save(restored);
    void route();
  });
}

function renderCreate() {
  app.innerHTML = `
    <h1>Pay and get paid by companies abroad</h1>
    <p class="muted">Open your business account. What you send and receive stays private.</p>
    <form id="create" class="section" style="margin-top: 24px">
      <label class="field">Business name<input name="name" required maxlength="100" autocomplete="organization" data-testid="name"></label>
      <label class="field">Country<select name="country" data-testid="country">${COUNTRIES.map(([code, name]) => `<option value="${code}">${html(name)}</option>`).join("")}</select></label>
      <button class="btn" data-testid="create">Open account</button>
    </form>
    <p class="muted small center">Already have an account? <label class="file">Open it with your recovery file<input type="file" accept=".json,application/json" data-testid="restore" hidden></label></p>`;
  listenForRestore();
  document.getElementById("create")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = new FormData(event.target as HTMLFormElement);
    save({ seed: randomHex(32), databaseKey: randomHex(32), name: String(form.get("name")).trim(), country: String(form.get("country")), ready: false, requests: [] });
    void route();
  });
}

async function renderActivate() {
  const saved = load()!;
  app.innerHTML = `<h1>${html(saved.name)}</h1>
    <div class="progress"><span class="spinner"></span><div><p class="stage" data-testid="stage">Preparing your account</p><p class="muted small">About a minute, only the first time.</p></div></div>`;
  try {
    const pay = await connect(saved);
    follow(pay, app.querySelector(".stage")!);
    await pay.activate();
    save({ ...saved, ready: true });
    await route();
  } catch (error) {
    app.querySelector(".spinner")?.remove();
    showError(error);
    app.insertAdjacentHTML("beforeend", `<button class="btn" id="retry">Try again</button>`);
    document.getElementById("retry")!.addEventListener("click", () => void renderActivate());
  }
}

/** A payment link in the activity list: what it asks, its state and what to do with it. */
function requestRow(item: Saved["requests"][number], now: string) {
  const paid = now === "paid";
  const meta = [STATUS[now]?.[0], item.sentTo ? `Sent to @${item.sentTo}` : "Payment link"].filter(Boolean).join(" · ");
  const actions = paid
    ? `<div class="receipt"><button type="button" class="pill small" data-receipt="${item.id}" data-testid="receipt">${icon("shield")}Share proof of payment</button></div>`
    : `<div class="link"><input readonly value="${html(item.link)}" aria-label="Payment link" data-testid="link"><button type="button" class="pill small" data-copy="${html(item.link)}">${icon("copy")}Copy</button></div>`;
  return `<li>
    <div class="item-row">
      <span class="item-icon">${icon("in")}</span>
      <span><span class="item-title">${html(item.reference)}</span><span class="item-meta">${html(meta)}</span></span>
      <span class="item-amount ${paid ? "in" : ""}">${paid ? "+" : ""}${html(trim(item.amount))} USDC</span>
    </div>
    <div class="item-actions">${actions}</div>
  </li>`;
}

/** A request a payee sent to this account's tag, waiting for the customer's approval. */
const sentRow = (item: SentRequest) => `<li data-testid="sent-request">
    <div class="item-row">
      <span class="item-icon">${icon("out")}</span>
      <span><span class="item-title">${html(item.request.payee.name)}</span><span class="item-meta">${html(item.request.reference)}${item.newContact ? ` · <span class="chip" data-testid="new-contact">New contact</span>` : ""}</span></span>
      <span class="item-amount">${html(trim(item.request.amount))} USDC</span>
    </div>
    <div class="item-actions"><a class="pill small primary" href="#/pay/${item.id}" data-testid="review">Review</a></div>
  </li>`;

/** A payment made from here. */
const paymentRow = (item: NonNullable<Saved["payments"]>[number]) => `<li>
    <div class="item-row">
      <span class="item-icon">${icon("out")}</span>
      <span><span class="item-title">${html(item.payee)}</span><span class="item-meta">${item.confirmed ? "Paid" : "Sent"} · ${html(item.reference)}</span></span>
      <span class="item-amount">−${html(trim(item.amount))} USDC</span>
    </div>
  </li>`;

async function renderHome() {
  const saved = load()!;
  app.innerHTML = `
    <section class="hero" aria-labelledby="balance-label">
      <p class="label" id="balance-label">Total balance</p>
      <div class="hero-row">
        <p class="balance"><span class="value" data-testid="balance">…</span><span class="dots" aria-hidden="true">••••••</span></p>
        <label class="eye"><input type="checkbox" aria-label="Hide balance">${icon("eyeOff", "hidden")}${icon("eye", "shown")}</label>
      </div>
      <p class="note" data-testid="private"></p>
    </section>
    <nav class="actions" aria-label="Actions">
      <button type="button" class="pill primary" id="charge">${icon("charge")}Charge</button>
      <button type="button" class="pill" id="pay-action" data-testid="pay-action">${icon("out")}Pay</button>
      <button type="button" class="pill" id="recovery" data-testid="recovery">${icon("download")}Recovery file</button>
    </nav>
    <section class="section" id="tag-box" data-testid="tag-box"></section>
    <section class="section" id="sent" hidden>
      <h2>Requests for you</h2>
      <ul class="activity" id="sent-list"></ul>
    </section>
    <form id="pay-link" class="section">
      <h2>Pay a link</h2>
      <label class="field">Payment link<input name="link" required autocomplete="off" placeholder="Paste the link you got" data-testid="pay-link"></label>
      <button class="btn" data-testid="open-link">Open</button>
    </form>
    <form id="request" class="section">
      <h2>New charge</h2>
      <label class="field">Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" placeholder="0.00" data-testid="amount"></label>
      <div class="fields">
        <label class="field">Reference<input name="reference" required maxlength="64" placeholder="Invoice number" data-testid="reference"></label>
        <label class="field">Valid for<select name="days" data-testid="days"><option value="1">1 day</option><option value="7" selected>7 days</option><option value="30">30 days</option></select></label>
      </div>
      <label class="field">Who pays (optional)<input name="to" autocomplete="off" placeholder="@their-umbu-tag" data-testid="to"></label>
      <button class="btn" data-testid="send-request">Create charge</button>
    </form>
    <section class="section">
      <h2>Recent activity</h2>
      <ul class="activity" id="links"></ul>
    </section>
    <p class="muted small">The recovery file opens this account in another browser. Keep it safe: anyone with it can use the account.</p>`;
  document.getElementById("recovery")!.addEventListener("click", saveRecovery);
  document.getElementById("pay-action")!.addEventListener("click", () => {
    const link = document.querySelector<HTMLInputElement>("[data-testid=pay-link]")!;
    link.scrollIntoView({ behavior: "smooth", block: "center" });
    link.focus({ preventScroll: true });
  });
  document.getElementById("pay-link")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = requestIdOf(String(new FormData(event.target as HTMLFormElement).get("link")));
    if (!id) return showError(new UmbuError("NotPaymentLink", "This is not a payment link."));
    location.hash = `#/pay/${id}`;
  });
  document.getElementById("charge")!.addEventListener("click", () => {
    const amount = document.querySelector<HTMLInputElement>("[data-testid=amount]")!;
    amount.scrollIntoView({ behavior: "smooth", block: "center" });
    amount.focus({ preventScroll: true });
  });
  const pay = await connect(saved);
  const tagBox = document.getElementById("tag-box")!;
  const drawTag = (tag: string | null) => {
    if (tag) {
      tagBox.innerHTML = `<h2>Your Umbu tag</h2><div class="link"><input readonly value="@${html(tag)}" aria-label="Your Umbu tag" data-testid="my-tag"><button type="button" class="pill small" id="copy-tag">${icon("copy")}Copy</button></div>
        <p class="muted small">Anyone you work with can send you a charge with it. It does not show your name or your account.</p>`;
      const copy = document.getElementById("copy-tag")!;
      copy.addEventListener("click", () => void navigator.clipboard.writeText(`@${tag}`).then(() => (copy.lastChild!.textContent = "Copied")));
      return;
    }
    tagBox.innerHTML = `<form id="tag-form"><h2>Choose your Umbu tag</h2>
        <label class="field">Umbu tag<input name="tag" required autocomplete="off" placeholder="@yourbusiness" data-testid="tag-input"></label>
        <p class="muted small">Share it so others can send you a charge. Letters, numbers and _, no phone or document number.</p>
        <button class="btn" data-testid="tag-save">Save tag</button></form>`;
    document.getElementById("tag-form")!.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = (event.target as HTMLFormElement).querySelector("button")!;
      button.disabled = true;
      try {
        drawTag(await pay.tag.set(String(new FormData(event.target as HTMLFormElement).get("tag"))));
      } catch (error) {
        button.disabled = false;
        showError(error instanceof UmbuError && error.code === "TagTaken" ? new UmbuError("TagTaken", "This tag is taken. Try another one.") : error);
      }
    });
  };
  pay.tag.get().then(drawTag, () => drawTag(null));
  const sent = document.getElementById("sent")!;
  const drawSent = async () => {
    const waiting = await pay.requests.inbox().catch(() => null);
    if (!waiting || !document.body.contains(sent)) return;
    sent.hidden = waiting.length === 0;
    document.getElementById("sent-list")!.innerHTML = waiting.map(sentRow).join("");
  };
  void drawSent();
  // New charges show while this screen is open.
  const polling = setInterval(() => (document.body.contains(sent) ? void drawSent() : clearInterval(polling)), 5000);
  const links = document.getElementById("links")!;
  const drawLinks = async () => {
    const now = load()!;
    const requests = await Promise.all(now.requests.map(async (item) => ({ at: item.at ?? 0, row: requestRow(item, await status(item.id)) })));
    const rows = [...requests, ...(now.payments ?? []).map((item) => ({ at: item.at, row: paymentRow(item) }))].sort((a, b) => b.at - a.at);
    links.innerHTML = rows.length
      ? rows.map((item) => item.row).join("")
      : `<li class="empty"><p class="muted">No activity yet. Payment links you create and payments you make show here.</p></li>`;
    links.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) =>
      button.addEventListener("click", () => void navigator.clipboard.writeText(button.dataset.copy!).then(() => (button.lastChild!.textContent = "Copied"))),
    );
    links.querySelectorAll<HTMLButtonElement>("[data-receipt]").forEach((button) =>
      button.addEventListener("click", async () => {
        button.disabled = true;
        button.lastChild!.textContent = "Preparing the proof…";
        try {
          const { link } = await pay.receipts.share(button.dataset.receipt!, `${location.origin}/`);
          button.parentElement!.innerHTML = `<p class="muted small">Anyone with this link can check the payment. It shows only this payment.</p>
            <div class="link" style="margin-top: 6px"><input readonly value="${html(link)}" aria-label="Proof of payment link" data-testid="receipt-link"><button type="button" class="pill small" data-copy-receipt>${icon("copy")}Copy</button></div>`;
          const copy = links.querySelector<HTMLButtonElement>("[data-copy-receipt]")!;
          copy.addEventListener("click", () => void navigator.clipboard.writeText(link).then(() => (copy.lastChild!.textContent = "Copied")));
        } catch (error) {
          button.disabled = false;
          button.lastChild!.textContent = "Share proof of payment";
          showError(error);
        }
      }),
    );
  };
  void drawLinks();
  pay.balance().then(
    ({ usdc: kept, cash }) => {
      document.querySelector("[data-testid=balance]")!.textContent = `${usdc(kept + cash)} USDC`;
      if (kept > 0n) document.querySelector("[data-testid=private]")!.innerHTML = `${icon("shield")}<span>${html(usdc(kept))} USDC in your private balance</span>`;
    },
    () => (document.querySelector("[data-testid=balance]")!.textContent = "—"),
  );
  document.getElementById("request")!.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target as HTMLFormElement);
    const button = (event.target as HTMLFormElement).querySelector("button")!;
    const to = String(form.get("to") ?? "").trim();
    if (to && !parseTag(to)) return showError(new UmbuError("BadTag", "This is not an Umbu tag. It looks like @name."));
    button.disabled = true;
    try {
      const created = await pay.requests.create({
        amount: String(form.get("amount")),
        reference: String(form.get("reference")).trim(),
        expiresIn: Number(form.get("days")) * 86_400,
        payee: { name: saved.name, country: saved.country },
      });
      const request: Saved["requests"][number] = { id: created.id, link: created.link, amount: created.signed.request.amount, reference: created.signed.request.reference, at: Date.now() };
      save({ ...load()!, requests: [request, ...load()!.requests] });
      (event.target as HTMLFormElement).reset();
      // The charge exists with its link; sending it is one more step that can fail on its own.
      if (to) {
        try {
          request.sentTo = await pay.requests.send(created.id, to);
          const now = load()!;
          save({ ...now, requests: now.requests.map((item) => (item.id === created.id ? request : item)) });
        } catch (error) {
          showError(error instanceof UmbuError && error.code === "UnknownTag" ? new UmbuError("UnknownTag", `No one has the tag ${to}. The charge was created; share its link instead.`) : error);
        }
      }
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
  app.innerHTML = `<a class="back" href="#/">${icon("back")}Home</a><div class="progress"><span class="spinner"></span><p class="stage">Opening the payment link…</p></div>`;
  try {
    const pay = await connect(saved);
    const { request, status: now } = await pay.requests.open(id);
    const payable = now === "open" || now === "paying";
    const amount = trim(request.amount);
    // A charge sent to this account's tag can be declined; one from a payee never paid before says so.
    const sentHere = (await pay.requests.inbox().catch(() => [])).find((item) => item.id === id);
    app.innerHTML = `
      <a class="back" href="#/">${icon("back")}Home</a>
      <h1>Pay ${html(request.payee.name)}</h1>
      <section class="hero"><p class="label">Amount</p><div class="hero-row"><p class="balance" data-testid="pay-amount">${html(amount)} USDC</p></div></section>
      <dl class="summary">
        <div><dt>To</dt><dd data-testid="pay-payee">${html(request.payee.name)}</dd></div>
        <div><dt>Country</dt><dd>${html(country(request.payee.country))}</dd></div>
        <div><dt>Reference</dt><dd>${html(request.reference)}</dd></div>
        <div><dt>Valid until</dt><dd>${html(when(request.expiresAt))}</dd></div>
      </dl>
      ${sentHere?.newContact ? `<p class="notice" data-testid="new-contact-note">You have not paid ${html(request.payee.name)} before. Pay only if you expected this charge.</p>` : ""}
      <button class="btn" id="pay" data-testid="pay" ${payable ? "" : "disabled"}>${payable ? (pay.unfinished(id) ? "Finish the payment" : "Pay with Umbu") : html(STATUS[now]?.[0] ?? now)}</button>
      ${sentHere && payable ? `<div class="actions decline"><button type="button" class="pill" id="decline" data-testid="decline">Decline</button><button type="button" class="pill" id="block" data-testid="block">Decline and block</button></div>` : ""}
      <div class="progress" id="progress" hidden><span class="spinner"></span><p class="stage" data-testid="stage"></p></div>`;
    for (const [button, block] of [["decline", false], ["block", true]] as const)
      document.getElementById(button)?.addEventListener("click", async () => {
        try {
          await pay.requests.decline(id, { block });
          location.hash = "#/";
        } catch (error) {
          showError(error);
        }
      });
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
        const done = await pay.confirm(id);
        const kept = load()!;
        const made = { id, amount: request.amount, payee: request.payee.name, reference: request.reference, at: Date.now(), confirmed: done };
        save({ ...kept, payments: [made, ...(kept.payments ?? []).filter((item) => item.id !== id)] });
        progress.outerHTML = `<div class="done">${icon(done ? "check" : "shield")}<div><p class="stage" data-testid="paid">${done ? "Paid" : "Payment sent. The confirmation is on its way."}</p>
          <details><summary>Details</summary><p data-testid="paid-tx">${html(paid.transaction)}</p></details></div></div>`;
        button.hidden = true;
        document.querySelector(".decline")?.remove();
      } catch (error) {
        button.disabled = false;
        progress.hidden = true;
        showError(error);
      }
    });
  } catch (error) {
    app.querySelector(".progress")?.remove();
    showError(error);
  }
}

/** Checks a proof of payment with no account. */
async function renderVerify(bundle: ReceiptBundle) {
  app.innerHTML = `<h1>Proof of payment</h1><div class="progress"><span class="spinner"></span><p class="stage" data-testid="verify-stage">Checking…</p></div>`;
  try {
    const spp = await import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);
    const check = await Umbu.verifyReceipt({ service: SERVICE, spp, circuitsBaseUrl: `${location.origin}/spp/dist/circuits/` }, bundle);
    const { receipt, selective } = check;
    if (!receipt) {
      app.innerHTML = `<h1>Proof of payment</h1><div class="verdict bad">${icon("cross")}<span data-testid="verify-result">This proof is not valid</span></div><p class="muted">It was changed or was not issued by the network.</p>`;
      return;
    }
    const proved = !!selective && selective.proof && selective.context && selective.root && selective.mismatches.length === 0;
    const failed = !!selective && (!selective.proof || !selective.context || selective.mismatches.length > 0);
    app.innerHTML = `
      <h1>Proof of payment</h1>
      <div class="verdict ${failed ? "bad" : ""}">${icon(failed ? "cross" : "check")}<span data-testid="verify-result">${failed ? "This proof is not valid" : "Payment confirmed"}</span></div>
      <section class="hero"><p class="label">Amount</p><div class="hero-row"><p class="balance" data-testid="verify-amount">${html(trim(receipt.amount))} USDC</p></div></section>
      <dl class="summary">
        <div><dt>Paid to</dt><dd data-testid="verify-payee">${html(receipt.payeeName)}</dd></div>
        <div><dt>Reference</dt><dd>${html(receipt.reference)}</dd></div>
        <div><dt>Date</dt><dd>${html(when(receipt.paidAt))}</dd></div>
        <div><dt>Confirmed by the network</dt><dd data-testid="verify-network">Yes</dd></div>
        <div><dt>Confirmed by the receiver</dt><dd data-testid="verify-selective">${proved ? "Yes" : failed ? "No" : "Not available"}</dd></div>
      </dl>
      <details><summary>Verification details</summary><p>Request ${html(receipt.request)}</p><p>Transaction ${html(receipt.transaction)}</p></details>`;
  } catch (error) {
    app.querySelector(".progress")?.remove();
    showError(error);
  }
}

/** Proof links open #/verify/<proof>, payment links #/pay/<id>; everything else is home. */
async function route() {
  const receipts = readReceiptLink(location.hash);
  if (receipts) return renderVerify(receipts);
  const saved = load();
  const who = document.getElementById("who")!;
  who.hidden = !saved;
  if (saved) who.textContent = saved.name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!.toUpperCase()).join("");
  if (!saved) return renderCreate();
  if (!saved.ready) return renderActivate();
  const paying = /^#\/pay\/([0-9a-f]{64})$/.exec(location.hash);
  return paying ? renderPay(paying[1]) : renderHome();
}

window.addEventListener("hashchange", () => void route());
void route();
