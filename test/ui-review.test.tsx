/**
 * M7 done-when: the review queue can be cleared entirely on a phone.
 * Renders the real swipe screen in a headless DOM at phone width, drives it
 * with pointer (finger) drags and taps, and checks every item is resolved.
 */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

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

let unmount = () => {};
afterEach(() => unmount());
function mount(reviewCount: number) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  render(
    <App.Provider
      value={{
        entity: null,
        setEntity: () => {},
        entities: [{ slug: "personal", name: "Household", type: "personal", status: "active" }],
        reviewCount,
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
  return () => {
    render(null, root);
    root.remove();
  };
}

describe("swipe review on a phone", () => {
  test("the queue can be cleared entirely with swipes and taps", async () => {
    localStorage.removeItem("wmma.review.later");
    unmount = mount(queue.length);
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
    expect($(".ms-later")!.textContent).toBe("⏳Later1");
    expect(JSON.parse(localStorage.getItem("wmma.review.later")!)).toEqual(["W5"]);

    // 2. Swipe right: accept Jev's pick.
    swipe(topCard()!, 180);
    await until(() => posts.length === 1 && $(".quest-bar-label")!.textContent === "1/5"); // the saved card doesn't count here
    expect($(".quest-left")!.textContent).toBe("4");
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
    expect($(".quest-bar-label")!.textContent).toBe("3/5"); // W5 is saved for later again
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

describe("milestones and cards saved for later", () => {
  const ago = (n: number) => {
    const d = new Date();
    d.setDate(d.getDate() - n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  const item = (id: string, days: number): Item => ({
    wmma_id: id, jev_choices: [{ account: "Expenses:Shopping", probability: 0.8 }], date: ago(days), payee: `SHOP ${id}`,
    amount_cents: -1000, account: "Assets:Checking:Main", entity: "personal", reason: "low confidence",
  });
  /** Q* are only in "This quarter" (and wider), Y* only in "This year" (and wider). */
  const start = async (items: Item[], later: string[] = []) => {
    const suiteFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (/\/review\?/.test(url)) return Response.json({ items });
      const undo = /\/review\/(\w+)\/undo$/.exec(url);
      if (undo) return Response.json({ items: items.filter((i) => i.wmma_id === undo[1]), ruleRemoved: false });
      if (/\/review\/\w+$/.test(url) && init?.method === "POST") return Response.json({ ruleCreated: null, autoResolved: [] });
      return Response.json({ error: "unexpected " + url }, { status: 500 });
    }) as typeof fetch;
    localStorage.setItem("wmma.review.later", JSON.stringify(later));
    const remove = mount(items.length);
    unmount = () => {
      remove();
      globalThis.fetch = suiteFetch;
    };
    await until(() => topCard() !== null);
  };
  const title = () => $(".quest-title")!.textContent;
  const bar = () => $(".quest-bar-label")!.textContent;
  const party = () => $(".celebrate-card")?.textContent ?? "";
  const ready = () => until(() => !($(".round.later") as HTMLButtonElement).disabled);
  const accept = async (id: string) => {
    await until(() => top().includes(`SHOP ${id}`));
    await ready();
    swipe(topCard()!, 180);
    await until(() => !top().includes(`SHOP ${id}`));
  };
  const defer = async (id: string) => {
    await until(() => top().includes(`SHOP ${id}`));
    await ready();
    swipe(topCard()!, -180);
    await until(() => !top().includes(`SHOP ${id}`));
  };

  test("saved cards don't hold up the milestone: it is awarded and the next one starts", async () => {
    await start([item("Q1", 40), item("Q2", 50), item("Q3", 60), item("Y1", 101), item("Y2", 120)]);
    expect(title()).toBe("3 to clear · This quarter");

    await defer("Q1");
    expect([title(), bar()]).toEqual(["2 to clear · This quarter", "0/2"]);
    await defer("Q2");
    expect(party()).toBe("");
    await accept("Q3");
    await until(() => party().includes("This quarter cleared!"));
    expect(party()).toContain("2 saved for later");
    expect(party()).toContain("Next: This year · 2 to go");

    // The deck moved on to older cards, and so did the milestone.
    expect(top()).toContain("SHOP Y1");
    expect([title(), bar()]).toEqual(["2 to clear · This year", "1/3"]);
    await accept("Y1");
    expect([title(), bar()]).toEqual(["1 to clear · This year", "2/3"]);
    await accept("Y2");
    await until(() => party().includes("This year cleared!"));

    // Only the saved cards are left. They come back under "Everything".
    expect(top()).toContain("SHOP Q1");
    expect([title(), bar()]).toEqual(["2 to clear · Everything", "3/5"]);
    await defer("Q1"); // still undecided: nothing changes but the order
    expect([title(), bar()]).toEqual(["2 to clear · Everything", "3/5"]);
    await accept("Q2");
    expect(party()).not.toContain("Inbox zero");
    await accept("Q1");
    await until(() => party().includes("Inbox zero!"));
    expect(text()).toContain("All caught up");
  }, 15000);

  test("saving the last open card for later also finishes the milestone, and undo reopens it", async () => {
    await start([item("Q1", 40), item("Q2", 50), item("Y1", 101)]);
    await accept("Q1");
    await defer("Q2");
    await until(() => party().includes("This quarter cleared!"));
    expect(title()).toBe("1 to clear · This year");
    await ready();
    ($(".round.undo") as HTMLButtonElement).click();
    await until(() => top().includes("SHOP Q2"));
    expect([title(), bar()]).toEqual(["1 to clear · This quarter", "1/2"]);
  });

  test("cards saved in an earlier visit neither block a milestone nor award it again", async () => {
    await start([item("Q1", 40), item("Q2", 50), item("Y1", 101)], ["Q1", "Q2"]);
    expect(top()).toContain("SHOP Y1");
    expect(title()).toBe("1 to clear · This year");
    await accept("Y1");
    await until(() => party().includes("This year cleared!"));
    await until(() => party() === "");
    await accept("Q1");
    await new Promise((r) => setTimeout(r, 100));
    expect(party()).toBe(""); // Q2 is still waiting
    expect(title()).toBe("1 to clear · Everything");
    await accept("Q2");
    await until(() => party().includes("Inbox zero!"));
  }, 15000);

  test("saving everything for later without sorting anything awards nothing", async () => {
    await start([item("Q1", 40), item("Y1", 101)]);
    await defer("Q1");
    expect(title()).toBe("1 to clear · This year");
    await defer("Y1");
    await until(() => title() === "2 to clear · Everything");
    expect(party()).toBe("");
  });

  test("the saved cards can be reviewed at any time, then the deck carries on", async () => {
    await start([item("Q1", 40), item("Q2", 50), item("Q3", 60), item("Y1", 101)]);
    expect($(".ms-later")).toBeNull();
    await defer("Q1");
    await defer("Q2");
    const toggle = async () => {
      await ready();
      ($(".ms-later") as HTMLButtonElement).click();
    };
    expect(top()).toContain("SHOP Q3");
    await toggle();
    await until(() => top().includes("SHOP Q1"));
    expect(title()).toBe("2 saved for later");
    expect($(".ms-later")!.getAttribute("aria-pressed")).toBe("true");

    // Still undecided: on to the next saved card, not the rest of the deck.
    await defer("Q1");
    expect(top()).toContain("SHOP Q2");
    // Leave part way.
    await toggle();
    await until(() => top().includes("SHOP Q3"));
    expect(title()).toBe("1 to clear · This quarter");

    // Sorting the last saved card leads back to the deck by itself.
    await toggle();
    await accept("Q2");
    expect(title()).toBe("1 saved for later");
    await accept("Q1");
    await until(() => top().includes("SHOP Q3"));
    expect($(".ms-later")).toBeNull();
    expect([title(), bar()]).toEqual(["1 to clear · This quarter", "2/3"]);

    // Undo returns to the saved card it takes back.
    await ready();
    ($(".round.undo") as HTMLButtonElement).click();
    await until(() => top().includes("SHOP Q1"));
    expect(title()).toBe("1 saved for later");
    await accept("Q1");
    // A new "later" doesn't jump back into the saved cards.
    await defer("Q3");
    expect(top()).toContain("SHOP Y1");
    expect(title()).toBe("1 to clear · This year");
  }, 15000);

  test("a pill reviews only its own window, then the deck carries on", async () => {
    await start([item("T1", 0), item("Q1", 40), item("Q2", 50), item("Y1", 101), item("Y2", 120), item("A1", 500)]);
    const pill = (label: string) => [...document.querySelectorAll(".milestones .ms")].find((b) => b.getAttribute("aria-label")!.startsWith(label + ":")) as HTMLButtonElement;
    const pick = async (label: string) => {
      await ready();
      pill(label).click();
      await new Promise((r) => setTimeout(r, 50));
    };
    expect(title()).toBe("1 to clear · Today");

    // "This year" opens on what the shorter pills don't cover, and the header follows.
    await pick("This year");
    expect(top()).toContain("SHOP Y1");
    expect([title(), bar()]).toEqual(["5 to clear · This year", "0/5"]);
    expect(pill("This year").getAttribute("aria-pressed")).toBe("true");
    await accept("Y1");
    expect([title(), bar()]).toEqual(["4 to clear · This year", "1/5"]);

    // Tapping it again, or "Everything", goes back to the whole deck.
    await pick("This year");
    expect(top()).toContain("SHOP T1");
    await pick("This quarter");
    expect(top()).toContain("SHOP Q1");
    await pick("Everything");
    expect(top()).toContain("SHOP T1");
    expect(title()).toBe("1 to clear · Today");

    // A saved card leaves the window; its newer cards follow, but nothing older.
    await pick("This quarter");
    await defer("Q1");
    await accept("Q2");
    expect(top()).toContain("SHOP T1");
    expect(title()).toBe("1 to clear · This quarter");
    await accept("T1");
    await until(() => party().includes("This quarter cleared!"));
    expect(top()).toContain("SHOP Y2");
    expect(title()).toBe("1 to clear · This year");
    expect(pill("This quarter").disabled).toBe(true);

    // Undo returns to the pill the card was sorted under.
    await ready();
    ($(".round.undo") as HTMLButtonElement).click();
    await until(() => top().includes("SHOP T1"));
    expect(pill("This quarter").getAttribute("aria-pressed")).toBe("true");
  }, 15000);
});
