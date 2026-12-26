import { useEffect, useState } from "preact/hooks";
import { monthEnd, monthName, monthShift, monthStart, store, thisMonth, useApi } from "../api";
import { EntitySwitcher, go, useApp } from "../app";
import { BudgetWidget, Businesses, type Ctx, Flow, Headline, InOut, Insights, Merchants, Movers, Pace, SpendCalendar, Upcoming, WhereItWent, Worth } from "../components/widgets";
import { ErrorBox, Icon, Loading, Sheet } from "../components/ui";
import { TxnList, type Txn, useAccountsInfo } from "./Transactions";

const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
};

// ---- layout ---------------------------------------------------------------------

type Id = "insights" | "headline" | "pace" | "where" | "worth" | "inout" | "movers" | "calendar" | "upcoming" | "flow" | "budget" | "merchants" | "businesses" | "recent";
/** Width in twelfths of the page. */
const WIDGETS: Record<Id, { name: string; span: number; fixed?: boolean }> = {
  headline: { name: "Income, spending and savings", span: 12, fixed: true },
  insights: { name: "Insights", span: 12, fixed: true },
  pace: { name: "Spending pace", span: 7 },
  where: { name: "Where it went", span: 5 },
  worth: { name: "Net worth", span: 7 },
  inout: { name: "Income and spending", span: 5 },
  movers: { name: "What changed", span: 4 },
  calendar: { name: "Day by day", span: 4 },
  upcoming: { name: "Coming up", span: 4 },
  flow: { name: "Money flow", span: 12 },
  budget: { name: "Budget", span: 4 },
  merchants: { name: "Top merchants", span: 4 },
  businesses: { name: "Businesses", span: 4 },
  recent: { name: "Recent transactions", span: 12, fixed: true },
};
const DEFAULT = Object.keys(WIDGETS) as Id[];
interface Slot {
  id: Id;
  on: boolean;
  span: number;
}
const fresh = (): Slot[] => DEFAULT.map((id) => ({ id, on: true, span: WIDGETS[id].span }));

/** The saved layout, tolerating widgets added or removed since it was saved. */
export function readLayout(raw: string | null): Slot[] {
  try {
    const saved = (JSON.parse(raw ?? "null") as Slot[] | null)?.filter((s) => s && s.id in WIDGETS);
    if (!saved?.length) return fresh();
    const seen = new Set(saved.map((s) => s.id));
    return [...new Map(saved.map((s) => [s.id, { id: s.id, on: s.on !== false, span: [4, 5, 6, 7, 8, 12].includes(s.span) ? s.span : WIDGETS[s.id].span }])).values(), ...fresh().filter((s) => !seen.has(s.id))];
  } catch {
    return fresh();
  }
}

const SIZES: Array<[number, string]> = [[4, "S"], [6, "M"], [8, "L"], [12, "XL"]];

