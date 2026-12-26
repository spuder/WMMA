/**
 * The interactive side of reports: drill into any category, merchant or period,
 * compare two periods, and the dashboard's single payload (with the facts behind
 * its insight cards).
 */
import { ServiceError, type ServiceContext } from "./context";
import {
  addDays,
  addMonths,
  businesses,
  categoryFilter,
  daysBetween,
  detectRecurring,
  isExpense,
  isIncome,
  isoToday,
  median,
  overview,
  periodsBetween,
  range,
  scopeFilter,
  series,
  txns,
  type KindStats,
  type RecurringItem,
  type Scope,
  type Txn,
} from "./insights";

export type Kind = "expense" | "income";
const lastOfMonth = (d: string) => addDays(addMonths(`${d.slice(0, 7)}-01`, 1), -1);
/** First month the ledger covers properly: one that starts more than a few days in would drag averages down. */
const firstFullMonth = (all: Txn[], today: string) => {
  const began = all[0]?.date ?? today;
  return began.slice(8) <= "05" ? `${began.slice(0, 7)}-01` : addMonths(`${began.slice(0, 7)}-01`, 1);
};
const monthsApart = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));

/**
 * One ledger read shared by everything computed for a single request, so a
 * payload made of several reports is consistent and asks hledger-web once.
 */
function snapshot(ctx: ServiceContext): ServiceContext {
  let raw: ReturnType<ServiceContext["hledger"]["transactions"]> | undefined;
  return {
    ...ctx,
    hledger: { transactions: () => (raw ??= ctx.hledger.transactions()), accountNames: () => ctx.hledger.accountNames(), version: () => ctx.hledger.version() } as ServiceContext["hledger"],
  };
}

export type Versus = "previous" | "year";

/**
 * The period to compare [from, to] with: the one just before it, or the same
 * dates a year earlier. A period still in progress is compared with the same
 * part of the earlier one (Dec 1–26 with Nov 1–26), so the two are like for like.
 */
export function comparisonRange(from: string, to: string, vs: Versus, today: string): { from: string; to: string; partial: boolean } {
  const wholeMonths = from.endsWith("-01") && (to === lastOfMonth(to) || to === today);
  const partial = from <= today && today < lastOfMonth(to) && today <= to && wholeMonths;
  const end = partial ? today : to;
  if (vs === "year" || wholeMonths) {
    const n = vs === "year" ? 12 : monthsApart(from, to) + 1;
    const pf = addMonths(from, -n);
    const pt = addMonths(end, -n);
    // A month's last day maps to the last day (Feb 28 -> Jan 31).
    return { from: pf, to: !partial && end === lastOfMonth(end) ? lastOfMonth(pt) : pt, partial };
  }
  const len = daysBetween(from, to) + 1;
  return { from: addDays(from, -len), to: addDays(from, -1), partial: false };
}

// ---- drill-down ------------------------------------------------------------

export interface ExploreQuery extends Scope {
  kind: Kind;
  from?: string | null;
  to?: string | null;
  /** Exactly these categories (nothing = all of this kind). */
  accounts?: readonly string[] | null;
  /** Exactly this payee, ignoring case. */
  merchant?: string | null;
  limit?: number;
  today?: string;
}

