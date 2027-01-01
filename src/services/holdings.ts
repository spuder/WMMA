/**
 * What share-tracked accounts hold, and roughly what that is worth today.
 *
 * The ledger records shares and what was paid for them. The worth is never
 * recorded: it is the latest price (one row per ticker, overwritten daily)
 * times the count, worked out when something asks for it.
 */
import { nowIso } from "../db";
import type { HledgerTransaction } from "../hledger/web";
import * as M from "../money";
import { formatShares, worthCents, type Shares } from "../shares";
import type { ServiceContext } from "./context";

export interface Price {
  price: number;
  /** Trading day the price is from. */
  as_of: string;
}

export interface AccountHoldings {
  shares: Shares[];
  /** Ledger balance: what was paid for the shares, plus any cash. */
  ledgerCents: number;
  /** Dollars in the account that aren't in shares. */
  cashCents: number;
  /** Date of the last entry that changed a share count. */
  asOf: string;
}

/** Accounts that hold (or have held) shares. Keyed by hledger account. */
export function holdingsFrom(txns: HledgerTransaction[]): Map<string, AccountHoldings> {
  const held = new Map<string, AccountHoldings>();
  for (const t of txns) for (const p of t.tpostings) if (p.pshares && p.paccount.startsWith("Assets:") && !held.has(p.paccount)) held.set(p.paccount, { shares: [], ledgerCents: 0, cashCents: 0, asOf: t.tdate });
  if (held.size === 0) return held;
  for (const t of txns) {
    for (const p of t.tpostings) {
      const h = held.get(p.paccount);
      if (!h) continue;
      const cents = p.pamount.filter((a) => a.acommodity === "$").reduce((s, a) => s + M.toCents(M.fromHledgerQuantity(a.aquantity)), 0);
      h.ledgerCents += cents;
      if (!p.pshares) {
        h.cashCents += cents;
        continue;
      }
      if (t.tdate > h.asOf) h.asOf = t.tdate;
      for (const s of p.pshares) {
        const mine = h.shares.find((x) => x.symbol === s.symbol);
        if (mine) mine.units += s.units;
        else h.shares.push({ ...s });
      }
    }
  }
  return held;
}

const readPrices = (ctx: ServiceContext): Map<string, Price> =>
  new Map((ctx.db.query("SELECT symbol, price, as_of FROM prices").all() as Array<Price & { symbol: string }>).map((r) => [r.symbol, { price: r.price, as_of: r.as_of }]));

export const latestPrice = (ctx: ServiceContext, symbol: string): number | null => readPrices(ctx).get(symbol)?.price ?? null;

export interface HoldingsView {
  holdings: Array<{ symbol: string; shares: string; price: number | null; price_as_of: string | null; worth_cents: number | null }>;
  /** Null when a ticker has no price: part of a total would be misleading. */
  worthCents: number | null;
  ledgerCents: number;
  asOf: string;
}

export function holdingsView(ctx: ServiceContext, txns: HledgerTransaction[]): Map<string, HoldingsView> {
  const held = holdingsFrom(txns);
  const prices = held.size ? readPrices(ctx) : new Map<string, Price>();
  return new Map(
    [...held].map(([account, h]) => {
      const holdings = h.shares
        .filter((s) => s.units !== 0n)
        .map((s) => {
          const p = prices.get(s.symbol);
          return { symbol: s.symbol, shares: formatShares(s.units), price: p?.price ?? null, price_as_of: p?.as_of ?? null, worth_cents: p ? worthCents(s.units, p.price) : null };
        });
      const worth = holdings.some((x) => x.worth_cents === null) ? null : h.cashCents + holdings.reduce((s, x) => s + x.worth_cents!, 0);
      return [account, { holdings, worthCents: worth, ledgerCents: h.ledgerCents, asOf: h.asOf }];
    }),
  );
}

/** Cents to add to each account's ledger balance to show what it is worth today. */
export function unrecordedGains(ctx: ServiceContext, txns: HledgerTransaction[]): Map<string, number> {
  return new Map([...holdingsView(ctx, txns)].flatMap(([a, v]) => (v.worthCents === null || v.worthCents === v.ledgerCents ? [] : [[a, v.worthCents - v.ledgerCents] as const])));
}

const MAX_AGE_MS = 20 * 3_600_000;

/** Latest price from Yahoo Finance (unofficial, no key). Only the ticker is sent. */
export async function fetchPrice(symbol: string, fetchImpl: typeof fetch): Promise<Price> {
  const res = await fetchImpl(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol.replace(".", "-"))}?range=1d&interval=1d`, {
    headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`no price for ${symbol} (HTTP ${res.status})`);
  const meta = ((await res.json()) as { chart?: { result?: Array<{ meta?: Record<string, unknown> }> } }).chart?.result?.[0]?.meta;
  const [price, at] = [meta?.["regularMarketPrice"], meta?.["regularMarketTime"]];
  if (meta?.["currency"] !== "USD") throw new Error(`${symbol} is not priced in US dollars`);
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) throw new Error(`no price for ${symbol}`);
  const when = typeof at === "number" ? new Date(at * 1000) : new Date();
  return { price, as_of: new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(when) };
}

/** Fetch prices older than a day (or only `symbols`, if missing). A failed ticker keeps its last price. */
export async function refreshPrices(ctx: ServiceContext, symbols?: string[]): Promise<{ updated: number; failed: string[] }> {
  const wanted = symbols ?? [...new Set([...holdingsFrom(await ctx.hledger.transactions()).values()].flatMap((h) => h.shares.filter((s) => s.units !== 0n).map((s) => s.symbol)))];
  const fetched = new Map((ctx.db.query("SELECT symbol, fetched_at FROM prices").all() as Array<{ symbol: string; fetched_at: string }>).map((r) => [r.symbol, Date.parse(r.fetched_at)]));
  const due = wanted.filter((s) => Date.now() - (fetched.get(s) ?? 0) > MAX_AGE_MS);
  const failed: string[] = [];
  await Promise.all(
    due.map(async (s) => {
      try {
        const p = await fetchPrice(s, ctx.priceFetch ?? fetch);
        ctx.db.query("INSERT OR REPLACE INTO prices (symbol, price, as_of, fetched_at) VALUES (?, ?, ?, ?)").run(s, p.price, p.as_of, nowIso());
      } catch {
        failed.push(s);
      }
    }),
  );
  return { updated: due.length - failed.length, failed };
}