function Customize({ layout, onChange, onClose }: { layout: Slot[]; onChange: (l: Slot[]) => void; onClose: () => void }) {
  const [drag, setDrag] = useState<Id | null>(null);
  const move = (id: Id, to: number) => {
    const from = layout.findIndex((s) => s.id === id);
    if (from < 0 || to < 0 || to >= layout.length || from === to) return;
    const next = [...layout];
    const [s] = next.splice(from, 1);
    next.splice(to, 0, s!);
    onChange(next);
  };
  const patch = (id: Id, p: Partial<Slot>) => onChange(layout.map((s) => (s.id === id ? { ...s, ...p } : s)));
  return (
    <Sheet open onClose={onClose} title="Customize dashboard" side>
      <p class="muted small" style={{ margin: "0 0 12px" }}>Drag to reorder, or use the arrows. Saved on this device.</p>
      <div class="cust">
        {layout.map((s, i) => (
          <div
            class={`cust-row${s.on ? "" : " off"}${drag === s.id ? " dragging" : ""}`}
            draggable
            onDragStart={(e) => {
              setDrag(s.id);
              e.dataTransfer?.setData("text/plain", s.id);
            }}
            onDragOver={(e) => {
              e.preventDefault();
              if (drag && drag !== s.id) move(drag, i);
            }}
            onDragEnd={() => setDrag(null)}
            onDrop={(e) => e.preventDefault()}
          >
            <span class="cust-grip" aria-hidden="true">⠿</span>
            <label class="switch-row cust-name">
              <input type="checkbox" checked={s.on} onChange={() => patch(s.id, { on: !s.on })} />
              <span>{WIDGETS[s.id].name}</span>
            </label>
            {!WIDGETS[s.id].fixed && (
              <span class="seg cust-size hide-sm" role="group" aria-label={`Width of ${WIDGETS[s.id].name}`}>
                {SIZES.map(([n, l]) => {
                  const on = s.span === n || (n === 6 && (s.span === 5 || s.span === 7));
                  return <button class={on ? "active" : ""} aria-pressed={on} onClick={() => patch(s.id, { span: n })}>{l}</button>;
                })}
              </span>
            )}
            <span class="cust-move">
              <button class="icon-btn sm" disabled={i === 0} onClick={() => move(s.id, i - 1)} aria-label={`Move ${WIDGETS[s.id].name} up`}><span class="rot-up"><Icon.chevron /></span></button>
              <button class="icon-btn sm" disabled={i === layout.length - 1} onClick={() => move(s.id, i + 1)} aria-label={`Move ${WIDGETS[s.id].name} down`}><span class="rot-down"><Icon.chevron /></span></button>
            </span>
          </div>
        ))}
      </div>
      <div class="row" style={{ marginTop: 16 }}>
        <button class="btn" onClick={() => onChange(fresh())}>Reset to default</button>
        <button class="btn primary" onClick={onClose}>Done</button>
      </div>
    </Sheet>
  );
}

// ---- page -------------------------------------------------------------------------

function Recent({ entity }: { entity: string | null }) {
  const accounts = useAccountsInfo();
  const [edited, setEdited] = useState<Record<string, Txn>>({});
  const recent = useApi(`/transactions?limit=8${entity ? `&entity=${encodeURIComponent(entity)}` : ""}`);
  return (
    <section class="card flush w-card">
      <div class="card-hd">
        <h2>Recent transactions</h2>
        <a class="card-link" href="#/transactions">
          All transactions <Icon.chevron />
        </a>
      </div>
      {!recent.data ? (
        <div style={{ padding: 18 }}>{recent.error ? <ErrorBox error={recent.error} /> : <Loading h={200} />}</div>
      ) : recent.data.transactions.length === 0 ? (
        <div class="empty">No transactions yet. <a href="#/imports">Import a bank statement</a> to see activity here.</div>
      ) : (
        <TxnList
          rows={(recent.data.transactions as Txn[]).map((t) => edited[t.wmma_id] ?? t)}
          accounts={accounts}
          onOpen={(t) => go(`/transactions?id=${t.wmma_id}`)}
          onChanged={(t) => setEdited((e) => ({ ...e, [t.wmma_id]: t }))}
          onFilterAccount={(a) => go(a ? `/transactions?account=${encodeURIComponent(a)}` : "/transactions")}
        />
      )}
    </section>
  );
}