/** Everything about one slice of income or spending: totals, trend, make-up and its transactions. */
export async function explore(ctx: ServiceContext, q: ExploreQuery) {
  if (q.kind !== "expense" && q.kind !== "income") throw new ServiceError("kind must be income or expense");
  const keep = scopeFilter(ctx, q);
  const keepCat = categoryFilter(q);
  const all = txns(await ctx.hledger.transactions());
  const today = q.today ?? isoToday();
  const { from, to } = range(all, q, today);
  const only = q.accounts?.length ? new Set(q.accounts) : null;
  const payee = q.merchant?.trim().toLowerCase() || null;
  const isKind = q.kind === "income" ? isIncome : isExpense;
  const sign = q.kind === "income" ? -1 : 1;

  /** The part of a transaction that belongs to this slice (null when none does). */
  const pick = (t: Txn) => {
    if (payee && t.payee.toLowerCase() !== payee) return null;
    const lines = t.lines.filter((l) => isKind(l.account) && (!only || only.has(l.account)) && keep(l.entity) && keepCat(l.account));
    return lines.length ? { t, lines, cents: lines.reduce((s, l) => s + sign * l.cents, 0) } : null;
  };
  const hits = all.map(pick).filter((h): h is NonNullable<typeof h> => h !== null);
  const within = (a: string, b: string) => hits.filter((h) => h.t.date >= a && h.t.date <= b);
  const mine = within(from, to);
  const total = mine.reduce((s, h) => s + h.cents, 0);

  const prevRange = comparisonRange(from, to, "previous", today);
  const prev = within(prevRange.from, prevRange.to);

  // Twelve months, ending now unless the slice is older than that: stepping between months keeps the bars still.
  const lastMonth = monthsApart(to, today) >= 0 && monthsApart(to, today) < 12 ? today : to;
  const months = periodsBetween(addMonths(`${lastMonth.slice(0, 7)}-01`, -11), lastOfMonth(lastMonth), "month");
  const history = months.map((m) => ({ ...m, cents: 0, count: 0 }));
  const at = new Map(months.map((m, i) => [m.start.slice(0, 7), i]));
  for (const h of hits) {
    const i = at.get(h.t.date.slice(0, 7));
    if (i === undefined) continue;
    history[i]!.cents += h.cents;
    history[i]!.count++;
  }
  // The usual month: complete months since the ledger began.
  const full = firstFullMonth(all, today);
  const complete = history.filter((m) => m.end < today && m.start >= full);

  const cats = new Map<string, { cents: number; count: number }>();
  const merchants = new Map<string, { name: string; cents: number; count: number; cats: Map<string, number> }>();
  const ents = new Map<string | null, number>();
  const weekdays = Array.from({ length: 7 }, () => ({ cents: 0, count: 0 }));
  for (const h of mine) {
    for (const l of h.lines) {
      const c = cats.get(l.account) ?? { cents: 0, count: 0 };
      c.cents += sign * l.cents;
      c.count++;
      cats.set(l.account, c);
      ents.set(l.entity, (ents.get(l.entity) ?? 0) + sign * l.cents);
    }
    const key = h.t.payee.toLowerCase();
    const m = merchants.get(key) ?? { name: h.t.payee, cents: 0, count: 0, cats: new Map<string, number>() };
    m.name = h.t.payee;
    m.cents += h.cents;
    m.count++;
    for (const l of h.lines) m.cats.set(l.account, (m.cats.get(l.account) ?? 0) + 1);
    merchants.set(key, m);
    const w = weekdays[(new Date(`${h.t.date}T00:00:00Z`).getUTCDay() + 6) % 7]!;
    w.cents += h.cents;
    w.count++;
  }
  const limit = Math.min(Math.max(q.limit ?? 200, 1), 1000);
  return {
    kind: q.kind,
    from,
    to,
    today,
    total_cents: total,
    count: mine.length,
    average_cents: mine.length ? Math.round(total / mine.length) : 0,
    largest_cents: mine.reduce((m, h) => Math.max(m, h.cents), 0),
    previous: { ...prevRange, total_cents: prev.reduce((s, h) => s + h.cents, 0), count: prev.length },
    monthly_average_cents: complete.length ? Math.round(complete.reduce((s, m) => s + m.cents, 0) / complete.length) : null,
    history,
    categories: [...cats].map(([account, v]) => ({ account, ...v })).filter((c) => c.cents !== 0).sort((a, b) => b.cents - a.cents),
    merchants: [...merchants.values()]
      .sort((a, b) => b.cents - a.cents)
      .slice(0, 100)
      .map(({ cats: c, ...m }) => ({ ...m, category: [...c].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null })),
    entities: [...ents].map(([entity, cents]) => ({ entity, cents })).sort((a, b) => b.cents - a.cents),
    /** Monday first. */
    weekdays,
    transactions: mine
      .slice(-limit)
      .reverse()
      .map((h) => ({
        id: h.t.id,
        date: h.t.date,
        payee: h.t.payee,
        cents: h.cents,
        category: h.lines[0]!.account,
        /** Every category posting is in this slice and there is just one, so it can be changed in place. */
        single: h.t.lines.filter((l) => isIncome(l.account) || isExpense(l.account)).length === 1,
        entity: h.lines[0]!.entity,
        account: h.t.lines.find((l) => l.account.startsWith("Assets:") || l.account.startsWith("Liabilities:"))?.account ?? null,
      })),
  };
}

// ---- comparison ------------------------------------------------------------

export interface CompareRow {
  key: string;
  category: string | null;
  cents: number;
  prev_cents: number;
  count: number;
  prev_count: number;
}

