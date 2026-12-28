/**
 * Opening balances for SimpleFIN accounts.
 *
 * SimpleFIN returns at most 90 days of transactions, so an account's postings
 * alone don't add up to its balance. One entry against Equity:OpeningBalances
 * stands for everything before the first imported transaction:
 *
 *   opening = balance SimpleFIN reported − postings dated on or before that balance
 *
 * The amount is worked out once per account (a row in `opening_balances`) and is
 * not touched by later syncs. When older history is imported afterwards, the
 * entry gives up what that history now accounts for.
 */
import { nowIso } from "../db";
import type { HledgerTransaction } from "../hledger/web";
import type { Transaction } from "../journal/format";
import * as M from "../money";
import type { Money } from "../money";
import { accountType, OPENING_BALANCES, UNREALIZED } from "../naming";
import { ulid } from "../ulid";
import { getAccount, type AccountRow } from "./accounts";
import { ServiceError, type ServiceContext } from "./context";
import { parseAltIds } from "./dedup";
import { serial } from "./imports";

export interface OpeningBalanceResult {
  slug: string;
  account: string;
  /** `needs_action`: the balances differ, but WMMA won't guess why; see `reason`. */
  status: "posted" | "needs_action";
  amount: string;
  date: string | null;
  reason?: string;
  /** Whether POST /accounts/:slug/opening-balance would accept this account. */
  canSet?: boolean;
}

interface OpeningRow {
  account_slug: string;
  /**
   * Everything up to and including this day was inside the amount as first worked out. Fixed, unlike
   * the entry's own date, which moves back as older history is imported.
   */
  covers_to: string;
  /** Date of the reported balance it was worked out from. */
  as_of: string;
}

const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const earlier = (a: string, b: string) => (a < b ? a : b);
/** Some servers send balance-date 0 when they don't know it. */
const knownDate = (asOf: string) => asOf > "1970-01-02";

/** The entry WMMA itself posted (YNAB "Starting Balance" entries are ordinary transactions). */
export const isOpeningEntry = (t: HledgerTransaction) => t.ttags.some(([k, v]) => k === "kind" && v === "opening");

const openingRow = (ctx: ServiceContext, slug: string) => ctx.db.query("SELECT * FROM opening_balances WHERE account_slug = ?").get(slug) as OpeningRow | null;

function saveRow(ctx: ServiceContext, row: OpeningRow): void {
  ctx.db.query("INSERT OR REPLACE INTO opening_balances (account_slug, covers_to, as_of, updated) VALUES (?, ?, ?, ?)").run(row.account_slug, row.covers_to, row.as_of, nowIso());
}

const amountIn = (t: HledgerTransaction, account: string): Money =>
  M.sum(t.tpostings.filter((p) => p.paccount === account).flatMap((p) => p.pamount.filter((a) => a.acommodity === "$").map((a) => M.fromHledgerQuantity(a.aquantity))));

const touching = (txns: HledgerTransaction[], account: string) => txns.filter((t) => t.tpostings.some((p) => p.paccount === account));

/** Reported balance minus what the ledger holds as of the balance's date. */
function gap(account: AccountRow, own: HledgerTransaction[], balance: { amount: Money; asOf: string }): Money {
  const counted = own.filter((t) => !knownDate(balance.asOf) || t.tdate <= balance.asOf);
  return M.sub(balance.amount, M.sum(counted.map((t) => amountIn(t, account.hledger_account))));
}

function openingDate(own: HledgerTransaction[], asOf: string, fallback: string): string {
  const first = own.reduce<string | null>((d, t) => (d === null || t.tdate < d ? t.tdate : d), null);
  const date = first === null ? fallback : dayBefore(first);
  return knownDate(asOf) ? earlier(date, asOf) : date;
}

