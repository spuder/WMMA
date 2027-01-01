/** Budgets, transfers, investment contributions and asset valuations (SPEC §6). */
import { nowIso } from "../db";
import type { HledgerTransaction } from "../hledger/web";
import { validateMonth, type BudgetChange } from "../journal/budgets";
import { cleanText, validateDate, type Transaction } from "../journal/format";
import * as M from "../money";
import type { Money } from "../money";
import { accountType, CONTRIBUTIONS, isAssetKind, UNREALIZED } from "../naming";
import { transferPostings } from "../journal/transfers";
import { formatShares, parseShares, parseSymbol, worthCents, type Shares } from "../shares";
import { ulid } from "../ulid";
import { getAccount, getEntity, type AccountRow } from "./accounts";
import { ServiceError, type ServiceContext } from "./context";
import { holdingsFrom, latestPrice, refreshPrices } from "./holdings";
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

type TransferInput = { from: string; to: string; amount: unknown; date: unknown; memo?: string } & BoughtShares;
type TransferResult = { wmma_id: string; postings: Array<{ account: string; amount: string; entity?: string }> };

export const recordTransfer = (ctx: ServiceContext, actor: string, input: TransferInput): Promise<TransferResult> => serial(() => transfer(ctx, actor, input)).then((r) => withPrice(ctx, input, r));

async function transfer(ctx: ServiceContext, actor: string, input: TransferInput): Promise<TransferResult> {
  const from = getAccount(ctx, input.from);
  const to = getAccount(ctx, input.to);
  if (!from) throw new ServiceError(`unknown account ${JSON.stringify(input.from)}`, 404);
  if (!to) throw new ServiceError(`unknown account ${JSON.stringify(input.to)}`, 404);
  if (from.slug === to.slug) throw new ServiceError("from and to must differ");
  const amount = positive(input.amount);
  const d = date(input.date);
  const before = await ctx.hledger.transactions();
  if (holdingsFrom(before).has(from.hledger_account)) throw new ServiceError(`${from.name} is tracked in shares; moving money out of it isn't supported yet`, 422);
  const bought = checkPurchase(before, to, d, input);
  const postings = transferPostings({ hledgerAccount: from.hledger_account, entity: from.default_entity }, { hledgerAccount: to.hledger_account, entity: to.default_entity }, amount).map((p) =>
    bought && p.account === to.hledger_account ? { ...p, shares: bought } : p,
  );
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
  if (bought) await ctx.store.declareSymbol(bought.symbol);
  await ctx.store.appendTransactions(from.slug, [txn]);
  await keepLaterValue(ctx, actor, before, from, d, M.neg(amount));
  if (bought) await keepLaterCount(ctx, actor, before, to, d, bought);
  else await keepLaterValue(ctx, actor, before, to, d, amount);
  await ctx.audit.append({ actor, operation: "transfer.record", inputs: { ...input, amount: M.toCents(amount) }, before: null, after: { wmma_id: wmmaId, postings: postings.map((p) => ({ ...p, amount: M.toCents(p.amount), ...(p.shares ? { shares: `${formatShares(p.shares.units)} ${p.shares.symbol}` } : {}) })) } });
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
  input: { account: string; amount: unknown; date: unknown; contributor?: unknown; memo?: string } & BoughtShares,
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
    const bought = checkPurchase(before, a, d, input);
    if (bought) await ctx.store.declareSymbol(bought.symbol);
    await ctx.store.declareAccounts([a.hledger_account, CONTRIBUTIONS].map((name) => ({ name, type: accountType(name) })));
    await ctx.store.appendTransactions(a.slug, [
      {
        date: d,
        payee: `Contribution : ${cleanText(a.name)}`,
        ...(memo ? { note: memo } : {}),
        status: "*",
        tags: { wmma_id: wmmaId, source: "manual", source_id: wmmaId, entity: a.default_entity, kind: "contribution", contributor },
        postings: [
          { account: a.hledger_account, amount, ...(bought ? { shares: bought } : {}) },
          { account: CONTRIBUTIONS, amount: M.neg(amount) },
        ],
      },
    ]);
    if (bought) await keepLaterCount(ctx, actor, before, a, d, bought);
    else await keepLaterValue(ctx, actor, before, a, d, amount);
    const result = { wmma_id: wmmaId, account: a.slug, amount: M.format(amount), contributor };
    await ctx.audit.append({ actor, operation: "contribution.record", inputs: { ...input, amount: M.toCents(amount) }, before: null, after: result });
    return result;
  }).then((r) => withPrice(ctx, input, r));
}

// ---- Shares -----------------------------------------------------------------