function pairUp(now: KindStats, then: KindStats) {
  const join = (a: Array<{ key: string; category: string | null; cents: number; count: number }>, b: typeof a): CompareRow[] => {
    const rows = new Map<string, CompareRow>();
    for (const x of a) rows.set(x.key.toLowerCase(), { key: x.key, category: x.category, cents: x.cents, prev_cents: 0, count: x.count, prev_count: 0 });
    for (const x of b) {
      const r = rows.get(x.key.toLowerCase()) ?? { key: x.key, category: x.category, cents: 0, prev_cents: 0, count: 0, prev_count: 0 };
      r.prev_cents = x.cents;
      r.prev_count = x.count;
      rows.set(x.key.toLowerCase(), r);
    }
    return [...rows.values()].sort((x, y) => Math.abs(y.cents - y.prev_cents) - Math.abs(x.cents - x.prev_cents) || x.key.localeCompare(y.key));
  };
  const cats = (k: KindStats) => k.categories.map((c) => ({ key: c.account, category: c.account, cents: c.cents, count: c.count }));
  const merch = (k: KindStats) => k.merchants.map((m) => ({ key: m.name, category: m.category, cents: m.cents, count: m.count }));
  return { total_cents: now.total_cents, prev_total_cents: then.total_cents, categories: join(cats(now), cats(then)), merchants: join(merch(now), merch(then)) };
}

/** Income and spending in [from, to] beside an earlier period, by category and merchant, biggest change first. */
export async function compare(ctx: ServiceContext, q: Scope & { from: string; to: string; vs?: Versus; today?: string }) {
  const today = q.today ?? isoToday();
  const vs = q.vs ?? "previous";
  if (vs !== "previous" && vs !== "year") throw new ServiceError("vs must be previous or year");
  const snap = snapshot(ctx);
  // overview() checks the dates; do that before computing with them.
  const now = await overview(snap, { ...q, today, merchantLimit: Infinity });
  const p = comparisonRange(q.from, q.to, vs, today);
  const then = await overview(snap, { ...q, from: p.from, to: p.to, today, merchantLimit: Infinity });
  const dates = (await snap.hledger.transactions()).map((t) => t.tdate).sort();
  // When the ledger starts partway through the earlier period, every total there is understated.
  const starts = dates[0] && dates[0] > p.from ? dates[0] : null;
  return { from: q.from, to: p.partial ? today : q.to, prev_from: p.from, prev_to: p.to, partial: p.partial, records_start: starts, income: pairUp(now.income, then.income), expenses: pairUp(now.expenses, then.expenses) };
}

// ---- dashboard -------------------------------------------------------------

/** Running total per day of a month. */
const running = (xs: number[]) => {
  let s = 0;
  return xs.map((x) => (s += x));
};

export type Insight =
  | { type: "projection"; cents: number; typical_cents: number; spent_cents: number }
  | { type: "category_up" | "category_down"; account: string; cents: number; typical_cents: number }
  | { type: "large"; id: string | null; payee: string; account: string; date: string; cents: number; typical_cents: number }
  | { type: "price_change"; payee: string; cents: number; prev_cents: number; date: string; yearly_cents: number }
  | { type: "due_soon"; count: number; cents: number; until: string; payees: string[] }
  | { type: "uncategorized"; count: number; cents: number }
  | { type: "best_savings"; month: string; rate: number; months: number };

const PRIOR = 3;

