// The reference client: a neutral app another network member could build
// with the SDK alone. A business creates an account, turns on private
// receiving, picks its Umbu tag, sends payment requests and pays the ones sent
// to it after approving them; a link from any member app can also be pasted
// here and paid with Umbu. On a computer the home has two columns: the
// balance and the requests it made on one side, what waits for it and its
// account on the other.
import { Keypair } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { keypairWallet, parseTag, Umbu, UmbuError, type ReceiptBundle, readReceiptLink, type SentRequest } from "@umbufi/sdk";

import { requestIdOf } from "./links";
import "./style.css";

const SERVICE = import.meta.env.VITE_NETWORK_URL ?? "http://127.0.0.1:8092";
const MEMBER = "reference-client";
const STORE = "reference-client";

interface Saved {
  seed: string;
  databaseKey: string;
  name: string;
  country: string;
  ready: boolean;
  requests: { id: string; link: string; amount: string; reference: string; sentTo?: string }[];
}

const COUNTRIES: [string, string][] = [
  ["DE", "Germany"], ["GB", "United Kingdom"], ["US", "United States"], ["PT", "Portugal"], ["ES", "Spain"],
  ["FR", "France"], ["NL", "Netherlands"], ["TR", "Türkiye"], ["BR", "Brazil"], ["MX", "Mexico"], ["AR", "Argentina"],
];

const app = document.getElementById("app")!;
const html = (text: string) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const load = (): Saved | null => JSON.parse(localStorage.getItem(STORE) ?? "null");
const save = (saved: Saved) => localStorage.setItem(STORE, JSON.stringify(saved));
const usdc = (units: bigint) => (Number(units) / 1e7).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const short = (amount: string) => amount.replace(/0+$/, "").replace(/\.$/, "");
const countryName = (code: string) => COUNTRIES.find(([c]) => c === code)?.[1] ?? code;
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const STATUS: Record<string, string> = { open: "Open", paying: "Being confirmed", paid: "Paid", cancelled: "Cancelled", expired: "Expired" };
const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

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
/** Less than this outside the private balance is not worth a move: the pool takes a fee and wants 1 share at least. */
const MIN_ADD = 20_000_000n;
/** "12.5" to 125_000_000n: the field's pattern allows up to 7 decimals. */
const unitsOf = (text: string) => {
  const [whole, part = ""] = text.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(part.padEnd(7, "0"));
};

let session: Umbu | null = null;
async function connect(saved: Saved, onStage?: (stage: string) => void) {
  if (session) return session;
  const spp = await import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);
  session = await Umbu.connect({
    service: SERVICE,
    member: MEMBER,
    wallet: keypairWallet(Keypair.fromRawEd25519Seed(Buffer.from(saved.seed, "hex"))),
    spp,
    circuitsBaseUrl: `${location.origin}/spp/dist/circuits/`,
    databaseKey: Buffer.from(saved.databaseKey, "hex"),
    onStage,
  });
  return session;
}

/** Shows the error next to what failed, replacing the one shown before. */
function showError(error: unknown, where: Element = app) {
  const message = error instanceof UmbuError ? error.message : "Something went wrong. Try again.";
  console.error(error);
  where.querySelector(":scope > .error")?.remove();
  // The message is escaped by html().
  // nosemgrep: typescript.react.security.audit.react-unsanitized-method.react-unsanitized-method
  where.insertAdjacentHTML("beforeend", `<p class="error" data-testid="error">${html(message)}</p>`);
}

/** Writes into an element of the screen, if the customer has not left it meanwhile. */
const setText = (selector: string, text: string) => {
  const element = document.querySelector(selector);
  if (element) element.textContent = text;
};

function copyButtons(root: ParentNode) {
  root.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) =>
    button.addEventListener("click", () => void navigator.clipboard.writeText(button.dataset.copy!).then(() => (button.textContent = "Copied"))),
  );
}

