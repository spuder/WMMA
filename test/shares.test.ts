/** Investments tracked in shares: counts in the ledger, worth only estimated. Prices come from a fake fetch. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { HledgerWeb } from "../src/hledger/web";
import { formatTransaction } from "../src/journal/format";
import { JournalStore } from "../src/journal/store";
import * as M from "../src/money";
import { createFetchHandler } from "../src/server";
import type { ServiceContext } from "../src/services/context";
import { refreshPrices } from "../src/services/holdings";
import { netWorth } from "../src/services/reports";
import { isStale } from "../ui/pages/Accounts";
import { formatShares, parseShares, parseSymbol, worthCents } from "../src/shares";
import { freePort, hledgerBin, hledgerWebBin } from "./helpers";

test("share counts and tickers", () => {
  expect(["12.5", "1,234.00000001", ".5", "0"].map((s) => formatShares(parseShares(s)!))).toEqual(["12.5", "1234.00000001", "0.5", "0"]);
  for (const bad of ["", "-1", "1.123456789", "abc", "1e3", "99999999999", null]) expect(parseShares(bad)).toBeNull();
  expect(["spym", "BRK-B", "brk.b"].map(parseSymbol)).toEqual(["SPYM", "BRK.B", "BRK.B"]);
  for (const bad of ["", "$", "A B", "SPYM;", "../x", 5]) expect(parseSymbol(bad)).toBeNull();
  expect(worthCents(parseShares("12.5")!, 85.07)).toBe(106338);
});

test("share counts go out of date more slowly than dollar values", () => {
  const a = { kind: "investment", status: "open", simplefin_id: null, value_as_of: "2026-10-01" };
  expect([isStale(a, "2026-12-01"), isStale({ ...a, holdings: [] }, "2026-12-01"), isStale({ ...a, holdings: [] }, "2027-02-01")]).toEqual([true, false, true]);
});

test("journal entries with shares must balance", () => {
  const entry = (postings: any[]) => formatTransaction({ date: "2026-01-01", payee: "x", tags: { wmma_id: "a" }, postings });
  const s = (units: bigint) => ({ symbol: "SPYM", units });
  expect(entry([{ account: "Assets:A", amount: M.cents(5000), shares: s(50000000n) }, { account: "Equity:C", amount: M.cents(-5000) }])).toContain('0.5 "SPYM" @@ $50.00');
  expect(() => entry([{ account: "Assets:A", amount: M.ZERO, shares: s(1n) }, { account: "Equity:C", amount: M.ZERO }])).toThrow("balance");
  expect(() => entry([{ account: "Assets:A", amount: M.cents(-5), shares: s(-1n) }, { account: "Equity:C", amount: M.cents(5) }])).toThrow("purchase");
});

describe.skipIf(!hledgerWebBin)("share accounts", () => {
  let dir: string;
  let web: HledgerWeb;
  let ctx: ServiceContext;
  let call: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
  let quotes: Record<string, number>;
  let asked: string[];
  const me = "alice@example.com";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "wmma-shares-"));
    const store = new JournalStore(dir);
    await store.init();
    web = new HledgerWeb({ bin: hledgerWebBin!, port: await freePort(), journal: store.paths.main, log: () => {} });
    await web.start();
    quotes = { SPYM: 100, "BRK-B": 500 };
    asked = [];
    const priceFetch = (async (url: string) => {
      const symbol = new URL(url).pathname.split("/").at(-1)!;
      asked.push(symbol);
      const price = quotes[symbol];
      if (!price) return new Response("{}", { status: 404 });
      return Response.json({ chart: { result: [{ meta: { currency: "USD", regularMarketPrice: price, regularMarketTime: 1782500000 } }] } });
    }) as unknown as typeof fetch;
    ctx = { config: loadConfig({ WMMA_ALLOWED_USERS: me, WMMA_DATA_DIR: dir }), db: openDb(store.paths.db), store, hledger: web.client, audit: new AuditLog(store.paths.audit), jev: null, priceFetch };
    const handler = createFetchHandler(ctx);
    call = async (method, path, body) => {
      const res = await handler(new Request(`http://x${path}`, { method, headers: { "Tailscale-User-Login": me }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
      return { status: res.status, json: await res.json() };
    };
    await call("POST", "/api/v1/entities", { name: "Household", type: "personal", slug: "personal" });
    await call("POST", "/api/v1/accounts", { name: "Checking", kind: "bank", entity: "personal" });
  });
  afterAll(async () => {
    await web.stop();
    ctx.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const invest = async (name: string, more = {}) => (await call("POST", "/api/v1/accounts", { name, kind: "investment", entity: "personal", ...more })).json.slug as string;
  const count = (account: string, date: string, shares: string, symbol = "SPYM") => call("POST", "/api/v1/shares", { account, date, shares, symbol });
  const contribute = (account: string, date: string, amount: string, more = {}) => call("POST", "/api/v1/contributions", { account, date, amount, ...more });
  const account = async (slug: string) => (await call("GET", "/api/v1/accounts")).json.accounts.find((a: any) => a.slug === slug);
  const held = async (slug: string) => (await account(slug)).holdings.map((h: any) => `${h.shares} ${h.symbol}`);
  const reprice = async (symbol: string, price: number) => {
    quotes[symbol] = price;
    ctx.db.query("UPDATE prices SET fetched_at = '2020-01-01T00:00:00Z'").run();
    return refreshPrices(ctx);
  };

  test("money in buys shares; the balance is an estimate that isn't recorded", async () => {
    const a = await invest("Kid");
    expect((await contribute(a, "2026-01-10", "1000.00", { contributor: "government", symbol: "spym", shares: "12.5" })).status).toBe(201);
    expect(await account(a)).toMatchObject({ balance_cents: 125000, cost_cents: 100000, contributed_cents: 100000, value_as_of: "2026-01-10", holdings: [{ symbol: "SPYM", shares: "12.5", price: 100, worth_cents: 125000 }] });
    const before = await readFile(ctx.store.accountJournalPath(a), "utf8");
    await reprice("SPYM", 110);
    expect((await account(a)).balance_cents).toBe(137500);
    expect(await readFile(ctx.store.accountJournalPath(a), "utf8")).toBe(before);
    expect(ctx.db.query("SELECT count(*) AS n FROM prices").get()).toEqual({ n: 1 });
    await reprice("SPYM", 100);
  });

  test("history shows cost in the past and the estimate in the current month", async () => {
    const a = await invest("History");
    await contribute(a, "2026-01-10", "1000.00", { symbol: "SPYM", shares: "12.5" });
    const get = async (to: string) => (await call("GET", `/api/v1/reports/balances?from=2026-01-01&to=${to}&interval=month`)).json.accounts.find((x: any) => x.slug === a);
    const past = await get("2026-02-28");
    expect([past.balance_cents, past.valuation_cents]).toEqual([[100000, 100000], [0, 0]]);
    const now = await get(new Date().toISOString().slice(0, 10));
    expect([now.balance_cents.at(-1), now.valuation_cents.at(-1), now.balance_cents.at(-2)]).toEqual([125000, 25000, 100000]);
    const total = (await call("GET", "/api/v1/accounts")).json.accounts.reduce((s: number, x: any) => s + x.balance_cents, 0);
    const month = new Date().toISOString().slice(0, 7);
    const nw = await netWorth(ctx, { from: "2026-02", to: month });
    expect(nw.series.at(-1)!.net_worth_cents).toBe(total);
    expect(nw.series[0]!.net_worth_cents).toBe(200000);
  });

  test("a new count records only the difference, and later counts stay put", async () => {
    const a = await invest("Counts");
    await contribute(a, "2026-01-10", "1000.00", { symbol: "SPYM", shares: "10" });
    expect((await count(a, "2026-03-31", "10.2")).json).toMatchObject({ previous: "10", shares: "10.2" });
    expect(await account(a)).toMatchObject({ balance_cents: 102000, cost_cents: 100000, value_as_of: "2026-03-31" });
    // Bought before the count: already in it.
    await contribute(a, "2026-02-10", "15.00", { symbol: "SPYM", shares: "0.15" });
    expect(await held(a)).toEqual(["10.2 SPYM"]);
    // Bought after it, from a WMMA account.
    expect((await call("POST", "/api/v1/transfers", { from: "checking", to: a, amount: "100.00", date: "2026-04-02", symbol: "SPYM", shares: "1" })).status).toBe(201);
    expect(await held(a)).toEqual(["11.2 SPYM"]);
    // A correction down, a confirmation, and a second ticker.
    await count(a, "2026-05-01", "11");
    await count(a, "2026-06-01", "11");
    await count(a, "2026-06-01", "2", "BRK.B");
    expect(await held(a)).toEqual(["11 SPYM", "2 BRK.B"]);
    expect(asked).toContain("BRK-B");
    expect(await account(a)).toMatchObject({ balance_cents: 210000, cost_cents: 111500, value_as_of: "2026-06-01" });
    const t = (await call("GET", "/api/v1/transactions?text=share+count&limit=1")).json.transactions[0];
    expect(t.postings[0].shares).toBe("2 BRK.B");
  });

  test("an account tracked in dollars switches: its balance becomes the cost", async () => {
    const a = await invest("Switch", { value: { value: "500.00", date: "2026-02-01" } });
    expect((await contribute(a, "2026-02-02", "5.00", { symbol: "SPYM", shares: "1" })).json.error).toContain("set its share count first");
    expect((await count(a, "2026-01-01", "6")).status).toBe(409);
    expect((await count(a, "2026-02-03", "6")).status).toBe(201);
    expect(await account(a)).toMatchObject({ balance_cents: 60000, cost_cents: 50000 });
    for (const r of [await count(a, "2026-01-15", "3"), await contribute(a, "2026-01-15", "5.00", { symbol: "SPYM", shares: "1" }), await call("POST", "/api/v1/valuations", { account: a, date: "2026-03-01", value: "1" })]) expect(r.status).toBe(409);
    expect((await contribute(a, "2026-03-01", "5.00")).status).toBe(422);
    expect((await call("POST", "/api/v1/transfers", { from: a, to: "checking", amount: "5.00", date: "2026-03-01" })).status).toBe(422);
    expect((await account(a)).cost_cents).toBe(50000);
  });

  test("new accounts can start with shares", async () => {
    // Cost unknown: starts at today's estimate, so the opening holding isn't a gain.
    const a = await invest("Opening", { holding: { symbol: "SPYM", shares: "4", date: "2026-03-01" } });
    expect(await account(a)).toMatchObject({ balance_cents: 40000, cost_cents: 40000, contributed_cents: 0 });
    await contribute(a, "2026-02-01", "90.00", { symbol: "SPYM", shares: "1" });
    expect(await account(a)).toMatchObject({ balance_cents: 40000, cost_cents: 39000, contributed_cents: 9000 });
    const b = await invest("Paid", { holding: { symbol: "SPYM", shares: "4", paid: "350.00", date: "2026-03-01" } });
    expect(await account(b)).toMatchObject({ balance_cents: 40000, cost_cents: 35000, contributed_cents: 35000 });
    for (const holding of [{ symbol: "?", shares: "1" }, { symbol: "SPYM", shares: "0" }, { symbol: "SPYM", shares: "1", paid: "x" }]) expect((await call("POST", "/api/v1/accounts", { name: "Bad", kind: "investment", entity: "personal", holding })).status).toBe(400);
    expect(await account("bad")).toBeUndefined();
  });

  test("without a price the account shows its cost; a failed lookup keeps the last price", async () => {
    const a = await invest("Unpriced");
    await contribute(a, "2026-01-10", "20.00", { symbol: "NOPE", shares: "3" });
    expect(await account(a)).toMatchObject({ balance_cents: 2000, holdings: [{ symbol: "NOPE", price: null, worth_cents: null }] });
    expect((await count(a, "2026-02-10", "3", "ALSO")).json.price).toBeNull();
    const spym = quotes["SPYM"]!;
    delete quotes["SPYM"];
    expect((await reprice("BRK-B", 510)).failed).toContain("SPYM");
    expect((await account("kid")).holdings[0].price).toBe(spym);
    // Fetched at most about once a day.
    asked.length = 0;
    await refreshPrices(ctx);
    expect(asked).not.toContain("BRK-B");
  });

  test("the journal passes hledger's strict check and share entries never reach a P&L", async () => {
    const r = Bun.spawnSync([hledgerBin!, "-f", ctx.store.paths.main, "check", "--strict"]);
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
    const pnl = (await call("GET", "/api/v1/reports/pnl?from=2026-01-01&to=2026-12-31")).json;
    expect([pnl.totalIncome, pnl.totalExpenses]).toEqual(["$0.00", "$0.00"]);
  });
});
