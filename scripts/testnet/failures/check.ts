// Checks a record of refused transactions (task D1-10). Pure: no network and no
// files, so the record checks the same way on any machine and an edited one fails.
//
// Each case is something the network must not allow. Three things have to hold:
// the contract refused it with the expected error, the accounting model refuses
// it with the same one, and what everyone holds is the same before and after.
import { attempt, type Op, type RefusedBy } from "../../../packages/sdk/src/accounting/index.ts";
import { worldFrom } from "../full-run/replay.ts";
import { units } from "../reconcile/checks.ts";
import type { Snapshot } from "../reconcile/read.ts";

/** Names of the errors the cases expect, by the number the contract gives. The verifier checks the pool's proofs. */
const ERRORS: Record<"vault" | "pool" | "verifier" | "token", Record<number, string>> = {
  vault: {
    110: "AmountNotAllowed",
    111: "InsufficientBalance",
    117: "InsufficientAmount",
    124: "AmountOverTotalSupply",
    130: "Unauthorized",
    144: "StrategyPaused",
    160: "InsufficientOutputAmount",
  },
  pool: { 6: "WrongExtAmount", 7: "InvalidProof", 9: "AlreadySpentNullifier", 10: "WrongExtHash", 18: "DepositsPaused" },
  verifier: { 0: "InvalidProof" },
  token: { 10: "BalanceError", 13: "TrustlineMissing" },
};

/** The refusals the SPP wallet words in its own way, before any transaction exists. */
const WALLET_ERRORS: [RegExp, string][] = [
  [/RegisterAtASP/, "NotAdmitted"],
  [/deposits into pool \w+ are paused/, "DepositsPaused"],
  [/insufficient|you have nothing to send|not enough/i, "InsufficientNotes"],
];

export interface RefusedCase {
  title: string;
  /**
   * `simulated` on the contract, so nothing was sent; `sent` to the network,
   * which recorded it as failed; or refused by the `wallet` itself.
   */
  how: "simulated" | "sent" | "wallet";
  expected: { by: RefusedBy | "verifier"; code: string };
  /** What came back: the contract and its error number, or the wallet's message. `null` when nothing refused it. */
  got: { by: "vault" | "pool" | "verifier" | "token" | "other"; error: number } | { by: "wallet"; message: string } | null;
  /** The same thing in the model's terms, when the model covers it. */
  op?: Op;
  hash?: string;
  ledger?: number;
}

/** Something that must keep working in that situation, simulated on the contract. */
export interface AllowedCase {
  title: string;
  op: Op;
  accepted: boolean;
  ledger: number;
}

export interface Sent {
  title: string;
  hash: string;
}

export interface Group {
  title: string;
  /** Transactions that set the situation up, then the readings around the cases, then those that undo it. */
  setup: Sent[];
  before: Snapshot;
  cases: RefusedCase[];
  allowed: AllowedCase[];
  after: Snapshot;
  closing: Sent[];
}

export interface FailureRecord {
  network: string;
  /** What each wallet had in the pool while the cases ran. Not public: it comes from the wallets. */
  groups: (Group & { notes: Record<string, bigint> })[];
}

/** The error's name, or its number or message when it is not one of those expected here. */
export function nameOf(got: NonNullable<RefusedCase["got"]>): string {
  if (got.by === "wallet") return WALLET_ERRORS.find(([pattern]) => pattern.test(got.message))?.[1] ?? got.message;
  return (got.by === "other" ? undefined : ERRORS[got.by][got.error]) ?? `error ${got.error}`;
}

/** Everything the network keeps that only a transaction of ours could move. Blend's rate moves the rest. */
export const holdings = ({ vault, strategy, pool, allowlist, wallets, usdc, booked, depositsPaused }: Snapshot): Record<string, bigint | boolean> => ({
  "vault supply": vault.totalSupply,
  "vault idle": vault.idle,
  "vault strategy shares": strategy.vaultShares,
  "vault booked balance": booked.prevBalance,
  "vault booked gains": booked.gainsOrLosses,
  "vault locked fee": booked.lockedFee,
  "strategy paused": vault.allocations[0].paused,
  "deposits paused": depositsPaused ?? false,
  "pool shares": pool.shareBalance,
  "pool notes": pool.notesTotal,
  "pool fees": pool.feesTotal,
  "pool leaves": pool.nextIndex,
  "allowlist leaves": allowlist.nextIndex,
  ...Object.fromEntries(Object.entries(wallets).map(([name, amount]) => [`shares of ${name}`, amount])),
  ...Object.fromEntries(Object.entries(usdc).map(([name, amount]) => [`usdc of ${name}`, amount])),
});

