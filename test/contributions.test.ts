/** Investments SimpleFIN can't reach: outside contributions, backdated entries, and out-of-date values. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { HledgerWeb } from "../src/hledger/web";
import { JournalStore } from "../src/journal/store";
import { createFetchHandler } from "../src/server";
import type { ServiceContext } from "../src/services/context";
import { isStale, valueAge } from "../ui/pages/Accounts";
import { freePort, hledgerBin, hledgerWebBin } from "./helpers";

test("only hand-valued, open investments go out of date", () => {
  const a = { kind: "investment", status: "open", simplefin_id: null, value_as_of: "2026-11-27" };
  expect(valueAge(a, "2027-01-01")).toBe(35);
  expect(isStale(a, "2027-01-01")).toBe(false);
  expect(isStale(a, "2027-01-02")).toBe(true);
  expect(valueAge({ ...a, value_as_of: "2027-02-01" }, "2027-01-01")).toBe(0);
  for (const other of [{ kind: "real_estate" }, { status: "closed" }, { simplefin_id: "x" }, { value_as_of: null }]) expect(isStale({ ...a, ...other }, "2028-01-01")).toBe(false);
});

describe.skipIf(!hledgerWebBin)("contributions and valuations", () => {
  let dir: string;
  let web: HledgerWeb;
  let ctx: ServiceContext;
  let call: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
  const me = "alice@example.com";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "wmma-contrib-"));
    const store = new JournalStore(dir);
    await store.init();
    web = new HledgerWeb({ bin: hledgerWebBin!, port: await freePort(), journal: store.paths.main, log: () => {} });
    await web.start();
    ctx = { config: loadConfig({ WMMA_ALLOWED_USERS: me, WMMA_DATA_DIR: dir }), db: openDb(store.paths.db), store, hledger: web.client, audit: new AuditLog(store.paths.audit), jev: null };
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

  const invest = async (name: string) => (await call("POST", "/api/v1/accounts", { name, kind: "investment", entity: "personal" })).json.slug as string;
  const value = (account: string, date: string, v: string) => call("POST", "/api/v1/valuations", { account, date, value: v });
  const contribute = (account: string, date: string, amount: string, more = {}) => call("POST", "/api/v1/contributions", { account, date, amount, ...more });
  /** Month-end balance, money in and market change, January to April. */
  const history = async (slug: string) => {
    const a = (await call("GET", "/api/v1/reports/balances?from=2026-01-01&to=2026-04-30&interval=month")).json.accounts.find((x: any) => x.slug === slug);
    return { balance: a.balance_cents, flow: a.flow_cents, gain: a.valuation_cents };
  };
  const account = async (slug: string) => (await call("GET", "/api/v1/accounts")).json.accounts.find((a: any) => a.slug === slug);

  test("outside money is a contribution, not income or a gain", async () => {
    const a = await invest("Kid");
    const r = await contribute(a, "2026-01-10", "1000.00", { contributor: "government", memo: "Pilot deposit" });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ account: a, amount: "$1,000.00", contributor: "government" });
    await value(a, "2026-02-28", "1040.00");
    expect(await history(a)).toEqual({ balance: [100000, 104000, 104000, 104000], flow: [100000, 0, 0, 0], gain: [0, 4000, 0, 0] });
    expect(await account(a)).toMatchObject({ contributed_cents: 100000, balance_cents: 104000, value_as_of: "2026-02-28" });
    const pnl = (await call("GET", "/api/v1/reports/pnl?from=2026-01-01&to=2026-12-31")).json;
    expect([pnl.totalIncome, pnl.totalExpenses]).toEqual(["$0.00", "$0.00"]);
    const cf = (await call("GET", "/api/v1/reports/cashflow?from=2026-01-01&to=2026-12-31")).json;
    expect(cf.links).toEqual([]);
    expect((await call("GET", "/api/v1/transactions?text=pilot")).json.transactions[0].tags).toMatchObject({ kind: "contribution", contributor: "government" });
  });

  test("a backdated contribution leaves the values entered after it alone", async () => {
    const a = await invest("Backdated");
    await value(a, "2026-02-15", "1500.00");
    await value(a, "2026-03-15", "1600.00");
    await contribute(a, "2026-01-10", "1000.00");
    expect(await history(a)).toEqual({ balance: [100000, 150000, 160000, 160000], flow: [100000, 0, 0, 0], gain: [0, 50000, 10000, 0] });
    // Same for a transfer from a WMMA account, in the middle.
    await call("POST", "/api/v1/transfers", { from: "checking", to: a, amount: "200.00", date: "2026-03-01" });
    expect(await history(a)).toEqual({ balance: [100000, 150000, 160000, 160000], flow: [100000, 0, 20000, 0], gain: [0, 50000, -10000, 0] });
    // And money taken out.
    await call("POST", "/api/v1/transfers", { from: a, to: "checking", amount: "50.00", date: "2026-03-02" });
    expect(await history(a)).toEqual({ balance: [100000, 150000, 160000, 160000], flow: [100000, 0, 15000, 0], gain: [0, 50000, -5000, 0] });
  });

  test("the same day or later adds to the balance", async () => {
    const a = await invest("Later");
    await value(a, "2026-02-15", "1000.00");
    await contribute(a, "2026-02-15", "100.00");
    await contribute(a, "2026-04-01", "10.00");
    expect((await history(a)).balance).toEqual([0, 110000, 110000, 111000]);
  });

  test("a later value that needed no entry, and one that cancels out", async () => {
    const a = await invest("Matched");
    await contribute(a, "2026-01-10", "500.00");
    expect((await value(a, "2026-03-15", "500.00")).json.wmma_id).toBeNull();
    await contribute(a, "2026-02-10", "25.00");
    expect(await history(a)).toEqual({ balance: [50000, 52500, 50000, 50000], flow: [50000, 2500, 0, 0], gain: [0, 0, -2500, 0] });
    const b = await invest("Opening");
    await value(b, "2026-03-15", "300.00");
    await contribute(b, "2026-01-10", "300.00");
    expect(await history(b)).toEqual({ balance: [30000, 30000, 30000, 30000], flow: [30000, 0, 0, 0], gain: [0, 0, 0, 0] });
  });

  test("backdated values, and a day valued twice", async () => {
    const a = await invest("Twice");
    await value(a, "2026-03-15", "900.00");
    await value(a, "2026-03-15", "1000.00");
    await value(a, "2026-02-15", "800.00");
    await contribute(a, "2026-01-10", "700.00");
    expect((await history(a)).balance).toEqual([70000, 80000, 100000, 100000]);
  });

  test("entries made at the same moment don't overwrite each other", async () => {
    const a = await invest("Together");
    await value(a, "2026-03-15", "1000.00");
    await Promise.all(["10.00", "20.00", "30.00"].map((x) => contribute(a, "2026-01-10", x)));
    expect((await history(a)).balance).toEqual([6000, 6000, 100000, 100000]);
  });

  test("bad input is refused", async () => {
    const a = await invest("Strict");
    expect((await contribute("checking", "2026-01-10", "1.00")).status).toBe(400);
    expect((await contribute("nope", "2026-01-10", "1.00")).status).toBe(404);
    expect((await contribute(a, "2026-01-10", "-1.00")).status).toBe(400);
    expect((await contribute(a, "2026-13-10", "1.00")).status).toBe(400);
    expect((await contribute(a, "2026-01-10", "1.00", { contributor: "bob" })).status).toBe(400);
    expect((await account(a)).balance_cents).toBe(0);
  });

  test.skipIf(!hledgerBin)("the journal passes hledger check --strict", () => {
    const r = Bun.spawnSync([hledgerBin!, "-f", ctx.store.paths.main, "check", "--strict"], { env: { ...process.env, LANG: "C.UTF-8" } });
    expect(r.stderr.toString()).toBe("");
  });
});
