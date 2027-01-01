/** Budgets, transfers, investment contributions and asset valuations (SPEC §6). */
import { nowIso } from "../db";
import type { HledgerTransaction } from "../hledger/web";
import { validateMonth, type BudgetChange } from "../journal/budgets";
import { cleanText, validateDate, type Transaction } from "../journal/format";
import * as M from "../money";
import type { Money } from "../money";
import { accountType, CONTRIBUTIONS, isAssetKind, UNREALIZED } from "../naming";
import { transferPostings } from "../journal/transfers";
import { ulid } from "../ulid";
import { getAccount, getEntity, type AccountRow } from "./accounts";
import { ServiceError, type ServiceContext } from "./context";
import { serial } from "./imports";
import { flatPostings } from "./reports";

function money(v: unknown, what: string): Money {
  try {
    if (typeof v === "number") return M.cents(v);
    if (typeof v === "string") return M.parse(v);
  } catch {
    // fall through
  }
  throw new ServiceError(`${what} must be a decimal string (e.g. "400.00") or integer cents`);
}

function date(v: unknown, what = "date"): string {
  if (typeof v !== "string") throw new ServiceError(`${what} must be YYYY-MM-DD`);
  try {
    validateDate(v);
  } catch {
    throw new ServiceError(`${what} must be YYYY-MM-DD`);
  }
  return v;
}

// ---- Budgets ------------------------------------------------------------

export async function listBudgets(ctx: ServiceContext, entity?: string) {
  const all = await ctx.store.readBudgets();
  return all.filter((c) => !entity || c.entity === entity).map((c) => ({ ...c, amount: M.format(c.amount), amount_cents: M.toCents(c.amount) }));
}

/** Set monthly amounts from `month` onward (later explicit changes still apply). */
export async function setBudgets(
  ctx: ServiceContext,
  actor: string,
  items: Array<{ entity: string; account: string; month: string; amount: unknown }>,
): Promise<number> {
  if (!Array.isArray(items) || items.length === 0) throw new ServiceError("expected a non-empty list of budget amounts");
  const parsed: BudgetChange[] = items.map((i, n) => {
    if (!getEntity(ctx, i.entity)) throw new ServiceError(`item ${n}: unknown entity ${JSON.stringify(i.entity)}`, 404);
    try {
      validateMonth(i.month);
    } catch {
      throw new ServiceError(`item ${n}: month must be YYYY-MM`);
    }
    if (typeof i.account !== "string" || !/^(Expenses|Income):/.test(i.account)) throw new ServiceError(`item ${n}: account must be an Income or Expenses account`);
    const amount = money(i.amount, `item ${n}: amount`);
    if (M.isNegative(amount)) throw new ServiceError(`item ${n}: amount must not be negative`);
    return { entity: i.entity, account: i.account, month: i.month, amount };
  });
  const before = await ctx.store.readBudgets();
  await ctx.store.declareAccounts([...new Set(parsed.map((p) => p.account))].map((name) => ({ name, type: accountType(name) })));
  const after = await ctx.store.updateBudgets((current) => [...current.filter((c) => !parsed.some((p) => p.entity === c.entity && p.account === c.account && p.month === c.month)), ...parsed]);
  await ctx.audit.append({
    actor,
    operation: "budget.set",
    inputs: parsed.map((p) => ({ ...p, amount: M.toCents(p.amount) })),
    before: before.length,
    after: after.length,
  });
  return parsed.length;
}

function positive(v: unknown): Money {
  const amount = money(v, "amount");
  if (M.isZero(amount)) throw new ServiceError("amount must not be zero");
  if (M.isNegative(amount)) throw new ServiceError("amount must be positive");
  return amount;
}

// ---- Transfers ----------------------------------------------------------

type TransferInput = { from: string; to: string; amount: unknown; date: unknown; memo?: string };
type TransferResult = { wmma_id: string; postings: Array<{ account: string; amount: string; entity?: string }> };

export const recordTransfer = (ctx: ServiceContext, actor: string, input: TransferInput): Promise<TransferResult> => serial(() => transfer(ctx, actor, input));

