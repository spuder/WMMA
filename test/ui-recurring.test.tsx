/** The Recurring page's Subscriptions filter: list and totals, corrections, loading, empty and error states, in a headless DOM. */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ComponentChildren } from "preact";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 1280, height: 900, url: "http://wmma.test/" });

const { options, render } = await import("preact");
const { App } = await import("../ui/app");
const { today } = await import("../ui/api");
const { Toaster } = await import("../ui/components/ui");
const { SubscriptionToggle } = await import("../ui/components/subscription");
const { Recurring } = await import("../ui/pages/Recurring");

const item = (payee: string, over: Record<string, unknown> = {}) => ({
  key: `expense:${payee.toLowerCase()}`, payee, kind: "expense", subscription: true, subscription_auto: true, detected: true, override: null, category: "Expenses:Subscriptions", entity: "personal", entity_mixed: false,
  frequency: "monthly", amount_cents: 1000, average_cents: 1000, price_cents: 1000, variable: false, count: 6, last_date: "2026-01-01", next_date: today(),
  monthly_cents: 1000, yearly_cents: 12000, status: "active", history: [], ...over,
});

const puts: unknown[] = [];
let status: Record<string, unknown> = {};
let respond: () => Response | Promise<Response>;
const realFetch = globalThis.fetch;
beforeAll(() => {
  // Another DOM test file torn down with an effect still pending leaves Preact's effect queue waiting on a frame
  // that never comes. A scheduler of our own makes Preact reschedule the flush.
  options.requestAnimationFrame = (cb) => void setTimeout(cb, 0);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/reports/recurring")) return respond();
    if (url.includes("/recurring/candidates")) return Response.json({ payees: [{ key: "expense:newmag", payee: "NEWMAG", count: 1, last_date: "2026-01-01", amount_cents: 4900, frequency: null, suggested_frequency: null }] });
    if (url.includes("/recurring/subscription?")) return Response.json(status);
    if (url.includes("/recurring/subscription")) {
      puts.push(JSON.parse(String(init!.body)));
      return Response.json({});
    }
    return Response.json({ payees: {} });
  }) as typeof fetch;
});
let root: HTMLElement;
afterEach(() => {
  render(null, root);
  root.remove();
  localStorage.clear();
  puts.length = 0;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  delete options.requestAnimationFrame;
  await GlobalRegistrator.unregister();
});

function mount(kind = "subscription") {
  localStorage.setItem("wmma.recurring.kind", kind);
  mountNode(<Recurring />);
}
function mountNode(node: ComponentChildren) {
  root = document.createElement("div");
  document.body.appendChild(root);
  render(
    <App.Provider
      value={{ entity: null, setEntity: () => {}, entities: [{ slug: "personal", name: "Household", type: "personal", status: "active" }], reviewCount: 0, refreshReview: () => {}, categories: [], reloadEntities: () => {}, userName: null }}
    >
      {node}
      <Toaster />
    </App.Provider>,
    root,
  );
}
const until = async (cond: () => boolean) => {
  const end = Date.now() + 3000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${root.textContent}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

const button = (label: string) => [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent)?.trim() === label) as HTMLButtonElement;
const click = async (label: string) => {
  await until(() => button(label) !== undefined);
  button(label).click();
};