/** Look up the price of a ticker that may be new. Never fails the entry that needed it. */
const withPrice = async <T>(ctx: ServiceContext, input: BoughtShares, r: T): Promise<T> => {
  const symbol = parseSymbol(input.symbol);
  if (symbol) await refreshPrices(ctx, [symbol]).catch(() => {});
  return r;
};

/** What a contribution or transfer bought, for accounts tracked in shares. */
export interface BoughtShares {
  symbol?: unknown;
  shares?: unknown;
}

function checkedShares(symbolIn: unknown, sharesIn: unknown): Shares {
  const symbol = parseSymbol(symbolIn);
  if (!symbol) throw new ServiceError("symbol must be a ticker such as SPYM");
  const units = parseShares(sharesIn);
  if (units === null) throw new ServiceError("shares must be a number of shares with at most 8 decimals");
  return { symbol, units };
}

export const hasValue = (v: unknown) => v !== undefined && v !== null && v !== "";

/** Validate an opening share count before its account exists. */
export function checkHolding(h: { symbol: unknown; shares: unknown; paid?: unknown; date: unknown }): void {
  if (checkedShares(h.symbol, h.shares).units === 0n) throw new ServiceError("shares must be more than zero");
  if (hasValue(h.paid)) positive(h.paid);
  date(h.date);
}

/** Dollars `a` holds that aren't the cost of shares. */
const cashIn = (txns: HledgerTransaction[], a: AccountRow): Money =>
  M.sum(flatPostings(txns.map((t) => ({ ...t, tpostings: t.tpostings.filter((p) => p.paccount === a.hledger_account && !p.pshares) }))).map((p) => p.amount));

const touches = (t: HledgerTransaction, a: AccountRow) => t.tpostings.some((p) => p.paccount === a.hledger_account);

/** When an account tracked in dollars switched to shares, if it did. */
const switchedOn = (txns: HledgerTransaction[], a: AccountRow): string | null => txns.find((t) => t.ttags.some(([k]) => k === "switched") && touches(t, a))?.tdate ?? null;

/** Validate the shares bought by money going into `a` (null: the account is tracked in dollars). */
function checkPurchase(txns: HledgerTransaction[], a: AccountRow, d: string, input: BoughtShares): Shares | null {
  const held = holdingsFrom(txns).has(a.hledger_account);
  if (!hasValue(input.symbol) && !hasValue(input.shares)) {
    if (held) throw new ServiceError(`${a.name} is tracked in shares; give the ticker and how many shares the money bought`, 422);
    return null;
  }
  const bought = checkedShares(input.symbol, input.shares);
  if (bought.units === 0n) throw new ServiceError("shares must be more than zero");
  checkSharesAccount(a);
  if (!held && txns.some((t) => touches(t, a))) throw new ServiceError(`${a.name} is tracked in dollars; set its share count first`, 409);
  const switched = switchedOn(txns, a);
  if (switched && d < switched) throw new ServiceError(`${a.name} has been tracked in shares since ${switched}; earlier purchases are already in that count`, 409);
  return bought;
}

function checkSharesAccount(a: AccountRow): void {
  if (a.kind !== "investment") throw new ServiceError("shares are for investment accounts");
  if (a.status !== "open") throw new ServiceError(`${a.name} is closed`, 409);
  if (a.simplefin_id) throw new ServiceError(`${a.name} syncs with SimpleFIN, which reports dollars`, 409);
}

/**
 * Set how many shares of a ticker an account holds as of a date. The difference
 * (reinvested dividends, a correction) is recorded without a cost. The first
 * count on an account tracked in dollars turns its balance into the shares' cost;
 * on an empty account the shares start at roughly what they are worth now, so
 * that the opening holding doesn't count as a gain later.
 */