async function transfer(ctx: ServiceContext, actor: string, input: TransferInput): Promise<TransferResult> {
  const from = getAccount(ctx, input.from);
  const to = getAccount(ctx, input.to);
  if (!from) throw new ServiceError(`unknown account ${JSON.stringify(input.from)}`, 404);
  if (!to) throw new ServiceError(`unknown account ${JSON.stringify(input.to)}`, 404);
  if (from.slug === to.slug) throw new ServiceError("from and to must differ");
  const amount = positive(input.amount);
  const d = date(input.date);
  const postings = transferPostings({ hledgerAccount: from.hledger_account, entity: from.default_entity }, { hledgerAccount: to.hledger_account, entity: to.default_entity }, amount);
  const wmmaId = ulid();
  const memo = cleanText(input.memo ?? "");
  const txn: Transaction = {
    date: d,
    payee: `Transfer : ${cleanText(to.name)}`,
    ...(memo ? { note: memo } : {}),
    status: "*",
    tags: { wmma_id: wmmaId, source: "manual", source_id: wmmaId, entity: from.default_entity, kind: "transfer" },
    postings,
  };
  await ctx.store.declareAccounts([...new Set(postings.map((p) => p.account))].map((name) => ({ name, type: accountType(name) })));
  const before = await ctx.hledger.transactions();
  await ctx.store.appendTransactions(from.slug, [txn]);
  await keepLaterValue(ctx, actor, before, from, d, M.neg(amount));
  await keepLaterValue(ctx, actor, before, to, d, amount);
  await ctx.audit.append({ actor, operation: "transfer.record", inputs: { ...input, amount: M.toCents(amount) }, before: null, after: { wmma_id: wmmaId, postings: postings.map((p) => ({ ...p, amount: M.toCents(p.amount) })) } });
  return { wmma_id: wmmaId, postings: postings.map((p) => ({ account: p.account, amount: M.format(p.amount), ...(p.tags?.["entity"] ? { entity: p.tags["entity"] } : {}) })) };
}

// ---- Contributions --------------------------------------------------------

export const CONTRIBUTORS = ["government", "employer", "family", "charity", "other"] as const;
export type Contributor = (typeof CONTRIBUTORS)[number];

/**
 * Money put into an investment by someone else, or from an account WMMA doesn't
 * track. It posts against Equity:Contributions, so it is neither income nor a
 * market gain. Money from a WMMA account is a transfer instead.
 */
export function recordContribution(
  ctx: ServiceContext,
  actor: string,
  input: { account: string; amount: unknown; date: unknown; contributor?: unknown; memo?: string },
): Promise<{ wmma_id: string; account: string; amount: string; contributor: Contributor }> {
  return serial(async () => {
    const a = getAccount(ctx, input.account);
    if (!a) throw new ServiceError(`unknown account ${JSON.stringify(input.account)}`, 404);
    if (a.kind !== "investment") throw new ServiceError("contributions from outside WMMA are for investment accounts");
    if (a.status !== "open") throw new ServiceError(`${a.name} is closed`, 409);
    const amount = positive(input.amount);
    const d = date(input.date);
    const contributor = (input.contributor ?? "other") as Contributor;
    if (!CONTRIBUTORS.includes(contributor)) throw new ServiceError(`contributor must be one of ${CONTRIBUTORS.join(", ")}`);
    const memo = cleanText(input.memo ?? "");
    const wmmaId = ulid();
    const before = await ctx.hledger.transactions();
    await ctx.store.declareAccounts([a.hledger_account, CONTRIBUTIONS].map((name) => ({ name, type: accountType(name) })));
    await ctx.store.appendTransactions(a.slug, [
      {
        date: d,
        payee: `Contribution : ${cleanText(a.name)}`,
        ...(memo ? { note: memo } : {}),
        status: "*",
        tags: { wmma_id: wmmaId, source: "manual", source_id: wmmaId, entity: a.default_entity, kind: "contribution", contributor },
        postings: [
          { account: a.hledger_account, amount },
          { account: CONTRIBUTIONS, amount: M.neg(amount) },
        ],
      },
    ]);
    await keepLaterValue(ctx, actor, before, a, d, amount);
    const result = { wmma_id: wmmaId, account: a.slug, amount: M.format(amount), contributor };
    await ctx.audit.append({ actor, operation: "contribution.record", inputs: { ...input, amount: M.toCents(amount) }, before: null, after: result });
    return result;
  });
}

// ---- Valuations ---------------------------------------------------------

type ValuationInput = { account: string; date: unknown; value: unknown };
type ValuationResult = { wmma_id: string | null; previous: string; value: string; change: string };

/**
 * Record an asset's value as of a date: the difference from its current
 * balance posts to Equity:Unrealized, so valuations never touch P&L.
 */
