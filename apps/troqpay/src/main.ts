// TroqPay on the Umbu network: a business opens its account, asks for
// payments and pays what it is asked. Everything goes through the SDK
// package; the screens speak of money, never of how it moves. The home follows
// the TroqPay App: what waits for the customer on top (charges sent to its Umbu
// tag, paid with Umbu only after it approves them), then the balance, the
// actions and the activity. Each action opens its own screen; a payment link
// from any member app can also be pasted under Pay.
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
  at: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>',
  alert: '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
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
/**
 * The last balance this browser read, shown at once on the next visit while
 * the private balance syncs (a couple of seconds), then replaced. Kept apart
 * from the account, so it never goes in the recovery file.
 */
const SEEN = `${STORE}-balance`;
const accountOf = (saved: Saved) => Keypair.fromRawEd25519Seed(Buffer.from(saved.seed, "hex")).publicKey();
function lastBalance(saved: Saved): { kept: bigint; cash: bigint } | null {
  try {
    const seen = JSON.parse(localStorage.getItem(SEEN) ?? "null") as { account: string; kept: string; cash: string } | null;
    return seen && seen.account === accountOf(saved) ? { kept: BigInt(seen.kept), cash: BigInt(seen.cash) } : null;
  } catch {
    return null;
  }
}
const rememberBalance = (saved: Saved, kept: bigint, cash: bigint) =>
  localStorage.setItem(SEEN, JSON.stringify({ account: accountOf(saved), kept: String(kept), cash: String(cash) }));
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
/** Writes into an element of the screen, if the customer has not left it meanwhile. */
const setText = (selector: string, text: string) => {
  const element = document.querySelector(selector);
  if (element) element.textContent = text;
};

/** Less than this outside the private balance is not worth a move: the pool takes a fee and wants 1 share at least. */
const MIN_ADD = 20_000_000n;
/** "12.5" to 125_000_000n: the field's pattern allows up to 7 decimals. */
const unitsOf = (text: string) => {
  const [whole, part = ""] = text.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(part.padEnd(7, "0"));
};
/** The tasks list shows while one of its rows does. */
const showTasks = () => {
  const list = document.getElementById("tasks");
  if (list) list.hidden = !list.querySelector("li:not([hidden])");
};

/** Shows the error next to what failed, replacing the one shown before. */
function showError(error: unknown, where: Element = app) {
  console.error(error);
  const message = error instanceof UmbuError ? error.message : "Something went wrong. Try again.";
  where.querySelector(":scope > .error")?.remove();
  // The message is escaped by html().
  // nosemgrep: typescript.react.security.audit.react-unsanitized-method.react-unsanitized-method
  where.insertAdjacentHTML("beforeend", `<p class="error" data-testid="error">${html(message)}</p>`);
}

/** Copy buttons carry what they copy; their last text node says so. */
function copyButtons(root: ParentNode) {
  root.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) =>
    button.addEventListener("click", () => void navigator.clipboard.writeText(button.dataset.copy!).then(() => (button.lastChild!.textContent = "Copied"))),
  );
}

