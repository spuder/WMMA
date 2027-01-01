import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { HledgerWeb } from "../src/hledger/web";
import { JournalStore } from "../src/journal/store";
import { cents } from "../src/money";
import { SecretStore } from "../src/secrets";
import { createFetchHandler } from "../src/server";
import { listAccountsWithBalances } from "../src/services/accounts";
import { importBankCsv, listDuplicates, putCsvProfile, resolveDuplicate, saveSimplefinAccountMappings, syncSimplefin } from "../src/services/bank-imports";
import type { ServiceContext } from "../src/services/context";
import { addAccount, addEntity } from "../src/services/entities";
import { importYnabCsv } from "../src/services/imports";
import { recordTransfer, recordValuation } from "../src/services/ledger";
import { clearSyncCooldown, MAX_REQUESTS_24H, SIMPLEFIN_GUARD, simplefinGuardStatus } from "../src/services/simplefin-guard";
import { netWorth } from "../src/services/reports";
import { freePort, hledgerBin, hledgerWebBin } from "./helpers";

const me = "alice@example.com";
const DAY = 86_400_000;
const NOW = Date.now();
/** The calendar day `n` days ago (tests run with WMMA_TZ=UTC). */
const ago = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
const epoch = (n: number) => Math.floor((NOW - n * DAY) / 1000);

type Txn = [id: string, daysAgo: number, amount: string];
interface Bank {
  balance: string;
  txns: Txn[];
  /** Age of balance-date in days (default 0); null sends 0, meaning unknown. */
  balanceAge?: number | null;
}

/** A SimpleFIN server that, like the real one, only returns transactions since start-date. */
class FakeBridge {
  banks: Record<string, Bank> = {};
  errlist: unknown[] = [];
  /** Requested window of each call, in days. */
  windows: number[] = [];
  fetch = (async (url: string) => {
    const start = Number(new URL(url).searchParams.get("start-date"));
    this.windows.push(Math.round((Date.now() / 1000 - start) / 86_400));
    return Response.json({
      errlist: this.errlist,
      connections: [{ conn_id: "c1", name: "Bank" }],
      accounts: Object.entries(this.banks).map(([id, b]) => ({
        id,
        name: id,
        conn_id: "c1",
        currency: "USD",
        balance: b.balance,
        "available-balance": "1.00",
        "balance-date": b.balanceAge === null ? 0 : epoch(b.balanceAge ?? 0),
        transactions: b.txns.filter(([, d]) => epoch(d) >= start).map(([tid, d, amount]) => ({ id: tid, posted: epoch(d), amount, description: `Payee ${tid}` })),
      })),
    });
  }) as unknown as typeof fetch;
}

