/**
 * The simple budget: one month, what is left, and which categories need attention.
 * Every month is looked at alone; rollover stays in the table view.
 */
import { useEffect, useState } from "preact/hooks";
import { catEmoji, catLabel, leaf, money, monthEnd, monthName, monthShift, monthStart, thisMonth, today, useApi } from "../api";
import { openDrill } from "./drill";
import { CatName, Icon, Sheet, toast } from "./ui";

export interface Line {
  account: string;
  limit: number;
  spent: number;
  rolled: number;
  state: "over" | "warn" | "ok";
}

/** Limits split by what needs attention, plus spending that has no limit. `through` is the share of the month gone. */
export function budgetView(data: { lines: any[]; unbudgeted: any[] }, through: number) {
  const lines: Line[] = data.lines
    .filter((l) => l.budgeted_cents > 0)
    .map((l) => {
      const share = l.activity_cents / l.budgeted_cents;
      // A bill that lands exactly on its limit is done, not a warning.
      const state = share > 1 ? "over" : share < 1 && through < 1 && share > Math.max(through, 0.2) + 0.1 ? "warn" : "ok";
      return { account: l.account, limit: l.budgeted_cents, spent: l.activity_cents, rolled: l.rolled_over_cents, state } as Line;
    });
  const by = (s: Line["state"], f: (a: Line, b: Line) => number) => lines.filter((l) => l.state === s).sort(f);
  const none = [...data.unbudgeted, ...data.lines.filter((l) => l.budgeted_cents === 0 && l.activity_cents !== 0)]
    .map((l) => ({ account: l.account as string, spent: l.activity_cents as number }))
    .sort((a, b) => b.spent - a.spent);
  return {
    over: by("over", (a, b) => b.spent - b.limit - (a.spent - a.limit)),
    warn: by("warn", (a, b) => b.spent / b.limit - a.spent / a.limit),
    ok: by("ok", (a, b) => b.spent / b.limit - a.spent / a.limit),
    none,
    limit: lines.reduce((s, l) => s + l.limit, 0),
    spent: lines.reduce((s, l) => s + l.spent, 0),
    rolled: lines.reduce((s, l) => s + l.rolled, 0),
  };
}

/** A round monthly limit that covers the average: to $5 under $200, else to $10. */
export const suggest = (cents: number) => (cents <= 0 ? 0 : cents < 20000 ? Math.ceil(cents / 500) * 500 : Math.ceil(cents / 1000) * 1000);