/** Charges sent to this account's tag, kept fresh while the list is on screen. */
function watchInbox(pay: Umbu, list: HTMLElement, draw: (waiting: SentRequest[]) => void) {
  const refresh = async () => {
    const waiting = await pay.requests.inbox().catch(() => null);
    if (waiting && document.body.contains(list)) draw(waiting);
  };
  void refresh();
  const polling = setInterval(() => (document.body.contains(list) ? void refresh() : clearInterval(polling)), 5000);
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

/** A charge in the activity list: what it asks, its state and what to do with it. */
function requestRow(item: Saved["requests"][number], now: string) {
  const paid = now === "paid";
  const meta = [STATUS[now]?.[0], item.sentTo ? `Sent to @${item.sentTo}` : "Payment link"].filter(Boolean).join(" · ");
  const actions = paid
    ? `<div class="receipt"><button type="button" class="pill small" data-receipt="${item.id}" data-testid="receipt">${icon("shield")}Share proof of payment</button></div>`
    : now === "open"
      ? `<button type="button" class="pill small" data-copy="${html(item.link)}" data-testid="copy-link">${icon("copy")}Copy link</button>`
      : "";
  return `<li>
    <div class="item-row">
      <span class="item-icon">${icon("in")}</span>
      <span><span class="item-title">${html(item.reference)}</span><span class="item-meta">${html(meta)}</span></span>
      <span class="item-amount ${paid ? "in" : ""}">${paid ? "+" : ""}${html(trim(item.amount))} USDC</span>
    </div>
    ${actions ? `<div class="item-actions">${actions}</div>` : ""}
  </li>`;
}

/** A charge a payee sent to this account's tag, waiting for the customer's approval. */
const sentRow = (item: SentRequest) => `<li data-testid="sent-request">
    <div class="item-row">
      <span class="item-icon">${icon("out")}</span>
      <span><span class="item-title">${html(item.request.payee.name)}</span><span class="item-meta">${html(item.request.reference)}${item.newContact ? ` · <span class="chip" data-testid="new-contact">New contact</span>` : ""}</span></span>
      <span class="item-amount">${html(trim(item.request.amount))} USDC</span>
    </div>
    <div class="item-actions"><a class="pill small" href="#/pay/${item.id}" data-testid="review">Review</a></div>
  </li>`;
const nothingToPay = `<li class="empty"><p class="muted">Nothing to pay. Charges sent to your Umbu tag show here.</p></li>`;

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
    <ul class="activity tasks" id="tasks" hidden>
      <li id="add-task" data-testid="add-task" hidden>
        <div class="item-row">
          <span class="item-icon">${icon("shield")}</span>
          <span><span class="item-title">Add your balance to Umbu</span><span class="item-meta" id="add-meta">It stays private and invested until you pay.</span></span>
          <span></span>
        </div>
        <div class="item-actions"><a class="pill small" href="#/add" data-testid="add-start">Add</a></div>
      </li>
      <li id="tag-task" data-testid="tag-task" hidden>
        <div class="item-row">
          <span class="item-icon">${icon("at")}</span>
          <span><span class="item-title">Choose your Umbu tag</span><span class="item-meta">Charges sent to it come here for your approval.</span></span>
          <span></span>
        </div>
        <div class="item-actions"><a class="pill small" href="#/account" data-testid="choose-tag">Choose</a></div>
      </li>
    </ul>
    <section class="section" id="sent" hidden aria-labelledby="sent-label">
      <h2 id="sent-label">Charges to pay</h2>
      <ul class="activity" id="sent-list"></ul>
    </section>
    <section class="hero" aria-labelledby="balance-label">
      <p class="label" id="balance-label">Total balance</p>
      <div class="hero-row">
        <p class="balance"><span class="value" data-testid="balance" aria-busy="true">…</span><span class="dots" aria-hidden="true">••••••</span></p>
        <label class="eye"><input type="checkbox" aria-label="Hide balance">${icon("eyeOff", "hidden")}${icon("eye", "shown")}</label>
      </div>
      <p class="note" data-testid="private"></p>
    </section>
    <nav class="actions" aria-label="Actions">
      <a class="pill primary" href="#/charge" data-testid="charge">${icon("charge")}Charge</a>
      <a class="pill" href="#/pay" data-testid="pay-action">${icon("out")}Pay</a>
    </nav>
    <section class="section">
      <h2>Recent activity</h2>
      <ul class="activity" id="links"></ul>
    </section>`;
  // The remembered balance stays marked busy until the fresh one replaces it.
  const drawBalance = (kept: bigint, cash: bigint, fresh: boolean) => {
    setText("[data-testid=balance]", `${usdc(kept + cash)} USDC`);
    if (fresh) document.querySelector("[data-testid=balance]")?.removeAttribute("aria-busy");
    const note = document.querySelector("[data-testid=private]");
    if (note) note.innerHTML = kept > 0n ? `${icon("shield")}<span>${html(usdc(kept))} USDC in your private balance</span>` : "";
    // Money outside the private balance waits on top, with a way in.
    const task = document.getElementById("add-task");
    if (task) task.hidden = cash < MIN_ADD;
    setText("#add-meta", `${usdc(cash)} USDC. It stays private and invested until you pay.`);
    showTasks();
  };
  const seen = lastBalance(saved);
  if (seen) drawBalance(seen.kept, seen.cash, false);
  const pay = await connect(saved);
  pay.balance().then(
    ({ usdc: kept, cash }) => {
      drawBalance(kept, cash, true);
      rememberBalance(saved, kept, cash);
    },
    () => {
      if (!seen) setText("[data-testid=balance]", "—");
      document.querySelector("[data-testid=balance]")?.removeAttribute("aria-busy");
    },
  );
  pay.tag.get().then(
    (tag) => {
      const task = document.getElementById("tag-task");
      if (task) task.hidden = !!tag;
      showTasks();
    },
    () => {},
  );
  const sent = document.getElementById("sent")!;
  const sentList = document.getElementById("sent-list")!;
  watchInbox(pay, sentList, (waiting) => {
    sent.hidden = waiting.length === 0;
    sentList.innerHTML = waiting.map(sentRow).join("");
  });
  const links = document.getElementById("links")!;
  const now = load()!;
  const requests = await Promise.all(now.requests.map(async (item) => ({ at: item.at ?? 0, row: requestRow(item, await status(item.id)) })));
  const rows = [...requests, ...(now.payments ?? []).map((item) => ({ at: item.at, row: paymentRow(item) }))].sort((a, b) => b.at - a.at);
  links.innerHTML = rows.length
    ? rows.map((item) => item.row).join("")
    : `<li class="empty"><p class="muted">No activity yet. Charges you create and payments you make show here.</p></li>`;
  copyButtons(links);
  links.querySelectorAll<HTMLButtonElement>("[data-receipt]").forEach((button) =>
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.lastChild!.textContent = "Preparing the proof…";
      try {
        const { link } = await pay.receipts.share(button.dataset.receipt!, `${location.origin}/`);
        const box = button.parentElement!;
        box.innerHTML = `<p class="muted small">Anyone with this link can check the payment. It shows only this payment.</p>
          <div class="link" style="margin-top: 6px"><input readonly value="${html(link)}" aria-label="Proof of payment link" data-testid="receipt-link"><button type="button" class="pill small" data-copy="${html(link)}">${icon("copy")}Copy</button></div>`;
        copyButtons(box);
      } catch (error) {
        button.disabled = false;
        button.lastChild!.textContent = "Share proof of payment";
        showError(error);
      }
    }),
  );
}

/** A new charge: sent to the payer's Umbu tag, or a link to share. */
function renderCharge() {
  const saved = load()!;
  app.innerHTML = `
    <a class="back" href="#/">${icon("back")}Home</a>
    <h1>New charge</h1>
    <form id="request" class="section form">
      <label class="field">Who pays<input name="to" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="@their_tag" data-testid="to"><span class="hint">Optional. Without it, you get a link to share.</span></label>
      <label class="field">Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" placeholder="0.00" data-testid="amount"></label>
      <div class="fields">
        <label class="field">Reference<input name="reference" required maxlength="64" placeholder="Invoice number" data-testid="reference"></label>
        <label class="field">Valid for<select name="days" data-testid="days"><option value="1">1 day</option><option value="7" selected>7 days</option><option value="30">30 days</option></select></label>
      </div>
      <button class="btn" data-testid="send-request">Create link</button>
    </form>`;
  const form = document.getElementById("request") as HTMLFormElement;
  const to = form.querySelector<HTMLInputElement>("[name=to]")!;
  const button = form.querySelector("button")!;
  to.addEventListener("input", () => (button.textContent = to.value.trim() ? "Send charge" : "Create link"));
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    const tag = String(values.get("to") ?? "").trim();
    if (tag && !parseTag(tag)) return showError(new UmbuError("BadTag", "This is not an Umbu tag. It looks like @name."), form);
    button.disabled = true;
    try {
      const pay = await connect(saved);
      const created = await pay.requests.create({
        amount: String(values.get("amount")),
        reference: String(values.get("reference")).trim(),
        expiresIn: Number(values.get("days")) * 86_400,
        payee: { name: saved.name, country: saved.country },
      });
      const request: Saved["requests"][number] = { id: created.id, link: created.link, amount: created.signed.request.amount, reference: created.signed.request.reference, at: Date.now() };
      save({ ...load()!, requests: [request, ...load()!.requests] });
      // The charge exists with its link; sending it is one more step that can fail on its own.
      let problem = "";
      if (tag) {
        try {
          request.sentTo = await pay.requests.send(created.id, tag);
          const now = load()!;
          save({ ...now, requests: now.requests.map((item) => (item.id === created.id ? request : item)) });
        } catch (error) {
          problem =
            error instanceof UmbuError && error.code === "UnknownTag"
              ? `No one has the tag @${parseTag(tag)}. Share the link instead.`
              : "The charge could not be sent. Share the link instead.";
        }
      }
      showCharge(request, problem);
    } catch (error) {
      button.disabled = false;
      showError(error, form);
    }
  });
}

function showCharge(request: Saved["requests"][number], problem: string) {
  const link = `<div class="link"><input readonly value="${html(request.link)}" aria-label="Payment link" data-testid="link"><button type="button" class="pill small" data-copy="${html(request.link)}">${icon("copy")}Copy</button></div>`;
  const sent = !!request.sentTo;
  app.innerHTML = `
    <section class="success">
      <span class="success-icon ${sent ? "" : "ready"}">${icon(sent ? "check" : "link")}</span>
      <p class="label" data-testid="charge-result">${sent ? "Charge sent" : "Link ready"}</p>
      <p class="balance">${html(trim(request.amount))} USDC</p>
      <p class="muted">${sent ? `To @${html(request.sentTo!)}. They approve it in their own app.` : "Send it to whoever pays. They pay with Umbu, from the app they already use."}</p>
    </section>
    ${problem ? `<p class="notice">${icon("alert")}<span>${html(problem)}</span></p>` : ""}
    ${sent ? `<details class="share"><summary>Share a link instead</summary>${link}</details>` : `<div class="section">${link}</div>`}
    <a class="btn" href="#/" data-testid="done">Done</a>`;
  copyButtons(app);
}

/** Add to Umbu: moves the money outside the private balance into it, all of it unless the customer types less. */
async function renderAdd() {
  const saved = load()!;
  app.innerHTML = `
    <a class="back" href="#/">${icon("back")}Home</a>
    <h1>Add to Umbu</h1>
    <p class="muted subtitle">You pay with Umbu from your private balance. Money there stays private and invested, and money added before you pay is harder to link to the payment.</p>
    <form id="add" class="section form">
      <label class="field">Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" placeholder="0.00" data-testid="add-amount"><span class="hint" id="add-hint">Checking your balance…</span></label>
      <button class="btn" data-testid="add-confirm" disabled>Add to Umbu</button>
    </form>
    <div class="progress" id="progress" hidden><span class="spinner"></span><p class="stage" data-testid="stage"></p></div>`;
  const form = document.getElementById("add") as HTMLFormElement;
  const input = form.querySelector<HTMLInputElement>("[name=amount]")!;
  const button = form.querySelector("button")!;
  try {
    const pay = await connect(saved);
    const { cash } = await pay.balance();
    const all = (Number(cash) / 1e7).toFixed(2);
    input.value = all;
    setText("#add-hint", `${usdc(cash)} USDC is outside your private balance.`);
    button.disabled = cash < MIN_ADD;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const typed = input.value.trim();
      // The amount shown is rounded: left as it is, everything goes in.
      const amount = typed === all ? undefined : unitsOf(typed);
      if (amount !== undefined && (amount < MIN_ADD || amount > cash)) return showError(new UmbuError("BadAmount", `Add between ${usdc(MIN_ADD)} and ${usdc(cash)} USDC.`), form);
      form.hidden = true;
      const progress = document.getElementById("progress")!;
      progress.hidden = false;
      follow(pay, progress.querySelector(".stage")!);
      try {
        const { added } = await pay.add(amount);
        app.innerHTML = `
          <section class="success">
            <span class="success-icon">${icon("shield")}</span>
            <p class="label" data-testid="added">Added to Umbu</p>
            <p class="balance">${html(usdc(added))} USDC</p>
            <p class="muted">It is in your private balance now. Payments you make with Umbu come from it.</p>
          </section>
          <a class="btn" href="#/" data-testid="done">Done</a>`;
      } catch (error) {
        progress.hidden = true;
        form.hidden = false;
        showError(error, form);
      }
    });
  } catch (error) {
    showError(error, form);
  }
}

/** Pay: the charges sent to this account's tag, and any payment link pasted here. */
async function renderPayHub() {
  const saved = load()!;
  app.innerHTML = `
    <a class="back" href="#/">${icon("back")}Home</a>
    <h1>Pay</h1>
    <section class="section">
      <h2>Charges to pay</h2>
      <ul class="activity" id="sent-list"><li class="empty"><p class="muted">Loading…</p></li></ul>
    </section>
    <form id="pay-link" class="section">
      <h2>Have a payment link?</h2>
      <label class="field">Payment link<input name="link" required autocomplete="off" placeholder="Paste the link you got" data-testid="pay-link"></label>
      <button class="btn secondary" data-testid="open-link">Open</button>
    </form>`;
  const form = document.getElementById("pay-link") as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = requestIdOf(String(new FormData(form).get("link")));
    if (!id) return showError(new UmbuError("NotPaymentLink", "This is not a payment link."), form);
    location.hash = `#/pay/${id}`;
  });
  const pay = await connect(saved);
  const list = document.getElementById("sent-list")!;
  watchInbox(pay, list, (waiting) => (list.innerHTML = waiting.length ? waiting.map(sentRow).join("") : nothingToPay));
}

