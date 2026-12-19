// The Umbu network client for browsers: one object that signs in to the
// network service, funds a testnet account, activates private receiving,
// creates and opens payment requests, and reads the protected balance.
//
//   const pay = await Umbu.connect({ service, member: "reference-client", wallet, spp, circuitsBaseUrl, databaseKey });
//   await pay.activate();
//   await pay.tag.set("northwind");   // its Umbu tag: others send requests to @northwind
//   const { id, link } = await pay.requests.create({ amount: "250", reference: "INV-2031", expiresIn: 7 * 86400, payee });
//   await pay.requests.send(id, "@atlas");   // shows in Atlas's own app; the link works too
import { Address, Asset, Contract, nativeToScVal, Networks, rpc, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type * as Spp from "spp-sdk";

import { type Capabilities, capabilities } from "../network/capabilities.ts";
import { tokenBalance, vaultPrice } from "../network/reads.ts";
import { encodeSignedRequest, newRequest, type PaymentRequest, quoteProblem, type Settlement, sharesFor, signRequest, toUnits, valueOf, verifyRequest } from "../requests/index.ts";
import {
  disclosurePurpose,
  disclosureVkHash,
  type NetworkReceipt,
  type ReceiptBundle,
  receiptLink,
  type SignedReceipt,
  selectiveMismatches,
  verifyNetworkReceipt,
} from "../receipts/index.ts";
import type { Statement } from "../revenue/index.ts";
import { proveSession } from "../session.ts";
import { checkSentRequests, parseTag, type SentRequest, type SentRequestView } from "../tags.ts";
import { type Announced, checkService, type NetworkDeployment, TESTNET } from "./deployment.ts";
import { UmbuError } from "./errors.ts";
import { poolDeposits, topUpPlan } from "./plan.ts";
import { type Journal, journalKey, landedPayment, memoryJournal, type PendingPayment } from "./resume.ts";
import { relayedSigner, sppSigner, type Wallet } from "./wallet.ts";

export * from "./deployment.ts";
export * from "./errors.ts";
export * from "./plan.ts";
export * from "./resume.ts";
export * from "./wallet.ts";

type SppModule = typeof Spp;

export interface ConnectOptions {
  /** The network service, e.g. https://network.example. */
  service: string;
  /** This application's member id, written into its requests. */
  member: string;
  wallet: Wallet;
  /** The SPP SDK 0.5.0 module (`import * as spp from "stellar-private-payments"`). */
  spp: SppModule;
  /** Where the SPP circuits are served, ending in /. */
  circuitsBaseUrl: string;
  /** 32 random bytes that encrypt the SPP SDK's local database; keep them with the wallet. */
  databaseKey: Uint8Array;
  /** The contracts to settle in: the public testnet network by default. Pass your own for your own deployment. */
  deployment?: NetworkDeployment;
  /** The pool's event archive; by default the one the service announces. */
  bootnodeUrl?: string;
  /** Progress for the screens: "Preparing your account" and the like. */
  onStage?: (stage: string) => void;
  /** Where a payment's transactions are written down before they go out; the page's localStorage by default. */
  journal?: Journal;
}

const fallbackJournal = memoryJournal();


export interface Quote {
  amount: string;
  shares: string;
  expiresAt: string;
}

/** What a verifier learns from a receipt link, with no account. */
export interface ReceiptCheck {
  /** The network receipt, when the network's key signed it as it stands. */
  receipt: NetworkReceipt | null;
  /** Why the network receipt does not hold, when it does not. */
  problem: string | null;
  selective: null | {
    /** The proof checks against the pinned verifying key. */
    proof: boolean;
    /** The authority, purpose and nonce are the ones the proof committed to. */
    context: boolean;
    /** The proof's tree root is still among the pool's recent roots. */
    root: boolean;
    /** The note has not been spent since; a later payment from it is normal. */
    unspent: boolean;
    /** What does not match the network receipt: pool, request, note or amount. */
    mismatches: string[];
  };
}

const randomHex = (bytes: number) => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (value) => value.toString(16).padStart(2, "0")).join("");
// A BN254 field element as 0x and 64 hex digits, as the SPP reference app makes its nonces.
const BN254 = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const fieldNonce = () => `0x${(BigInt(`0x${randomHex(32)}`) % BN254).toString(16).padStart(64, "0")}`;