/** The dashboard for one month, from a single ledger read. */
export async function dashboard(ctx: ServiceContext, q: Scope & { month?: string | null; today?: string }) {
  const today = q.today ?? isoToday();
  const month = q.month || today.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ServiceError("month must be YYYY-MM");
  const from = `${month}-01`;
  const to = lastOfMonth(from);
  const scope: Scope = { entity: q.entity ?? null, entities: q.entities ?? null, exclude: q.exclude ?? null, excludeCategories: q.excludeCategories ?? null };
  const keep = scopeFilter(ctx, scope);
  const keepCat = categoryFilter(scope);
  const snap = snapshot(ctx);
  const raw = await snap.hledger.transactions();
  const all = txns(raw);
  const current = month === today.slice(0, 7);
  /** Days of the month that have happened (all of them for a past month, none for a future one). */
  const elapsed = current ? Number(today.slice(8, 10)) : from > today ? 0 : Number(to.slice(8, 10));

  // Spending and income per day for this month and the ones before it.
  const starts = Array.from({ length: PRIOR + 1 }, (_, k) => addMonths(from, -k));
  const slot = new Map(starts.map((s, k) => [s.slice(0, 7), k]));
  const len = (s: string) => Number(lastOfMonth(s).slice(8, 10));
  const spent = starts.map((s) => Array<number>(len(s)).fill(0));
  const received = starts.map((s) => Array<number>(len(s)).fill(0));
  const counts = starts.map((s) => Array<number>(len(s)).fill(0));
  /** Per category: spending through the same day of the month, for this month and each prior one. */
  const toDate = new Map<string, number[]>();
  const perCategory = new Map<string, number[]>(); // single charges in the year before this month
  const yearAgo = addMonths(from, -12);
  let uncategorized = { count: 0, cents: 0 };
  for (const t of all) {
    const k = slot.get(t.date.slice(0, 7));
    const mine = t.lines.filter((l) => (isIncome(l.account) || isExpense(l.account)) && keep(l.entity) && keepCat(l.account));
    if (!mine.length) continue;
    const day = Number(t.date.slice(8, 10));
    for (const l of mine) {
      if (isExpense(l.account) && t.date >= yearAgo && t.date < from && l.cents > 0) perCategory.set(l.account, [...(perCategory.get(l.account) ?? []), l.cents]);
      if (k === undefined) continue;
      if (isExpense(l.account)) {
        spent[k]![day - 1]! += l.cents;
        if (day <= elapsed || (k > 0 && !current)) {
          const row = toDate.get(l.account) ?? starts.map(() => 0);
          row[k]! += l.cents;
          toDate.set(l.account, row);
        }
      } else received[k]![day - 1]! -= l.cents;
    }
    if (k === undefined) continue;
    counts[k]![day - 1]!++;
    const un = mine.filter((l) => l.account.endsWith(":Uncategorized"));
    if (k === 0 && un.length) uncategorized = { count: uncategorized.count + 1, cents: uncategorized.cents + un.reduce((s, l) => s + Math.abs(l.cents), 0) };
  }

  // The usual shape of a month: the average running total over prior months the ledger covers.
  const began = all[0]?.date ?? today;
  const full = firstFullMonth(all, today);
  const covered = starts.map((s, k) => k > 0 && s >= full);
  const prior = starts.map((_, k) => k).filter((k) => covered[k]);
  const cum = spent.map(running);
  const days = len(from);
  const typical = prior.length ? Array.from({ length: days }, (_, d) => Math.round(prior.reduce((s, k) => s + (cum[k]![d] ?? cum[k]!.at(-1)!), 0) / prior.length)) : null;
  // A day-by-day average misses what longer prior months spend after this month's last day.
  if (typical) typical[days - 1] = Math.round(prior.reduce((s, k) => s + cum[k]!.at(-1)!, 0) / prior.length);
  const soFar = elapsed ? cum[0]![elapsed - 1]! : 0;
  const projected = current && typical ? soFar + Math.max(0, typical[days - 1]! - typical[elapsed - 1]!) : null;

  const [ov, cmp, monthly, biz] = await Promise.all([
    overview(snap, { ...scope, from, to, today, merchantLimit: 40 }),
    compare(snap, { ...scope, from, to, today }),
    series(snap, { ...scope, from: addMonths(from, -23), to, interval: "month", today }),
    businesses(snap, { from, to, interval: "month", entities: q.entity ? [q.entity] : scope.entities ?? null, exclude: scope.exclude ?? null, excludeCategories: scope.excludeCategories ?? null, today }),
  ]);
  const recurring = detectRecurring(raw, { ...scope, today });

  return {
    month,
    today,
    from,
    to,
    current,
    elapsed_days: elapsed,
    overview: ov,
    compare: cmp,
    /** Two years of months, trimmed to where the ledger starts. */
    months: monthly.periods.filter((p) => p.end >= began),
    pace: {
      days,
      spent_cents: spent[0]!,
      income_cents: received[0]!,
      counts: counts[0]!,
      previous_month: starts[1]!.slice(0, 7),
      previous_spent_cents: covered[1] ? spent[1]! : null,
      typical_cumulative_cents: typical,
      typical_months: prior.length,
      projected_cents: projected,
    },
    recurring,
    businesses: biz.entities.map((e) => ({ slug: e.slug, name: e.name, type: e.type, color: e.color, income_cents: e.income_cents, expenses_cents: e.expenses_cents, net_cents: e.net_cents })),
    insights: insights({ all, from, to, today, current, keep, keepCat, toDate, prior, perCategory, projected, soFar, typicalEnd: typical?.[days - 1] ?? null, uncategorized, recurring, months: monthly.periods.filter((p) => p.start >= full) }),
  };
}

