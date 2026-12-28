/**
 * M7 done-when: the review queue can be cleared entirely on a phone.
 * Renders the real swipe screen in a headless DOM at phone width, drives it
 * with pointer (finger) drags and taps, and checks every item is resolved.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

GlobalRegistrator.register({ width: 390, height: 844, url: "http://wmma.test/" });

const { render } = await import("preact");
const { App } = await import("../ui/app");
const { Review } = await import("../ui/pages/Review");
const { Toaster } = await import("../ui/components/ui");

type Item = { wmma_id: string; jev_choices: Array<{ account: string; probability: number }>; date: string; payee: string; amount_cents: number; account: string; entity: string | null; reason: string | null };

const queue: Item[] = [
  { wmma_id: "W1", jev_choices: [{ account: "Expenses:Food:Groceries", probability: 0.71 }, { account: "Expenses:Food:Dining", probability: 0.2 }], date: "2026-03-02", payee: "GROCER #12", amount_cents: -5000, account: "Assets:Checking:Main", entity: "personal", reason: "low confidence" },
  { wmma_id: "W2", jev_choices: [{ account: "Expenses:Food:Groceries", probability: 0.66 }], date: "2026-03-09", payee: "GROCER #12", amount_cents: -6000, account: "Assets:Checking:Main", entity: "personal", reason: "low confidence" },
  { wmma_id: "W3", jev_choices: [], date: "2026-03-10", payee: "MYSTERY CO", amount_cents: -1000, account: "Assets:Checking:Main", entity: "personal", reason: "jev not configured" },
  { wmma_id: "W4", jev_choices: [{ account: "Expenses:Food:Groceries", probability: 0.6 }], date: "2026-03-16", payee: "GROCER #14", amount_cents: -7000, account: "Assets:Checking:Main", entity: "personal", reason: "low confidence" },
  { wmma_id: "W5", jev_choices: [{ account: "Expenses:Food:Groceries", probability: 0.55 }], date: "2026-03-20", payee: "GROCER #15", amount_cents: -8000, account: "Assets:Checking:Main", entity: "personal", reason: "low confidence" },
  { wmma_id: "W0", jev_choices: [{ account: "Expenses:Shopping", probability: 0.8 }, { account: "Expenses:Food:Dining", probability: 0.1 }], date: "2026-03-01", payee: "CORNER CAFE", amount_cents: -900, account: "Assets:Checking:Main", entity: "personal", reason: "low confidence" },
];

const posts: Array<{ id: string; account: string; always?: string }> = [];
const undone: string[] = [];
const memos: Array<{ id: string; memo: string | null }> = [];
let refreshes = 0;

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (/\/api\/v1\/review(\?|$)/.test(url) && (!init?.method || init.method === "GET")) {
      expect(url).toContain("order=newest");
      return Response.json({ items: queue });
    }
    const m = /\/api\/v1\/review\/(\w+)$/.exec(url);
    if (m && init?.method === "POST") {
      const { account, always } = JSON.parse(String(init.body));
      posts.push({ id: m[1]!, account, ...(always ? { always } : {}) });
      // The 3rd grocery accept teaches a rule that also sorts W5.
      const groceries = posts.filter((p) => p.account === "Expenses:Food:Groceries").length;
      const learned = account === "Expenses:Food:Groceries" && groceries === 3;
      return Response.json({
        item: { wmma_id: m[1], status: "accepted", chosen: account },
        ruleCreated: learned ? { match: { payeeKey: "grocer" }, target_account: account } : null,
        autoResolved: learned ? ["W5"] : [],
      });
    }
    const u = /\/api\/v1\/review\/(\w+)\/undo$/.exec(url);
    if (u && init?.method === "POST") {
      undone.push(u[1]!);
      const learned = u[1] === "W1"; // the 3rd grocery accept
      expect(posts.pop()!.id).toBe(u[1]!);
      return Response.json({ items: queue.filter((q) => q.wmma_id === u[1] || (learned && q.wmma_id === "W5")), ruleRemoved: learned });
    }
    const t = /\/api\/v1\/transactions\/(\w+)$/.exec(url);
    if (t && init?.method === "PATCH") {
      const { memo } = JSON.parse(String(init.body));
      memos.push({ id: t[1]!, memo });
      return Response.json({ note: memo });
    }
    if (t) return Response.json({ note: null });
    return Response.json({ error: "unexpected " + url }, { status: 500 });
  }) as typeof fetch;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await GlobalRegistrator.unregister();
});

const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for UI");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const $ = (sel: string) => document.querySelector(sel) as HTMLElement | null;
const topCard = () => document.querySelector(".deck .swipe-card:not(.behind):not(.behind2)") as HTMLElement | null;
const text = () => document.body.textContent ?? "";
/** Text of the card on top of the deck (cards behind it also render their content). */
const top = () => topCard()?.textContent ?? "";

