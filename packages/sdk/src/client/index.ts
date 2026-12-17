// The PrivatePay Network client for browsers: one object that signs in to the
// network service, funds a testnet account, activates private receiving,
// creates and opens payment requests, and reads the protected balance.
//
//   const pay = await PrivatePay.connect({ service, member: "reference-client", wallet, spp, circuitsBaseUrl, databaseKey });
//   await pay.activate();
//   const { link } = await pay.requests.create({ amount: "250", reference: "INV-2031", expiresIn: 7 * 86400, payee });
import { Address, Asset, Contract, nativeToScVal, Networks, rpc, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import type * as Spp from "spp-sdk";

import { type Capabilities, capabilities } from "../network/capabilities.ts";
import { tokenBalance, vaultPrice } from "../network/reads.ts";
import { encodeSignedRequest, newRequest, type PaymentRequest, type Settlement, signRequest, valueOf, verifyRequest } from "../requests/index.ts";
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
import { type Journal, journalKey, landedPayment, memoryJournal, type PendingPayment } from "./resume.ts";
import { relayedSigner, sppSigner, type Wallet } from "./wallet.ts";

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
  /** The pool's event archive; by default the one the service announces. */
  bootnodeUrl?: string;
  /** Progress for the screens: "Preparing your account" and the like. */
  onStage?: (stage: string) => void;
  /** Where a payment's transactions are written down before they go out; the page's localStorage by default. */
  journal?: Journal;
}

const fallbackJournal = memoryJournal();

/** Top-ups go up to the next multiple of 100 USDC, so the deposit does not reveal the payment. */
export const TOP_UP_STEP = 1_000_000_000n;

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

export class PrivatePayError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PrivatePayError";
    this.code = code;
  }
}

export class PrivatePay {
  readonly options: ConnectOptions;
  readonly settlement: Settlement;
  private readonly server: rpc.Server;
  private readonly registry: string;
  private readonly deployments: Spp.ContractConfigInput & { rpcUrl: string; networkPassphrase: string };
  private readonly circuits: unknown;
  private readonly receiptSigner: string | null;
  private token: { value: string; until: number } | null = null;
  private client: Awaited<ReturnType<SppModule["Client"]["new"]>> | null = null;
  private account: Awaited<ReturnType<NonNullable<PrivatePay["client"]>["account"]>> | null = null;

  private constructor(options: ConnectOptions, settlement: Settlement, deployment: { deployments: any; circuits: unknown }, receiptSigner: string | null) {
    this.options = options;
    this.settlement = settlement;
    this.receiptSigner = receiptSigner;
    this.deployments = deployment.deployments;
    this.circuits = deployment.circuits;
    if (this.deployments.networkPassphrase !== Networks.TESTNET) throw new PrivatePayError("WrongNetwork", "the network service is not on testnet");
    this.server = new rpc.Server(this.deployments.rpcUrl);
    this.registry = this.deployments.public_key_registry;
  }

  static async connect(options: ConnectOptions): Promise<PrivatePay> {
    const get = async (path: string) => {
      const response = await fetch(new URL(path, options.service));
      if (!response.ok) throw new PrivatePayError("ServiceDown", `${path} answered ${response.status}`);
      return response.json();
    };
    const [known, deployment] = await Promise.all([get("/.well-known/privatepay.json"), get("/v1/deployment")]);
    if (!known.profiles.includes("privatepay/1")) throw new PrivatePayError("UnknownProfile", "the service does not speak privatepay/1");
    return new PrivatePay({ ...options, bootnodeUrl: options.bootnodeUrl ?? known.bootnode ?? undefined }, known.settlements[0], deployment, known.receipts?.signer ?? null);
  }

