// The reference client: a neutral app another network member could build
// with the SDK alone. A business creates an account, turns on private
// receiving, picks its Umbu tag, sends payment requests and pays the ones sent
// to it after approving them; a link from any member app can also be pasted
// here and paid with Umbu.
import { Keypair } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { keypairWallet, parseTag, Umbu, UmbuError, type ReceiptBundle, readReceiptLink } from "@umbufi/sdk";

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

function showError(error: unknown) {
  const message = error instanceof UmbuError ? error.message : "Something went wrong. Try again.";
  console.error(error);
  // The message is escaped by html().
  // nosemgrep: typescript.react.security.audit.react-unsanitized-method.react-unsanitized-method
  app.insertAdjacentHTML("beforeend", `<p class="error" data-testid="error">${html(message)}</p>`);
}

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
  app.innerHTML = `
    <h1>${html(saved.name)}</h1>
    <div class="card"><p class="muted">Balance</p><p class="balance" data-testid="balance">…</p><p class="muted small">Ready to receive</p></div>
    <div class="card" id="tag-box" data-testid="tag-box"></div>
    <div class="card" id="sent" hidden><h2>Requests for you</h2><ul id="sent-list"></ul></div>
    <p class="muted small"><button type="button" class="inline" id="recovery" data-testid="recovery">Save recovery file</button>
      Restores this account in another browser. Anyone with the file can use the account.</p>
    <form id="request" class="card">
      <h2>New payment request</h2>
      <label>Amount (USDC)<input name="amount" required inputmode="decimal" pattern="[0-9]+([.][0-9]{1,7})?" data-testid="amount"></label>
      <label>Reference<input name="reference" required maxlength="64" placeholder="Invoice number" data-testid="reference"></label>
      <label>Valid for<select name="days" data-testid="days"><option value="1">1 day</option><option value="7" selected>7 days</option><option value="30">30 days</option></select></label>
      <label>Who pays (optional)<input name="to" autocomplete="off" placeholder="@their-umbu-tag" data-testid="to"></label>
      <button data-testid="send-request">Create request</button>
    </form>
    <div id="links"></div>
    <form id="pay-link" class="card">
      <h2>Pay a request</h2>
      <label>Payment link<input name="link" required autocomplete="off" placeholder="Paste the link you got" data-testid="pay-link"></label>
      <button data-testid="open-link">Open</button>
    </form>`;
  document.getElementById("recovery")!.addEventListener("click", saveRecovery);
  document.getElementById("pay-link")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const id = requestIdOf(String(new FormData(event.target as HTMLFormElement).get("link")));
    if (!id) return showError(new UmbuError("NotPaymentLink", "This is not a payment link."));
    location.hash = `#/pay/${id}`;
  });
  const pay = await connect(saved);
  const tagBox = document.getElementById("tag-box")!;
  const drawTag = (tag: string | null) => {
    if (tag) {
      tagBox.innerHTML = `<h2>Your Umbu tag</h2><p class="balance small-balance" data-testid="my-tag">@${html(tag)}</p>
        <p class="muted small">Others send you payment requests with it. It does not show your name or your account.</p>`;
      return;
    }
    tagBox.innerHTML = `<form id="tag-form"><h2>Choose your Umbu tag</h2>
        <label>Umbu tag<input name="tag" required autocomplete="off" placeholder="@yourbusiness" data-testid="tag-input"></label>
        <p class="muted small">Letters, numbers and _. Never a phone or a document number.</p>
        <button data-testid="tag-save">Save tag</button></form>`;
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
    document.getElementById("sent-list")!.innerHTML = waiting
      .map(
        (item) => `<li data-testid="sent-request"><div><strong>${html(short(item.request.amount))} USDC</strong> · ${html(item.request.payee.name)}${item.newContact ? ` <span class="tag new" data-testid="new-contact">New contact</span>` : ""}</div>
          <p class="muted small">${html(item.request.reference)}</p><a class="button" href="#/pay/${item.id}" data-testid="review">Review</a></li>`,
      )
      .join("");
  };
  void drawSent();
  // New requests show while this screen is open.
  const polling = setInterval(() => (document.body.contains(sent) ? void drawSent() : clearInterval(polling)), 5000);
  const links = document.getElementById("links")!;
  const drawLinks = async () => {
    const rows = await Promise.all(
      load()!.requests.map(async (item) => {
        const status = await fetch(new URL(`/v1/requests/${item.id}`, SERVICE)).then((r) => r.json()).then((r) => r.status as string, () => "unknown");
        return `<li><div><strong>${html(item.amount)} USDC</strong> · ${html(item.reference)} <span class="tag">${html(status)}</span>${item.sentTo ? ` <span class="muted small">sent to @${html(item.sentTo)}</span>` : ""}</div>
          <div class="link"><input readonly value="${html(item.link)}" data-testid="link"><button type="button" data-copy="${html(item.link)}">Copy</button></div>
          ${status === "paid" ? `<div class="receipt"><button type="button" data-receipt="${item.id}" data-testid="receipt">Share receipt</button></div>` : ""}</li>`;
      }),
    );
    links.innerHTML = rows.length ? `<div class="card"><h2>Requests</h2><ul>${rows.join("")}</ul></div>` : "";
    links.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) =>
      button.addEventListener("click", () => void navigator.clipboard.writeText(button.dataset.copy!).then(() => (button.textContent = "Copied"))),
    );
    links.querySelectorAll<HTMLButtonElement>("[data-receipt]").forEach((button) =>
      button.addEventListener("click", async () => {
        button.disabled = true;
        button.textContent = "Preparing the receipt…";
        try {
          const { link } = await pay.receipts.share(button.dataset.receipt!, `${location.origin}/`);
          button.parentElement!.innerHTML = `<div class="link"><input readonly value="${html(link)}" data-testid="receipt-link"><a href="${html(link)}" target="_blank" rel="noopener">Open</a></div>`;
        } catch (error) {
          button.disabled = false;
          button.textContent = "Share receipt";
          showError(error);
        }
      }),
    );
  };
  void drawLinks();
  pay.balance().then(
    ({ usdc: value }) => (document.querySelector("[data-testid=balance]")!.textContent = `${usdc(value)} USDC`),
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
      const request: Saved["requests"][number] = { id: created.id, link: created.link, amount: short(created.signed.request.amount), reference: created.signed.request.reference };
      save({ ...load()!, requests: [request, ...load()!.requests] });
      (event.target as HTMLFormElement).reset();
      // The request exists with its link; sending it is one more step that can fail on its own.
      if (to) {
        try {
          request.sentTo = await pay.requests.send(created.id, to);
          const now = load()!;
          save({ ...now, requests: now.requests.map((item) => (item.id === created.id ? request : item)) });
        } catch (error) {
          showError(error instanceof UmbuError && error.code === "UnknownTag" ? new UmbuError("UnknownTag", `No one has the tag ${to}. The request was created; share its link instead.`) : error);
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
  app.innerHTML = `<h1>${html(saved.name)}</h1><div class="card"><p class="muted">Loading the request…</p></div>`;
  try {
    const pay = await connect(saved);
    const { request, status } = await pay.requests.open(id);
    const until = new Date(request.expiresAt).toLocaleString();
    const payable = status === "open" || status === "paying";
    // A request sent to this account's tag can be declined; one from a payee never paid before says so.
    const sentHere = (await pay.requests.inbox().catch(() => [])).find((item) => item.id === id);
    app.innerHTML = `
      <h1>${html(saved.name)}</h1>
      <div class="card">
        <p class="muted">Pay</p>
        <p class="balance" data-testid="pay-amount">${html(request.amount.replace(/0+$/, "").replace(/\.$/, ""))} USDC</p>
        <p>to <strong data-testid="pay-payee">${html(request.payee.name)}</strong> · ${html(request.payee.country)}</p>
        <p class="muted small">${html(request.reference)} · valid until ${html(until)}</p>
        ${sentHere?.newContact ? `<p class="notice" data-testid="new-contact-note">You have not paid ${html(request.payee.name)} before. Pay only if you expected this request.</p>` : ""}
        <button id="pay" data-testid="pay" ${payable ? "" : "disabled"}>${payable ? (pay.unfinished(id) ? "Finish the payment" : "Pay with Umbu") : html(status)}</button>
        ${sentHere && payable ? `<div class="decline"><button type="button" class="inline" id="decline" data-testid="decline">Decline</button><button type="button" class="inline" id="block" data-testid="block">Decline and block</button></div>` : ""}
        <p class="stage" data-testid="stage"></p>
      </div>`;
    for (const [button, block] of [["decline", false], ["block", true]] as const)
      document.getElementById(button)?.addEventListener("click", async () => {
        try {
          await pay.requests.decline(id, { block });
          location.hash = "#/";
        } catch (error) {
          showError(error);
        }
      });
    const stage = app.querySelector(".stage")!;
    document.getElementById("pay")!.addEventListener("click", async (event) => {
      const button = event.target as HTMLButtonElement;
      button.disabled = true;
      try {
        pay.options.onStage = (text) => (stage.textContent = text);
        const paid = await pay.pay(id);
        stage.textContent = "Sent. Waiting for the confirmation…";
        const done = await pay.confirm(id);
        stage.innerHTML = `${done ? "Paid" : "Sent. The confirmation is on its way."}<details><summary>Details</summary><p class="small" data-testid="paid-tx">${html(paid.transaction)}</p></details>`;
        stage.setAttribute("data-testid", "paid");
        document.querySelector(".decline")?.remove();
      } catch (error) {
        button.disabled = false;
        showError(error);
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

/** Receipt links open #/verify/<receipts>, pay links #/pay/<id>; everything else is home. */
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
