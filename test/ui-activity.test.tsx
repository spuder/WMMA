/** The Activity page's SimpleFIN sync: button states, feedback, and pull-to-sync in the installed app. */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844, url: "http://wmma.test/" });

const { options, render } = await import("preact");
const { App } = await import("../ui/app");
const { Transactions } = await import("../ui/pages/Transactions");
const { Toaster } = await import("../ui/components/ui");

let status: any;
let sync: () => Response | Promise<Response>;
let syncs = 0;
let lists = 0;
let payees: string[] = [];
let root: HTMLElement;

const ok = (r: object) => Response.json({ added: 0, needsReview: 0, errors: [], ...r });
const realFetch = globalThis.fetch;
beforeAll(() => {
  // Preact's effect queue is shared by every test file. One that ends with an effect pending leaves the
  // queue stuck; a different scheduler makes Preact start it again (here, and after this file).
  (options as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/simplefin/status")) return Response.json(status);
    if (url.endsWith("/sync/simplefin") && init?.method === "POST") return syncs++, sync();
    if (url.includes("/transactions?")) {
      lists++;
      return Response.json({
        total: payees.length,
        transactions: payees.map((payee, i) => ({ wmma_id: `T${i}`, date: "2026-03-02", payee, note: null, tags: {}, postings: [{ account: "Assets:Checking:Main", amount: "$-5.00", amount_cents: -500, entity: null }, { account: "Expenses:Food:Coffee", amount: "$5.00", amount_cents: 500, entity: null }] })),
      });
    }
    if (url.endsWith("/logos")) return Response.json({ payees: {} });
    if (url.endsWith("/accounts")) return Response.json({ accounts: [] });
    if (url.endsWith("/settings")) return Response.json({ settings: {}, jev: { configured: false } });
    return Response.json({});
  }) as typeof fetch;
});
afterAll(async () => {
  render(null, root);
  await new Promise((r) => setTimeout(r, 20));
  delete (options as any).requestAnimationFrame;
  globalThis.fetch = realFetch;
  await GlobalRegistrator.unregister();
});

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for UI: ${document.body.textContent}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const text = () => document.body.textContent ?? "";
const button = () => document.querySelector('[aria-label="Sync now"]') as HTMLButtonElement | null;
const mount = async () => {
  if (root) render(null, root);
  document.body.innerHTML = "";
  root = document.body.appendChild(document.createElement("div"));
  const ctx = { entity: null, setEntity() {}, entities: [], reviewCount: 0, refreshReview() {}, categories: [], reloadEntities() {}, userName: null } as any;
  render(<App.Provider value={ctx}><Transactions query={new URLSearchParams()} /><Toaster /></App.Provider>, root);
  await until(() => text().includes(payees[0]!) && (!status.configured || button() !== null));
  // Touch listeners attach in an effect, after the page is painted.
  if ((navigator as any).standalone) await until(() => document.documentElement.style.overscrollBehaviorY === "contain");
};
const blocked = (reason: string, ms: number) => ({ availableAt: new Date(Date.now() + ms).toISOString(), reason, requests24h: 1, limit: 12 });

beforeEach(() => {
  status = {
    configured: true,
    lastSync: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    schedule: { cron: "0 6 * * *", tz: "UTC" },
    snapshotAt: null,
    accounts: [],
    mappings: { "sf-1": { entity: "personal" } },
    manualSync: { availableAt: null, reason: null, requests24h: 1, limit: 12 },
    lastErrors: [],
  };
  sync = () => ok({});
  syncs = lists = 0;
  payees = ["OLD CAFE"];
});