export async function recordShares(
  ctx: ServiceContext,
  actor: string,
  input: { account: string; symbol: unknown; shares: unknown; date: unknown },
): Promise<{ wmma_id: string; account: string; symbol: string; previous: string; shares: string; price: number | null }> {
  // Best effort: without a price the account shows its cost until the daily refresh finds one.
  const ticker = parseSymbol(input.symbol);
  if (ticker && getAccount(ctx, input.account)) await refreshPrices(ctx, [ticker]).catch(() => {});
  return serial(async () => {
    const a = getAccount(ctx, input.account);
    if (!a) throw new ServiceError(`unknown account ${JSON.stringify(input.account)}`, 404);
    checkSharesAccount(a);
    const { symbol, units } = checkedShares(input.symbol, input.shares);
    const d = date(input.date);
    const before = await ctx.hledger.transactions();
    const held = holdingsFrom(before).has(a.hledger_account);
    const cash = cashIn(before, a);
    const converting = !held && !M.isZero(cash);
    const switched = switchedOn(before, a);
    if (switched && d < switched) throw new ServiceError(`${a.name} has been tracked in shares since ${switched}; use that date or later`, 409);
    if (!held && units === 0n) throw new ServiceError("the first share count must be more than zero");
    if (converting) {
      const last = before.reduce((m, t) => (touches(t, a) && t.tdate > m ? t.tdate : m), "");
      if (d < last) throw new ServiceError(`${a.name} has entries up to ${last}; use that date or later for its first share count`, 409);
      if (M.isNegative(cash)) throw new ServiceError(`${a.name} has a negative balance; correct that first`, 409);
    }
    const previous = unitsOn(before, a, symbol, d);
    const change = { symbol, units: units - previous };
    const price = latestPrice(ctx, symbol);
    const startingCost = !held && price !== null ? M.cents(worthCents(units, price)) : M.ZERO;
    const wmmaId = ulid();
    await ctx.store.declareSymbol(symbol);
    await ctx.store.declareAccounts([a.hledger_account, UNREALIZED].map((name) => ({ name, type: accountType(name) })));
    await ctx.store.appendTransactions(a.slug, [
      {
        date: d,
        payee: "Share count",
        note: `${formatShares(units)} ${symbol}`,
        status: "*",
        tags: { wmma_id: wmmaId, source: "manual", source_id: wmmaId, entity: a.default_entity, kind: "shares", ...(converting ? { switched: "yes" } : {}) },
        postings: converting
          ? [
              { account: a.hledger_account, amount: cash, shares: change },
              { account: a.hledger_account, amount: M.neg(cash) },
            ]
          : countPostings(a, change, startingCost),
      },
    ]);
    await keepLaterCount(ctx, actor, before, a, d, change);
    const result = { wmma_id: wmmaId, account: a.slug, symbol, previous: formatShares(previous), shares: formatShares(units), price };
    await ctx.audit.append({ actor, operation: "shares.record", inputs: input, before: { shares: result.previous }, after: result });
    return result;
  });
}

const countPostings = (a: AccountRow, change: Shares, cost: Money = M.ZERO) => [
  { account: a.hledger_account, amount: cost, shares: change },
  M.isZero(cost) ? { account: UNREALIZED, amount: M.ZERO, shares: { symbol: change.symbol, units: -change.units } } : { account: UNREALIZED, amount: M.neg(cost) },
];

const unitsIn = (t: HledgerTransaction, a: AccountRow, symbol: string): bigint =>
  t.tpostings.filter((p) => p.paccount === a.hledger_account).flatMap((p) => p.pshares ?? []).reduce((s, x) => (x.symbol === symbol ? s + x.units : s), 0n);

const unitsOn = (txns: HledgerTransaction[], a: AccountRow, symbol: string, d: string): bigint => txns.reduce((s, t) => (t.tdate <= d ? s + unitsIn(t, a, symbol) : s), 0n);

/** Like keepLaterValue, for share counts: the next count entered after `d` stays what the user said it was. */
async function keepLaterCount(ctx: ServiceContext, actor: string, txns: HledgerTransaction[], a: AccountRow, d: string, added: Shares): Promise<void> {
  const counts = txns.filter((t) => t.tdate > d && t.ttags.some(([k, v]) => k === "kind" && v === "shares") && t.tpostings.some((p) => p.paccount === a.hledger_account && p.pshares?.some((s) => s.symbol === added.symbol)));
  const next = counts.reduce<HledgerTransaction | null>((m, t) => (!m || t.tdate < m.tdate || (t.tdate === m.tdate && t.tindex > m.tindex) ? t : m), null);
  if (!next) return;
  const wmmaId = new Map(next.ttags).get("wmma_id")!;
  const old = unitsIn(next, a, added.symbol);
  const change = { symbol: added.symbol, units: old - added.units };
  // An opening count has a cost: keep the part that belongs to the shares still in it.
  const cost = M.toCents(M.sum(flatPostings([next]).filter((p) => p.account === a.hledger_account).map((p) => p.amount)));
  const left = change.units > 0n && old > 0n ? Math.round((cost * Number(change.units)) / Number(old)) : 0;
  await ctx.store.updateTransaction(next.tsourcepos[0]?.sourceName ?? "", wmmaId, { postings: countPostings(a, change, M.cents(left)) });
  await ctx.audit.append({
    actor,
    operation: "shares.adjust",
    inputs: { account: a.slug, date: next.tdate, why: `entry added on ${d}` },
    before: { change: formatShares(old) },
    after: { wmma_id: wmmaId, change: formatShares(change.units) },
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
  if (holdingsFrom(before).has(a.hledger_account)) throw new ServiceError(`${a.name} is tracked in shares; update its share count instead`, 409);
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