/** Requests sent to this account's tag, kept fresh while the list is on screen. */
function watchInbox(pay: Umbu, list: HTMLElement, draw: (waiting: SentRequest[]) => void) {
  const refresh = async () => {
    const waiting = await pay.requests.inbox().catch(() => null);
    if (waiting && document.body.contains(list)) draw(waiting);
  };
  void refresh();
  const polling = setInterval(() => (document.body.contains(list) ? void refresh() : clearInterval(polling)), 5000);
}

const sentRow = (item: SentRequest) => `<li data-testid="sent-request">
    <div class="row"><div><strong>${html(short(item.request.amount))} USDC</strong> · ${html(item.request.payee.name)}${item.newContact ? ` <span class="tag new" data-testid="new-contact">New contact</span>` : ""}
      <p class="muted small">${html(item.request.reference)}</p></div>
      <a class="button small" href="#/pay/${item.id}" data-testid="review">Review</a></div></li>`;
const back = `<a class="back" href="#/">‹ Back</a>`;

/** The recovery file opens this account in another browser: the wallet's seed and the app's own list. */
const RECOVERY = "umbu-recovery/1";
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
    if (!restored) return showError(new UmbuError("NotRecoveryFile", "This is not a recovery file."));
    save(restored);
    void route();
  });
}