export function Dashboard({ query }: { query?: URLSearchParams }) {
  const { entity, entities, reviewCount, userName } = useApp();
  const now = thisMonth();
  const asked = query?.get("m") ?? "";
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) && asked <= now ? asked : now;
  const setMonth = (m: string) => go(m === now ? "/" : `/?m=${m}`);
  const [layout, setLayout] = useState(() => readLayout(store.get("dash.layout")));
  const [customizing, setCustomizing] = useState(false);
  const accounts = useApi<{ accounts: any[] }>("/accounts");
  const { data: d, error, loading } = useApi(`/reports/dashboard?month=${month}${entity ? `&entity=${encodeURIComponent(entity)}` : ""}`);
  const save = (l: Slot[]) => {
    setLayout(l);
    store.set("dash.layout", JSON.stringify(l));
  };
  // Left and right arrows step through months, unless something else is using the keyboard.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || document.querySelector(".drill, .sheet, .cellmenu-pop") || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return;
      if (e.key === "ArrowLeft") setMonth(monthShift(month, -1));
      if (e.key === "ArrowRight" && month < now) setMonth(monthShift(month, 1));
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [month]);

  const firstName = userName?.trim().split(/\s+/)[0];
  const empty = accounts.data?.accounts.length === 0;
  const c: Ctx | null = d ? { d, month: d.month, p: { from: monthStart(d.month), to: monthEnd(d.month), q: { entity } }, entity } : null;
  const render = (id: Id) => {
    if (!c) return null;
    switch (id) {
      case "insights": return c.d.insights.length ? <Insights c={c} /> : null;
      case "headline": return <Headline c={c} />;
      case "pace": return <Pace c={c} />;
      case "where": return <WhereItWent c={c} />;
      case "worth": return <Worth c={c} />;
      case "inout": return <InOut c={c} />;
      case "movers": return <Movers c={c} />;
      case "calendar": return <SpendCalendar c={c} />;
      case "upcoming": return <Upcoming c={c} />;
      case "flow": return <Flow c={c} />;
      case "budget": return <BudgetWidget c={c} />;
      case "merchants": return <Merchants c={c} />;
      case "businesses": return entity || entities.length < 2 ? null : <Businesses c={c} />;
      case "recent": return <Recent entity={entity} />;
    }
  };

  return (
    <div class="stack">
      <div class="topbar">
        <h1>Dashboard</h1>
        <div class="toolbar dash-tools">
          <button class="btn" onClick={() => setCustomizing(true)} aria-label="Customize dashboard">
            <span class="tiny-ico"><Icon.grid /></span> <span class="hide-sm">Customize</span>
          </button>
          <EntitySwitcher />
        </div>
      </div>

      <div class="greeting dash-greet">
        <div>
          <h2>
            {greeting()}
            {firstName ? `, ${firstName}` : ""}!
          </h2>
          <div class="muted">{new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" })}</div>
        </div>
        <div class="month-nav">
          <button class="icon-btn" onClick={() => setMonth(monthShift(month, -1))} aria-label="Previous month" title="Previous month (←)"><span class="flip"><Icon.chevron /></span></button>
          <strong aria-live="polite">{monthName(month, { month: "long", year: "numeric" })}</strong>
          <button class="icon-btn" onClick={() => setMonth(monthShift(month, 1))} disabled={month >= now} aria-label="Next month" title="Next month (→)"><Icon.chevron /></button>
          {month !== now && <button class="btn sm" onClick={() => setMonth(now)}>Today</button>}
        </div>
      </div>

      {error && <ErrorBox error={error} />}
      {accounts.error && accounts.error !== error && <ErrorBox error={accounts.error} />}

      {empty && (
        <section class="card onboarding">
          <div class="upper">Get started</div>
          <h2>Bring your finances into WMMA</h2>
          <p class="sub">Add an account or import a statement to start seeing balances, spending, and reports here.</p>
          <div class="row onboarding-actions">
            <a class="btn primary" href="#/accounts">Add an account</a>
            <a class="btn" href="#/imports">Import transactions</a>
          </div>
        </section>
      )}

      {reviewCount > 0 && (
        <button class="card review-cta slim" onClick={() => go("/review")}>
          <span class="review-cta-icon"><Icon.swipe /></span>
          <span class="review-cta-text">
            <strong>{reviewCount} {reviewCount === 1 ? "transaction" : "transactions"} to review</strong>
            <span class="muted small">Swipe to categorize</span>
          </span>
          <span class="btn primary sm">Review</span>
        </button>
      )}

      {!d && !error && <div class="stack"><Loading h={132} /><Loading h={380} /><Loading h={380} /></div>}
      {c && !empty && (
        <div class={`dash${loading && d.month !== month ? " stale" : ""}`}>
          {layout.filter((s) => s.on).map((s) => {
            const el = render(s.id);
            return el && <div key={s.id} class={`w w-${s.id}`} style={{ "--span": s.span }}>{el}</div>;
          })}
          {layout.every((s) => !s.on) && <div class="empty">Every widget is hidden. <button class="linkbtn" onClick={() => setCustomizing(true)}>Customize</button></div>}
        </div>
      )}
      {customizing && <Customize layout={layout} onChange={save} onClose={() => setCustomizing(false)} />}
    </div>
  );
}