const cents = (s: string) => {
  const n = Number(s.replace(/[$,\s]/g, "") || "0");
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const text = (c: number) => (c === 0 ? "" : (c / 100).toFixed(c % 100 === 0 ? 0 : 2));
const width = (part: number, whole: number) => `${Math.max(0, Math.min(100, whole > 0 ? (part / whole) * 100 : 0))}%`;

type Save = (items: Array<{ account: string; cents: number }>) => Promise<boolean>;

export function BudgetOverview({ data, entity, month, onMonth, onSave }: { data: any; entity: string; month: string; onMonth: (m: string) => void; onSave: Save }) {
  const now = thisMonth();
  // The strip stays put while you tap around it, and moves only for months outside it.
  const end = month > now || month < monthShift(now, -5) ? month : now;
  const history = useApi<any>(`/reports/budget/history?entity=${encodeURIComponent(entity)}&month=${end}`).data;
  const [picked, setPicked] = useState<string | null>(null);
  const [planning, setPlanning] = useState(false);
  const [showNone, setShowNone] = useState(false);

  const days = Number(monthEnd(month).slice(8));
  const day = month === now ? Number(today().slice(8)) : 0;
  const through = day ? day / days : month < now ? 1 : 0;
  const v = budgetView(data, through);
  const left = v.limit - v.spent;
  const daysLeft = days - day + 1;
  const noneTotal = v.none.reduce((s, l) => s + l.spent, 0);
  const cat = (account: string) => history?.categories.find((c: any) => c.account === account);
  const usual: any[] = (history?.categories ?? []).filter((c: any) => c.average_cents >= 500 && c.account !== "Expenses:Uncategorized" && !data.lines.some((l: any) => l.account === c.account && l.budgeted_cents > 0));

  const row = (l: Line) => {
    const diff = l.limit - l.spent;
    return (
      <button class="bo-row" key={l.account} onClick={() => setPicked(l.account)}>
        <span class="bo-name"><CatName account={l.account} label={leaf(l.account)} /></span>
        <span class={`bo-left ${l.state}`}>{diff < 0 ? `${money(-diff, true)} over` : diff === 0 ? "All used" : `${money(diff, true)} left`}</span>
        <span class={`bar ${l.state}`}>
          <div style={{ width: width(l.spent, l.limit) }} />
          {day > 0 && l.state !== "over" && <i class="bo-today" style={{ left: `${through * 100}%` }} />}
        </span>
        <span class="bo-sub">{money(l.spent, true)} of {money(l.limit, true)}</span>
      </button>
    );
  };
  const section = (title: string, lines: Line[]) =>
    lines.length > 0 && (
      <section class="card bo-list">
        <h2><span>{title}</span><span>{lines.length}</span></h2>
        {lines.map(row)}
      </section>
    );

  return (
    <div class="bo">
      <div class="bo-col">
      {v.limit > 0 ? (
        <section class="card bo-hero">
          <div class="bo-figure">
            <strong class={`num ${left < 0 ? "neg" : ""}`}>{money(Math.abs(left), true)}</strong>
            <span>{left < 0 ? "over budget" : month < now ? "under budget" : "left to spend"}</span>
          </div>
          <div class={`bar ${left < 0 ? "over" : ""}`}>
            <div style={{ width: width(v.spent, v.limit) }} />
            {day > 0 && left >= 0 && <i class="bo-today" style={{ left: `${through * 100}%` }} />}
          </div>
          <div class="spread small muted">
            <span class="num">{money(v.spent, true)} spent of {money(v.limit, true)}</span>
            {day > 0 && <span>{left > 0 ? `About ${money(Math.floor(left / daysLeft), true)} a day, ` : ""}{daysLeft} day{daysLeft === 1 ? "" : "s"} left</span>}
          </div>
        </section>
      ) : (
        <section class="card bo-hero">
          <div>
            <strong style={{ fontSize: 18 }}>No limits set for {monthName(month, { month: "long" })}</strong>
            <p class="muted" style={{ margin: "6px 0 0" }}>{usual.length ? "Start from what you usually spend, then adjust any amount." : "Tap a category below to give it a monthly limit."}</p>
          </div>
          {usual.length > 0 && <button class="btn primary block" onClick={() => setPlanning(true)}>Build a budget from my usual spending</button>}
        </section>
      )}
      {history && history.months.some((m: any) => m.budgeted_cents > 0) && (
        <section class="card">
          <div class="bo-months" role="group" aria-label="Months">
            {history.months.map((m: any) => {
              const d = m.budgeted_cents - m.spent_cents;
              const has = m.budgeted_cents > 0;
              const name = monthName(m.month, { month: "short" });
              const result = !has ? "No limits" : `${money(Math.abs(d), true)} ${d < 0 ? "over" : m.month < now ? "under" : "left"}`;
              return (
                <button class="bo-month" aria-pressed={m.month === month} aria-label={`${name}: ${result}`} onClick={() => onMonth(m.month)}>
                  <span class={`bo-tube ${!has ? "none" : d < 0 ? "over" : ""}`}>{has && <i style={{ height: width(m.spent_cents, m.budgeted_cents) }} />}</span>
                  <span>{name}</span>
                  <small class={d < 0 && has ? "neg" : ""}>{has ? `${d < 0 ? "+" : "−"}${money(Math.abs(d), true)}` : "—"}</small>
                </button>
              );
            })}
          </div>
          <div class="muted tiny" style={{ marginTop: 8 }}>Spent against each month's limits: + is over, − is under.</div>
        </section>
      )}
      </div>
      <div class="bo-col">
      {section("Over budget", v.over)}
      {section("Going fast", v.warn)}
      {section(day ? "On track" : month < now ? "Within budget" : "Planned", v.ok)}
      {day > 0 && v.warn.length + v.ok.length > 0 && <div class="muted tiny bud-key" style={{ margin: 0 }}><i /> Where an even month would be today</div>}
      {(v.none.length > 0 || (v.limit > 0 && usual.length > 0)) && (
        <section class="card bo-list">
          <button class="bo-more" aria-expanded={showNone} onClick={() => setShowNone(!showNone)}>
            <span><strong>No limit set</strong><span class="bo-sub" style={{ display: "block" }}>{money(noneTotal, true)} in {v.none.length} categor{v.none.length === 1 ? "y" : "ies"}, not counted above</span></span>
            <span class={showNone ? "open" : ""} style={{ display: "inline-flex" }}><Icon.down /></span>
          </button>
          {showNone && v.none.map((l) => (
            <button class="bo-row" key={l.account} style={{ minHeight: 48 }} onClick={() => setPicked(l.account)}>
              <span class="bo-name"><CatName account={l.account} label={leaf(l.account)} /></span>
              <span class="num">{money(l.spent, true)}</span>
            </button>
          ))}
          {v.limit > 0 && usual.length > 0 && <div class="bo-add"><button class="btn sm" onClick={() => setPlanning(true)}>Add limits from usual spending</button></div>}
        </section>
      )}
      {v.rolled !== 0 && <p class="muted small" style={{ margin: 0 }}>This view looks at {monthName(month, { month: "long" })} by itself. The table also carries over {money(Math.abs(v.rolled), true)} {v.rolled < 0 ? "overspent" : "unspent"} from earlier months.</p>}
      </div>
      <Sheet open={!!picked} onClose={() => setPicked(null)} title={picked ? `${catEmoji(picked)} ${catLabel(picked)}` : ""}>
        {picked && <CategoryLimit key={`${picked}|${month}`} account={picked} month={month} entity={entity} data={data} history={cat(picked)} onSave={onSave} onClose={() => setPicked(null)} />}
      </Sheet>
      <Sheet open={planning} onClose={() => setPlanning(false)} title="Monthly limits">
        <Planner rows={usual} month={month} onSave={onSave} onClose={() => setPlanning(false)} />
      </Sheet>
    </div>
  );
}

function CategoryLimit({ account, month, entity, data, history, onSave, onClose }: { account: string; month: string; entity: string; data: any; history: any; onSave: Save; onClose: () => void }) {
  const line = data.lines.find((l: any) => l.account === account);
  const limit: number = line?.budgeted_cents ?? 0;
  const spent: number = line?.activity_cents ?? data.unbudgeted.find((l: any) => l.account === account)?.activity_cents ?? 0;
  const [v, setV] = useState(text(limit));
  const [busy, setBusy] = useState(false);
  useEffect(() => setV(text(limit)), [limit]);
  const months: any[] = history?.months ?? [];
  const top = Math.max(1, ...months.flatMap((m) => [m.spent_cents, m.budgeted_cents]));
  const average: number | null = history?.average_cents ?? null;
  const value = cents(v);
  const save = async (c: number | null) => {
    if (c === null) return toast("Enter an amount like 400 or 400.00");
    setBusy(true);
    if (await onSave([{ account, cents: c }])) onClose();
    else setBusy(false);
  };
  const bump = (by: number) => setV(text(Math.max(0, (value ?? 0) + by)));
  const step = Math.max(value ?? 0, limit) >= 20000 ? 2500 : 500;
  return (
    <form class="bo-sheet" onSubmit={(e) => (e.preventDefault(), save(value))}>
      <div class="bo-figure">
        <strong class={`num ${limit > 0 && spent > limit ? "neg" : ""}`} style={{ fontSize: 32 }}>{money(limit > 0 ? Math.abs(limit - spent) : spent, true)}</strong>
        <span>{limit === 0 ? "spent, no limit" : spent > limit ? `over, ${money(spent, true)} of ${money(limit, true)}` : `left, ${money(spent, true)} of ${money(limit, true)}`} in {monthName(month, { month: "long" })}</span>
      </div>
      {months.length > 0 && (
        <div>
          <div class="bo-bars">
            {months.map((m) => {
              const has = m.budgeted_cents > 0;
              return (
                <div class={`bo-bar${m.month === month ? " now" : ""}`}>
                  <span>{money(m.spent_cents, true)}</span>
                  <span class={`bo-plot ${!has ? "none" : m.spent_cents > m.budgeted_cents ? "over" : ""}`}>
                    <i style={{ height: width(m.spent_cents, top) }} />
                    {has && <b style={{ bottom: width(m.budgeted_cents, top) }} />}
                  </span>
                  <span>{monthName(m.month)}</span>
                </div>
              );
            })}
          </div>
          {months.some((m) => m.budgeted_cents > 0) && <div class="muted tiny bud-key"><i style={{ width: 14, height: 2 }} /> Limit that month</div>}
        </div>
      )}
      <div>
        <label class="small" style={{ fontWeight: 600, display: "block", marginBottom: 8 }} for="bo-limit">Monthly limit, from {monthName(month, { month: "long" })} on</label>
        <div class="bo-edit">
          <button type="button" class="btn" onClick={() => bump(-step)} aria-label={`${money(step, true)} less`}>−</button>
          <input id="bo-limit" class="input num" inputMode="decimal" placeholder="0" value={v} onInput={(e) => setV((e.target as HTMLInputElement).value)} />
          <button type="button" class="btn" onClick={() => bump(step)} aria-label={`${money(step, true)} more`}>+</button>
        </div>
        {average !== null && average > 0 && (
          <div class="bo-chips"><button type="button" class="chip" onClick={() => setV(text(suggest(average)))}>Use {money(suggest(average), true)}: usual month is {money(average, true)}</button></div>
        )}
      </div>
      <button class="btn primary block" type="submit" disabled={busy || value === limit}>Save limit</button>
      <div class="spread">
        <button type="button" class="btn ghost" onClick={() => {
          onClose();
          openDrill({ kind: "expense", title: catLabel(account), emoji: catEmoji(account), accounts: [account], from: monthStart(month), to: monthEnd(month), q: { entity } });
        }}>See transactions</button>
        {limit > 0 && <button type="button" class="btn ghost" disabled={busy} onClick={() => save(0)}>Remove limit</button>}
      </div>
    </form>
  );
}

/** Set many limits at once, starting from the usual month of each category. */
function Planner({ rows, month, onSave, onClose }: { rows: any[]; month: string; onSave: Save; onClose: () => void }) {
  const sorted = [...rows].sort((a, b) => b.average_cents - a.average_cents);
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(sorted.map((r) => [r.account, text(suggest(r.average_cents))])));
  const [busy, setBusy] = useState(false);
  const items = sorted.map((r) => ({ account: r.account as string, cents: cents(vals[r.account] ?? "") }));
  const bad = items.some((i) => i.cents === null);
  const set = items.filter((i): i is { account: string; cents: number } => !!i.cents);
  return (
    <form onSubmit={async (e) => {
      e.preventDefault();
      setBusy(true);
      if (await onSave(set)) onClose();
      else setBusy(false);
    }}>
      <p class="muted small" style={{ margin: "0 0 6px" }}>Filled in from your last full months. Clear an amount to skip that category.</p>
      {sorted.map((r) => (
        <label class="bo-plan">
          <span class="bo-name"><CatName account={r.account} /><small class="muted">Usually {money(r.average_cents, true)}</small></span>
          <input class="plan-input num" inputMode="decimal" placeholder="Skip" aria-label={`Limit for ${catLabel(r.account)}`} value={vals[r.account] ?? ""} onInput={(e) => setVals({ ...vals, [r.account]: (e.target as HTMLInputElement).value })} />
        </label>
      ))}
      <div class="bo-foot">
        <button class="btn primary block" type="submit" disabled={busy || bad || set.length === 0}>{bad ? "Check the amounts" : `Set ${set.length} limit${set.length === 1 ? "" : "s"} from ${monthName(month, { month: "long" })}: ${money(set.reduce((s, i) => s + i.cents, 0), true)} a month`}</button>
      </div>
    </form>
  );
}