function renderCreate() {
  app.innerHTML = `
    <h1>Get paid by businesses abroad</h1>
    <p class="muted">Create your business account. Payments you receive stay private.</p>
    <form id="create" class="card">
      <label>Business name<input name="name" required maxlength="100" autocomplete="organization" data-testid="name"></label>
      <label>Country<select name="country" data-testid="country">${COUNTRIES.map(([code, name]) => `<option value="${code}">${html(name)}</option>`).join("")}</select></label>
      <button data-testid="create">Create account</button>
    </form>
    <p class="muted small">Moving to another browser? <label class="file">Restore from a recovery file<input type="file" accept=".json,application/json" data-testid="restore" hidden></label></p>`;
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
  app.innerHTML = `<h1>${html(saved.name)}</h1><div class="card"><p class="stage" data-testid="stage">Preparing your account</p><p class="muted">This takes about a minute the first time.</p></div>`;
  const stage = app.querySelector(".stage")!;
  try {
    const pay = await connect(saved, (text) => (stage.textContent = text));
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
  app.classList.add("wide");
  app.innerHTML = `
    <h1>${html(saved.name)}</h1>
    <div class="cols">
      <div class="col">
        <div class="card task" id="add-task" data-testid="add-task" hidden>
          <div><p><strong>Add your balance to Umbu</strong></p><p class="muted small" id="add-meta">It stays private and invested until you pay.</p></div>
          <a class="button small" href="#/add" data-testid="add-start">Add</a>
        </div>
        <div class="card balance-card">
          <p class="muted">Balance</p><p class="balance" data-testid="balance" aria-busy="true">…</p><p class="muted small" data-testid="private">Ready to receive</p>
          <div class="row-actions"><a class="button" href="#/request" data-testid="charge">Request</a><a class="button secondary" href="#/pay" data-testid="pay-action">Pay</a></div>
        </div>
        <div class="card" id="links"><h2>Your requests</h2><ul id="links-list"><li class="muted small">Loading…</li></ul></div>
      </div>
      <div class="col">
        <div class="card" id="todo"><h2>Requests to pay</h2><ul id="sent-list"><li class="muted small">Loading…</li></ul></div>
        <div class="card" id="tag-box" data-testid="tag-box"><h2>Your Umbu tag</h2><p class="muted small">Loading…</p></div>
        <div class="card recovery"><h2>Recovery file</h2><p class="muted small">Restores this account in another browser. Anyone with the file can use the account.</p>
          <button type="button" class="small secondary" id="recovery" data-testid="recovery">Save recovery file</button></div>
      </div>
    </div>`;
  document.getElementById("recovery")!.addEventListener("click", saveRecovery);
  // The remembered balance stays marked busy until the fresh one replaces it.
  const drawBalance = (kept: bigint, cash: bigint, fresh: boolean) => {
    setText("[data-testid=balance]", `${usdc(kept + cash)} USDC`);
    if (fresh) document.querySelector("[data-testid=balance]")?.removeAttribute("aria-busy");
    setText("[data-testid=private]", kept > 0n ? `${usdc(kept)} USDC in your private balance` : "Ready to receive");
    // Money outside the private balance waits on top, with a way in.
    const task = document.getElementById("add-task");
    if (task) task.hidden = cash < MIN_ADD;
    setText("#add-meta", `${usdc(cash)} USDC. It stays private and invested until you pay.`);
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
  const tagBox = document.getElementById("tag-box")!;
  const sentList = document.getElementById("sent-list")!;
  let mine: string | null = null;
  let waiting: SentRequest[] | null = null;
  const drawSent = () => {
    if (!waiting) return;
    sentList.innerHTML = waiting.length
      ? waiting.map(sentRow).join("")
      : `<li class="muted small">${mine ? `Nothing to pay. Requests sent to @${html(mine)} show here.` : "Choose your Umbu tag to get requests here."}</li>`;
  };
  const why = "Give it to whoever bills you: their requests come here for your approval. It never shows your name or account.";
  const drawTag = (tag: string | null) => {
    if (!document.body.contains(tagBox)) return;
    mine = tag;
    drawSent();
    if (tag) {
      tagBox.innerHTML = `<h2>Your Umbu tag</h2>
        <div class="tag-row"><p class="tag-value" data-testid="my-tag">@${html(tag)}</p><button type="button" class="small secondary" data-copy="@${html(tag)}">Copy</button></div>
        <p class="muted small">${why}</p>`;
      copyButtons(tagBox);
      return;
    }
    tagBox.innerHTML = `<form id="tag-form"><h2>Choose your Umbu tag</h2>
        <label>Umbu tag<input name="tag" required autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="@yourname" data-testid="tag-input"></label>
        <p class="muted small">${why}</p>
        <button data-testid="tag-save">Save tag</button></form>`;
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
  watchInbox(pay, sentList, (now) => {
    waiting = now;
    drawSent();
  });
  const links = document.getElementById("links-list")!;
  const rows = await Promise.all(
    load()!.requests.map(async (item) => {
      const status = await fetch(new URL(`/v1/requests/${item.id}`, SERVICE)).then((r) => r.json()).then((r) => r.status as string, () => "unknown");
      const actions =
        status === "paid"
          ? `<button type="button" class="small secondary" data-receipt="${item.id}" data-testid="receipt">Share receipt</button>`
          : status === "open"
            ? `<button type="button" class="small secondary" data-copy="${html(item.link)}" data-testid="copy-link">Copy link</button>`
            : "";
      return `<li><div class="row"><div><strong>${html(item.amount)} USDC</strong> · ${html(item.reference)}
          <p class="muted small">${item.sentTo ? `Sent to @${html(item.sentTo)}` : "Payment link"}</p></div>
          <span class="tag ${status === "paid" ? "paid" : ""}">${html(STATUS[status] ?? status)}</span></div>
          ${actions ? `<div class="row-actions">${actions}</div>` : ""}</li>`;
    }),
  );
  if (!document.body.contains(links)) return;
  links.innerHTML = rows.length ? rows.join("") : `<li class="muted small">No requests yet. The ones you send show here.</li>`;
  copyButtons(links);
  links.querySelectorAll<HTMLButtonElement>("[data-receipt]").forEach((button) =>
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = "Preparing the receipt…";
      try {
        const { link } = await pay.receipts.share(button.dataset.receipt!, `${location.origin}/`);
        const box = button.parentElement!;
        box.innerHTML = `<div class="link"><input readonly value="${html(link)}" aria-label="Receipt link" data-testid="receipt-link"><button type="button" class="small" data-copy="${html(link)}">Copy</button><a class="button small secondary" href="${html(link)}" target="_blank" rel="noopener">Open</a></div>`;
        copyButtons(box);
      } catch (error) {
        button.disabled = false;
        button.textContent = "Share receipt";
        showError(error);
      }
    }),
  );
}

/** A new request: sent to the payer's Umbu tag, or a link to share. */
/** Add to Umbu: moves the money outside the private balance into it, all of it unless the business types less. */
async function renderAdd() {
  const saved = load()!;
  app.innerHTML = `<div class="narrow">${back}
    <form id="add" class="card">
      <h2>Add to Umbu</h2>
      <p class="muted small lead">You pay with Umbu from your private balance. Money there stays private and invested, and money added before you pay is harder to link to the payment.</p>
      <label>Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" placeholder="0.00" data-testid="add-amount"><span class="hint" id="add-hint">Checking your balance…</span></label>
      <button data-testid="add-confirm" disabled>Add to Umbu</button>
      <p class="stage" data-testid="stage"></p>
    </form></div>`;
  const form = document.getElementById("add") as HTMLFormElement;
  const input = form.querySelector<HTMLInputElement>("[name=amount]")!;
  const button = form.querySelector("button")!;
  const stage = form.querySelector(".stage")!;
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
      button.disabled = true;
      input.disabled = true;
      pay.options.onStage = (text) => (stage.textContent = text);
      try {
        const { added } = await pay.add(amount);
        app.innerHTML = `<div class="narrow"><div class="card success">
          <span class="ok">${CHECK}</span>
          <p class="stage" data-testid="added">Added to Umbu</p>
          <p class="balance">${html(usdc(added))} USDC</p>
          <p class="muted">It is in your private balance now. Payments you make with Umbu come from it.</p>
          <a class="button" href="#/" data-testid="done">Done</a>
        </div></div>`;
      } catch (error) {
        button.disabled = false;
        input.disabled = false;
        stage.textContent = "";
        showError(error, form);
      }
    });
  } catch (error) {
    showError(error, form);
  }
}