describe("subscriptions filter", () => {
  test("shows a skeleton, then only subscriptions at their expected price, stopped ones last and out of the totals", async () => {
    let release!: (r: Response) => void;
    respond = () => new Promise<Response>((r) => (release = r));
    mount();
    await until(() => release !== undefined && root.querySelector(".skeleton") !== null);
    release(
      Response.json({
        items: [
          item("OLDMAG", { status: "inactive" }),
          item("STREAMFLIX", { amount_cents: 1800, average_cents: 1600, price_cents: 1800, monthly_cents: 1800, yearly_cents: 21600 }),
          item("DOMAINCO", { frequency: "yearly", amount_cents: 2400, average_cents: 2400, price_cents: 2400, monthly_cents: 200, yearly_cents: 2400 }),
          item("LANDLORD", { subscription: false, category: "Expenses:Housing:Rent" }),
        ],
      }),
    );
    await until(() => root.querySelectorAll(".rec-row").length > 0);
    expect(root.querySelector(".skeleton")).toBeNull();
    expect([...root.querySelectorAll(".rec-payee strong")].map((e) => e.textContent)).toEqual(["STREAMFLIX", "DOMAINCO", "OLDMAG"]);
    expect([...root.querySelectorAll(".rec-amt")].map((e) => e.textContent)).toEqual(["$18.00", "$24.00", "$10.00"]);
    expect([...root.querySelectorAll(".kpi-value")].map((e) => e.textContent)).toEqual(["2", "$20.00", "$42.00", "$240.00"]);
    expect(root.querySelector(".rec-row")!.textContent).toContain("Monthly");
    expect(root.querySelector(".rec-row")!.textContent).toContain("Subscriptions");
  });

  test("empty: explains when they appear, or that filters hide them", async () => {
    respond = () => Response.json({ items: [item("LANDLORD", { subscription: false })] });
    mount();
    await until(() => root.querySelector(".empty") !== null);
    expect(root.textContent).toContain("No subscriptions found yet");
    render(null, root);
    root.remove();
    localStorage.setItem("wmma.reports.excludeCategories", JSON.stringify(["Expenses:Subscriptions"]));
    mount();
    await until(() => root.querySelector(".empty") !== null);
    expect(root.textContent).toContain("No subscriptions match these filters");
  });

  test("a false positive can be cleared from the row menu, undone, and restored later", async () => {
    let items = [item("STREAMFLIX")];
    respond = () => Response.json({ items });
    mount();
    await click("Options for STREAMFLIX");
    items = [item("STREAMFLIX", { subscription: false, override: { subscription: false, frequency: null } })];
    await click("Not a subscription");
    await until(() => root.querySelector(".empty") !== null);
    expect(puts).toEqual([{ key: "expense:streamflix", subscription: false, frequency: null }]);
    await click("Undo");
    await until(() => puts.length === 2);
    expect(puts[1]).toEqual({ key: "expense:streamflix", subscription: null, frequency: null });
    await click("Show 1 marked “not a subscription”");
    await click("Restore");
    await until(() => puts.length === 3);
    expect(puts[2]).toEqual({ key: "expense:streamflix", subscription: null, frequency: null });
  });

  test("a missed charge can be marked from Expenses, and one added by hand is simply forgotten when removed", async () => {
    respond = () => Response.json({ items: [item("CLOUDHOST", { subscription: false, subscription_auto: false }), item("NEWMAG", { detected: false, override: { subscription: true, frequency: "yearly" } })], monthly_expense_cents: 0, monthly_income_cents: 0 });
    mount("expense");
    await click("Options for CLOUDHOST");
    await click("Mark as subscription");
    await until(() => puts.length === 1);
    expect(puts[0]).toEqual({ key: "expense:cloudhost", subscription: true, frequency: null });
    await click("Options for NEWMAG");
    await click("Not a subscription");
    await until(() => puts.length === 2);
    expect(puts[1]).toEqual({ key: "expense:newmag", subscription: null, frequency: null });
  });

  test("an undetected subscription can be added with its billing frequency", async () => {
    respond = () => Response.json({ items: [] });
    mount();
    await click("Add subscription");
    await until(() => document.querySelector(".sheet .catbtn") !== null);
    (document.querySelector(".sheet .catbtn") as HTMLButtonElement).click();
    await click("Yearly");
    await until(() => puts.length === 1);
    expect(puts[0]).toEqual({ key: "expense:newmag", subscription: true, frequency: "yearly" });
    expect(document.querySelector(".sheet")).toBeNull();
  });

  test("the switch on a transaction asks how often only when no schedule was detected", async () => {
    status = { key: "expense:domainreg", payee: "Domainreg", count: 3, subscription: false, subscription_auto: false, detected: false, detected_frequency: null, suggested_frequency: "yearly", frequency: null, next_date: null, override: null };
    const toggle = async () => {
      const sel = '[aria-label="Domainreg is a subscription"]';
      await until(() => root.querySelector(sel) !== null);
      (root.querySelector(sel) as HTMLInputElement).click();
    };
    mountNode(<SubscriptionToggle id="T1" category="Expenses:Subscriptions" />);
    await toggle();
    await until(() => root.querySelector(".catbtn") !== null);
    expect(puts).toEqual([]);
    const yearly = [...root.querySelectorAll(".catbtn")].find((b) => b.textContent!.includes("Suggested")) as HTMLButtonElement;
    expect(yearly.textContent).toBe("YearlySuggested");
    const override = { subscription: true, frequency: "yearly" };
    status = { ...status, subscription: true, subscription_auto: true, frequency: "yearly", next_date: "2027-12-23", override };
    yearly.click();
    await until(() => root.textContent!.includes("Yearly · next Dec 23, 2027"));
    expect(puts).toEqual([{ key: "expense:domainreg", ...override }]);
    await toggle();
    await until(() => puts.length === 2);
    expect(puts[1]).toEqual({ key: "expense:domainreg", subscription: null, frequency: null });
  });

  test("shows the error when the report fails", async () => {
    respond = () => Response.json({ error: "hledger is down" }, { status: 500 });
    mount();
    await until(() => root.querySelector(".error") !== null);
    expect(root.textContent).toContain("hledger is down");
  });
});