  /**
   * Checks a receipt link's receipts with no account: the network receipt
   * against the key the service announces, and the selective one against the
   * pool, with the verifying key pinned in this SDK.
   */
  static async verifyReceipt(options: { service: string; spp: SppModule; circuitsBaseUrl: string }, bundle: ReceiptBundle): Promise<ReceiptCheck> {
    const get = async (path: string) => {
      const response = await fetch(new URL(path, options.service));
      if (!response.ok) throw new PrivatePayError("ServiceDown", `${path} answered ${response.status}`);
      return response.json();
    };
    const [known, deployment] = await Promise.all([get("/.well-known/privatepay.json"), get("/v1/deployment")]);
    let receipt: NetworkReceipt | null = null;
    let problem: string | null = null;
    try {
      if (!known.receipts?.signer) throw new PrivatePayError("NoReceiptKey", "this network does not sign receipts");
      receipt = verifyNetworkReceipt(bundle.network, known.receipts.signer);
      if (!known.settlements.some((settlement: Settlement) => settlement.pool === receipt!.pool)) throw new PrivatePayError("WrongPool", "the receipt is for another pool");
    } catch (error) {
      receipt = null;
      problem = (error as Error).message;
    }
    if (!receipt || bundle.selective === undefined) return { receipt, problem, selective: null };
    const vkHash = disclosureVkHash(bundle.selective);
    const mismatches = selectiveMismatches(bundle.selective, receipt);
    if (!vkHash) return { receipt, problem, selective: { proof: false, context: false, root: false, unspent: false, mismatches } };
    await options.spp.default();
    const report = await options.spp.verifySelectiveDisclosure(deployment.deployments.rpcUrl, JSON.stringify(bundle.selective), vkHash, {
      contractConfig: deployment.deployments,
      circuitsBaseUrl: options.circuitsBaseUrl,
      circuitLock: deployment.circuits,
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
      const known = await (await fetch(new URL("/.well-known/privatepay.json", this.options.service))).json();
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
    if (!response.ok) throw new PrivatePayError(answer.error ?? "Failed", answer.message ?? `${path} answered ${response.status}`);
    return answer as T;
  }

  /** Testnet only: XLM from Friendbot for fees, then 1,000 test USDC from Blend's faucet. */
  async fund(): Promise<void> {
    this.stage("Opening your account");
    const friendbot = await fetch(`https://friendbot.stellar.org/?addr=${this.address}`);
    if (!friendbot.ok && !(await friendbot.text()).includes("createAccountAlreadyExist")) throw new PrivatePayError("FundingFailed", "Friendbot did not fund the account");
    this.stage("Adding test funds");
    const { envelope } = await this.call<{ envelope: string }>("POST", "/v1/faucet", {});
    const transaction = new Transaction(envelope, Networks.TESTNET);
    // Sign only trustlines for this account and payments into it.
    for (const operation of transaction.operations) {
      const own = (operation.source ?? transaction.source) === this.address;
      const fine = (operation.type === "changeTrust" && own) || (operation.type === "payment" && !own && operation.destination === this.address);
      if (!fine || transaction.source === this.address) throw new PrivatePayError("FundingFailed", "the faucet sent a transaction this wallet will not sign");
    }
    await this.send(await this.options.wallet.signTransaction(envelope, Networks.TESTNET));
  }

  private async send(envelope: string): Promise<string> {
    const sent = await this.server.sendTransaction(new Transaction(envelope, Networks.TESTNET));
    if (sent.status === "ERROR") throw new PrivatePayError("Refused", "the network refused the transaction");
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await this.server.getTransaction(sent.hash);
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) throw new PrivatePayError("Failed", `transaction ${sent.hash} failed`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new PrivatePayError("Timeout", `transaction ${sent.hash} not confirmed`);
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
    if (now.state === "blocked") throw new PrivatePayError("Blocked", "this account cannot use the network");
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

  readonly requests = {
    /** Creates, signs and publishes a request. The link opens the network's neutral page. */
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

    /** Opens a request by id and checks it the way a payer must: signature, settlement, validity and payee. */
    open: async (id: string) => {
      const view = await this.raw<{ id: string; status: string; request: unknown }>("GET", `/v1/requests/${id}`);
      const { id: checked, request } = verifyRequest(view.request, this.settlement);
      if (checked !== id) throw new PrivatePayError("WrongRequest", "the service sent another request");
      const payee = await capabilities(this.options.service, request.payee.account, { rpc: this.server, registry: this.registry });
      if (payee.state !== "admitted") throw new PrivatePayError("PayeeNotReady", "the payee cannot receive private payments");
      return { id, status: view.status, request: request as PaymentRequest };
    },
  };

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
      if (!this.receiptSigner) throw new PrivatePayError("NoReceiptKey", "this network does not sign receipts");
      verifyNetworkReceipt(signed, this.receiptSigner);
      if (signed.receipt.request !== id) throw new PrivatePayError("WrongReceipt", "the service sent the receipt of another request");
      return signed;
    },

    /**
     * For the payee: the network receipt plus a selective proof that the note
     * which paid the request is its own and what it holds, and a link that
     * carries both to a verifier with no account.
     */
    share: async (id: string, verifyUrl: string): Promise<ReceiptBundle & { link: string }> => {
      const network = await this.receipts.network(id);
      if (network.receipt.payee !== this.address) throw new PrivatePayError("NotThePayee", "only the payee can prove what it received");
      const pool = await this.pool();
      const note = (await pool.notes()).find((candidate) => BigInt(candidate.id) === BigInt(network.receipt.commitment));
      if (!note) throw new PrivatePayError("NoteNotFound", "this wallet does not hold the note that paid the request");
      const request = new this.options.spp.DisclosureRequest([note.id], "Anyone with this link", `0x${randomHex(16)}`, disclosurePurpose(id), fieldNonce());
      const disclosed = await pool.disclose(request);
      if (!disclosed) throw new PrivatePayError("NotRegistered", "the account must be registered to prove a payment");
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

  /**
   * The protected balance: vault shares in the pool and what they redeem for,
   * in USDC units; and `cash`, the USDC the account holds outside it.
   */
  async balance(): Promise<{ shares: bigint; usdc: bigint; cash: bigint }> {
    const [code, issuer] = this.settlement.currency.split(":");
    const cash = await tokenBalance(this.server, Networks.TESTNET, new Asset(code, issuer).contractId(Networks.TESTNET), this.address).catch(() => 0n);
    const pool = await this.pool();
    const shares = (await pool.balance()) + (await pool.pendingBalance());
    if (shares === 0n) return { shares, usdc: 0n, cash };
    const price = await vaultPrice(this.server, Networks.TESTNET, this.settlement.asset);
    return { shares, usdc: valueOf(shares, price.supply, price.funds), cash };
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
    const needed = shares + fees;
    if (have >= needed) return 0n;
    this.stage("Adding to your balance");
    const vault = this.settlement.asset;
    let loose = await tokenBalance(this.server, Networks.TESTNET, vault, this.address);
    let deposited = 0n;
    if (have + loose < needed) {
      const price = await vaultPrice(this.server, Networks.TESTNET, vault);
      // One extra fee of margin: the price moves between the read and the deposit.
      const value = valueOf(needed - have - loose, price.supply, price.funds) + 10_000_000n;
      deposited = ((value + TOP_UP_STEP - 1n) / TOP_UP_STEP) * TOP_UP_STEP;
      await this.depositInVault(deposited);
      loose = await tokenBalance(this.server, Networks.TESTNET, vault, this.address);
    }
    // The pool takes its fee on top of what it credits.
    const result = await pool.deposit(loose - (await pool.fee()));
    if (result.status !== "ok") throw new PrivatePayError("TopUpFailed", result.message ?? `the deposit ended ${result.status}`);
    pool = await this.pool();
    if ((await pool.balance()) < needed) throw new PrivatePayError("TopUpFailed", "the deposit did not show in the balance");
    return deposited;
  }

  private get journal(): Journal {
    return this.options.journal ?? (typeof localStorage === "undefined" ? fallbackJournal : localStorage);
  }

  /** Whether a payment of this request was sent from here and not yet reported: the next `pay` finishes it. */
  sentNotReported(id: string): boolean {
    return this.journal.getItem(journalKey(this.address, id)) !== null;
  }

  /**
   * Finishes a payment a closed tab left behind: reports the transaction that
   * paid, or forgets the attempt when nothing landed so paying again is safe.
   */
  private async resume(id: string): Promise<{ transaction: string; topUp: bigint; quote: Quote } | null> {
    const key = journalKey(this.address, id);
    const saved = this.journal.getItem(key);
    if (!saved) return null;
    const pending = JSON.parse(saved) as PendingPayment;
    this.stage("Checking the payment already sent");
    const transaction = await landedPayment(pending, async (hash) => {
      const { status } = await this.server.getTransaction(hash);
      return status === rpc.Api.GetTransactionStatus.SUCCESS ? "success" : status === rpc.Api.GetTransactionStatus.FAILED ? "failed" : "missing";
    });
    if (transaction) {
      await this.call("POST", `/v1/requests/${id}/payment`, { transaction }, transaction);
      this.stage("Paid");
    }
    this.journal.removeItem(key);
    return transaction ? { transaction, topUp: 0n, quote: pending.quote } : null;
  }

  /**
   * Pays a request: reserves it, tops up the protected balance when it is
   * short, then sends the shares privately through a relayer, so the payer's
   * account does not appear on the transfer. Returns the transfer's hash.
   */
  async pay(id: string): Promise<{ transaction: string; topUp: bigint; quote: Quote }> {
    const opened = await this.requests.open(id);
    if (opened.status !== "open" && opened.status !== "paying") throw new PrivatePayError("NotPayable", `the request is ${opened.status}`);
    const resumed = await this.resume(id);
    if (resumed) return resumed;
    this.stage("Checking the request");
    const asMember = { member: this.options.member };
    let { quote } = await this.call<{ quote: Quote }>("POST", `/v1/requests/${id}/quote`, asMember);
    const topUp = await this.topUp(BigInt(quote.shares));
    // A fresh quote right before paying: it lasts two minutes.
    if (topUp > 0n || Date.parse(quote.expiresAt) < Date.now() + 60_000) ({ quote } = await this.call<{ quote: Quote }>("POST", `/v1/requests/${id}/quote`, asMember));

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
      if (result.status !== "ok" || !transaction) {
        this.journal.removeItem(key);
        throw new PrivatePayError("PaymentFailed", result.message ?? `the transfer ended ${result.status}`);
      }
      await this.call("POST", `/v1/requests/${id}/payment`, { transaction }, transaction);
      this.journal.removeItem(key);
      this.stage("Paid");
      return { transaction, topUp, quote };
    } finally {
      await this.call("POST", "/v1/relay/release", {}).catch(() => {});
    }
  }
}