describe.skipIf(!hledgerWebBin)("SimpleFIN opening balances", () => {
  let dir: string;
  let web: HledgerWeb;
  let ctx: ServiceContext;
  let sf: FakeBridge;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wmma-opening-"));
    const store = new JournalStore(dir);
    await store.init();
    web = new HledgerWeb({ bin: hledgerWebBin!, port: await freePort(), journal: store.paths.main, log: () => {} });
    await web.start();
    ctx = {
      config: loadConfig({ WMMA_ALLOWED_USERS: me, WMMA_DATA_DIR: dir, WMMA_TZ: "UTC" }),
      db: openDb(store.paths.db),
      store,
      hledger: web.client,
      audit: new AuditLog(store.paths.audit),
      secrets: new SecretStore(join(dir, "secrets.enc"), "test passphrase 0123456789"),
    };
    await ctx.secrets!.set("simplefin_access_url", "https://u:p@bridge.example.com/simplefin");
    await addEntity(ctx, me, { name: "Personal", type: "personal", slug: "personal" });
    await putCsvProfile(ctx, me, "bank", { columns: { date: "Date", payee: "Payee", amount: "Amount" }, dateFormat: "YYYY-MM-DD" });
    sf = new FakeBridge();
  });
  afterEach(async () => {
    await web.stop();
    ctx.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** These tests sync repeatedly, so skip the 15-minute wait between manual syncs. */
  const sync = (opts: Parameters<typeof syncSimplefin>[2] = {}) => {
    clearSyncCooldown(ctx);
    return syncSimplefin(ctx, me, { fetch: sf.fetch, ...opts });
  };
  const enable = (...ids: string[]) => saveSimplefinAccountMappings(ctx, me, Object.fromEntries(ids.map((id) => [id, { entity: "personal", kind: "bank" as const, name: id }])));
  const csv = (account: string, rows: Array<[daysAgo: number, amount: string]>) =>
    importBankCsv(ctx, me, { filename: "h.csv", content: `Date,Payee,Amount\n${rows.map(([d, a], i) => `${ago(d)},Old ${i},${a}`).join("\n")}\n`, profile: "bank", account });
  const balance = async (slug: string) => (await listAccountsWithBalances(ctx)).find((a) => a.slug === slug)!.balance_cents;
  const openings = async () =>
    (await ctx.hledger.transactions())
      .filter((t) => t.tpostings.some((p) => p.paccount === "Equity:OpeningBalances"))
      .map((t) => ({ date: t.tdate, cents: t.tpostings.filter((p) => p.paccount !== "Equity:OpeningBalances").map((p) => (p.pamount[0]!.aquantity.decimalMantissa * 100) / 10 ** p.pamount[0]!.aquantity.decimalPlaces)[0]! }));
  /** An installation from before opening balances: same journal, none of the new bookkeeping. */
  const forget = () => ctx.db.exec("DELETE FROM opening_balances; DELETE FROM simplefin_syncs;");

  test("first sync: recent transactions that net to zero still show the bank's balance", async () => {
    sf.banks["hsa"] = { balance: "1234.56", txns: [["a", 9, "50.00"], ["b", 8, "-50.00"], ["c", 3, "12.34"], ["d", 2, "-12.34"]] };
    await enable("hsa");
    const r = await sync();
    expect(r.added).toBe(4);
    expect(r.openingBalances).toEqual([{ slug: "hsa", account: "hsa", status: "posted", amount: "$1,234.56", date: ago(10) }]);
    expect(r.balances[0]).toMatchObject({ match: true });
    expect(await openings()).toEqual([{ date: ago(10), cents: 123456 }]);
    expect(await balance("hsa")).toBe(123456);
    const month = ago(0).slice(0, 7);
    expect((await netWorth(ctx, { from: month, to: month })).series[0]!.net_worth_cents).toBe(123456);
    if (hledgerBin) {
      const check = Bun.spawnSync([hledgerBin, "-f", ctx.store.paths.main, "check", "--strict"], { env: { ...process.env, LANG: "C.UTF-8" } });
      expect(check.stderr.toString()).toBe("");
    }
  });

  test("no transactions: dated at the start of the window; a card's debt is negative", async () => {
    sf.banks["card"] = { balance: "-250.00", txns: [] };
    await saveSimplefinAccountMappings(ctx, me, { card: { entity: "personal", kind: "credit", name: "card" } });
    await sync();
    expect(await openings()).toEqual([{ date: ago(90), cents: -25000 }]);
  });

  test("repeat syncs never add or change it, even when the balances drift apart", async () => {
    sf.banks["chk"] = { balance: "100.00", txns: [["a", 5, "-10.00"]] };
    await enable("chk");
    await sync();
    const first = await openings();
    expect(first).toEqual([{ date: ago(6), cents: 11000 }]);
    for (const [bal, extra] of [["100.00", []], ["80.00", [["b", 0, "-20.00"]]], ["70.00", []]] as Array<[string, Txn[]]>) {
      sf.banks["chk"]!.balance = bal;
      sf.banks["chk"]!.txns.push(...extra);
      const r = await sync();
      expect(r.openingBalances).toEqual([]);
      expect(await openings()).toEqual(first);
    }
    expect(await balance("chk")).toBe(8000);
  });

  test("an account that matched on first sync gets no entry later either", async () => {
    sf.banks["chk"] = { balance: "25.00", txns: [["a", 5, "25.00"]] };
    await enable("chk");
    await sync();
    sf.banks["chk"]!.balance = "99.00";
    await sync();
    expect(await openings()).toEqual([]);
  });

  test("transactions dated after the reported balance aren't subtracted from it", async () => {
    sf.banks["chk"] = { balance: "100.00", balanceAge: 4, txns: [["a", 6, "-10.00"], ["b", 1, "-30.00"]] };
    await enable("chk");
    await sync();
    expect(await openings()).toEqual([{ date: ago(7), cents: 11000 }]);
    expect(await balance("chk")).toBe(7000);
  });

  test("an unknown balance date counts every transaction", async () => {
    sf.banks["chk"] = { balance: "100.00", balanceAge: null, txns: [["a", 6, "-10.00"]] };
    await enable("chk");
    await sync();
    expect(await openings()).toEqual([{ date: ago(7), cents: 11000 }]);
  });

  test("an account enabled later gets the full 90 days", async () => {
    sf.banks["chk"] = { balance: "100.00", txns: [["a", 5, "-10.00"]] };
    sf.banks["hsa"] = { balance: "500.00", txns: [["h1", 80, "200.00"], ["h2", 3, "5.00"]] };
    await enable("chk");
    await sync();
    expect(sf.windows).toEqual([90]);
    await sync();
    expect(sf.windows).toEqual([90, 14]);

    sf.windows = [];
    await enable("chk", "hsa");
    const r = await sync();
    expect(sf.windows).toEqual([14, 90]);
    expect(r.added).toBe(2);
    expect(await openings()).toContainEqual({ date: ago(81), cents: 29500 });
    expect(await balance("hsa")).toBe(50000);

    sf.windows = [];
    await sync();
    expect(sf.windows).toEqual([14]);
  });

  test("the second request counts toward the daily limit; if refused, new accounts wait and the rest still sync", async () => {
    const used = (n: number) =>
      ctx.db.query("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(SIMPLEFIN_GUARD, JSON.stringify({ requests: Array.from({ length: n }, () => Date.now() - DAY / 2) }));
    sf.banks["chk"] = { balance: "100.00", txns: [["a", 5, "-10.00"]] };
    sf.banks["hsa"] = { balance: "500.00", txns: [["h1", 80, "200.00"], ["h2", 3, "5.00"]] };
    await enable("chk");
    await sync();
    await enable("chk", "hsa");
    sf.banks["chk"]!.txns.push(["b", 1, "-1.00"]);

    used(MAX_REQUESTS_24H - 1);
    sf.windows = [];
    const r = await sync();
    expect(sf.windows).toEqual([14]);
    expect(r.added).toBe(1);
    expect(r.errors.join()).toMatch(/Not synced yet: .*hsa\. .*Try again in/);
    expect(simplefinGuardStatus(ctx).manualSync.requests24h).toBe(MAX_REQUESTS_24H);

    used(0);
    sf.windows = [];
    expect((await sync()).added).toBe(2);
    expect(sf.windows).toEqual([14, 90]);
    expect(simplefinGuardStatus(ctx).manualSync.requests24h).toBe(2);
    expect(await openings()).toContainEqual({ date: ago(81), cents: 29500 });
  });

  test("an account switched back on resumes from its own last sync", async () => {
    sf.banks["chk"] = { balance: "1.00", txns: [] };
    sf.banks["sav"] = { balance: "1.00", txns: [] };
    await enable("chk", "sav");
    await sync();
    ctx.db.query("UPDATE simplefin_syncs SET last_sync = ? WHERE simplefin_id = 'sav'").run(new Date(NOW - 30 * DAY).toISOString());
    sf.windows = [];
    await sync();
    expect(sf.windows).toEqual([14, 44]);
  });

  test("a short startDate chosen by hand doesn't use up the 90-day window", async () => {
    sf.banks["chk"] = { balance: "100.00", txns: [["old", 60, "40.00"], ["new", 2, "-10.00"]] };
    await enable("chk");
    await sync({ startDate: ago(5) });
    expect(await openings()).toEqual([{ date: ago(3), cents: 11000 }]);
    await sync();
    expect(sf.windows.at(-1)).toBe(90);
    // The older transaction was inside the opening balance, so it comes back out.
    expect(await openings()).toEqual([{ date: ago(61), cents: 7000 }]);
    expect(await balance("chk")).toBe(10000);
  });

  test("waits for a complete response when SimpleFIN reports an error for the account", async () => {
    sf.banks["chk"] = { balance: "100.00", txns: [["a", 5, "-10.00"]] };
    await enable("chk");
    for (const e of [{ code: "act.missingdata", msg: "Try later", account_id: "chk" }, { code: "con.auth", msg: "Reconnect", conn_id: "c1" }]) {
      sf.errlist = [e];
      expect((await sync()).openingBalances).toEqual([]);
      expect(await openings()).toEqual([]);
    }
    sf.errlist = [{ code: "act.failed", msg: "Other account", account_id: "other" }, { code: "gen.api", msg: "Slow down" }];
    sf.windows = [];
    await sync();
    expect(sf.windows.at(-1)).toBe(90);
    expect(await openings()).toEqual([{ date: ago(6), cents: 11000 }]);
  });

  test("an account synced before this existed is caught up once", async () => {
    sf.banks["chk"] = { balance: "-10.00", txns: [["a", 5, "-10.00"]] };
    await enable("chk");
    await sync();
    expect(await openings()).toEqual([]);
    forget();
    sf.banks["chk"]!.balance = "2990.00";
    await sync();
    await sync();
    expect(await openings()).toEqual([{ date: ago(6), cents: 300000 }]);
    expect(await balance("chk")).toBe(299000);
  });

  test("other history in the account: reported, and set only on request", async () => {
    const acct = await addAccount(ctx, me, { name: "Chk", kind: "bank", entity: "personal" });
    await csv(acct.slug, [[200, "1000.00"], [150, "-100.00"]]);
    sf.banks["sf"] = { balance: "1500.00", txns: [["a", 5, "-10.00"]] };
    await saveSimplefinAccountMappings(ctx, me, { sf: { entity: "personal", slug: acct.slug } });
    const r = await sync();
    expect(r.openingBalances).toMatchObject([{ slug: "chk", status: "needs_action", amount: "$610.00", canSet: true }]);
    expect(await openings()).toEqual([]);

    const handler = createFetchHandler(ctx);
    const post = () => handler(new Request(`http://x/api/v1/accounts/${acct.slug}/opening-balance`, { method: "POST", headers: { "Tailscale-User-Login": me } }));
    expect(await (await post()).json()).toMatchObject({ opening: "$610.00", change: "$610.00", date: ago(201) });
    expect(await (await post()).json()).toMatchObject({ opening: "$610.00", change: "$0.00" });
    expect(await openings()).toEqual([{ date: ago(201), cents: 61000 }]);
    expect(await balance(acct.slug)).toBe(150000);
    expect((await sync()).openingBalances).toEqual([]);
  });

  test("a request corrects an opening balance that had a pending charge in it", async () => {
    // The bank's balance already counted a pending -30.00, which SimpleFIN doesn't list yet.
    sf.banks["chk"] = { balance: "70.00", balanceAge: 1, txns: [["a", 5, "-10.00"]] };
    await enable("chk");
    await sync();
    sf.banks["chk"] = { balance: "70.00", txns: [["a", 5, "-10.00"], ["p", 0, "-30.00"]] };
    expect((await sync()).balances[0]).toMatchObject({ wmma: "$40.00", match: false });
    const handler = createFetchHandler(ctx);
    const res = await handler(new Request("http://x/api/v1/accounts/chk/opening-balance", { method: "POST", headers: { "Tailscale-User-Login": me } }));
    expect(await res.json()).toMatchObject({ opening: "$110.00", change: "$30.00" });
    expect((await openings()).length).toBe(1);
    expect(await balance("chk")).toBe(7000);
  });

  test("valuations, starting balances and manual entries are left alone", async () => {
    const inv = await addAccount(ctx, me, { name: "Inv", kind: "investment", entity: "personal" });
    const man = await addAccount(ctx, me, { name: "Man", kind: "bank", entity: "personal" });
    await recordValuation(ctx, me, { account: inv.slug, date: ago(20), value: "900.00" });
    await recordTransfer(ctx, me, { from: man.slug, to: inv.slug, amount: "5.00", date: ago(40) });
    sf.banks["i"] = { balance: "1000.00", txns: [] };
    sf.banks["m"] = { balance: "1000.00", txns: [] };
    await saveSimplefinAccountMappings(ctx, me, { i: { entity: "personal", slug: inv.slug }, m: { entity: "personal", slug: man.slug } });
    const r = await sync();
    expect(r.openingBalances.map((o) => [o.slug, o.status, o.canSet])).toEqual([["inv", "needs_action", false], ["man", "needs_action", true]]);
    expect(await openings()).toEqual([]);
  });

  describe("older history imported later", () => {
    beforeEach(async () => {
      sf.banks["chk"] = { balance: "1000.00", txns: [["a", 20, "-10.00"], ["b", 2, "60.00"]] };
      await enable("chk");
      await sync();
      expect(await openings()).toEqual([{ date: ago(21), cents: 95000 }]);
    });

    test("CSV rows come out of the opening balance, once", async () => {
      const rows: Array<[number, string]> = [[200, "500.00"], [100, "-50.00"]];
      await csv("chk", rows);
      expect(await openings()).toEqual([{ date: ago(201), cents: 50000 }]);
      expect(await balance("chk")).toBe(100000);
      expect((await csv("chk", rows)).skippedDuplicates).toBe(2);
      await sync();
      expect(await openings()).toEqual([{ date: ago(201), cents: 50000 }]);
      expect(await balance("chk")).toBe(100000);
      // Newer rows after the reported balance are ordinary activity.
      await csv("chk", [[0, "-1.00"]]);
      expect(await balance("chk")).toBe(99900);
    });

    test("a statement row SimpleFIN missed inside the window is covered too", async () => {
      await csv("chk", [[10, "33.00"]]);
      expect(await openings()).toEqual([{ date: ago(21), cents: 91700 }]);
      expect(await balance("chk")).toBe(100000);
    });

    test("a real transaction of the same amount and date never merges into the opening entry", async () => {
      const r = await csv("chk", [[21, "950.00"]]);
      expect(r).toMatchObject({ added: 1, merged: 0 });
      expect(await openings()).toEqual([{ date: ago(22), cents: 0 }]);
      expect(await balance("chk")).toBe(100000);
    });

    test("a row imported from duplicate review", async () => {
      await csv("chk", [[60, "7.00"], [56, "7.00"]]);
      const before = await balance("chk");
      sf.banks["chk"]!.txns.push(["amb", 58, "7.00"]);
      expect((await sync({ startDate: ago(80) })).needsReview).toBe(1);
      const [dup] = listDuplicates(ctx);
      await resolveDuplicate(ctx, me, dup!.id, { action: "import" });
      expect(await balance("chk")).toBe(before);
    });

    test("YNAB history, starting balance included", async () => {
      const us = (n: number) => ago(n).replace(/(\d+)-(\d+)-(\d+)/, "$2/$3/$1");
      const content = [
        '"Account","Flag","Date","Payee","Category Group/Category","Category Group","Category","Memo","Outflow","Inflow","Cleared"',
        `"chk","","${us(300)}","Starting Balance","Inflow: Ready to Assign","Inflow","Ready to Assign","",$0.00,$900.00,"Cleared"`,
        `"chk","","${us(120)}","Shop","Fun: Stuff","Fun","Stuff","",$20.00,$0.00,"Cleared"`,
      ].join("\n");
      expect((await importYnabCsv(ctx, me, { filename: "Register.csv", content })).added).toBe(2);
      expect(await balance("chk")).toBe(100000);
      expect((await openings()).map((o) => o.cents).sort((a, b) => a - b)).toEqual([7000, 90000]);
    });

    test("changes are audited", async () => {
      await csv("chk", [[200, "500.00"]]);
      const log = (await readFile(ctx.store.paths.audit, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
      expect(log.find((a) => a.operation === "opening_balance.adjust")).toMatchObject({ before: { amount: 95000 }, after: { amount: 45000 } });
    });
  });

  test("the store refuses to rewrite postings that don't balance", async () => {
    const postings = [{ account: "Assets:A", amount: cents(1) }, { account: "Equity:B", amount: cents(1) }];
    await expect(ctx.store.updateTransaction(ctx.store.paths.main, "X", { postings })).rejects.toThrow(/balance/);
  });
});