/** The account: its Umbu tag and the recovery file. */
async function renderAccount() {
  const saved = load()!;
  app.innerHTML = `
    <a class="back" href="#/">${icon("back")}Home</a>
    <h1>${html(saved.name)}</h1>
    <p class="muted subtitle">${html(country(saved.country))}</p>
    <section class="section account" id="tag-box" data-testid="tag-box"><h2>Your Umbu tag</h2><p class="muted">Loading…</p></section>
    <section class="section">
      <h2>Recovery file</h2>
      <p class="muted small">Opens this account in another browser. Keep it safe: anyone with it can use the account.</p>
      <button type="button" class="pill" id="recovery" data-testid="recovery">${icon("download")}Download recovery file</button>
    </section>`;
  document.getElementById("recovery")!.addEventListener("click", saveRecovery);
  const pay = await connect(saved);
  const tagBox = document.getElementById("tag-box")!;
  const why = "Give it to whoever charges you: their charges come to this app for your approval. It never shows your name or account.";
  const drawTag = (tag: string | null) => {
    if (!document.body.contains(tagBox)) return;
    if (tag) {
      tagBox.innerHTML = `<h2>Your Umbu tag</h2>
        <div class="tag-row"><p class="tag-value" data-testid="my-tag">@${html(tag)}</p><button type="button" class="pill small" data-copy="@${html(tag)}">${icon("copy")}Copy</button></div>
        <p class="muted small">${why}</p>`;
      copyButtons(tagBox);
      return;
    }
    tagBox.innerHTML = `<form id="tag-form"><h2>Choose your Umbu tag</h2>
        <label class="field">Umbu tag<input name="tag" required autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="@yourname" data-testid="tag-input"></label>
        <p class="muted small">${why}</p>
        <button class="btn" data-testid="tag-save">Save tag</button></form>`;
    const form = document.getElementById("tag-form") as HTMLFormElement;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const button = form.querySelector("button")!;
      button.disabled = true;
      try {
        drawTag(await pay.tag.set(String(new FormData(form).get("tag"))));
      } catch (error) {
        button.disabled = false;
        const code = error instanceof UmbuError ? error.code : "";
        showError(
          code === "TagTaken"
            ? new UmbuError("TagTaken", "This tag is taken. Try another one.")
            : code === "BadTag"
              ? new UmbuError("BadTag", "Use 3 to 20 letters, numbers or _, starting with a letter.")
              : error,
          form,
        );
      }
    });
  };
  pay.tag.get().then(drawTag, () => drawTag(null));
}