function insights(x: {
  all: Txn[];
  from: string;
  to: string;
  today: string;
  current: boolean;
  keep: (e: string | null) => boolean;
  keepCat: (a: string) => boolean;
  toDate: Map<string, number[]>;
  prior: number[];
  perCategory: Map<string, number[]>;
  projected: number | null;
  soFar: number;
  typicalEnd: number | null;
  uncategorized: { count: number; cents: number };
  recurring: RecurringItem[];
  months: Array<{ start: string; end: string; income_cents: number; net_cents: number }>;
}): Insight[] {
  const out: Insight[] = [];
  if (x.projected !== null && x.typicalEnd) out.push({ type: "projection", cents: x.projected, typical_cents: x.typicalEnd, spent_cents: x.soFar });

  // Categories well above or below their usual level at this point in the month.
  if (x.prior.length >= 2) {
    const moves = [...x.toDate]
      .filter(([a]) => !a.endsWith(":Uncategorized"))
      .map(([account, v]) => ({ account, cents: v[0]!, typical_cents: Math.round(x.prior.reduce((s, k) => s + v[k]!, 0) / x.prior.length) }))
      .map((m) => ({ ...m, diff: m.cents - m.typical_cents }))
      .filter((m) => Math.abs(m.diff) >= 2500 && Math.abs(m.diff) >= Math.max(1, m.typical_cents) * 0.25);
    const strip = ({ diff: _d, ...m }: (typeof moves)[number]) => m;
    for (const m of moves.filter((m) => m.diff > 0).sort((a, b) => b.diff - a.diff).slice(0, 2)) out.push({ type: "category_up", ...strip(m) });
    for (const m of moves.filter((m) => m.diff < 0).sort((a, b) => a.diff - b.diff).slice(0, 1)) out.push({ type: "category_down", ...strip(m) });
  }

  // The charge furthest above what its category usually sees.
  const large = x.all
    .filter((t) => t.date >= x.from && t.date <= x.to)
    .flatMap((t) => t.lines.filter((l) => isExpense(l.account) && x.keep(l.entity) && x.keepCat(l.account)).map((l) => ({ t, l, past: x.perCategory.get(l.account) ?? [] })))
    .filter(({ l, past }) => past.length >= 5 && l.cents >= 10000 && l.cents >= 3 * median(past))
    .sort((a, b) => b.l.cents - a.l.cents)[0];
  if (large) out.push({ type: "large", id: large.t.id, payee: large.t.payee, account: large.l.account, date: large.t.date, cents: large.l.cents, typical_cents: Math.round(median(large.past)) });

  // Subscriptions whose steady price went up in the last three months.
  for (const r of x.recurring.filter((r) => r.kind === "expense" && r.status !== "inactive")) {
    const h = r.history;
    const i = h.findIndex((e, k) => k >= 2 && e.cents > h[k - 1]!.cents * 1.02 && h[k - 1]!.cents === h[k - 2]!.cents && h.slice(k).every((n) => n.cents === e.cents));
    if (i < 0 || daysBetween(h[i]!.date, x.today) > 92) continue;
    const perYear = Math.round((r.yearly_cents / r.average_cents) * (h[i]!.cents - h[i - 1]!.cents));
    out.push({ type: "price_change", payee: r.payee, cents: h[i]!.cents, prev_cents: h[i - 1]!.cents, date: h[i]!.date, yearly_cents: perYear });
  }

  if (x.current) {
    const until = addDays(x.today, 7);
    const due = x.recurring.filter((r) => r.kind === "expense" && r.status !== "inactive" && r.next_date >= x.today && r.next_date <= until);
    if (due.length) out.push({ type: "due_soon", count: due.length, cents: due.reduce((s, r) => s + r.average_cents, 0), until, payees: due.map((r) => r.payee) });
  }
  if (x.uncategorized.count) out.push({ type: "uncategorized", ...x.uncategorized });

  // A record worth celebrating, once there is enough history for it to mean something.
  const done = x.months.filter((m) => m.end < x.today && m.income_cents > 0).slice(-12);
  const rate = (m: (typeof done)[number]) => Math.round((m.net_cents / m.income_cents) * 1000) / 10;
  const last = done.at(-1);
  if (last && done.length >= 6 && last.net_cents > 0 && done.every((m) => m === last || rate(m) < rate(last))) out.push({ type: "best_savings", month: last.start.slice(0, 7), rate: rate(last), months: done.length });
  return out;
}