export function caseProblems(item: RefusedCase, world: ReturnType<typeof worldFrom>): string[] {
  const problems: string[] = [];
  const { expected, got } = item;
  if (!got) problems.push("nothing refused it");
  else if (got.by !== expected.by || nameOf(got) !== expected.code)
    problems.push(`expected ${expected.by}: ${expected.code}, got ${got.by}: ${nameOf(got)}`);
  if (item.how === "sent" && !item.hash) problems.push("sent, but with no transaction hash");
  if (item.op) {
    const { refusal } = attempt(world, item.op);
    if (!refusal) problems.push("the model accepts it");
    else if (refusal.by !== expected.by || refusal.code !== expected.code)
      problems.push(`the model refuses it with ${refusal.by}: ${refusal.code}`);
  }
  return problems;
}

/** Every problem in the record, each with the group and case it belongs to. Empty when the record holds. */
export function problemsOf(record: FailureRecord): string[] {
  return record.groups.flatMap((group) => {
    const problems: string[] = [];
    const world = worldFrom(group.before, group.notes);
    for (const item of group.cases) problems.push(...caseProblems(item, world).map((problem) => `${item.title}: ${problem}`));
    for (const item of group.allowed) {
      if (!item.accepted) problems.push(`${item.title}: the contract refuses it`);
      const { refusal } = attempt(world, item.op);
      if (refusal) problems.push(`${item.title}: the model refuses it with ${refusal.by}: ${refusal.code}`);
    }
    const after = holdings(group.after);
    for (const [name, value] of Object.entries(holdings(group.before)))
      if (after[name] !== value) problems.push(`${name} went from ${value} to ${after[name]}`);
    return problems.map((problem) => `${group.title}: ${problem}`);
  });
}

const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";
const link = (hash: string) => `[\`${hash.slice(0, 8)}…\`](${EXPLORER}${hash})`;
const HOW = { simulated: "simulated on the contract", wallet: "the wallet, before any transaction" };

/** The record as a Markdown page. */
export function summary(record: FailureRecord): string {
  const problems = problemsOf(record);
  const first = record.groups[0].before;
  const last = record.groups.at(-1)!.after;
  const cases = record.groups.flatMap((group) => group.cases);
  const sent = cases.filter((item) => item.how === "sent").length;
  const modelled = cases.filter((item) => item.op).length;
  const lines = [
    `# Refused transactions on Stellar Testnet, ledgers ${first.ledger} to ${last.ledger}`,
    "",
    `Run on ${first.readAt.slice(0, 10)}, ${first.readAt.slice(11, 16)} to ${last.readAt.slice(11, 16)} UTC, with test assets: things the vault, the pool and the`,
    "wallet must not allow, tried on the real contracts.",
    "",
    problems.length === 0
      ? `All ${cases.length} were refused with the expected error, and no balance moved. The accounting model covers ${modelled} of them and refuses each with the same error. ${sent} were sent to the network, which recorded them as failed.`
      : `**The check found ${problems.length} problem${problems.length === 1 ? "" : "s"}**, listed at the end.`,
    "",
    ...record.groups.flatMap((group) => [
      `## ${group.title}`,
      "",
      ...(group.setup.length > 0 ? ["Set up first:", "", ...group.setup.map(({ title, hash }) => `- ${title} (${link(hash)})`), ""] : []),
      "| Tried | Refused by | Error | How |",
      "|---|---|---|---|",
      ...group.cases.map(({ title, got, how, hash }) => {
        const number = got && got.by !== "wallet" ? ` (${got.error})` : "";
        return `| ${title} | ${got?.by ?? "nobody"} | ${got ? `\`${nameOf(got)}\`${number}` : "none"} | ${how === "sent" ? `sent and failed: ${hash ? link(hash) : "no hash"}` : HOW[how]} |`;
      }),
      "",
      ...(group.allowed.length > 0
        ? ["Still works meanwhile:", "", ...group.allowed.map(({ title, accepted }) => `- ${title}${accepted ? "" : " (**refused**)"}`), ""]
        : []),
      `Every balance is the same at ledgers ${group.before.ledger} and ${group.after.ledger}, before and after these attempts: ${units(group.after.vault.totalSupply)} vault shares in all, ${units(group.after.pool.shareBalance)} of them in the pool.`,
      "",
      ...(group.closing.length > 0 ? ["Afterwards:", "", ...group.closing.map(({ title, hash }) => `- ${title} (${link(hash)})`), ""] : []),
    ]),
    "## Check it again",
    "",
    "Against the live contracts, with no key: the first table, simulated again.",
    "",
    "```bash",
    "npm run failures",
    "```",
    "",
    "The JSON file next to this page holds the readings and the answers. The tests",
    "check it against the accounting model, offline (`npx vitest run tests/failures.test.ts`).",
    "",
    ...(problems.length > 0 ? ["## Problems", "", ...problems.map((problem) => `- ${problem}`), ""] : []),
  ];
  return lines.join("\n");
}