export const recordValuation = (ctx: ServiceContext, actor: string, input: ValuationInput): Promise<ValuationResult> => serial(() => valuation(ctx, actor, input));

async function valuation(ctx: ServiceContext, actor: string, input: ValuationInput): Promise<ValuationResult> {
  const a: AccountRow | null = getAccount(ctx, input.account);
  if (!a) throw new ServiceError(`unknown account ${JSON.stringify(input.account)}`, 404);
  if (!isAssetKind(a.kind) || a.kind === "bank") throw new ServiceError("valuations are for investment, vehicle, real estate and other asset accounts");
  const d = date(input.date);
  const value = money(input.value, "value");
  const before = await ctx.hledger.transactions();
  const balance = M.sum(
    flatPostings(before)
      .filter((p) => p.account === a.hledger_account && p.date <= d)
      .map((p) => p.amount),
  );
  const change = M.sub(value, balance);
  ctx.db.query("INSERT OR REPLACE INTO balance_snapshots (account_slug, as_of, source, balance_cents) VALUES (?, ?, 'valuation', ?)").run(a.slug, d, M.toCents(value));
  let wmmaId: string | null = null;
  if (!M.isZero(change)) {
    wmmaId = await postValuation(ctx, a, d, value, change);
    await keepLaterValue(ctx, actor, before, a, d, change);
  }
  const result = { wmma_id: wmmaId, previous: M.format(balance), value: M.format(value), change: M.format(change) };
  await ctx.audit.append({ actor, operation: "valuation.record", inputs: { ...input, value: M.toCents(value) }, before: { balance: M.toCents(balance) }, after: { ...result, at: nowIso() } });
  return result;
}

const valuationPostings = (a: AccountRow, change: Money) => [
  { account: a.hledger_account, amount: change },
  { account: UNREALIZED, amount: M.neg(change) },
];

async function postValuation(ctx: ServiceContext, a: AccountRow, d: string, value: Money, change: Money): Promise<string> {
  const wmmaId = ulid();
  await ctx.store.declareAccounts([{ name: UNREALIZED, type: "E" }, { name: a.hledger_account, type: "A" }]);
  await ctx.store.appendTransactions(a.slug, [
    {
      date: d,
      payee: "Valuation",
      note: `value ${M.format(value)}`,
      status: "*",
      tags: { wmma_id: wmmaId, source: "manual", source_id: wmmaId, entity: a.default_entity, kind: "valuation" },
      postings: valuationPostings(a, change),
    },
  ]);
  return wmmaId;
}

/**
 * A valuation is stored as a change, so an entry dated before one would move the
 * value it recorded. After adding `added` to the account on `d`, take it out of the
 * next valuation: the values the user entered from then on stay as they were.
 * One dated the same day is left alone (the new entry counts as happening after it).
 * `txns` is the ledger from before the entry was added.
 */
async function keepLaterValue(ctx: ServiceContext, actor: string, txns: HledgerTransaction[], a: AccountRow, d: string, added: Money): Promise<void> {
  const next = ctx.db
    .query("SELECT as_of, balance_cents FROM balance_snapshots WHERE account_slug = ? AND source = 'valuation' AND as_of > ? ORDER BY as_of LIMIT 1")
    .get(a.slug, d) as { as_of: string; balance_cents: number } | null;
  if (!next) return;
  // A value that matched the balance when it was entered has no journal entry yet.
  const entry = txns.findLast((t) => t.tdate === next.as_of && new Map(t.ttags).get("kind") === "valuation" && t.tpostings.some((p) => p.paccount === a.hledger_account));
  const old = entry ? M.sum(flatPostings([entry]).filter((p) => p.account === a.hledger_account).map((p) => p.amount)) : M.ZERO;
  const change = M.sub(old, added);
  let wmmaId: string;
  if (entry) {
    wmmaId = new Map(entry.ttags).get("wmma_id")!;
    await ctx.store.updateTransaction(entry.tsourcepos[0]?.sourceName ?? "", wmmaId, { postings: valuationPostings(a, change) });
  } else {
    wmmaId = await postValuation(ctx, a, next.as_of, M.cents(next.balance_cents), change);
  }
  await ctx.audit.append({
    actor,
    operation: "valuation.adjust",
    inputs: { account: a.slug, date: next.as_of, why: `entry added on ${d}` },
    before: { change: M.toCents(old) },
    after: { wmma_id: wmmaId, change: M.toCents(change) },
  });
}
