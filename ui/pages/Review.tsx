/**
 * Swipe game for the review queue (SPEC §9): one card per transaction with
 * Jev's top pick selected. Tapping another suggestion only selects it.
 * Swipe right or Accept = accept the selected one, or choose a category when there is no suggestion. Swipe left = decide later (the card
 * goes to the back of the deck). The middle button picks another category.
 * "Always" turns the choice into a rule for the payee, at any amount or only this one.
 * Newest transactions come first, so the milestones (today, this week, …)
 * clear one after another; accepts feed the 3-swipe rule learning on the server.
 * A milestone is cleared once only cards saved for later are left in it; those
 * come back at the end, under "Everything", so the deck and milestones stay in step.
 * Tapping a pill reviews only those cards: the ones saved for later, or one time window.
 */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, ApiError, catLabel, dayLabel, leaf, money, useApi } from "../api";
import { Avatar, CategoryPicker, CatName, ErrorBox, Icon, Loading, Sheet, toast } from "../components/ui";
import { businessStyle, EntitySwitcher, go, useApp } from "../app";

interface Item {
  wmma_id: string;
  jev_choices: Array<{ account: string; probability: number }>;
  date: string;
  payee: string;
  amount_cents: number;
  account: string;
  entity: string | null;
  reason: string | null;
}

/** One undoable step, with the client-side state to put back. */
interface Step {
  item: Item;
  /** Category given; null for "later", which never reached the server. */
  account: string | null;
  later: string[];
  streak: number;
  /** The pill that was selected. */
  view: View;
}

/** "Always": make the choice a rule for the payee, at any amount or only this one. */
type Always = "payee" | "amount";

const THRESHOLD = 96;
/** Transactions per /categorize request during "Ask Jev"; the button loops through all of them. */
const JEV_BATCH = 3;

/** Rolling windows, so each milestone contains the one before it. */
const MILESTONES = [
  { id: "today", label: "Today", short: "Today", days: 0, badge: "☀️" },
  { id: "week", label: "This week", short: "Week", days: 6, badge: "⭐" },
  { id: "2weeks", label: "2 weeks", short: "2 weeks", days: 13, badge: "🌟" },
  { id: "month", label: "This month", short: "Month", days: 29, badge: "🏅" },
  { id: "quarter", label: "This quarter", short: "Quarter", days: 89, badge: "🥇" },
  { id: "year", label: "This year", short: "Year", days: 364, badge: "🏆" },
  { id: "all", label: "Everything", short: "All", days: Infinity, badge: "👑" },
] as const;
type Milestone = (typeof MILESTONES)[number];
/** The pill picked to review by; null deals the whole deck, one milestone after another. */
type View = "later" | Exclude<Milestone["id"], "all"> | null;

/** Local calendar date n days ago (not UTC: "today" must mean the user's today). */
const daysAgo = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const within = (m: Milestone, date: string) => m.days === Infinity || date >= daysAgo(m.days);

/** Cards set aside with "later" stay at the back of the deck across reloads (this browser only). */
const LATER_KEY = "wmma.review.later";
const loadLater = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(LATER_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(-2000) : [];
  } catch {
    return [];
  }
};
const saveLater = (ids: string[]) => {
  try {
    localStorage.setItem(LATER_KEY, JSON.stringify(ids));
  } catch {
    // private mode etc.: later order just won't survive a reload
  }
};