/** What the service announces, checked against the deployment the SDK knows. */
async function announced(service: string, deployment: NetworkDeployment): Promise<Announced & { bootnode?: string | null; receipts?: { signer: string | null } }> {
  const response = await fetch(new URL("/.well-known/umbu.json", service));
  if (!response.ok) throw new UmbuError("ServiceDown", `the service answered ${response.status}`);
  const known = await response.json();
  checkService(service, known, deployment);
  return known;
}

export class Umbu {
  readonly options: ConnectOptions;
  readonly settlement: Settlement;
  private readonly server: rpc.Server;
  private readonly registry: string;
  private readonly deployment: NetworkDeployment;
  private readonly deployments: Spp.ContractConfigInput & { rpcUrl: string; networkPassphrase: string };
  private readonly circuits: unknown;
  private readonly receiptSigner: string | null;
  private token: { value: string; until: number } | null = null;
  private client: Awaited<ReturnType<SppModule["Client"]["new"]>> | null = null;
  private account: Awaited<ReturnType<NonNullable<Umbu["client"]>["account"]>> | null = null;

  private constructor(options: ConnectOptions, deployment: NetworkDeployment, receiptSigner: string | null) {
    this.options = options;
    this.settlement = deployment.settlement;
    this.receiptSigner = receiptSigner;
    this.deployment = deployment;
    this.deployments = deployment.contracts as unknown as Umbu["deployments"];
    this.circuits = deployment.circuits;
    if (this.deployments.networkPassphrase !== Networks.TESTNET) throw new UmbuError("WrongNetwork", "this SDK runs on testnet only");
    this.server = new rpc.Server(this.deployments.rpcUrl);
    this.registry = this.deployments.public_key_registry;
  }

  static async connect(options: ConnectOptions): Promise<Umbu> {
    const deployment = options.deployment ?? TESTNET;
    const known = await announced(options.service, deployment);
    return new Umbu({ ...options, bootnodeUrl: options.bootnodeUrl ?? known.bootnode ?? undefined }, deployment, known.receipts?.signer ?? null);
  }

  /**
   * Checks a receipt link's receipts with no account: the network receipt
   * against the key the service announces, and the selective one against the
   * pool, with the verifying key pinned in this SDK.
   */
  static async verifyReceipt(options: { service: string; spp: SppModule; circuitsBaseUrl: string; deployment?: NetworkDeployment }, bundle: ReceiptBundle): Promise<ReceiptCheck> {
    const deployment = options.deployment ?? TESTNET;
    const known = await announced(options.service, deployment);
    let receipt: NetworkReceipt | null = null;
    let problem: string | null = null;
    try {
      if (!known.receipts?.signer) throw new UmbuError("NoReceiptKey", "this network does not sign receipts");
      receipt = verifyNetworkReceipt(bundle.network, known.receipts.signer);
      if (receipt.pool !== deployment.settlement.pool) throw new UmbuError("WrongPool", "the receipt is for another pool");
    } catch (error) {
      receipt = null;
      problem = (error as Error).message;
    }
    if (!receipt || bundle.selective === undefined) return { receipt, problem, selective: null };
    const vkHash = disclosureVkHash(bundle.selective);
    const mismatches = selectiveMismatches(bundle.selective, receipt);
    if (!vkHash) return { receipt, problem, selective: { proof: false, context: false, root: false, unspent: false, mismatches } };
    await options.spp.default();
    const report = await options.spp.verifySelectiveDisclosure(deployment.contracts.rpcUrl, JSON.stringify(bundle.selective), vkHash, {
      contractConfig: deployment.contracts as never,
      circuitsBaseUrl: options.circuitsBaseUrl,
      circuitLock: deployment.circuits as never,
    });
    return {
      receipt,
      problem,
      selective: { proof: report.proofVerified, context: report.contextVerified, root: report.knownRootStatus, unspent: report.nullifiersUnspent, mismatches },
    };
  }

  get address() {
    return this.options.wallet.address;
  }