function swipe(el: HTMLElement, dx: number) {
  const opts = (x: number) => ({ bubbles: true, pointerId: 1, clientX: x, clientY: 300, pointerType: "touch" });
  el.dispatchEvent(new PointerEvent("pointerdown", opts(200)));
  for (let i = 1; i <= 6; i++) el.dispatchEvent(new PointerEvent("pointermove", opts(200 + (dx * i) / 6)));
  el.dispatchEvent(new PointerEvent("pointerup", opts(200 + dx)));
}

describe("swipe review on a phone", () => {
  test("the queue can be cleared entirely with swipes and taps", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    render(
      <App.Provider
        value={{
          entity: null,
          setEntity: () => {},
          entities: [{ slug: "personal", name: "Household", type: "personal", status: "active" }],
          reviewCount: queue.length,
          refreshReview: () => void refreshes++,
          categories: ["Expenses:Food:Dining", "Expenses:Food:Groceries", "Expenses:Shopping", "Income:Salary"],
          reloadEntities: () => {},
          userName: null,
        }}
      >
        <Review />
        <Toaster />
      </App.Provider>,
      root,
    );

    localStorage.removeItem("wmma.review.later");
    await until(() => topCard() !== null);
    // Newest first; everything here is from March, so the current milestone is "This year".
    expect(top()).toContain("GROCER #15");
    expect(text()).toContain("Jev suggests");
    expect($(".quest-title")!.textContent).toBe("6 to clear · This year");
    expect($(".quest-bar-label")!.textContent).toBe("0/6");

    // 1. Swipe left: decide later. Nothing is sent; the card goes to the back of the deck.
    swipe(topCard()!, -180);
    await until(() => top().includes("GROCER #14"));
    expect(posts.length).toBe(0);
    expect($(".sheet")).toBeNull();
    expect($("[title=\"Saved for later\"]")!.textContent).toBe("⏳1");
    expect(JSON.parse(localStorage.getItem("wmma.review.later")!)).toEqual(["W5"]);

    // 2. Swipe right: accept Jev's pick.
    swipe(topCard()!, 180);
    await until(() => posts.length === 1 && $(".quest-bar-label")!.textContent === "1/6");
    expect($(".quest-left")!.textContent).toBe("5");
    expect(posts[0]).toEqual({ id: "W4", account: "Expenses:Food:Groceries" });

    // 3. A short drag springs back without doing anything.
    swipe(topCard()!, 40);
    await new Promise((r) => setTimeout(r, 300));
    expect(posts.length).toBe(1);
    expect(top()).toContain("MYSTERY CO");

    // 4. No suggestion: a right swipe, the accept button and "Other" all open the picker; tap a category.
    expect(top()).toContain("No suggestion");
    expect($(".round.yes")!.getAttribute("aria-label")).toBe("Choose a category");
    const close = async () => {
      ($(".scrim") as HTMLElement).click();
      await until(() => $(".sheet") === null);
    };
    for (const open of [() => ($(".round.pick") as HTMLButtonElement).click(), () => ($(".round.yes") as HTMLButtonElement).click()]) {
      open();
      await until(() => $(".sheet") !== null);
      await close();
    }
    swipe(topCard()!, 180);
    await until(() => $(".sheet") !== null);
    expect(posts.length).toBe(1);
    expect(topCard()!.style.transform).toBe("translate(0px, 0px) rotate(0deg)");
    const shopping = [...document.querySelectorAll(".sheet .catbtn")].find((b) => b.textContent?.includes("Shopping")) as HTMLButtonElement;
    expect([...document.querySelectorAll(".sheet .catbtn")].some((b) => b.textContent?.includes("Salary"))).toBe(false); // money out: expenses only
    //    "Always" in the list makes it a rule, here for this exact amount only.
    (document.querySelector(".sheet .always input") as HTMLInputElement).click();
    await until(() => $(".sheet .always .seg") !== null);
    ([...document.querySelectorAll(".sheet .always .seg button")].find((b) => b.textContent === "Only $10.00") as HTMLButtonElement).click();
    await until(() => $(".sheet .always .seg .active")?.textContent === "Only $10.00");
    shopping.click();
    await until(() => posts.length === 2);
    expect(posts[1]).toEqual({ id: "W3", account: "Expenses:Shopping", always: "amount" });
    await until(() => text().includes("Always: MYSTERY CO at $10.00 → Shopping"));

    // 5. Tap the accept button.
    await until(() => top().includes("$60.00"));
    expect((topCard()!.querySelector(".always input") as HTMLInputElement).checked).toBe(false); // never carries over
    ($(".round.yes") as HTMLButtonElement).click();
    await until(() => posts.length === 3);
    expect(posts[2]).toEqual({ id: "W2", account: "Expenses:Food:Groceries" });

    // 6. Third grocery accept teaches a rule that also sorts the card set aside for later.
    await until(() => top().includes("$50.00"));
    //    Tapping a suggestion only selects it; Accept or a swipe applies whichever is selected.
    const best = () => topCard()!.querySelector(".jev-pick") as HTMLButtonElement;
    const other = () => topCard()!.querySelector(".jev-options button") as HTMLButtonElement;
    const pressed = (b: HTMLElement) => b.getAttribute("aria-pressed") === "true";
    expect([pressed(best()), pressed(other())]).toEqual([true, false]);
    other().click();
    await until(() => pressed(other()));
    expect(pressed(best())).toBe(false);
    expect($(".round.yes")!.getAttribute("aria-label")).toBe("Accept Restaurants & Bars");
    await new Promise((r) => setTimeout(r, 300));
    expect(posts.length).toBe(3);
    swipe(best(), 0); // a tap: the card captures the pointer, so there may be no click
    await until(() => pressed(best()));
    expect(pressed(other())).toBe(false);
    expect(posts.length).toBe(3);
    swipe(best(), 200);
    await until(() => top().includes("CORNER CAFE"));
    expect(posts[3]).toEqual({ id: "W1", account: "Expenses:Food:Groceries" });
    expect(text()).toContain("Learned: “grocer” → Groceries · 1 more sorted");

    // 7. Accept applies the highlighted alternative, not Jev's top pick.
    expect(pressed(best())).toBe(true);
    other().click();
    await until(() => pressed(other()));
    expect(posts.length).toBe(4);
    ($(".round.yes") as HTMLButtonElement).click();
    await until(() => posts.length === 5);
    expect(posts[4]).toEqual({ id: "W0", account: "Expenses:Food:Dining" });
    await until(() => text().includes("All caught up"));
    expect(posts.map((p) => p.id)).toEqual(["W4", "W3", "W2", "W1", "W0"]);
    expect(text()).toContain("6 sorted");
    expect(text()).toContain("1 new rule learned");
    expect(text()).toContain("Learned: “grocer” → Groceries · 1 more sorted");
    await until(() => text().includes("Inbox zero!")); // milestone celebration
    expect(JSON.parse(localStorage.getItem("wmma.review.later")!)).toEqual([]);
    expect(refreshes).toBeGreaterThanOrEqual(4);

    // 8. Undo from the "all caught up" screen: the last card comes back.
    ($(".undo") as HTMLButtonElement).click();
    await until(() => top().includes("CORNER CAFE"));
    expect($(".quest-bar-label")!.textContent).toBe("5/6");
    //    The one before taught a rule: it and what the rule sorted come back.
    await until(() => !($(".round.undo") as HTMLButtonElement).disabled);
    ($(".round.undo") as HTMLButtonElement).click();
    await until(() => top().includes("$50.00"));
    expect(undone).toEqual(["W0", "W1"]);
    expect($(".quest-bar-label")!.textContent).toBe("3/6");
    expect(JSON.parse(localStorage.getItem("wmma.review.later")!)).toEqual(["W5"]);

    // 9. ⌘Z / Ctrl+Z keep stepping back, through to the card set aside first.
    const press = (init: KeyboardEventInit, el: EventTarget = document.body) => el.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init }));
    const settle = () => new Promise((r) => setTimeout(r, 100));
    await settle();
    press({ key: "z", metaKey: true }, $(".review-note")!); // typing a note: leave the browser's own undo alone
    press({ key: "c", metaKey: true }); // copy doesn't open the picker
    await settle();
    expect(undone.length).toBe(2);
    expect($(".sheet")).toBeNull();
    press({ key: "z", metaKey: true });
    await until(() => top().includes("$60.00"));
    await settle();
    press({ key: "z", ctrlKey: true });
    await until(() => top().includes("MYSTERY CO"));
    await settle();
    press({ key: "z", metaKey: true });
    await until(() => top().includes("GROCER #14"));
    await settle();
    press({ key: "z", metaKey: true });
    await until(() => top().includes("GROCER #15"));
    expect(undone).toEqual(["W0", "W1", "W2", "W3", "W4"]); // "later" never reached the server
    expect($(".quest-bar-label")!.textContent).toBe("0/6");
    expect(($(".round.undo") as HTMLButtonElement).disabled).toBe(true);

    // 10. The note wraps in a box sized by a copy of its text, so none of it is cut off. Enter saves it as one line.
    const note = () => topCard()!.querySelector("textarea.review-note") as HTMLTextAreaElement;
    await until(() => !note().disabled);
    const long = "10/08 PAYPAL *LEMONSQUEEZ 402-935-7733 CA";
    note().focus();
    note().value = long.replace(" CA", "\nCA");
    note().dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => note().parentElement!.dataset.text === note().value);
    press({ key: "ArrowRight" }, note()); // moves the caret, doesn't accept the card
    const enter = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" });
    note().dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    await until(() => note().value === long);
    expect(memos).toEqual([{ id: "W5", memo: long }]);
    expect(posts.length).toBe(0);
  });
});
