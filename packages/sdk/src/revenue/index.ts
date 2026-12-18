// Usage and revenue split of the network (SPEC 5.3). Pure functions: the
// service builds a member's statement with them and anyone can recompute it.
//
// Two incomes, split by versioned rules (members.json, test values):
// - The pool fee, which every private transaction pays in vault shares. Each
//   confirmed payment's fee splits between the network, the payer's member and
//   the payee's member, and the network pays a member's part in shares.
// - The vault fee, a cut of the yield on every protected balance. A member's
//   cut follows its customers' protected balance over time (share × seconds),
//   which the auditor reads with the view key.

/** Basis points: 10,000 is the whole. */
export type Weights = Record<string, number>;

export interface Rules {
  /** The version a request keeps: the date it starts, as text. */
  version: string;
  /** When it starts to apply, by the request's creation time. */
  from: string;
  poolFee: { network: number; payerMember: number; payeeMember: number };
  vaultFee: { network: number; members: number };
}

export interface Member {
  id: string;
  name: string;
  /** The Stellar account that signs in for the member's statement and receives its part. */
  account: string;
  /** Where the member's app opens a payment request: `${app}#/pay/${id}`. The request page shows a button for each member that has one. */
  app?: string;
}

/** An app address: https, or http on this machine for local runs, ending in / and with no query or fragment. */
function isAppAddress(value: unknown): boolean {
  if (typeof value !== "string" || !value.endsWith("/")) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const local = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  return (url.protocol === "https:" || local) && !url.search && !url.hash;
}

export interface MembersFile {
  members: Member[];
  rules: Rules[];
}

export const NETWORK = "network";

/** Checks the members file: known shapes, weights that add up to 10,000, versions in order. */
export function checkMembers(file: MembersFile): MembersFile {
  const total = (weights: Record<string, number>) => Object.values(weights).reduce((sum, value) => sum + value, 0);
  if (!file.rules.length) throw new Error("no rules");
  file.rules.forEach((rules, index) => {
    for (const [name, weights] of Object.entries({ poolFee: rules.poolFee, vaultFee: rules.vaultFee })) {
      if (Object.values(weights).some((value) => !Number.isInteger(value) || value < 0)) throw new Error(`${rules.version}: ${name} has a weight that is not a whole number`);
      if (total(weights) !== 10_000) throw new Error(`${rules.version}: ${name} does not add up to 10,000`);
    }
    if (Number.isNaN(Date.parse(rules.from))) throw new Error(`${rules.version}: from is not a date`);
    if (index > 0 && Date.parse(rules.from) <= Date.parse(file.rules[index - 1].from)) throw new Error(`${rules.version}: versions must start in order`);
  });
  const ids = new Set(file.members.map((member) => member.id));
  if (ids.size !== file.members.length || ids.has(NETWORK)) throw new Error("member ids must be unique and not 'network'");
  for (const member of file.members)
    if (member.app !== undefined && !isAppAddress(member.app)) throw new Error(`${member.id}: app must be an https address ending in /`);
  return file;
}

/** The rules in force at `when`. */
export function rulesAt(rules: Rules[], when: Date): Rules {
  const found = [...rules].reverse().find((candidate) => Date.parse(candidate.from) <= when.getTime());
  if (!found) throw new Error(`no rules in force at ${when.toISOString()}`);
  return found;
}

/**
 * Splits `total` units by weights. The parts always add up to the total: each
 * gets the floor of its share, and the units left over go one by one to the
 * largest remainders, ties to the earlier name in `order`.
 */
export function split(total: bigint, weights: [string, bigint][]): Record<string, bigint> {
  if (total < 0n) throw new Error("cannot split a negative total");
  const sum = weights.reduce((acc, [, weight]) => acc + weight, 0n);
  const parts: Record<string, bigint> = {};
  for (const [name] of weights) parts[name] = 0n;
  if (sum === 0n) {
    if (total !== 0n) throw new Error("no weights to split by");
    return parts;
  }
  const remainders: { name: string; remainder: bigint; index: number }[] = [];
  let given = 0n;
  weights.forEach(([name, weight], index) => {
    if (weight < 0n) throw new Error("weights cannot be negative");
    const exact = total * weight;
    parts[name] += exact / sum;
    given += exact / sum;
    remainders.push({ name, remainder: exact % sum, index });
  });
  remainders.sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (let left = total - given, at = 0; left > 0n; left--, at++) parts[remainders[at].name] += 1n;
  return parts;
}

/** One confirmed payment, as the network meters it. */
export interface UsageEvent {
  request: string;
  transaction: string;
  payeeMember: string;
  payerMember: string | null;
  amount: string;
  shares: string;
  /** The pool fee its transfer paid, in share units. */
  poolFee: string;
  rules: string;
  confirmedAt: string;
}