function renderRequest() {
  const saved = load()!;
  app.innerHTML = `<div class="narrow">${back}
    <form id="request" class="card">
      <h2>New payment request</h2>
      <label>Who pays<input name="to" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="@their_tag" data-testid="to"><span class="hint">Optional. Without it, you get a link to share.</span></label>
      <label>Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" placeholder="0.00" data-testid="amount"></label>
      <label>Reference<input name="reference" required maxlength="64" placeholder="Invoice number" data-testid="reference"></label>
      <label>Valid for<select name="days" data-testid="days"><option value="1">1 day</option><option value="7" selected>7 days</option><option value="30">30 days</option></select></label>
      <button data-testid="send-request">Create link</button>
    </form></div>`;
  const form = document.getElementById("request") as HTMLFormElement;
  const to = form.querySelector<HTMLInputElement>("[name=to]")!;
  const button = form.querySelector("button")!;
  to.addEventListener("input", () => (button.textContent = to.value.trim() ? "Send request" : "Create link"));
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
      const request: Saved["requests"][number] = { id: created.id, link: created.link, amount: short(created.signed.request.amount), reference: created.signed.request.reference };
      save({ ...load()!, requests: [request, ...load()!.requests] });
      // The request exists with its link; sending it is one more step that can fail on its own.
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
              : "The request could not be sent. Share the link instead.";
        }
      }
      const link = `<div class="link"><input readonly value="${html(request.link)}" aria-label="Payment link" data-testid="link"><button type="button" class="small" data-copy="${html(request.link)}">Copy</button></div>`;
      const sent = !!request.sentTo;
      app.innerHTML = `<div class="narrow"><div class="card success">
        <span class="ok ${sent ? "" : "ready"}">${CHECK}</span>
        <p class="stage" data-testid="charge-result">${sent ? "Request sent" : "Link ready"}</p>
        <p class="balance">${html(request.amount)} USDC</p>
        <p class="muted">${sent ? `To @${html(request.sentTo!)}. They approve it in their own app.` : "Send it to whoever pays. They pay with Umbu, from the app they already use."}</p>
        ${problem ? `<p class="notice">${html(problem)}</p>` : ""}
        ${sent ? `<details><summary>Share a link instead</summary>${link}</details>` : link}
        <a class="button" href="#/" data-testid="done">Done</a>
      </div></div>`;
      copyButtons(app);
    } catch (error) {
      button.disabled = false;
      showError(error, form);
    }
  });
}

