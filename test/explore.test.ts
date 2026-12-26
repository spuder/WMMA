/** Drill-down, comparison and dashboard reports over an in-memory ledger. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import type { HledgerTransaction } from "../src/hledger/web";
import { JournalStore } from "../src/journal/store";
import { createFetchHandler } from "../src/server";
import type { ServiceContext } from "../src/services/context";
import { addEntity } from "../src/services/entities";
import { compare, comparisonRange, dashboard, explore } from "../src/services/explore";

describe("comparisonRange", () => {
  test("a month in progress is compared with the same days of the earlier month", () => {
    expect(comparisonRange("2026-12-01", "2026-12-31", "previous", "2026-12-26")).toEqual({ from: "2026-11-01", to: "2026-11-26", partial: true });
    expect(comparisonRange("2026-12-01", "2026-12-31", "year", "2026-12-26")).toEqual({ from: "2025-12-01", to: "2025-12-26", partial: true });
  });
  test("finished months compare whole, whatever their length", () => {
    expect(comparisonRange("2026-02-01", "2026-02-28", "previous", "2026-12-26")).toEqual({ from: "2026-01-01", to: "2026-01-31", partial: false });
    expect(comparisonRange("2026-07-01", "2026-09-30", "previous", "2026-12-26")).toEqual({ from: "2026-04-01", to: "2026-06-30", partial: false });
  });
  test("other ranges compare with the same number of days before", () => {
    expect(comparisonRange("2026-05-10", "2026-05-12", "previous", "2026-12-26")).toEqual({ from: "2026-05-07", to: "2026-05-09", partial: false });
  });
});

let n = 0;
function tx(date: string, payee: string, category: string, cents: number, entity = "home"): HledgerTransaction {
  const q = (c: number) => [{ acommodity: "$", aquantity: { decimalMantissa: c, decimalPlaces: 2 } }];
  return {
    tindex: 0,
    tdate: date,
    tdescription: payee,
    ttags: [["entity", entity], ["wmma_id", `T${++n}`]],
    tpostings: [
      { paccount: category, pamount: q(cents), ptags: [] },
      { paccount: "Assets:Checking:Main", pamount: q(-cents), ptags: [] },
    ],
    tsourcepos: [],
  };
}
const GROC = "Expenses:Food:Groceries";
const DINE = "Expenses:Food:Dining";
const today = "2026-06-15";
const ledger: HledgerTransaction[] = [
  ...["01", "02", "03", "04", "05", "06"].flatMap((m) => [
    tx(`2026-${m}-01`, "ACME PAYROLL", "Income:Salary", -500000),
    tx(`2026-${m}-02`, "Corner Grocer", GROC, 10000),
    tx(`2026-${m}-10`, "Bistro", DINE, m === "06" ? 60000 : 5000),
  ]),
  tx("2026-05-20", "Corner Grocer", GROC, 7000),
  tx("2026-06-03", "CORNER GROCER", GROC, 2500, "biz"),
  tx("2026-06-04", "Mystery", "Expenses:Uncategorized", 1200),
];

let dir: string;
let ctx: ServiceContext;
let get: (path: string) => Promise<{ status: number; json: any }>;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "wmma-explore-"));
  const store = new JournalStore(dir);
  await store.init();
  const me = "alice@example.com";
  ctx = { config: loadConfig({ WMMA_ALLOWED_USERS: me, WMMA_DATA_DIR: dir }), db: openDb(store.paths.db), store, hledger: { transactions: async () => ledger } as unknown as ServiceContext["hledger"], audit: new AuditLog(store.paths.audit), jev: null };
  await addEntity(ctx, me, { name: "Home", type: "personal", slug: "home" });
  await addEntity(ctx, me, { name: "Biz", type: "schedule_c", slug: "biz" });
  const handler = createFetchHandler(ctx);
  get = async (path) => {
    const res = await handler(new Request(`http://x${path}`, { headers: { "Tailscale-User-Login": me } }));
    return { status: res.status, json: await res.json() };
  };
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("explore", () => {
  test("a category's total, comparison, history and transactions agree", async () => {
    const r = await explore(ctx, { kind: "expense", from: "2026-06-01", to: "2026-06-30", accounts: [GROC], today });
    expect(r).toMatchObject({ total_cents: 12500, count: 2, average_cents: 6250, largest_cents: 10000 });
    // May 1–15 only: the May 20 trip isn't part of a like-for-like comparison.
    expect(r.previous).toMatchObject({ from: "2026-05-01", to: "2026-05-15", total_cents: 10000 });
    expect(r.history).toHaveLength(12);
    expect(r.history.at(-1)).toMatchObject({ start: "2026-06-01", cents: 12500 });
    expect(r.history.at(-2)).toMatchObject({ cents: 17000 });
    expect(r.transactions.map((t) => t.cents).sort((a, b) => a - b)).toEqual([2500, 10000]);
    expect(r.weekdays.reduce((s, w) => s + w.cents, 0)).toBe(12500);
  });
  test("a merchant matches whatever its capitals, and an entity narrows it", async () => {
    const q = { kind: "expense" as const, from: "2026-06-01", to: "2026-06-30", merchant: "corner grocer", today };
    expect((await explore(ctx, q)).total_cents).toBe(12500);
    expect((await explore(ctx, { ...q, entity: "biz" })).total_cents).toBe(2500);
  });
  test("income is positive", async () => {
    expect((await explore(ctx, { kind: "income", from: "2026-06-01", to: "2026-06-30", today })).total_cents).toBe(500000);
  });
});

describe("compare", () => {
  test("pairs rows across periods, including ones that appear or vanish", async () => {
    const r = await compare(ctx, { from: "2026-06-01", to: "2026-06-30", today });
    expect(r.expenses).toMatchObject({ total_cents: 73700, prev_total_cents: 15000 });
    expect(r.expenses.categories.find((c) => c.key === "Expenses:Uncategorized")).toMatchObject({ cents: 1200, prev_cents: 0 });
    expect(r.records_start).toBeNull();
  });
  test("says when the records start partway through the earlier period", async () => {
    expect((await compare(ctx, { from: "2026-01-01", to: "2026-06-30", vs: "year", today })).records_start).toBe("2026-01-01");
  });
});

describe("dashboard", () => {
  test("pace, months and insights come from the same totals", async () => {
    const d = await dashboard(ctx, { month: "2026-06", today });
    expect(d).toMatchObject({ current: true, elapsed_days: 15 });
    expect(d.pace.spent_cents.reduce((a, b) => a + b, 0)).toBe(73700);
    expect(d.overview.expenses.total_cents).toBe(73700);
    expect(d.months.at(-1)).toMatchObject({ expenses_cents: 73700, income_cents: 500000 });
    const kinds = d.insights.map((i) => i.type);
    expect(kinds).toContain("uncategorized");
    expect(d.insights.find((i) => i.type === "category_up")).toMatchObject({ account: DINE, cents: 60000, typical_cents: 5000 });
  });
  test("a past month is complete and makes no projection", async () => {
    const d = await dashboard(ctx, { month: "2026-05", today });
    expect(d).toMatchObject({ current: false, elapsed_days: 31 });
    expect(d.pace.projected_cents).toBeNull();
  });
});

describe("routes", () => {
  test("reject bad input", async () => {
    expect((await get("/api/v1/reports/explore?kind=nope")).status).toBe(400);
    expect((await get("/api/v1/reports/dashboard?month=2026-13")).status).toBe(400);
    expect((await get("/api/v1/reports/compare?from=2026-06-01&to=2026-06-30&vs=never")).status).toBe(400);
  });
  test("accept the drawer's query", async () => {
    const r = await get(`/api/v1/reports/explore?kind=expense&from=2026-05-01&to=2026-05-31&accounts=${encodeURIComponent(`${GROC},${DINE}`)}`);
    expect(r.status).toBe(200);
    expect(r.json.total_cents).toBe(22000);
  });
});