  private stage(text: string) {
    this.options.onStage?.(text);
  }

  /** Calls the service as the wallet's account, signing in when needed. */
  async call<T = any>(method: "GET" | "POST", path: string, body?: unknown, idempotencyKey?: string): Promise<T> {
    if (!this.token || this.token.until < Date.now() + 60_000) {
      const known = await announced(this.options.service, this.deployment);
      const proof = await proveSession(this.address, known.service, (message) => this.options.wallet.signMessage(message));
      const session = await this.raw("POST", "/v1/sessions", proof);
      this.token = { value: session.token, until: Date.parse(session.expiresAt) };
    }
    return this.raw<T>(method, path, body, this.token.value, idempotencyKey);
  }

  private async raw<T = any>(method: string, path: string, body?: unknown, token?: string, idempotencyKey?: string): Promise<T> {
    const response = await fetch(new URL(path, this.options.service), {
      method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = await response.json();
    if (!response.ok) throw new UmbuError(answer.error ?? "Failed", answer.message ?? `${path} answered ${response.status}`);
    return answer as T;
  }

  /** Testnet only: XLM from Friendbot for fees, then 1,000 test USDC from Blend's faucet. */
  async fund(): Promise<void> {
    this.stage("Opening your account");
    const friendbot = await fetch(`https://friendbot.stellar.org/?addr=${this.address}`);
    if (!friendbot.ok && !(await friendbot.text()).includes("createAccountAlreadyExist")) throw new UmbuError("FundingFailed", "Friendbot did not fund the account");
    this.stage("Adding test funds");
    const { envelope } = await this.call<{ envelope: string }>("POST", "/v1/faucet", {});
    const transaction = new Transaction(envelope, Networks.TESTNET);
    // Sign only trustlines for this account and payments into it.
    for (const operation of transaction.operations) {
      const own = (operation.source ?? transaction.source) === this.address;
      const fine = (operation.type === "changeTrust" && own) || (operation.type === "payment" && !own && operation.destination === this.address);
      if (!fine || transaction.source === this.address) throw new UmbuError("FundingFailed", "the faucet sent a transaction this wallet will not sign");
    }
    await this.send(await this.options.wallet.signTransaction(envelope, Networks.TESTNET));
  }

  private async send(envelope: string): Promise<string> {
    const sent = await this.server.sendTransaction(new Transaction(envelope, Networks.TESTNET));
    if (sent.status === "ERROR") throw new UmbuError("Refused", "the network refused the transaction");
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await this.server.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new UmbuError("Failed", `transaction ${sent.hash} failed`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new UmbuError("Timeout", `transaction ${sent.hash} not confirmed`);
  }

  /** The SPP SDK session for this wallet, opened once. */
  async privacy() {
    if (this.account) return this.account;
    const { spp } = this.options;
    await spp.default();
    const key = this.options.databaseKey;
    const storage = await spp.Storage.open({ keyProvider: () => key, createNew: false }).catch(() =>
      spp.Storage.open({ keyProvider: () => key, createNew: true }),
    );
    this.client = await spp.Client.new({
      rpcUrl: this.deployments.rpcUrl,
      storage,
      contractConfig: this.deployments,
      circuitLock: this.circuits as never,
      circuitsBaseUrl: this.options.circuitsBaseUrl,
      bootnodeUrl: this.options.bootnodeUrl,
    });
    this.account = await this.client.account({ networkPassphrase: Networks.TESTNET, userAddress: this.address }, sppSigner(this.options.wallet));
    // Idempotent; in a new browser it remakes the keys from the wallet's
    // signature, so the sync finds the account's notes again.
    await this.account.derivePrivacyKeys();
    return this.account;
  }

  /** Where this account stands on the network. */
  status(): Promise<Capabilities> {
    return capabilities(this.options.service, this.address, { rpc: this.server, registry: this.registry });
  }

  /**
   * Turns on private receiving: derives the privacy keys from the wallet,
   * registers the public ones and asks the network to admit the account.
   */
  async activate(): Promise<Capabilities> {
    let now = await this.status();
    if (now.state === "admitted") return now;
    if (now.state === "blocked") throw new UmbuError("Blocked", "this account cannot use the network");
    if (now.state === "missing") await this.fund();
    this.stage("Preparing your account");
    const account = await this.privacy();
    const keys = await account.derivePrivacyKeys();
    if (!(await account.isRegistered())) await account.registerPublicKeys();
    this.stage("Admitting your account");
    await this.call("POST", "/v1/accounts/activate", {
      account: this.address,
      noteKey: keys.notePublicKey,
      encryptionKey: keys.encryptionPublicKey,
      membershipBlinding: await account.aspSecret(),
      member: this.options.member,
    });
    now = await this.status();
    this.stage("Ready to receive");
    return now;
  }

  /**
   * This account's Umbu tag: the name others send requests to (`@atlas`). It
   * carries no document number, phone or e-mail. One per account, unique in
   * the network; release it to take it to an account in another member's app.
   */
  readonly tag = {
    /** The tag without its @, or null. */
    get: async (): Promise<string | null> => (await this.call<{ tag: string | null }>("GET", `/v1/accounts/${this.address}/tag`)).tag,
    /** Chooses the tag, or changes it; the account must be active. TagTaken when another account has it. */
    set: async (tag: string): Promise<string> => {
      const parsed = parseTag(tag);
      if (!parsed) throw new UmbuError("BadTag", "a tag is 3 to 20 lowercase letters, digits or _, starting with a letter");
      return (await this.call<{ tag: string }>("POST", `/v1/accounts/${this.address}/tag`, { tag: parsed })).tag;
    },
    release: async (): Promise<void> => {
      await this.call("POST", `/v1/accounts/${this.address}/tag/release`, {});
    },
  };

  readonly requests = {
    /** Creates, signs and publishes a request. The link opens the network's neutral page; `send` puts it in a payer's app. */
    create: async (input: { amount: string; reference: string; expiresIn: number; payee: { name: string; country: string } }) => {
      const request = newRequest({
        member: this.options.member,
        payee: { account: this.address, ...input.payee },
        amount: input.amount,
        reference: input.reference,
        settlement: this.settlement,
        expiresIn: input.expiresIn,
      });
      const signed = await signRequest(request, (message) => this.options.wallet.signMessage(message));
      const published = await this.call<{ id: string }>("POST", "/v1/requests", signed);
      return { id: published.id, signed, link: new URL(`/r/${published.id}`, this.options.service).toString(), encoded: encodeSignedRequest(signed) };
    },

    /**
     * Sends an open request of this account to an Umbu tag: it shows in that
     * account's list in its own app, where the payer approves it. One tag per
     * request; UnknownTag when no account has it. Answers the tag, without its @.
     */
    send: async (id: string, to: string): Promise<string> => {
      const tag = parseTag(to);
      if (!tag) throw new UmbuError("BadTag", "a tag is 3 to 20 lowercase letters, digits or _, starting with a letter");
      return (await this.call<{ sentTo: string }>("POST", `/v1/requests/${id}/send`, { to: tag })).sentTo;
    },

    /**
     * The requests payees sent to this account's tag that it can still pay,
     * newest first, each checked against its payee's signature. `newContact`
     * is true when this account never paid that payee before.
     */
    inbox: async (): Promise<SentRequest[]> => {
      const { requests } = await this.call<{ requests: SentRequestView[] }>("GET", `/v1/accounts/${this.address}/requests`);
      return checkSentRequests(requests, this.settlement);
    },

    /** Declines a request sent to this account; with `block`, that payee's later requests do not show either. */
    decline: async (id: string, options: { block?: boolean } = {}): Promise<void> => {
      await this.call("POST", `/v1/requests/${id}/decline`, { block: options.block === true });
    },

    /** Opens a request by id and checks it the way a payer must: signature, settlement, validity and payee. */
    open: async (id: string) => {
      const view = await this.raw<{ id: string; status: string; request: unknown }>("GET", `/v1/requests/${id}`);
      const { id: checked, request } = verifyRequest(view.request, this.settlement);
      if (checked !== id) throw new UmbuError("WrongRequest", "the service sent another request");
      const payee = await capabilities(this.options.service, request.payee.account, { rpc: this.server, registry: this.registry });
      if (payee.state !== "admitted") throw new UmbuError("PayeeNotReady", "the payee cannot receive private payments");
      if (view.status === "paid") this.journal.removeItem(journalKey(this.address, id));
      return { id, status: view.status, request: request as PaymentRequest };
    },
  };

  /**
   * Waits up to `seconds` for the network to confirm a payment made from here.
   * A payment the auditor refused for landing after its quote is reported
   * again with a new quote, and no money moves. True once the request is paid.
   */
  async confirm(id: string, seconds = 180): Promise<boolean> {
    let retries = 0;
    for (const until = Date.now() + seconds * 1000; Date.now() <= until; await new Promise((resolve) => setTimeout(resolve, 3000))) {
      const { status } = await this.raw<{ status: string }>("GET", `/v1/requests/${id}`);
      if (status === "paid") {
        this.journal.removeItem(journalKey(this.address, id));
        return true;
      }
      if (status === "paying") continue;
      if (status !== "open" || !this.unfinished(id) || retries++ >= 2) return false;
      if (!(await this.exclusive(id, () => this.resume(id)))) return false;
    }
    return false;
  }

  /**
   * The member's usage statement for a period: its confirmed payments, its
   * part of their pool fees and its weight in the vault fee. The wallet must
   * be the member's own account (members.json).
   */
  usage(period: { from?: Date; to?: Date } = {}): Promise<Statement> {
    const query = new URLSearchParams();
    if (period.from) query.set("from", period.from.toISOString());
    if (period.to) query.set("to", period.to.toISOString());
    return this.call<Statement>("GET", `/v1/members/${this.options.member}/usage${query.size ? `?${query}` : ""}`);
  }

  readonly receipts = {
    /** The network's signed receipt of a paid request; only its payee and payer get it. */
    network: async (id: string): Promise<SignedReceipt> => {
      const signed = await this.call<SignedReceipt>("GET", `/v1/requests/${id}/receipt`);
      if (!this.receiptSigner) throw new UmbuError("NoReceiptKey", "this network does not sign receipts");
      verifyNetworkReceipt(signed, this.receiptSigner);
      if (signed.receipt.request !== id) throw new UmbuError("WrongReceipt", "the service sent the receipt of another request");
      return signed;
    },

    /**
     * For the payee: the network receipt plus a selective proof that the note
     * which paid the request is its own and what it holds, and a link that
     * carries both to a verifier with no account.
     */
    share: async (id: string, verifyUrl: string): Promise<ReceiptBundle & { link: string }> => {
      const network = await this.receipts.network(id);
      if (network.receipt.payee !== this.address) throw new UmbuError("NotThePayee", "only the payee can prove what it received");
      const pool = await this.pool();
      const note = (await pool.notes()).find((candidate) => BigInt(candidate.id) === BigInt(network.receipt.commitment));
      if (!note) throw new UmbuError("NoteNotFound", "this wallet does not hold the note that paid the request");
      const request = new this.options.spp.DisclosureRequest([note.id], "Anyone with this link", `0x${randomHex(16)}`, disclosurePurpose(id), fieldNonce());
      const disclosed = await pool.disclose(request);
      if (!disclosed) throw new UmbuError("NotRegistered", "the account must be registered to prove a payment");
      const bundle = { network, selective: disclosed.toJSON() };
      return { ...bundle, link: receiptLink(verifyUrl, bundle) };
    },
  };

  /** The pool session for this wallet, after a sync so new notes are spendable. */
  private async pool() {
    const account = await this.privacy();
    await this.client!.sync();
    return account.pool({ poolContract: this.settlement.pool });
  }

  /** The USDC this account holds outside the private balance. */
  private cashUsdc(): Promise<bigint> {
    const [code, issuer] = this.settlement.currency.split(":");
    return tokenBalance(this.server, Networks.TESTNET, new Asset(code, issuer).contractId(Networks.TESTNET), this.address);
  }

  /** Vault shares in the wallet, outside the pool: left by a move into the private balance that stopped halfway. */
  private looseShares(): Promise<bigint> {
    return tokenBalance(this.server, Networks.TESTNET, this.settlement.asset, this.address);
  }

  /**
   * The protected balance: vault shares in the pool and what they redeem for,
   * in USDC units; and `cash`, what the account holds outside it, in USDC (its
   * USDC, and any vault shares a move into the pool left in the wallet).
   */
  async balance(): Promise<{ shares: bigint; usdc: bigint; cash: bigint }> {
    const [usdcCash, loose] = await Promise.all([this.cashUsdc().catch(() => 0n), this.looseShares().catch(() => 0n)]);
    const pool = await this.pool();
    const shares = (await pool.balance()) + (await pool.pendingBalance());
    if (shares === 0n && loose === 0n) return { shares, usdc: 0n, cash: usdcCash };
    const price = await vaultPrice(this.server, Networks.TESTNET, this.settlement.asset);
    return { shares, usdc: valueOf(shares, price.supply, price.funds), cash: usdcCash + valueOf(loose, price.supply, price.funds) };
  }

  /**
   * Adds USDC from this account to its private balance, all of it when no
   * amount is given: it goes into the vault, invested at once, and its shares
   * into the pool, where it stays private and earns until it is paid out.
   * Money that enters long before it is paid is harder to match to the
   * payment. Vault shares a stopped move left in the wallet go in too.
   * Returns the USDC added and the shares the pool now holds for it.
   */
  async add(amount?: bigint): Promise<{ added: bigint; shares: bigint }> {
    const [usdcCash, loose] = await Promise.all([this.cashUsdc(), this.looseShares()]);
    const added = amount ?? usdcCash;
    if (added < 0n || added > usdcCash) throw new UmbuError("NotEnough", "this account holds less USDC than that");
    if (added === 0n && loose === 0n) throw new UmbuError("NothingToAdd", "there is no USDC to add");
    this.stage("Adding to your balance");
    if (added > 0n) await this.depositInVault(added);
    const shares = await this.intoPool();
    this.stage("Added");
    return { added, shares };
  }

  /**
   * What paying a request costs, before paying it: `fee`, the pool's fee on
   * the transactions the payment takes, in USDC at the vault's price; and
   * `topUp`, the USDC that moves into the private balance first when it is
   * short (rounded up to 100 USDC; 0 when it is not). Estimates: the share
   * price moves until the payment is sent.
   */
  async estimate(id: string): Promise<{ amount: bigint; fee: bigint; topUp: bigint }> {
    const opened = await this.requests.open(id);
    const amount = toUnits(opened.request.amount);
    const price = await vaultPrice(this.server, Networks.TESTNET, this.settlement.asset);
    const shares = sharesFor(amount, price.supply, price.funds);
    const pool = await this.pool();
    const [inPool, fee, inWallet] = await Promise.all([pool.balance(), pool.fee(), this.looseShares()]);
    const fees = inPool > shares ? await pool.estimate(shares).then((estimate) => estimate.fees, () => 2n * fee) : 2n * fee;
    const plan = topUpPlan({ shares, fees, inPool, inWallet, price });
    // Moving in costs one deposit; the new note then pays in one transfer.
    const paid = plan.movesIn ? 2n * fee : fees;
    return { amount, fee: valueOf(paid, price.supply, price.funds), topUp: plan.deposit };
  }

  /** Deposits USDC into the vault, invested at once; the shares land in the wallet. */
  private async depositInVault(amount: bigint): Promise<string> {
    const source = await this.server.getAccount(this.address);
    const call = new Contract(this.settlement.asset).call(
      "deposit",
      xdr.ScVal.scvVec([nativeToScVal(amount, { type: "i128" })]),
      xdr.ScVal.scvVec([nativeToScVal(amount, { type: "i128" })]),
      new Address(this.address).toScVal(),
      xdr.ScVal.scvBool(true),
    );
    const built = new TransactionBuilder(source, { fee: "10000000", networkPassphrase: Networks.TESTNET }).addOperation(call).setTimeout(120).build();
    const prepared = await this.server.prepareTransaction(built);
    return this.send(await this.options.wallet.signTransaction(prepared.toXDR(), Networks.TESTNET));
  }

  /**
   * Makes sure the pool holds `shares` plus its fees for this wallet. What is
   * missing comes from vault shares the wallet already has, then from a USDC
   * deposit rounded up to the next 100 USDC.
   */
  private async topUp(shares: bigint): Promise<bigint> {
    let pool = await this.pool();
    const have = await pool.balance();
    // The estimate needs notes to spend; with too few, count two transactions' fees.
    const fees = have > shares ? await pool.estimate(shares).then((estimate) => estimate.fees, async () => 2n * (await pool.fee())) : 2n * (await pool.fee());
    if (have >= shares + fees) return 0n;
    this.stage("Adding to your balance");
    const inWallet = await this.looseShares();
    const price = inWallet + have < shares + fees ? await vaultPrice(this.server, Networks.TESTNET, this.settlement.asset) : { supply: 1n, funds: 1n };
    const plan = topUpPlan({ shares, fees, inPool: have, inWallet, price });
    if (plan.deposit > 0n) await this.depositInVault(plan.deposit);
    await this.intoPool();
    pool = await this.pool();
    if ((await pool.balance()) < plan.needed) throw new UmbuError("TopUpFailed", "the deposit did not show in the balance");
    return plan.deposit;
  }

  /**
   * Puts the vault shares in the wallet into the pool, in as few deposits as
   * the pool's limits allow; the pool takes its fee on top of each one.
   * Returns the shares credited.
   */
  private async intoPool(): Promise<bigint> {
    const pool = await this.pool();
    const [info, loose] = await Promise.all([pool.poolInfo(), this.looseShares()]);
    const deposits = poolDeposits(loose, info.fee, info.minimumDepositAmount, info.maximumDepositAmount);
    if (!deposits.length) throw new UmbuError("TooLittle", "too little to move into the private balance");
    let credited = 0n;
    for (const amount of deposits) {
      const result = await pool.deposit(amount);
      if (result.status !== "ok") throw new UmbuError("TopUpFailed", result.message ?? `the deposit ended ${result.status}`);
      credited += amount;
    }
    return credited;
  }

  private get journal(): Journal {
    return this.options.journal ?? (typeof localStorage === "undefined" ? fallbackJournal : localStorage);
  }

  /** Whether a payment of this request left from here and is not confirmed yet: the next `pay` finishes it without paying again. */
  unfinished(id: string): boolean {
    return this.journal.getItem(journalKey(this.address, id)) !== null;
  }

  /**
   * Reports a transfer that paid. When the reservation lapsed, or the auditor
   * refused it for landing after its quote, it takes a new quote and reports
   * the same transfer: no money moves again.
   */
  private async report(id: string, transaction: string, sent: Quote): Promise<Quote> {
    try {
      await this.call("POST", `/v1/requests/${id}/payment`, { transaction });
      return sent;
    } catch (error) {
      if (!(error instanceof UmbuError && error.code === "NotReserved")) throw error;
    }
    const { quote } = await this.call<{ quote: Quote }>("POST", `/v1/requests/${id}/quote`, { member: this.options.member });
    if (BigInt(quote.shares) > BigInt(sent.shares)) throw new UmbuError("PaymentShort", "the payment sent is now worth less than the request; ask who you paid to confirm it");
    await this.call("POST", `/v1/requests/${id}/payment`, { transaction });
    return quote;
  }

  /**
   * Finishes a payment that left from here and is not confirmed: reports the
   * transfer that paid, or forgets the attempt when nothing landed, so paying
   * again is safe. Null when there is nothing to finish.
   */
  private async resume(id: string): Promise<{ transaction: string; topUp: bigint; quote: Quote } | null> {
    const key = journalKey(this.address, id);
    const saved = this.journal.getItem(key);
    if (!saved) return null;
    const pending = JSON.parse(saved) as PendingPayment;
    this.stage("Checking the payment already sent");
    const transaction = await landedPayment(pending, async (sent) => {
      const result = await this.server.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return "success";
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) return "failed";
      return sent.sentAt < result.oldestLedgerCloseTime ? "forgotten" : "missing";
    });
    if (!transaction) {
      this.journal.removeItem(key);
      return null;
    }
    const quote = await this.report(id, transaction, pending.quote);
    this.stage("Paid");
    return { transaction, topUp: 0n, quote };
  }

  /** Refuses a quote that asks for more shares than the amount is worth at the vault's own price. */
  private async checkQuote(quote: Quote, amount: string): Promise<void> {
    const problem = quoteProblem(quote, amount, await vaultPrice(this.server, Networks.TESTNET, this.settlement.asset));
    if (problem) throw new UmbuError("BadQuote", problem);
  }

  /** One payment of a request at a time in this browser, across tabs. */
  private exclusive<T>(id: string, run: () => Promise<T>): Promise<T> {
    const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
    if (!locks) return run();
    return locks.request(`umbu:pay:${this.address}:${id}`, { ifAvailable: true }, async (lock): Promise<T> => {
      if (!lock) throw new UmbuError("PaymentInProgress", "this payment is being made in another tab");
      return run();
    }) as Promise<T>;
  }

  /**
   * Pays a request: reserves it, tops up the protected balance when it is
   * short, then sends the shares privately through a relayer, so the payer's
   * account does not appear on the transfer. Returns the transfer's hash. The
   * payment is written down until the network confirms it: call `confirm`.
   */
  pay(id: string): Promise<{ transaction: string; topUp: bigint; quote: Quote }> {
    return this.exclusive(id, () => this.payOnce(id));
  }

  private async payOnce(id: string): Promise<{ transaction: string; topUp: bigint; quote: Quote }> {
    const opened = await this.requests.open(id);
    if (opened.status !== "open" && opened.status !== "paying") throw new UmbuError("NotPayable", `the request is ${opened.status}`);
    const resumed = await this.resume(id);
    if (resumed) return resumed;
    this.stage("Checking the request");
    const asMember = { member: this.options.member };
    let { quote } = await this.call<{ quote: Quote }>("POST", `/v1/requests/${id}/quote`, asMember);
    await this.checkQuote(quote, opened.request.amount);
    const topUp = await this.topUp(BigInt(quote.shares));
    // A fresh quote right before paying: it lasts two minutes.
    if (topUp > 0n || Date.parse(quote.expiresAt) < Date.now() + 60_000) {
      ({ quote } = await this.call<{ quote: Quote }>("POST", `/v1/requests/${id}/quote`, asMember));
      await this.checkQuote(quote, opened.request.amount);
    }

    this.stage("Paying");
    const { relayer } = await this.call<{ relayer: string }>("POST", "/v1/relay/lease", {});
    const key = journalKey(this.address, id);
    try {
      const pending: PendingPayment = { quote, expected: null, sent: [] };
      // Written down before the SPP SDK sends it, so a closed tab can tell.
      const relay = async (envelope: string) => {
        const signed = (await this.call<{ transaction: string }>("POST", "/v1/relay", { transaction: envelope })).transaction;
        const transaction = new Transaction(signed, Networks.TESTNET);
        pending.sent.push({ hash: transaction.hash().toString("hex"), maxTime: Number(transaction.timeBounds?.maxTime ?? 0), sentAt: Math.floor(Date.now() / 1000) });
        this.journal.setItem(key, JSON.stringify(pending));
        return signed;
      };
      const session = await this.client!.account(
        { networkPassphrase: Networks.TESTNET, userAddress: this.address, signerAddress: relayer },
        relayedSigner(this.options.wallet, relayer, relay),
      );
      const pool = await session.pool({ poolContract: this.settlement.pool });
      pending.expected = await pool.estimate(BigInt(quote.shares)).then((estimate) => estimate.txCount, () => null);
      const result = await pool.transfer(opened.request.payee.account, BigInt(quote.shares));
      const transaction = result.hashes.at(-1);
      // What was written down stays: the next try looks it up before paying again.
      if (result.status !== "ok" || !transaction) throw new UmbuError("PaymentFailed", result.message ?? `the transfer ended ${result.status}`);
      quote = await this.report(id, transaction, quote);
      this.stage("Paid");
      return { transaction, topUp, quote };
    } finally {
      await this.call("POST", "/v1/relay/release", {}).catch(() => {});
    }
  }
}