/** Pay: the requests sent to this account's tag, and any payment link pasted here. */
async function renderPayHub() {
  const saved = load()!;
  app.innerHTML = `<div class="narrow">${back}
    <div class="card"><h2>Requests to pay</h2><ul id="sent-list"><li class="muted small">Loading…</li></ul></div>
    <form id="pay-link" class="card">
      <h2>Have a payment link?</h2>
      <label>Payment link<input name="link" required autocomplete="off" placeholder="Paste the link you got" data-testid="pay-link"></label>
      <button class="secondary" data-testid="open-link">Open</button>
    </form></div>`;
  const form = document.getElementById("pay-link") as HTMLFormElement;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = requestIdOf(String(new FormData(form).get("link")));
    if (!id) return showError(new UmbuError("NotPaymentLink", "This is not a payment link."), form);
    location.hash = `#/pay/${id}`;
  });
  const pay = await connect(saved);
  const list = document.getElementById("sent-list")!;
  watchInbox(pay, list, (waiting) => {
    list.innerHTML = waiting.length ? waiting.map(sentRow).join("") : `<li class="muted small">Nothing to pay. Requests sent to your Umbu tag show here.</li>`;
  });
}

async function renderPay(id: string) {
  const saved = load()!;
  app.innerHTML = `<div class="narrow">${back}<div class="card"><p class="muted">Loading the request…</p></div></div>`;
  try {
    const pay = await connect(saved);
    const { request, status } = await pay.requests.open(id);
    const payable = status === "open" || status === "paying";
    const name = html(request.payee.name);
    // A request sent to this account's tag can be declined; one from a payee never paid before says so.
    const sentHere = (await pay.requests.inbox().catch(() => [])).find((item) => item.id === id);
    app.innerHTML = `<div class="narrow">${back}
      <div class="card" id="pay-card">
        <p class="muted">Pay</p>
        <p class="balance" data-testid="pay-amount">${html(short(request.amount))} USDC</p>
        <p>to <strong data-testid="pay-payee">${name}</strong> · ${html(countryName(request.payee.country))}</p>
        <p class="muted small">${html(request.reference)} · valid until ${html(when(request.expiresAt))}</p>
        ${payable ? `<p class="muted small">Fee <span data-testid="pay-fee">…</span><span id="topup-line" hidden> · <span data-testid="pay-topup"></span> USDC added to Umbu first</span></p>` : ""}
        <div id="act">
          ${sentHere?.newContact && payable ? `<p class="notice" data-testid="new-contact-note">You have not paid ${name} before. Pay only if you expected this request.</p>` : ""}
          <button id="pay" data-testid="pay" ${payable ? "" : "disabled"}>${payable ? (pay.unfinished(id) ? "Finish the payment" : "Pay with Umbu") : html(STATUS[status] ?? status)}</button>
          ${sentHere && payable ? `<button type="button" class="text" id="decline" data-testid="decline">Decline</button>` : ""}
        </div>
        <div class="confirm" id="confirm" hidden>
          <p><strong>Decline this request?</strong></p>
          <p class="muted small">If you also block ${name}, their requests stop showing here.</p>
          <div class="confirm-actions">
            <button type="button" class="secondary" data-testid="decline-confirm">Decline</button>
            <button type="button" class="danger" data-testid="block">Decline and block</button>
            <button type="button" class="text" data-testid="decline-cancel">Keep it</button>
          </div>
        </div>
        <p class="stage" data-testid="stage"></p>
      </div></div>`;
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
            if (topUp > 0n) {
              setText("[data-testid=pay-topup]", usdc(topUp));
              document.getElementById("topup-line")?.removeAttribute("hidden");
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
    const stage = app.querySelector(".stage")!;
    document.getElementById("pay")!.addEventListener("click", async (event) => {
      const button = event.target as HTMLButtonElement;
      button.disabled = true;
      act.hidden = true;
      try {
        pay.options.onStage = (text) => (stage.textContent = text);
        const paid = await pay.pay(id);
        stage.textContent = "Sent. Waiting for the confirmation…";
        const done = await pay.confirm(id);
        app.innerHTML = `<div class="narrow"><div class="card success">
          <span class="ok">${CHECK}</span>
          <p class="stage" data-testid="paid">${done ? "Paid" : "Sent. The confirmation is on its way."}</p>
          <p class="balance">${html(short(request.amount))} USDC</p>
          <p class="muted">to ${name} · ${html(request.reference)}</p>
          <details><summary>Details</summary><p class="small" data-testid="paid-tx">${html(paid.transaction)}</p></details>
          <a class="button" href="#/" data-testid="done">Done</a>
        </div></div>`;
      } catch (error) {
        button.disabled = false;
        act.hidden = false;
        stage.textContent = "";
        showError(error, document.getElementById("pay-card")!);
      }
    });
  } catch (error) {
    showError(error);
  }
}

/** Checks a receipt link with no account: the network's signature and the payee's proof. */
async function renderVerify(bundle: ReceiptBundle) {
  app.innerHTML = `<h1>Payment receipt</h1><div class="card"><p class="muted" data-testid="verify-stage">Checking the receipt…</p></div>`;
  try {
    const spp = await import(/* @vite-ignore */ `${location.origin}/spp/js/index.js`);
    const check = await Umbu.verifyReceipt({ service: SERVICE, spp, circuitsBaseUrl: `${location.origin}/spp/dist/circuits/` }, bundle);
    const { receipt, selective } = check;
    if (!receipt) {
      app.innerHTML = `<h1>Payment receipt</h1><div class="card"><p class="error" data-testid="verify-result">Not valid</p><p class="muted small">${html(check.problem ?? "")}</p></div>`;
      return;
    }
    const proved = selective && selective.proof && selective.context && selective.root && selective.mismatches.length === 0;
    const failed = !!selective && (!selective.proof || !selective.context || selective.mismatches.length > 0);
    const proof = !selective
      ? "Not included"
      : proved
        ? "Valid"
        : !selective.root && selective.proof && selective.context && !selective.mismatches.length
          ? "Too old to check now; the network's signature still holds"
          : `Not valid${selective.mismatches.length ? `: ${selective.mismatches.join(", ")}` : ""}`;
    app.innerHTML = `
      <h1>Payment receipt</h1>
      <div class="card">
        <p class="balance" data-testid="verify-amount">${html(receipt.amount.replace(/0+$/, "").replace(/\.$/, ""))} USDC</p>
        <p>paid to <strong data-testid="verify-payee">${html(receipt.payeeName)}</strong></p>
        <p class="muted small">${html(receipt.reference)} · ${html(new Date(receipt.paidAt).toLocaleString())}</p>
        <p class="${failed ? "error" : ""}" data-testid="verify-result">${failed ? "Not valid" : "Valid"}</p>
        <ul class="checks">
          <li>Network signature: <strong data-testid="verify-network">Valid</strong></li>
          <li>Payee's proof of the received note: <strong data-testid="verify-selective">${html(proof)}</strong></li>
          ${selective && !selective.unspent ? "<li class=\"muted small\">The payee has spent the note since, as when it pays someone else.</li>" : ""}
        </ul>
        <details><summary>Details</summary><p class="small">Request ${html(receipt.request)}</p><p class="small">Transaction ${html(receipt.transaction)}</p><p class="small">Payee ${html(receipt.payee)}</p></details>
      </div>`;
  } catch (error) {
    showError(error);
  }
}

/** Receipt links open #/verify/<receipts>, pay links #/pay/<id>; the actions have their own screens. */
async function route() {
  window.scrollTo(0, 0);
  app.classList.remove("wide");
  const receipts = readReceiptLink(location.hash);
  if (receipts) return renderVerify(receipts);
  const saved = load();
  if (!saved) return renderCreate();
  if (!saved.ready) return renderActivate();
  const paying = /^#\/pay\/([0-9a-f]{64})$/.exec(location.hash);
  if (paying) return renderPay(paying[1]);
  if (location.hash === "#/request") return renderRequest();
  if (location.hash === "#/pay") return renderPayHub();
  if (location.hash === "#/add") return renderAdd();
  return renderHome();
}

window.addEventListener("hashchange", () => void route());
void route();