describe("Activity sync button", () => {
  test("syncs, reports what is new, reloads the list and starts the cooldown", async () => {
    await mount();
    expect(text()).toContain("Synced 3 hr ago");
    let finish!: (r: Response) => void;
    sync = () => new Promise<Response>((r) => (finish = r));
    button()!.click();
    await until(() => text().includes("Syncing with SimpleFIN…"));
    expect(button()!.disabled).toBe(true);
    payees = ["NEW BAKERY", "OLD CAFE"];
    status = { ...status, lastSync: new Date().toISOString(), manualSync: blocked("cooldown", 15 * 60_000 - 5000) };
    finish(ok({ added: 1, needsReview: 1 }));
    await until(() => text().includes("NEW BAKERY") && text().includes("Sync again in 15 min"));
    expect(text()).toContain("1 new transaction · 1 possible duplicate to check in Imports");
    expect(text()).toContain("Synced just now");
    expect(button()!.disabled).toBe(true);
    expect(syncs).toBe(1);
  });

  test("shows how many syncs are left and explains whose limit it is", async () => {
    status.manualSync.requests24h = 2;
    await mount();
    expect(text()).toContain("10 of 12 daily syncs remaining");
    (document.querySelector('[aria-label="Why is there a sync limit?"]') as HTMLElement).click();
    await until(() => document.querySelector(".sheet") !== null);
    expect(document.querySelector(".sheet")!.textContent).toContain("The daily limit comes from SimpleFIN, not WMMA.");
    expect(document.querySelector(".sheet")!.textContent).toContain("You've used 2 in the last 24 hours.");
    (document.querySelector('.sheet [aria-label="Close"]') as HTMLElement).click();
    await until(() => document.querySelector(".sheet") === null);
    // Scheduled syncs can go past the limit; the count stops at zero. Coming back to the app refreshes it.
    status = { ...status, manualSync: { ...blocked("limit", 30 * 60_000), requests24h: 14 } };
    document.dispatchEvent(new Event("visibilitychange"));
    await until(() => text().includes("0 of 12 daily syncs remaining"));
  });

  test("nothing new explains the daily refresh", async () => {
    await mount();
    button()!.click();
    await until(() => text().includes("No new transactions. SimpleFIN updates from your bank about once a day."));
  });

  test("a refusal or failure shows the server's message and keeps the list", async () => {
    await mount();
    sync = () => Response.json({ error: "SimpleFIN was checked 2 min ago. Try again in 13 min." }, { status: 429 });
    button()!.click();
    await until(() => text().includes("Try again in 13 min."));
    expect(text()).toContain("OLD CAFE");
    await until(() => !button()!.disabled);
  });

  test("limit and pause are spelled out", async () => {
    status.manualSync = blocked("limit", 30 * 60_000);
    await mount();
    expect(text()).toContain("Daily limit reached, try again in 30 min");
    status.manualSync = blocked("paused", 20 * 3_600_000);
    await mount();
    expect(text()).toContain("Paused by SimpleFIN, try again at");
    expect(button()!.disabled).toBe(true);
  });

  test("bank warnings stay on the page with a way to fix them", async () => {
    status.lastErrors = ["con.auth: Reconnect your bank"];
    await mount();
    const box = document.querySelector('[role="alert"]')!;
    expect(box.textContent).toContain("Reconnect your bank");
    expect(box.textContent).not.toContain("con.auth");
    expect(box.querySelector("a")!.href).toContain("beta-bridge.simplefin.org");
  });

  test("hidden without a connection or with no account switched on", async () => {
    status.mappings = { "sf-1": { skip: true } };
    status.configured = false;
    await mount();
    await new Promise((r) => setTimeout(r, 50));
    expect(button()).toBeNull();
    status.configured = true;
    render(null, root);
    document.body.innerHTML = "";
    root = document.body.appendChild(document.createElement("div"));
    render(<App.Provider value={{ entities: [], refreshReview() {} } as any}><Transactions query={new URLSearchParams()} /></App.Provider>, root);
    await until(() => text().includes("OLD CAFE"));
    await new Promise((r) => setTimeout(r, 50));
    expect(button()).toBeNull();
  });
});

describe("pull to sync", () => {
  const touch = (type: string, x: number, y: number, target: Element = document.querySelector(".card")!) => {
    const e = new Event(type, { bubbles: true }) as any;
    e.touches = type === "touchend" ? [] : [{ clientX: x, clientY: y }];
    target.dispatchEvent(e);
  };
  const drag = (dx: number, dy: number, target?: Element) => {
    touch("touchstart", 100, 200, target);
    for (let i = 1; i <= 4; i++) touch("touchmove", 100 + (dx * i) / 4, 200 + (dy * i) / 4, target);
    touch("touchend", 0, 0, target);
  };
  const installed = (v: boolean) => Object.defineProperty(navigator, "standalone", { value: v, configurable: true });
  const settle = () => new Promise((r) => setTimeout(r, 50));
  afterAll(() => void installed(false));

  test("does nothing in a browser tab, where pulling reloads the page", async () => {
    installed(false);
    await mount();
    drag(0, 300);
    await settle();
    expect(syncs).toBe(0);
    expect(document.documentElement.style.overscrollBehaviorY).toBeFalsy();
  });

  test("in the installed app a long pull syncs; short, upward and sideways drags don't", async () => {
    installed(true);
    await mount();
    drag(0, 60);
    drag(0, -300);
    drag(300, 160);
    drag(0, 300, document.querySelector("input")!);
    await settle();
    expect(syncs).toBe(0);
    drag(0, 300);
    await until(() => text().includes("No new transactions"));
    expect(syncs).toBe(1);
  });

  test("a page that is scrolled down just scrolls", async () => {
    installed(true);
    await mount();
    Object.defineProperty(window, "scrollY", { value: 200, configurable: true });
    drag(0, 300);
    await settle();
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
    expect(syncs).toBe(0);
  });

  test("during the cooldown a pull still reloads the list and says when to retry", async () => {
    installed(true);
    status.manualSync = blocked("cooldown", 9.5 * 60_000);
    await mount();
    const before = lists;
    drag(0, 300);
    await until(() => document.querySelector(".toast")?.textContent === "Sync again in 10 min");
    expect(lists).toBe(before + 1);
    expect(syncs).toBe(0);
  });
});