/**
 * Who gets what of one payment's pool fee. A payer with no known member
 * leaves that part to the network; one member on both sides gets both parts.
 */
export function poolFeeParts(event: UsageEvent, rules: Rules): Record<string, bigint> {
  const weights: [string, bigint][] = [
    [NETWORK, BigInt(rules.poolFee.network)],
    [`payer:${event.payerMember ?? NETWORK}`, BigInt(rules.poolFee.payerMember)],
    [`payee:${event.payeeMember}`, BigInt(rules.poolFee.payeeMember)],
  ];
  const parts: Record<string, bigint> = {};
  for (const [name, value] of Object.entries(split(BigInt(event.poolFee), weights))) {
    const who = name.replace(/^(payer|payee):/, "");
    parts[who] = (parts[who] ?? 0n) + value;
  }
  return parts;
}

/** A member's protected balance from the close of a ledger on, in share units. */
export interface BalanceSample {
  at: Date;
  member: string;
  shares: bigint;
}

/**
 * Share × seconds per member in a window: each balance counts from its time
 * until the member's next sample, or the end of the window.
 */
export function shareSeconds(samples: BalanceSample[], from: Date, to: Date): Record<string, bigint> {
  const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
  const byMember = new Map<string, BalanceSample[]>();
  for (const sample of [...samples].sort((a, b) => a.at.getTime() - b.at.getTime())) byMember.set(sample.member, [...(byMember.get(sample.member) ?? []), sample]);
  const result: Record<string, bigint> = {};
  for (const [member, list] of byMember) {
    let total = 0n;
    list.forEach((sample, index) => {
      const start = Math.max(seconds(sample.at), seconds(from));
      const end = Math.min(seconds(list[index + 1]?.at ?? to), seconds(to));
      if (end > start) total += sample.shares * BigInt(end - start);
    });
    result[member] = total;
  }
  return result;
}

/** A member's statement for a period: its payments, its part of their pool fees and its weight in the vault fee. */
export interface Statement {
  member: string;
  from: string;
  to: string;
  rules: string[];
  payments: (UsageEvent & { role: "payer" | "payee" | "both"; memberPart: string })[];
  totals: { payments: number; poolFees: string; memberPart: string };
  vaultFee: { memberShareSeconds: string; poolShareSeconds: string; memberWeight: number; fractionBps: number };
}

export function statement(input: {
  member: string;
  from: Date;
  to: Date;
  events: UsageEvent[];
  rules: Rules[];
  /** The member's and the whole pool's share × seconds in the period. */
  memberShareSeconds: bigint;
  poolShareSeconds: bigint;
}): Statement {
  const mine = input.events.filter((event) => event.payeeMember === input.member || event.payerMember === input.member);
  const byVersion = new Map(input.rules.map((rules) => [rules.version, rules]));
  const payments = mine.map((event) => {
    const rules = byVersion.get(event.rules);
    if (!rules) throw new Error(`unknown rules ${event.rules}`);
    const role: "payer" | "payee" | "both" = event.payeeMember === event.payerMember ? "both" : event.payeeMember === input.member ? "payee" : "payer";
    return { ...event, role, memberPart: (poolFeeParts(event, rules)[input.member] ?? 0n).toString() };
  });
  const sum = (values: string[]) => values.reduce((total, value) => total + BigInt(value), 0n).toString();
  const latest = rulesAt(input.rules, input.to);
  const fraction = input.poolShareSeconds === 0n ? 0n : (input.memberShareSeconds * BigInt(latest.vaultFee.members)) / input.poolShareSeconds;
  return {
    member: input.member,
    from: input.from.toISOString(),
    to: input.to.toISOString(),
    rules: [...new Set(payments.map((payment) => payment.rules))],
    payments,
    totals: { payments: payments.length, poolFees: sum(payments.map((payment) => payment.poolFee)), memberPart: sum(payments.map((payment) => payment.memberPart)) },
    vaultFee: {
      memberShareSeconds: input.memberShareSeconds.toString(),
      poolShareSeconds: input.poolShareSeconds.toString(),
      memberWeight: latest.vaultFee.members,
      fractionBps: Number(fraction),
    },
  };
}

/** The statement's payments as CSV, with a totals line. */
export function statementCsv(statement: Statement): string {
  const header = ["confirmed_at", "request", "role", "amount_usdc", "shares", "pool_fee_shares", "member_part_shares", "transaction", "rules"];
  const rows = statement.payments.map((payment) => [payment.confirmedAt, payment.request, payment.role, payment.amount, payment.shares, payment.poolFee, payment.memberPart, payment.transaction, payment.rules]);
  rows.push(["total", "", "", "", "", statement.totals.poolFees, statement.totals.memberPart, "", ""]);
  return `${[header, ...rows].map((row) => row.join(",")).join("\n")}\n`;
}