export function Review() {
  const { entity, entities, categories, refreshReview } = useApp();
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Dates of everything sorted this session (including rule auto-sorts), for milestone progress. */
  const [sorted, setSorted] = useState<string[]>([]);
  const [learned, setLearned] = useState(0);
  const [later, setLater] = useState<string[]>(loadLater);
  const [view, setView] = useState<View>(null);
  const [streak, setStreak] = useState(0);
  /** What was done since opening the screen, newest last. */
  const [history, setHistory] = useState<Step[]>([]);
  const [celebrate, setCelebrate] = useState<{ title: string; badge: string; saved: number; key: number } | null>(null);
  const [picker, setPicker] = useState(false);
  /** The suggestion tapped on the current card; until one is tapped, Jev's top pick is selected. */
  const [picked, setPicked] = useState<{ id: string; account: string } | null>(null);
  /** "Always" as set on one card; it never carries over to the next. */
  const [alwaysFor, setAlwaysFor] = useState<{ id: string; scope: Always } | null>(null);
  const [editingEntity, setEditingEntity] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string | null>>({});
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState<{ dx: number; dy: number; active: boolean }>({ dx: 0, dy: 0, active: false });
  const [fly, setFly] = useState<"left" | "right" | "up" | null>(null);
  const start = useRef<{ x: number; y: number; id: number; onPick: boolean } | null>(null);
  // The latest drag distance; read on release so a fast flick isn't lost to a pending render.
  const dxRef = useRef(0);

  const loadItems = () =>
    api<{ items: Item[] }>("/review?order=newest&limit=2000")
      .then((r) => setItems(r.items))
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void loadItems();
  }, []);
  const settings = useApi<{ jev: { configured: boolean } }>("/settings");
  /** Progress of an "Ask Jev" run: how many were sent so far; null when idle. */
  const [asking, setAsking] = useState<{ done: number; total: number; stop: boolean } | null>(null);
  const stopRef = useRef(false);
  /** Items that never got a Jev answer: queued before a key was set, or while Jev was down / out of credits. */
  const noSuggestion = (items ?? []).filter((i) => i.jev_choices.length === 0).length;
  // Small batches keep each request short (a proxy can cut off a long one); loop until done or Jev errors.
  const askJev = async () => {
    stopRef.current = false;
    const total = noSuggestion;
    setAsking({ done: 0, total, stop: false });
    let done = 0;
    let categorized = 0;
    let suggested = 0;
    let error: string | null = null;
    // Bounded: an item Jev can't be asked about (no categories to offer) stays without a suggestion.
    let batches = Math.ceil(total / JEV_BATCH) + 1;
    try {
      while (!stopRef.current && batches-- > 0) {
        const r = await api<{ considered: number; byRule: number; byJev: number; queued: number; errors: string[]; remaining?: number }>("/categorize", {
          body: { retry: true, limit: JEV_BATCH },
        });
        done += r.considered;
        categorized += r.byRule + r.byJev;
        suggested += r.errors.length ? 0 : r.queued;
        setAsking((a) => ({ done, total, stop: a?.stop ?? false }));
        // Refresh the deck as we go: cards gain suggestions, confident picks drop out.
        if (r.considered) {
          await loadItems();
          refreshReview();
        }
        if (r.errors.length) {
          error = r.errors[0]!;
          break;
        }
        if (!r.remaining || r.considered === 0) break;
      }
    } catch (e) {
      error = (e as Error).message;
    }
    const summary = [categorized ? `${categorized} categorized` : null, suggested ? `${suggested} now have suggestions` : null].filter(Boolean).join(" · ");
    toast(error ? `${error}${summary ? ` · ${summary} before that` : ""}` : summary || "Jev had nothing new to add");
    setAsking(null);
    await loadItems();
    refreshReview();
  };

  // Newest first; cards set aside for later go to the back, in the order they were set aside.
  const deck = useMemo(() => {
    const laterRank = new Map(later.map((id, i) => [id, i]));
    return (items ?? [])
      .filter((i) => !entity || i.entity === entity)
      .sort((a, b) => {
        const la = laterRank.get(a.wmma_id) ?? -1;
        const lb = laterRank.get(b.wmma_id) ?? -1;
        if (la !== lb) return la - lb;
        return b.date.localeCompare(a.date) || b.wmma_id.localeCompare(a.wmma_id);
      });
  }, [items, entity, later]);
  /** The cards of the selected pill; empty when none is selected. */
  const picks = useMemo(() => {
    if (!view) return [];
    const laterIds = new Set(later);
    if (view === "later") return deck.filter((i) => laterIds.has(i.wmma_id));
    const n = MILESTONES.findIndex((m) => m.id === view);
    const inWindow = deck.filter((i) => !laterIds.has(i.wmma_id) && within(MILESTONES[n]!, i.date));
    // Windows contain each other, so newest first would open "This year" on today's cards.
    // Start with what the shorter windows don't cover, then deal the rest.
    const shorter = MILESTONES[n - 1];
    const covered = (i: Item) => !!shorter && within(shorter, i.date);
    return [...inWindow.filter((i) => !covered(i)), ...inWindow.filter(covered)];
  }, [deck, later, view]);
  const active = picks.length > 0 ? view : null;
  const queue = active ? picks : deck;
  // Back to the whole deck after a pill's last card; new cards must not reopen it.
  useEffect(() => {
    if (view && !active) setView(null);
  }, [view, active]);
  const card = queue[0];
  const selected = card && ((picked?.id === card.wmma_id && card.jev_choices.find((c) => c.account === picked.account)) || card.jev_choices[0]);
  const always = card && alwaysFor?.id === card.wmma_id ? alwaysFor.scope : null;
  const setAlways = (scope: Always | null) => card && !busy && setAlwaysFor(scope && { id: card.wmma_id, scope });
  const entityName = (slug: string | null) => entities.find((e) => e.slug === slug)?.name ?? slug ?? "—";

  const tiers = useMemo(() => {
    const laterIds = new Set(later);
    return MILESTONES.map((m) => {
      const inTier = deck.filter((i) => within(m, i.date));
      const saved = inTier.filter((i) => laterIds.has(i.wmma_id)).length;
      // Saved cards wait at the back of the whole deck, so they must not hold up a dated milestone.
      // "Everything" does count them: it is only cleared when the queue is really empty.
      const left = m.id === "all" ? inTier.length : inTier.length - saved;
      const done = sorted.filter((d) => within(m, d)).length;
      return { ...m, left, saved, done, total: left + done, cleared: left === 0 };
    });
  }, [deck, sorted, later]);
  const everything = tiers[tiers.length - 1]!;
  const current = tiers.find((t) => !t.cleared) ?? everything;

  // Celebrate each milestone the moment it's cleared during this session.
  const clearedBefore = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!items) return;
    // Includes tiers with nothing but saved cards: sorting one of those later is not a new milestone.
    const now = new Set(tiers.filter((t) => t.cleared).map((t) => t.id));
    if (clearedBefore.current) {
      const fresh = tiers.filter((t) => now.has(t.id) && !clearedBefore.current!.has(t.id) && t.done > 0);
      const biggest = fresh[fresh.length - 1];
      if (biggest) {
        const key = Date.now();
        setCelebrate({ title: biggest.id === "all" ? "Inbox zero" : `${biggest.label} cleared`, badge: biggest.badge, saved: biggest.id === "all" ? 0 : biggest.saved, key });
        navigator.vibrate?.([30, 40, 60, 40, 90]);
        setTimeout(() => setCelebrate((c) => (c?.key === key ? null : c)), 2200);
      }
    }
    clearedBefore.current = now;
  }, [tiers, items]);

  const changeEntity = async (item: Item, nextEntity: string) => {
    setBusy(true);
    try {
      await api(`/review/${item.wmma_id}`, { method: "PATCH", body: { entity: nextEntity } });
      setItems((xs) => (xs ?? []).map((x) => x.wmma_id === item.wmma_id ? { ...x, entity: nextEntity } : x));
      setEditingEntity(null);
      toast(`Assigned to ${entityName(nextEntity)}`);
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const loadNote = (item: Item) => {
    if (item.wmma_id in notes) return;
    api<{ note: string | null }>(`/transactions/${item.wmma_id}`)
      .then((t) => setNotes((n) => (item.wmma_id in n ? n : { ...n, [item.wmma_id]: t.note })))
      .catch(() => setNotes((n) => (item.wmma_id in n ? n : { ...n, [item.wmma_id]: null })));
  };
  useEffect(() => {
    if (card) loadNote(card);
  }, [card?.wmma_id]);

  const saveNote = async (item: Item, note: string) => {
    const next = note.trim() || null;
    if ((notes[item.wmma_id] ?? null) === next) return;
    try {
      const t = await api<{ note: string | null }>(`/transactions/${item.wmma_id}`, { method: "PATCH", body: { memo: next } });
      setNotes((n) => ({ ...n, [item.wmma_id]: t.note }));
      toast(next ? "Note saved" : "Note cleared");
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const updateLater = (fn: (ids: string[]) => string[]) =>
    setLater((ids) => {
      const next = fn(ids);
      saveLater(next);
      return next;
    });

  async function resolve(item: Item, account: string, direction: "right" | "up") {
    setBusy(true);
    setFly(direction);
    const scope = alwaysFor?.id === item.wmma_id ? alwaysFor.scope : null;
    try {
      const r = await api<{ ruleCreated: { match: { payeeKey?: string } } | null; autoResolved: string[] }>(`/review/${item.wmma_id}`, { body: { account, ...(scope ? { always: scope } : {}) } });
      await new Promise((res) => setTimeout(res, 220));
      const gone = new Set([item.wmma_id, ...r.autoResolved]);
      const goneDates = (items ?? []).filter((x) => gone.has(x.wmma_id)).map((x) => x.date);
      setItems((xs) => (xs ?? []).filter((x) => !gone.has(x.wmma_id)));
      setSorted((d) => [...d, ...goneDates]);
      setStreak((n) => n + 1);
      setHistory((h) => [...h, { item, account, later, streak, view: active }]);
      updateLater((ids) => ids.filter((id) => !gone.has(id)));
      if (scope) setAlwaysFor(null);
      if (r.ruleCreated) setLearned((n) => n + 1);
      if (scope || r.ruleCreated) {
        const extra = r.autoResolved.length ? ` · ${r.autoResolved.length} more sorted` : "";
        toast(
          scope
            ? `Always: ${item.payee}${scope === "amount" ? ` at ${money(Math.abs(item.amount_cents))}` : ""} → ${catLabel(account)}${extra}`
            : `Learned: “${r.ruleCreated!.match.payeeKey}” → ${leaf(account)}${extra}`,
        );
      }
      refreshReview();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setFly(null);
      setDrag({ dx: 0, dy: 0, active: false });
      setBusy(false);
    }
  }

  /** Tapping the selected pill again goes back to the whole deck. */
  const pickView = (v: View) => !busy && setView(v === active ? null : v);
  const choose = () => card && !busy && setPicker(true);
  /** Without a suggestion there is nothing to accept yet, so ask for the category instead. */
  const accept = () => (selected ? card && !busy && resolve(card, selected.account, "right") : choose());
  /** Swipe left: send the card to the back of the deck to decide later. */
  const deferCard = async () => {
    if (!card || busy) return;
    setBusy(true);
    setPicked(null);
    setFly("left");
    setStreak(0);
    await new Promise((res) => setTimeout(res, 220));
    updateLater((ids) => [...ids.filter((id) => id !== card.wmma_id), card.wmma_id]);
    setHistory((h) => [...h, { item: card, account: null, later, streak, view: active }]);
    setFly(null);
    setDrag({ dx: 0, dy: 0, active: false });
    setBusy(false);
  };

  const lastStep = history[history.length - 1];
  /** Step back to the previous card, taking back its category (and any rule it taught) on the server. */
  const undo = async () => {
    if (!lastStep || busy) return;
    const { item, account } = lastStep;
    const drop = () => setHistory((h) => h.filter((s) => s !== lastStep));
    setBusy(true);
    try {
      if (account) {
        const r = await api<{ items: Item[]; ruleRemoved: boolean }>(`/review/${item.wmma_id}/undo`, { method: "POST" });
        const back = new Set(r.items.map((x) => x.wmma_id));
        setItems((xs) => [...(xs ?? []).filter((x) => !back.has(x.wmma_id)), ...r.items]);
        setSorted((dates) => {
          const next = [...dates];
          for (const { date } of r.items) {
            const i = next.lastIndexOf(date);
            if (i >= 0) next.splice(i, 1);
          }
          return next;
        });
        if (r.ruleRemoved) setLearned((n) => Math.max(0, n - 1));
        const others = r.items.length - 1;
        toast(`Undid ${item.payee} → ${leaf(account)}${r.ruleRemoved ? " · rule undone" : ""}${others > 0 ? ` · ${others} more back in review` : ""}`);
        refreshReview();
      }
      updateLater(() => lastStep.later);
      setStreak(lastStep.streak);
      setView(lastStep.view); // so the card that comes back is the one on top
      setPicked(null);
      setCelebrate(null);
      drop();
    } catch (e) {
      // Edited elsewhere since: it can never be undone, so don't let it block earlier steps.
      if (e instanceof ApiError && (e.status === 404 || e.status === 409)) drop();
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (picker || ["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName)) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (!e.repeat) undo();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return; // browser shortcuts such as ⌘C
      if (e.key === "ArrowRight") accept();
      else if (e.key === "ArrowLeft" || e.key.toLowerCase() === "s") deferCard();
      else if (e.key.toLowerCase() === "a") setAlways(always ? null : "payee");
      else if (e.key.toLowerCase() === "l") pickView("later");
      else if (e.key === "ArrowDown" || e.key.toLowerCase() === "c" || e.key === "/") {
        e.preventDefault();
        choose();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  const onDown = (e: PointerEvent) => {
    if (busy) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, onPick: !!(e.target as HTMLElement).closest(".jev-pick") };
    dxRef.current = 0;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    setDrag({ dx: 0, dy: 0, active: true });
  };
  const onMove = (e: PointerEvent) => {
    if (!start.current || start.current.id !== e.pointerId) return;
    dxRef.current = e.clientX - start.current.x;
    setDrag({ dx: dxRef.current, dy: (e.clientY - start.current.y) * 0.25, active: true });
  };
  const onUp = (e: PointerEvent) => {
    if (!start.current) return;
    const dx = e.type === "pointercancel" ? 0 : e.clientX - start.current.x || dxRef.current;
    const tapped = e.type === "pointerup" && start.current.onPick && Math.hypot(dx, e.clientY - start.current.y) < 10;
    start.current = null;
    if (dx > THRESHOLD) {
      // resolve() flies the card out from where it was let go; the category list opens over a card at rest.
      if (!selected) setDrag({ dx: 0, dy: 0, active: false });
      accept();
    }
    else if (dx < -THRESHOLD) deferCard();
    else {
      setDrag({ dx: 0, dy: 0, active: false });
      // The card captured the pointer, so a tap on the headline pick may never reach it as a click.
      const best = card?.jev_choices[0];
      if (tapped && best) setPicked({ id: card.wmma_id, account: best.account });
    }
  };

  const transform =
    fly === "up"
      ? `translate(0, -120%) scale(0.9)`
      : fly
        ? `translate(${fly === "right" ? 130 : -130}%, ${drag.dy}px) rotate(${fly === "right" ? 18 : -18}deg)`
        : `translate(${drag.dx}px, ${drag.dy}px) rotate(${drag.dx / 18}deg)`;
  const yes = Math.max(0, Math.min(1, drag.dx / THRESHOLD));
  const no = Math.max(0, Math.min(1, -drag.dx / THRESHOLD));
  const sessionDone = sorted.length;
  const undoLabel = lastStep ? `Undo ${lastStep.item.payee} → ${lastStep.account ? leaf(lastStep.account) : "Later"}` : "Nothing to undo";

  return (
    <div class="stack">
      <div class="topbar">
        <h1>Review</h1>
        <EntitySwitcher />
      </div>
      {error && <ErrorBox error={error} />}
      {!items && !error && <Loading h={420} />}
      {items && (noSuggestion > 0 || asking) && settings.data && (
        <div class="card flat row" style={{ gap: 12, flexWrap: "wrap" }}>
          <div style={{ flex: 1, minWidth: 200 }}>
            <strong>{asking ? "Asking Jev for suggestions" : `${noSuggestion} without a suggestion`}</strong>
            <div class="muted small">
              {settings.data.jev.configured
                ? "These were queued before Jev was set up, or while it was unavailable or out of credits."
                : "Add a Jev API key in Settings to get category suggestions for these."}
            </div>
          </div>
          {settings.data.jev.configured ? (
            asking ? (
              <div class="row" style={{ gap: 8 }}>
                <span class="muted small">
                  Asking Jev… {Math.min(asking.done, asking.total)} of {asking.total}
                </span>
                <button class="btn ghost" disabled={asking.stop} onClick={() => ((stopRef.current = true), setAsking((a) => a && { ...a, stop: true }))}>
                  {asking.stop ? "Stopping…" : "Stop"}
                </button>
              </div>
            ) : (
              <button class="btn" onClick={askJev}>
                Ask Jev
              </button>
            )
          ) : (
            <button class="btn ghost" onClick={() => go("/settings")}>
              Settings
            </button>
          )}
        </div>
      )}
      {items && (card || sessionDone > 0) && <Quest tiers={tiers} current={current} streak={streak} sessionDone={sessionDone} saved={everything.saved} view={active} onView={pickView} />}
      {items && !card && (
        <div class="card done">
          <div class="emoji">🏆</div>
          <h2 style={{ fontSize: 22, margin: "10px 0 6px" }}>All caught up</h2>
          <p class="muted" style={{ margin: 0 }}>
            {sessionDone > 0 ? `${sessionDone} sorted${learned ? ` · ${learned} new rule${learned > 1 ? "s" : ""} learned` : ""}.` : "Nothing waiting for a category."}
          </p>
          <div class="row" style={{ justifyContent: "center", marginTop: 18, flexWrap: "wrap" }}>
            {lastStep && (
              <button class="btn ghost undo" onClick={undo} disabled={busy}>
                <Icon.undo />
                <span>{undoLabel}</span>
              </button>
            )}
            <button class="btn primary" onClick={() => go("/")}>
              Back home
            </button>
          </div>
        </div>
      )}
      {card && (
        <div class="swipe-wrap">
          <div class="deck">
            {queue.slice(1, 3).reverse().map((it, i, arr) => (
              <div class={`swipe-card ${i === arr.length - 1 ? "behind" : "behind2"}`} key={it.wmma_id} aria-hidden>
                <CardBody item={it} entityName={entityName} entities={entities} jevConfigured={settings.data?.jev.configured} />
              </div>
            ))}
            <div
              key={card.wmma_id}
              class={`swipe-card${drag.active && !fly ? " dragging" : ""}`}
              style={{ transform, opacity: fly ? 0 : 1 }}
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerCancel={onUp}
              role="group"
              aria-label={`${card.payee}, ${money(card.amount_cents)}`}
            >
              <div class="stamp yes" style={{ opacity: yes }}>
                {selected ? "ACCEPT" : "CHOOSE"}
              </div>
              <div class="stamp later" style={{ opacity: no }}>
                LATER
              </div>
              {later.includes(card.wmma_id) && <div class="later-tag">⏳ Saved for later</div>}
              <CardBody
                jevConfigured={settings.data?.jev.configured}
                item={card}
                entityName={entityName}
                entities={entities}
                editingEntity={editingEntity === card.wmma_id}
                onEditEntity={() => setEditingEntity((current) => current === card.wmma_id ? null : card.wmma_id)}
                onChangeEntity={(nextEntity) => changeEntity(card, nextEntity)}
                selected={selected?.account}
                onSelect={(account) => !busy && setPicked({ id: card.wmma_id, account })}
                busy={busy}
                note={notes[card.wmma_id]}
                onSaveNote={(note) => saveNote(card, note)}
              />
              <div onPointerDown={(e) => e.stopPropagation()}>
                <AlwaysToggle item={card} account={selected?.account} value={always} onChange={setAlways} />
              </div>
            </div>
          </div>

          <div class="swipe-actions">
            <button class="round undo" onClick={undo} aria-label={undoLabel} title={undoLabel} disabled={busy || !lastStep}>
              <Icon.undo />
              <span>Undo</span>
            </button>
            <button class="round later" onClick={deferCard} aria-label="Decide later" disabled={busy}>
              <Icon.clock />
              <span>Later</span>
            </button>
            <button class="round pick" onClick={choose} aria-label="Choose another category" disabled={busy}>
              <Icon.list />
              <span>Other</span>
            </button>
            <button class="round yes" onClick={accept} aria-label={selected ? `Accept ${catLabel(selected.account)}` : "Choose a category"} disabled={busy}>
              <Icon.check />
              <span>{selected ? "Accept" : "Choose"}</span>
            </button>
          </div>
          <div class="muted tiny hide-sm">
            <span class="kbd">←</span> later · <span class="kbd">↓</span> other category · <span class="kbd">→</span> accept · <span class="kbd">A</span> always · <span class="kbd">L</span> saved for later · <span class="kbd">⌘Z</span> undo
          </div>
        </div>
      )}

      {celebrate && <Celebration key={celebrate.key} title={celebrate.title} badge={celebrate.badge} saved={celebrate.saved} next={current.cleared ? null : current} />}

      <Sheet open={picker} onClose={() => setPicker(false)} title={card ? `Categorize ${card.payee}` : "Categorize"}>
        {card && (
          <>
            <AlwaysToggle item={card} value={always} onChange={setAlways} />
            <CategoryPicker
              categories={categories}
              suggested={card.jev_choices}
              direction={card.amount_cents < 0 ? "out" : "in"}
              onPick={(a) => {
                setPicker(false);
                resolve(card, a, "up");
              }}
            />
          </>
        )}
      </Sheet>
    </div>
  );
}

/** `saved` = cards set aside for later; only "Everything" also counts them in `left`. */
type Tier = Milestone & { left: number; saved: number; done: number; total: number; cleared: boolean };

/**
 * The game layer, kept to a slim strip: how many to go for the current
 * milestone, a progress bar, then the milestone trail (cleared ones become badges).
 * The pills double as filters.
 */
function Quest({
  tiers,
  current,
  streak,
  sessionDone,
  saved,
  view,
  onView,
}: {
  tiers: Tier[];
  /** The milestone being worked on when no pill is selected. */
  current: Tier;
  streak: number;
  sessionDone: number;
  /** Cards saved for later. */
  saved: number;
  view: View;
  onView: (view: View) => void;
}) {
  const shown = tiers.find((t) => t.id === view) ?? current;
  const pct = shown.total ? Math.round((shown.done / shown.total) * 100) : 100;
  const trail = tiers.filter((t) => t.id !== "all" || t.total > 0);
  const stripRef = useRef<HTMLDivElement>(null);
  // Keep the current milestone in view as the trail scrolls on small screens.
  useEffect(() => {
    stripRef.current?.querySelector(".ms-now")?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [shown.id, view]);
  return (
    <div class="quest card">
      <div class="quest-row">
        {view === "later" ? (
          <div class="quest-title">
            <span key={saved} class="quest-left num">{saved}</span> saved for later
          </div>
        ) : shown.cleared ? (
          <div class="quest-title">👑 Inbox zero</div>
        ) : (
          <div class="quest-title">
            <span key={shown.left} class="quest-left num">{shown.left}</span> to clear · <strong>{shown.label}</strong>
          </div>
        )}
        <div class="quest-meta">
          {view !== "later" && (
            <span class="quest-bar-label num" title={`${shown.label}: ${shown.done} of ${shown.total} sorted`}>
              {shown.done}/{shown.total}
            </span>
          )}
          <span title="Sorted this session">⚡{sessionDone}</span>
          {streak >= 3 && <span key={streak} class="streak" title="In a row">🔥{streak}</span>}
        </div>
      </div>
      <div class="quest-row" role="group" aria-label="Which cards to review">
        {/* Outside the scrolling trail, so it is always in reach. */}
        {saved > 0 && (
          <button type="button" class={`ms ms-later${view === "later" ? " ms-picked" : ""}`} aria-pressed={view === "later"} aria-label={`Saved for later: ${saved}`} title={`Saved for later · ${saved}`} onClick={() => onView("later")}>
            <span class="ms-emoji" aria-hidden="true">⏳</span>
            <span class="ms-label">Later</span>
            <span class="ms-count num">{saved}</span>
            {view === "later" && <span aria-hidden="true">✕</span>}
          </button>
        )}
        <div class="milestones" ref={stripRef}>
          {trail.map((t) => {
            const now = view !== "later" && t.id === shown.id && !t.cleared;
            const picked = t.id === view;
            const id = t.id === "all" ? null : t.id;
            return (
              <button
                type="button"
                key={t.id}
                class={`ms${t.cleared ? " ms-cleared" : ""}${now ? " ms-now" : ""}${picked ? " ms-picked" : ""}`}
                aria-pressed={id === view}
                aria-label={`${t.label}: ${t.cleared ? "cleared" : `${t.left} to go`}`}
                title={`${t.label} · ${t.days === Infinity ? "every transaction" : t.days === 0 ? "dated today" : `last ${t.days + 1} days`}${t.cleared ? " · cleared" : ` · ${t.left} to go`}${t.saved ? ` · ${t.saved} saved for later` : ""}`}
                disabled={t.cleared}
                onClick={() => onView(id)}
              >
                <span class="ms-emoji" aria-hidden="true">{t.badge}</span>
                {!t.cleared && <span class="ms-label">{t.short}</span>}
                <span class="ms-count num">{t.cleared ? "✓" : t.left}</span>
                {picked && <span aria-hidden="true">✕</span>}
              </button>
            );
          })}
        </div>
      </div>
      <div class="quest-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={`${shown.label}: ${shown.left} to go`}>
        <div key={shown.id} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

const CONFETTI_COLORS = ["#16a874", "#3b82f6", "#a855f7", "#f59e0b", "#ec4899", "#14b8a6", "#facc15"];

/** Full-screen milestone celebration: confetti rain, a badge that bursts in, and what's next. */
function Celebration({ title, badge, saved, next }: { title: string; badge: string; saved: number; next: Tier | null }) {
  const pieces = useMemo(
    () =>
      Array.from({ length: 70 }, (_, i) => ({
        left: Math.random() * 100,
        delay: Math.random() * 0.3,
        dur: 1 + Math.random() * 0.7,
        rot: Math.random() * 720 - 360,
        drift: Math.random() * 160 - 80,
        color: CONFETTI_COLORS[i % CONFETTI_COLORS.length]!,
        round: i % 3 === 0,
      })),
    [],
  );
  return (
    <div class="celebrate" aria-live="polite">
      <div class="confetti" aria-hidden="true">
        {pieces.map((p) => (
          <i
            class={p.round ? "round-bit" : ""}
            style={{ left: `${p.left}%`, background: p.color, animationDelay: `${p.delay}s`, animationDuration: `${p.dur}s`, "--rot": `${p.rot}deg`, "--drift": `${p.drift}px` }}
          />
        ))}
      </div>
      <div class="celebrate-card">
        <div class="celebrate-badge" aria-hidden="true">
          <span class="rays" />
          <span class="badge-emoji">{badge}</span>
        </div>
        <strong>{title}!</strong>
        {saved > 0 && <span>{saved} saved for later</span>}
        <span>{next ? `Next: ${next.label} · ${next.left} to go` : "Everything is sorted 🙌"}</span>
      </div>
    </div>
  );
}

/** "Always use this for the payee": turns the choice into a rule, optionally for this exact amount only. */
function AlwaysToggle({ item, account, value, onChange }: { item: Item; account?: string | undefined; value: Always | null; onChange: (v: Always | null) => void }) {
  return (
    <div class={`always${value ? " on" : ""}`}>
      <label>
        <input type="checkbox" checked={value !== null} onChange={(e) => onChange((e.target as HTMLInputElement).checked ? "payee" : null)} />
        <span>
          Always use {account ? <strong>{catLabel(account)}</strong> : "the category I pick"} for {item.payee}
        </span>
      </label>
      {value && (
        <div class="seg" role="group" aria-label="Which transactions">
          <button type="button" class={value === "payee" ? "active" : ""} aria-pressed={value === "payee"} onClick={() => onChange("payee")}>
            Any amount
          </button>
          <button type="button" class={value === "amount" ? "active" : ""} aria-pressed={value === "amount"} onClick={() => onChange("amount")}>
            Only {money(Math.abs(item.amount_cents))}
          </button>
        </div>
      )}
    </div>
  );
}

/** One color per Jev rank, so the headline pick and its chip always match. */
const JEV_COLORS = ["#16a874", "#3b82f6", "#a855f7", "#f59e0b", "#ec4899", "#14b8a6"];
const jevColor = (rank: number) => JEV_COLORS[rank % JEV_COLORS.length]!;

/** Why a card has no suggestion, judged by whether Jev is set up now, not when the item was queued. */
function noSuggestionHint(reason: string | null, jevConfigured: boolean | undefined): string {
  if (jevConfigured === false) return "Add a Jev key in Settings for suggestions.";
  if (reason === "low confidence") return "Jev couldn't decide.";
  if (jevConfigured) return "Jev hasn't looked at this one yet: tap Ask Jev above.";
  return "No suggestion yet.";
}

/** The note, in a box that grows with the text so all of it shows. It stays one paragraph: Enter saves. */
function NoteField({ note, onSave }: { note: string | null | undefined; onSave: (note: string) => void }) {
  const [draft, setDraft] = useState(note ?? "");
  return (
    // CSS sizes the box from a hidden copy of the text (data-text), so it also re-wraps when the width changes.
    <div class="review-note-box" data-text={draft}>
      <textarea
        class="review-note"
        rows={1}
        aria-label="Note"
        placeholder={note === undefined ? "Loading…" : "Add a note"}
        value={draft}
        disabled={note === undefined}
        onPointerDown={(e) => e.stopPropagation()}
        onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.isComposing) return;
          e.preventDefault();
          (e.target as HTMLTextAreaElement).blur();
        }}
        onBlur={(e) => {
          const text = (e.target as HTMLTextAreaElement).value;
          // Only an edit is saved; pasted line breaks become spaces.
          if (text !== (note ?? "")) onSave(text.replace(/\s*[\r\n]+\s*/g, " "));
        }}
      />
    </div>
  );
}

function CardBody({
  item,
  entityName,
  entities = [],
  editingEntity = false,
  onEditEntity,
  onChangeEntity,
  selected = item.jev_choices[0]?.account,
  onSelect,
  busy = false,
  note,
  onSaveNote,
  jevConfigured,
}: {
  jevConfigured?: boolean | undefined;
  item: Item;
  entityName: (s: string | null) => string;
  entities?: Array<{ slug: string; name: string; type: string; color?: string | null }>;
  editingEntity?: boolean;
  onEditEntity?: () => void;
  onChangeEntity?: (entity: string) => void;
  /** The suggestion Accept will apply. */
  selected?: string | undefined;
  onSelect?: (account: string) => void;
  busy?: boolean;
  note?: string | null | undefined;
  onSaveNote?: (note: string) => void;
}) {
  const top = item.jev_choices[0];
  const inflow = item.amount_cents > 0;
  return (
    <>
      <div class="upper">{dayLabel(item.date)}</div>
      <div class={`amt ${inflow ? "in" : ""}`}>
        {inflow ? "+" : ""}
        {money(item.amount_cents)}
      </div>
      <div class="payee review-payee">
        <Avatar name={item.payee} />
        <span>{item.payee}</span>
      </div>
      <dl class="facts">
        <dt>Account</dt>
        <dd>{leaf(item.account)}</dd>
        <dt>Business / personal</dt>
        <dd>
          {editingEntity ? (
            <select class="review-entity-select" value={item.entity ?? ""} onPointerDown={(e) => e.stopPropagation()} onChange={(e) => onChangeEntity?.((e.target as HTMLSelectElement).value)}>
              {entities.map((entity) => <option value={entity.slug}>{entity.name}</option>)}
            </select>
          ) : (
            <button class="review-entity" onPointerDown={(e) => e.stopPropagation()} onClick={onEditEntity}>
              {(() => {
                const entity = entities.find((x) => x.slug === item.entity);
                return <><span class="business-icon compact" style={item.entity ? businessStyle(item.entity, entity?.color) : {}}>{entity?.type === "personal" ? "👤" : <Icon.folder />}</span><span class="review-entity-name">{entityName(item.entity)}</span><Icon.chevron /></>;
              })()}
            </button>
          )}
        </dd>
        {onSaveNote && (
          <>
            <dt class="fact-note">Note</dt>
            <dd class="fact-note">
              <NoteField key={`${item.wmma_id}:${note ?? ""}`} note={note} onSave={onSaveNote} />
            </dd>
          </>
        )}
      </dl>
      {top ? (
        <div class="suggestion">
          {/* Pointer events reach the card, so a swipe can start here; the card captures the pointer, so onUp handles the tap. */}
          <button
            class="jev-pick"
            style={{ "--jev": jevColor(0) }}
            aria-pressed={selected === top.account}
            disabled={busy}
            tabIndex={onSelect ? 0 : -1}
            onClick={() => onSelect?.(top.account)}
          >
            <span class="upper">Jev suggests</span>
            <span class="cat"><CatName account={top.account} /></span>
            <span class="conf" aria-label={`${Math.round(top.probability * 100)}% confident`}>
              <span style={{ width: `${Math.round(top.probability * 100)}%` }} />
            </span>
            <span class="tiny muted">{Math.round(top.probability * 100)}% confident</span>
          </button>
          {onSelect && item.jev_choices.length > 1 && (
            <div class="jev-options" onPointerDown={(e) => e.stopPropagation()}>
              <span class="jev-or upper">Or</span>
              {item.jev_choices.slice(1, 6).map((choice, i) => (
                <button key={choice.account} disabled={busy} style={{ "--jev": jevColor(i + 1) }} aria-pressed={selected === choice.account} onClick={() => onSelect(choice.account)}>
                  <CatName account={choice.account} />
                  <span class="pct">{Math.round(choice.probability * 100)}%</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div class="suggestion none">
          <div class="upper">No suggestion</div>
          <div class="small muted" style={{ marginTop: 4 }}>
            {noSuggestionHint(item.reason, jevConfigured)} Swipe right or tap Other to choose one.
          </div>
        </div>
      )}
    </>
  );
}