async function renderPay(id: string) {
  const saved = load()!;
  app.innerHTML = `<a class="back" href="#/">${icon("back")}Home</a><div class="progress"><span class="spinner"></span><p class="stage">Opening the charge…</p></div>`;
  try {
    const pay = await connect(saved);
    const { request, status: now } = await pay.requests.open(id);
    const payable = now === "open" || now === "paying";
    const amount = trim(request.amount);
    const name = html(request.payee.name);
    // A charge sent to this account's tag can be declined; one from a payee never paid before says so.
    const sentHere = (await pay.requests.inbox().catch(() => [])).find((item) => item.id === id);
    app.innerHTML = `
      <a class="back" href="#/">${icon("back")}Home</a>
      <h1>Pay ${name}</h1>
      <section class="hero"><p class="label">Amount</p><div class="hero-row"><p class="balance" data-testid="pay-amount">${html(amount)} USDC</p></div></section>
      <dl class="summary">
        <div><dt>To</dt><dd data-testid="pay-payee">${name}</dd></div>
        <div><dt>Country</dt><dd>${html(country(request.payee.country))}</dd></div>
        <div><dt>Reference</dt><dd>${html(request.reference)}</dd></div>
        <div><dt>Valid until</dt><dd>${html(when(request.expiresAt))}</dd></div>
        ${payable ? `<div><dt>Fee</dt><dd data-testid="pay-fee">…</dd></div><div id="topup-row" hidden><dt>Added to Umbu first</dt><dd data-testid="pay-topup"></dd></div>` : ""}
      </dl>
      <div id="act">
        ${sentHere?.newContact && payable ? `<p class="notice" data-testid="new-contact-note">${icon("alert")}<span>You have not paid ${name} before. Pay only if you expected this charge.</span></p>` : ""}
        <button class="btn" id="pay" data-testid="pay" ${payable ? "" : "disabled"}>${payable ? (pay.unfinished(id) ? "Finish the payment" : "Pay with Umbu") : html(STATUS[now]?.[0] ?? now)}</button>
        ${sentHere && payable ? `<button type="button" class="text-btn" id="decline" data-testid="decline">Decline</button>` : ""}
      </div>
      <div class="confirm" id="confirm" hidden>
        <p class="stage">Decline this charge?</p>
        <p class="muted small">If you also block ${name}, their charges stop showing here.</p>
        <div class="confirm-actions">
          <button type="button" class="btn secondary" data-testid="decline-confirm">Decline</button>
          <button type="button" class="btn danger" data-testid="block">Decline and block</button>
          <button type="button" class="text-btn" data-testid="decline-cancel">Keep it</button>
        </div>
      </div>
      <div class="progress" id="progress" hidden><span class="spinner"></span><p class="stage" data-testid="stage"></p></div>`;
    const act = document.getElementById("act")!;
    const confirm = document.getElementById("confirm")!;
    // The fee before paying; the button waits for it, so the two never read the pool at once.
    const payButton = document.getElementById("pay") as HTMLButtonElement;
    if (payable && !pay.unfinished(id)) {
      payButton.disabled = true;
      void pay
        .estimate(id)
        .then(
          ({ fee, topUp }) => {
            setText("[data-testid=pay-fee]", `${usdc(fee)} USDC`);
            const row = document.getElementById("topup-row");
            if (row && topUp > 0n) {
              row.hidden = false;
              setText("[data-testid=pay-topup]", `${usdc(topUp)} USDC`);
            }
          },
          () => document.querySelector("[data-testid=pay-fee]")?.parentElement?.setAttribute("hidden", ""),
        )
        .finally(() => (payButton.disabled = false));
    }
    document.getElementById("decline")?.addEventListener("click", () => {
      act.hidden = true;
      confirm.hidden = false;
    });
    confirm.querySelector("[data-testid=decline-cancel]")!.addEventListener("click", () => {
      confirm.hidden = true;
      act.hidden = false;
    });
    for (const [button, block] of [["decline-confirm", false], ["block", true]] as const)
      confirm.querySelector(`[data-testid=${button}]`)!.addEventListener("click", async () => {
        try {
          await pay.requests.decline(id, { block });
          location.hash = "#/";
        } catch (error) {
          showError(error, confirm);
        }
      });
    document.getElementById("pay")!.addEventListener("click", async (event) => {
      const button = event.target as HTMLButtonElement;
      button.disabled = true;
      act.hidden = true;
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
        app.innerHTML = `
          <section class="success">
            <span class="success-icon">${icon(done ? "check" : "shield")}</span>
            <p class="label" data-testid="paid">${done ? "Paid" : "Payment sent. The confirmation is on its way."}</p>
            <p class="balance">${html(amount)} USDC</p>
            <p class="muted">To ${name} · ${html(request.reference)}</p>
          </section>
          <details class="share"><summary>Details</summary><p data-testid="paid-tx">${html(paid.transaction)}</p></details>
          <a class="btn" href="#/" data-testid="done">Done</a>`;
      } catch (error) {
        button.disabled = false;
        act.hidden = false;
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

/** Proof links open #/verify/<proof>, payment links #/pay/<id>; the actions and the account have their own screens. */
async function route() {
  window.scrollTo(0, 0);
  const receipts = readReceiptLink(location.hash);
  if (receipts) return renderVerify(receipts);
  const saved = load();
  const who = document.getElementById("who")!;
  who.hidden = !saved;
  if (saved) who.textContent = saved.name.split(/\s+/).filter(Boolean).slice(0, 2).map((word) => word[0]!.toUpperCase()).join("");
  if (!saved) return renderCreate();
  if (!saved.ready) return renderActivate();
  const paying = /^#\/pay\/([0-9a-f]{64})$/.exec(location.hash);
  if (paying) return renderPay(paying[1]);
  if (location.hash === "#/charge") return renderCharge();
  if (location.hash === "#/pay") return renderPayHub();
  if (location.hash === "#/account") return renderAccount();
  if (location.hash === "#/add") return renderAdd();
  return renderHome();
}

window.addEventListener("hashchange", () => void route());
void route();