/** Create the account's opening entry, or change the one it has. */
async function writeEntry(ctx: ServiceContext, actor: string, account: AccountRow, existing: HledgerTransaction | undefined, next: { amount: Money; date: string }, why: string): Promise<void> {
  const postings = [
    { account: account.hledger_account, amount: next.amount },
    { account: OPENING_BALANCES, amount: M.neg(next.amount) },
  ];
  let wmmaId: string;
  if (existing) {
    wmmaId = new Map(existing.ttags).get("wmma_id")!;
    await ctx.store.updateTransaction(existing.tsourcepos[0]?.sourceName ?? "", wmmaId, { date: next.date, postings });
  } else {
    wmmaId = ulid();
    await ctx.store.declareAccounts([account.hledger_account, OPENING_BALANCES].map((name) => ({ name, type: accountType(name) })));
    await ctx.store.appendTransactions(account.slug, [
      {
        date: next.date,
        payee: "Opening balance",
        status: "*",
        tags: { wmma_id: wmmaId, source: "simplefin", source_id: `${account.slug}/opening-balance`, entity: account.default_entity, kind: "opening" },
        postings,
      },
    ]);
  }
  await ctx.audit.append({
    actor,
    operation: existing ? "opening_balance.adjust" : "opening_balance.post",
    inputs: { account: account.slug, why },
    before: existing ? { date: existing.tdate, amount: M.toCents(amountIn(existing, account.hledger_account)) } : null,
    after: { wmma_id: wmmaId, date: next.date, amount: M.toCents(next.amount) },
  });
}

/** Why an opening balance can't be set for this account at all, if so. */
function blocker(ctx: ServiceContext, account: AccountRow, own: HledgerTransaction[]): string | null {
  const others = own.filter((t) => !isOpeningEntry(t));
  if (others.some((t) => t.tpostings.some((p) => p.paccount === OPENING_BALANCES))) return "it already has a starting balance";
  if (others.some((t) => t.tpostings.some((p) => p.paccount === UNREALIZED))) return "its value is set by valuations";
  if (ctx.db.query("SELECT 1 FROM duplicate_candidates WHERE account_slug = ? AND status = 'pending'").get(account.slug)) return "it has possible duplicates to resolve first";
  return null;
}

/**
 * Called on every SimpleFIN sync, for each account that came back complete.
 * Posts the opening balance the first time. Accounts synced before this existed
 * are caught up the same way, but only if everything in them came from
 * SimpleFIN: with statements, YNAB or manual entries mixed in, a difference may
 * be a mistake rather than missing history, so it is reported and left alone.
 */
export async function ensureOpeningBalance(
  ctx: ServiceContext,
  actor: string,
  account: AccountRow,
  balance: { amount: Money; asOf: string },
  windowStart: string,
  txns: HledgerTransaction[],
): Promise<OpeningBalanceResult | null> {
  if (openingRow(ctx, account.slug)) return null;
  const own = touching(txns, account.hledger_account);
  if (own.some(isOpeningEntry)) return null;
  const amount = gap(account, own, balance);
  const fromFeed = (t: HledgerTransaction) => {
    const tags = new Map(t.ttags);
    const refs = [{ source: tags.get("source"), sourceId: tags.get("source_id") ?? "" }, ...parseAltIds(tags.get("alt_ids"))];
    return refs.some((r) => r.source === "simplefin" && r.sourceId.startsWith(`${account.slug}/`));
  };
  const blocked = blocker(ctx, account, own);
  const reason = blocked ?? (own.every(fromFeed) ? null : "it has entries that didn't come from SimpleFIN");
  if (reason) return M.isZero(amount) ? null : { slug: account.slug, account: account.name, status: "needs_action", amount: M.format(amount), date: null, reason, canSet: !blocked };

  const date = openingDate(own, balance.asOf, windowStart);
  if (!M.isZero(amount)) await writeEntry(ctx, actor, account, undefined, { amount, date }, "first sync");
  // Remembered even when nothing was missing, so a later mismatch is never mistaken for old history.
  saveRow(ctx, { account_slug: account.slug, covers_to: date, as_of: balance.asOf });
  return M.isZero(amount) ? null : { slug: account.slug, account: account.name, status: "posted", amount: M.format(amount), date };
}

