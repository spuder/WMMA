/** Manual SimpleFIN syncs: the request budget, and the endpoint the Activity page calls. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../src/audit";
import { loadConfig } from "../src/config";
import { openDb } from "../src/db";
import { HledgerWeb } from "../src/hledger/web";
import { simplefinErrors, SimplefinError, type SimplefinAccountSet } from "../src/importers/simplefin";
import { JournalStore } from "../src/journal/store";
import { SecretStore } from "../src/secrets";
import { createFetchHandler } from "../src/server";
import { previewSimplefinAccounts, saveSimplefinAccountMappings, syncSimplefin } from "../src/services/bank-imports";
import { ensureEntity } from "../src/services/accounts";
import type { ServiceContext } from "../src/services/context";
import { clearSyncCooldown, guardedRequest, isQuotaWarning, MAX_REQUESTS_24H, resetGuardForNewConnection, SIMPLEFIN_GUARD, simplefinGuardStatus } from "../src/services/simplefin-guard";
import { freePort, hledgerWebBin } from "./helpers";

const me = "alice@example.com";
const MIN = 60_000;
const HOUR = 60 * MIN;
const clean: SimplefinAccountSet = { errlist: [], accounts: [] };
const setGuard = (ctx: ServiceContext, v: unknown) => ctx.db.query("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(SIMPLEFIN_GUARD, JSON.stringify(v));
const resetGuard = (ctx: ServiceContext) => ctx.db.query("DELETE FROM settings WHERE key = ?").run(SIMPLEFIN_GUARD);

describe("request budget", () => {
  let dir: string;
  let ctx: ServiceContext;
  let sent = 0;
  const send = async () => (sent++, clean);
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "wmma-guard-"));
    ctx = { db: openDb(join(dir, "test.db")) } as ServiceContext;
  });
  afterAll(async () => {
    ctx.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    resetGuard(ctx);
    sent = 0;
  });

  test("a second sync within 15 minutes is refused with 429 and not sent", async () => {
    await guardedRequest(ctx, "sync", send);
    await expect(guardedRequest(ctx, "sync", send)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/checked 1 min ago\. Try again in 15 min\./) });
    expect(sent).toBe(1);
    expect(simplefinGuardStatus(ctx).manualSync).toMatchObject({ reason: "cooldown", requests24h: 1 });
  });

  test("the cooldown ends after 15 minutes", async () => {
    const from = Date.now() - 15 * MIN - 1000;
    setGuard(ctx, { requests: [from], cooldownFrom: from });
    expect(simplefinGuardStatus(ctx).manualSync).toEqual({ availableAt: null, reason: null, requests24h: 1, limit: 12 });
    await guardedRequest(ctx, "sync", send);
    expect(sent).toBe(1);
  });

  test("12 requests in a rolling 24 hours, then requests of any kind wait for the oldest to expire", async () => {
    const now = Date.now();
    setGuard(ctx, { requests: Array.from({ length: MAX_REQUESTS_24H }, (_, i) => now - (23 - i) * HOUR) });
    await expect(guardedRequest(ctx, "sync", send)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/12 times.*Try again in 1 hour\./) });
    await expect(guardedRequest(ctx, "accounts", send)).rejects.toMatchObject({ status: 429 });
    const s = simplefinGuardStatus(ctx).manualSync;
    expect(s.reason).toBe("limit");
    expect(Math.abs(Date.parse(s.availableAt!) - (now + HOUR))).toBeLessThan(1000);
    // Requests older than a day no longer count.
    setGuard(ctx, { requests: Array.from({ length: MAX_REQUESTS_24H }, (_, i) => now - (24 - i) * HOUR - 1000) });
    await guardedRequest(ctx, "sync", send);
    expect(sent).toBe(1);
  });

  test("the scheduled sync ignores the cooldown but never passes the limit or a pause", async () => {
    const now = Date.now();
    const used = (n: number) => Array.from({ length: n }, () => now - HOUR);
    setGuard(ctx, { requests: used(MAX_REQUESTS_24H - 1), cooldownFrom: now - MIN });
    await guardedRequest(ctx, "scheduled", send);
    expect(simplefinGuardStatus(ctx).manualSync.requests24h).toBe(MAX_REQUESTS_24H);
    await expect(guardedRequest(ctx, "scheduled", send)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/12 times/) });
    setGuard(ctx, { requests: used(1), pausedUntil: now + HOUR });
    await expect(guardedRequest(ctx, "scheduled", send)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/paused/) });
    expect(sent).toBe(1);
  });

  test("a new connection lifts a pause but keeps the request count", async () => {
    const now = Date.now();
    setGuard(ctx, { requests: Array.from({ length: MAX_REQUESTS_24H }, () => now - HOUR), cooldownFrom: now, pausedUntil: now + 20 * HOUR, errors: ["old"] });
    resetGuardForNewConnection(ctx);
    expect(simplefinGuardStatus(ctx)).toMatchObject({ manualSync: { reason: "limit", requests24h: MAX_REQUESTS_24H }, lastErrors: [] });
    await expect(guardedRequest(ctx, "scheduled", send)).rejects.toMatchObject({ status: 429 });
    expect(sent).toBe(0);
  });

  test("failed requests count and their error is kept for the UI", async () => {
    const fail = async () => {
      throw new SimplefinError("Could not reach SimpleFIN Bridge", 502);
    };
    await expect(guardedRequest(ctx, "sync", fail)).rejects.toThrow(/Could not reach/);
    expect(simplefinGuardStatus(ctx)).toMatchObject({ manualSync: { reason: "cooldown", requests24h: 1 }, lastErrors: ["Could not reach SimpleFIN Bridge"] });
    clearSyncCooldown(ctx);
    await guardedRequest(ctx, "sync", send);
    expect(simplefinGuardStatus(ctx).lastErrors).toEqual([]);
  });

  test("a quota warning, or HTTP 429, pauses requests for 24 hours", async () => {
    const paused = () => {
      const s = simplefinGuardStatus(ctx).manualSync;
      expect(s.reason).toBe("paused");
      expect(Date.parse(s.availableAt!) - Date.now()).toBeGreaterThan(23 * HOUR);
    };
    await guardedRequest(ctx, "accounts", async () => ({ ...clean, errors: ["Expected usage of this API is 1 request per hour."] }));
    paused();
    await expect(guardedRequest(ctx, "accounts", send)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/paused/) });
    resetGuard(ctx);
    await expect(guardedRequest(ctx, "scheduled", async () => { throw new SimplefinError("busy", 429); })).rejects.toThrow("busy");
    paused();
  });

  test("bank connection problems are not mistaken for quota warnings", () => {
    expect(isQuotaWarning({ ...clean, errlist: [{ code: "gen.", msg: "Rate limit exceeded" }] })).toBe(true);
    expect(isQuotaWarning({ ...clean, errlist: [{ code: "con.auth", msg: "Too many failed logins at your bank" }] })).toBe(false);
    expect(isQuotaWarning({ ...clean, errors: ["Connection to Test Bank may need attention"] })).toBe(false);
  });

  test("a message repeated in the deprecated errors list is reported once", () => {
    expect(simplefinErrors({ ...clean, errlist: [{ code: "con.auth", msg: "Reconnect" }], errors: ["Reconnect", "Other"] })).toEqual(["con.auth: Reconnect", "Other"]);
  });

  test("an unreadable or future-dated log doesn't lock anyone out", () => {
    const future = Date.now() + 48 * HOUR;
    setGuard(ctx, { requests: Array(20).fill(future), cooldownFrom: future, pausedUntil: future });
    expect(simplefinGuardStatus(ctx).manualSync).toEqual({ availableAt: null, reason: null, requests24h: 0, limit: 12 });
    ctx.db.query("UPDATE settings SET value = 'nope' WHERE key = ?").run(SIMPLEFIN_GUARD);
    expect(simplefinGuardStatus(ctx).manualSync.reason).toBeNull();
  });
});

describe.skipIf(!hledgerWebBin)("POST /sync/simplefin", () => {
  let dir: string;
  let web: HledgerWeb;
  let ctx: ServiceContext;
  let handler: ReturnType<typeof createFetchHandler>;
  let requests = 0;
  let respond: () => Response = () => Response.json(bank);
  const epoch = Date.parse("2026-03-05T18:00:00Z") / 1000;
  const bank: SimplefinAccountSet = {
    errlist: [],
    accounts: [{ id: "sf-1", name: "Everyday Checking", currency: "USD", balance: "10.00", "balance-date": epoch, transactions: [{ id: "t1", posted: epoch, amount: "-4.50", description: "COFFEE" }] }],
  };
  const realFetch = globalThis.fetch;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await handler(new Request(`http://x/api/v1${path}`, { method, headers: { "Tailscale-User-Login": me }, body: body === undefined ? null : JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "wmma-sync-"));
    const store = new JournalStore(dir);
    await store.init();
    web = new HledgerWeb({ bin: hledgerWebBin!, port: await freePort(), journal: store.paths.main, log: () => {} });
    await web.start();
    const secrets = new SecretStore(join(dir, "secrets.enc"), "test passphrase 0123456789");
    await secrets.set("simplefin_access_url", "https://u:p@bridge.example.com/simplefin");
    ctx = {
      config: loadConfig({ WMMA_ALLOWED_USERS: me, WMMA_DATA_DIR: dir }),
      db: openDb(store.paths.db),
      store,
      hledger: web.client,
      audit: new AuditLog(store.paths.audit),
      secrets,
    };
    ensureEntity(ctx, "personal");
    handler = createFetchHandler(ctx);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).startsWith("https://bridge.example.com/")) return realFetch(input, init);
      requests++;
      return respond();
    }) as typeof fetch;
  });
  afterAll(async () => {
    globalThis.fetch = realFetch;
    await web.stop();
    ctx.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    resetGuard(ctx);
    requests = 0;
    respond = () => Response.json(bank);
  });

  test("with every account switched off, no request is spent", async () => {
    await saveSimplefinAccountMappings(ctx, me, { "sf-1": { skip: true } });
    expect((await call("POST", "/sync/simplefin", {})).status).toBe(422);
    expect(requests).toBe(0);
    await saveSimplefinAccountMappings(ctx, me, { "sf-1": { entity: "personal" } });
  });

  test("two syncs at once make one request; the other gets a readable 429", async () => {
    const both = await Promise.all([call("POST", "/sync/simplefin", {}), call("POST", "/sync/simplefin", {})]);
    expect(both.map((r) => r.status)).toEqual([200, 429]);
    expect(both[0]!.json).toMatchObject({ added: 1, errors: [] });
    expect(both[1]!.json.error).toMatch(/Try again in 15 min/);
    expect(requests).toBe(1);
    const status = (await call("GET", "/simplefin/status")).json;
    expect(status).toMatchObject({ manualSync: { reason: "cooldown", requests24h: 1 }, lastErrors: [] });
    expect((await call("GET", "/settings")).json.settings).not.toHaveProperty([SIMPLEFIN_GUARD]);
  });

  test("changing which accounts sync lifts the cooldown", async () => {
    await call("POST", "/sync/simplefin", {});
    await call("POST", "/simplefin/accounts", { accounts: { "sf-1": { entity: "personal" } } });
    expect((await call("POST", "/sync/simplefin", {})).status).toBe(200);
  });

  test("the cron still runs during a cooldown", async () => {
    await call("POST", "/sync/simplefin", {});
    await syncSimplefin(ctx, "system:scheduler", { scheduled: true });
    expect(requests).toBe(2);
  });

  test("the account list counts toward the limit but not the cooldown", async () => {
    await previewSimplefinAccounts(ctx);
    expect((await call("GET", "/simplefin/status")).json.manualSync).toEqual({ availableAt: null, reason: null, requests24h: 1, limit: 12 });
  });

  test("bank warnings come back with the result and stay in the status without pausing", async () => {
    respond = () => Response.json({ ...bank, errlist: [{ code: "con.auth", msg: "Reconnect your bank" }] });
    expect((await call("POST", "/sync/simplefin", {})).json.errors).toEqual(["con.auth: Reconnect your bank"]);
    expect((await call("GET", "/simplefin/status")).json).toMatchObject({ manualSync: { reason: "cooldown" }, lastErrors: ["con.auth: Reconnect your bank"] });
  });

  test("failures are gateway errors with a message that leaks no credentials", async () => {
    for (const [fail, message] of [
      [() => { throw new Error("connect failed https://u:p@bridge.example.com"); }, "Could not reach SimpleFIN Bridge"],
      [() => new Response("<html>"), "SimpleFIN Bridge sent an unreadable response"],
      [() => new Response("", { status: 402 }), "SimpleFIN subscription payment required"],
      [() => new Response("", { status: 429 }), "SimpleFIN says WMMA is asking too often"],
    ] as Array<[() => Response, string]>) {
      resetGuard(ctx);
      respond = fail;
      expect(await call("POST", "/sync/simplefin", {})).toEqual({ status: 502, json: { error: message } });
    }
    expect((await call("GET", "/simplefin/status")).json.manualSync.reason).toBe("paused");
  });
});