/** On request: set (or correct) the opening balance so the account matches SimpleFIN's last reported balance. */
export function setOpeningBalance(ctx: ServiceContext, actor: string, slug: string): Promise<{ account: string; opening: string; change: string; date: string; asOf: string }> {
  return serial(async () => {
    const account = getAccount(ctx, slug);
    if (!account) throw new ServiceError(`unknown account ${JSON.stringify(slug)}`, 404);
    const snap = ctx.db.query("SELECT as_of, balance_cents FROM balance_snapshots WHERE account_slug = ? AND source = 'simplefin' ORDER BY as_of DESC LIMIT 1").get(slug) as { as_of: string; balance_cents: number } | null;
    if (!snap) throw new ServiceError(`${account.name} has no balance from SimpleFIN yet; sync it first`, 409);
    const own = touching(await ctx.hledger.transactions(), account.hledger_account);
    const blocked = blocker(ctx, account, own);
    if (blocked) throw new ServiceError(`can't set an opening balance for ${account.name}: ${blocked}`, 409);
    const existing = own.find(isOpeningEntry);
    const change = gap(account, own, { amount: M.cents(snap.balance_cents), asOf: snap.as_of });
    const opening = M.add(existing ? amountIn(existing, account.hledger_account) : M.ZERO, change);
    const today = nowIso().slice(0, 10);
    const date = existing?.tdate ?? openingDate(own, snap.as_of, today);
    if (!M.isZero(change)) await writeEntry(ctx, actor, account, existing, { amount: opening, date }, "requested");
    saveRow(ctx, { account_slug: slug, covers_to: openingRow(ctx, slug)?.covers_to ?? date, as_of: snap.as_of });
    return { account: slug, opening: M.format(opening), change: M.format(change), date, asOf: snap.as_of };
  });
}

/**
 * After adding transactions to the journal: take those an opening balance
 * already covered back out of it, so older history isn't counted twice.
 *
 * Covered means dated up to `covers_to`. A bank statement row dated before
 * the reported balance is covered too, even in the middle of the synced period:
 * the bank had counted it and SimpleFIN never sent it. That isn't assumed of
 * SimpleFIN rows (they can post late, after the balance was read) or of YNAB
 * (which may repeat transactions the feed already brought in).
 */
export async function absorbIntoOpeningBalances(ctx: ServiceContext, actor: string, source: string, added: readonly Transaction[]): Promise<void> {
  const rows = added.length ? (ctx.db.query("SELECT * FROM opening_balances").all() as OpeningRow[]) : [];
  if (rows.length === 0) return;
  const statement = source === "qfx" || source === "csv" || source === "reihub";
  let txns: HledgerTransaction[] | undefined;
  for (const row of rows) {
    const account = getAccount(ctx, row.account_slug)!;
    const covered = added.filter((t) => (t.date <= row.covers_to || (statement && t.date < row.as_of)) && t.postings.some((p) => p.account === account.hledger_account));
    if (covered.length === 0) continue;
    const sum = M.sum(covered.flatMap((t) => t.postings.filter((p) => p.account === account.hledger_account).map((p) => p.amount)));
    txns ??= await ctx.hledger.transactions();
    const existing = touching(txns, account.hledger_account).find(isOpeningEntry);
    const date = covered.reduce((d, t) => earlier(d, dayBefore(t.date)), existing?.tdate ?? row.covers_to);
    const current = existing ? amountIn(existing, account.hledger_account) : M.ZERO;
    if (existing || !M.isZero(sum)) await writeEntry(ctx, actor, account, existing, { amount: M.sub(current, sum), date }, `older history from ${source}`);
  }
}
