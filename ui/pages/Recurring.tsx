import { useState } from "preact/hooks";
import { api, categoryMeta, money, monthEnd, monthName, monthShift, thisMonth, today, useApi } from "../api";
import { businessStyle, type Entity, go, useApp } from "../app";
import { Kpis, qs, Seg, shortDate, useStored, ReportFilters, useScope } from "../components/report-kit";
import { correction, FREQ, FrequencyList, type Override, saveSubscription } from "../components/subscription";
import { Avatar, CatName, CellMenu, ErrorBox, Icon, Loading, MenuOption, Sheet, toast } from "../components/ui";
import { fuzzyMatch } from "../fuzzy";

interface RecurringItem {
  key: string;
  payee: string;
  kind: "expense" | "income";
  subscription: boolean;
  subscription_auto: boolean;
  detected: boolean;
  override: Override;
  category: string;
  entity: string | null;
  entity_mixed: boolean;
  frequency: string;
  amount_cents: number;
  average_cents: number;
  price_cents: number;
  variable: boolean;
  count: number;
  last_date: string;
  next_date: string;
  monthly_cents: number;
  yearly_cents: number;
  status: "active" | "late" | "inactive";
  history: Array<{ date: string; cents: number }>;
}

const STEP: Record<string, number> = { weekly: 7, biweekly: 14 };

/** Every expected occurrence of `i` within [from, to]. */
function occurrences(i: RecurringItem, from: string, to: string): string[] {
  const out: string[] = [];
  const add = (d: string, n: number) => {
    const x = new Date(`${d}T00:00:00Z`);
    x.setUTCDate(x.getUTCDate() + n);
    return x.toISOString().slice(0, 10);
  };
  const months: Record<string, number> = { monthly: 1, bimonthly: 2, quarterly: 3, semiannual: 6, yearly: 12 };
  let d = i.next_date;
  for (let n = 0; n < 60 && d <= to; n++) {
    if (d >= from) out.push(d);
    if (STEP[i.frequency]) d = add(d, STEP[i.frequency]!);
    else {
      const day = Number(i.next_date.slice(8, 10));
      const m = monthShift(d.slice(0, 7), months[i.frequency] ?? 1);
      const last = Number(monthEnd(m).slice(8, 10));
      d = `${m}-${String(Math.min(day, last)).padStart(2, "0")}`;
    }
  }
  return out;
}

export function Recurring() {
  const scope = useScope();
  const { data, error, reload } = useApi(`/reports/recurring${qs({ ...scope.q })}`, [scope.key]);
  const [kind, setKind] = useStored<"expense" | "subscription" | "income" | "all">("recurring.kind", "expense", ["expense", "subscription", "income", "all"]);
  const [view, setView] = useStored<"list" | "calendar">("recurring.view", "list", ["list", "calendar"]);
  const [month, setMonth] = useState(thisMonth());
  const [adding, setAdding] = useState(false);
  if (error) return <ErrorBox error={error} />;
  const items: RecurringItem[] = data?.items ?? [];
  const subs = kind === "subscription";
  const matching = items.filter((i) => kind === "all" || (subs ? i.subscription : i.kind === kind));
  const live = matching.filter((i) => i.status !== "inactive");
  // Subscriptions that seem to have stopped go last.
  const shown = subs ? [...live, ...matching.filter((i) => i.status === "inactive")] : matching;
  const hidden = items.filter((i) => i.override?.subscription === false);
  const filtered = scope.entities.length > 0 || scope.excludeCategories.length > 0;
  const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const t = today();
  const end = monthEnd(thisMonth());
  const due = (xs: RecurringItem[]) => total(xs.filter((i) => i.kind === "expense" && i.status !== "inactive").flatMap((i) => occurrences(i, t, end).map(() => i.price_cents)));
  return (
    <div class="stack">
      <div class="topbar">
        <h1>Recurring</h1>
        <div class="toolbar">
          <Seg value={view} onChange={setView} label="View" options={[["list", "List"], ["calendar", "Calendar"]]} />
          <ReportFilters />
        </div>
      </div>
      {!data ? (
        <Loading h={420} />
      ) : (
        <>
          <Kpis
            items={
              subs
                ? [
                    { label: "Active subscriptions", value: live.length },
                    { label: "Subscriptions / month", value: money(total(live.map((i) => i.monthly_cents))), tone: "neg" },
                    { label: "Still due this month", value: money(due(live)) },
                    { label: "Yearly subscriptions", value: money(total(live.map((i) => i.yearly_cents))) },
                  ]
                : [
                    { label: "Recurring expenses / month", value: money(data.monthly_expense_cents), tone: "neg" },
                    { label: "Recurring income / month", value: money(data.monthly_income_cents), tone: "in" },
                    { label: "Still due this month", value: money(due(items)) },
                    { label: "Yearly subscriptions & bills", value: money(data.monthly_expense_cents * 12) },
                  ]
            }
          />
          <div class="spread wrap">
            <Seg value={kind} onChange={setKind} label="Kind" options={[["expense", "Expenses"], ["subscription", "Subscriptions"], ["income", "Income"], ["all", "All"]]} />
            {subs ? (
              <button class="btn" onClick={() => setAdding(true)}>
                <span class="tool-ico"><Icon.plus /></span>
                Add subscription
              </button>
            ) : (
              <span class="muted small">Detected from repeating payees with a steady schedule and similar amounts.</span>
            )}
          </div>
          {view === "calendar" ? (
            <Calendar items={live} month={month} setMonth={setMonth} />
          ) : (
            <div class="card" style={{ paddingTop: 6 }}>
              {shown.length === 0 && (
                <div class="empty">
                  {subs
                    ? filtered
                      ? "No subscriptions match these filters."
                      : "No subscriptions found yet. They appear after a payee charges a steady price on a schedule (3 months for monthly plans), or you can add one."
                    : `No recurring ${kind === "income" ? "income" : "charges"} found yet. They appear after a payee repeats on a schedule (3 months for monthly bills).`}
                </div>
              )}
              {shown.length > 0 && <RecurringRows items={shown} onChanged={reload} />}
            </div>
          )}
          {subs && hidden.length > 0 && <Hidden items={hidden} onChanged={reload} />}
          {adding && <AddSubscription items={items} onClose={() => setAdding(false)} onChanged={reload} />}
        </>
      )}
    </div>
  );
}

/** Row menu to correct detection. */
function RowMenu({ item, onChanged }: { item: RecurringItem; onChanged: () => void }) {
  const toggle = (close: () => void) => {
    close();
    const on = !item.subscription;
    void saveSubscription(item.key, correction(item, on), item.override, on ? `${item.payee} marked as a subscription` : `${item.payee} removed from subscriptions`, onChanged);
  };
  return (
    <CellMenu label={`Options for ${item.payee}`} width={230} value={<Icon.more />}>
      {(close) => <MenuOption onClick={() => toggle(close)}>{item.subscription ? "Not a subscription" : "Mark as subscription"}</MenuOption>}
    </CellMenu>
  );
}

/** Detected subscriptions the user said aren't, with a way back. */
function Hidden({ items, onChanged }: { items: RecurringItem[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button class="linkbtn" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide" : "Show"} {items.length} marked “not a subscription”
      </button>
      {open && (
        <div class="card" style={{ padding: "4px 14px" }}>
          <div class="list">
            {items.map((i) => (
              <div class="item">
                <Avatar name={i.payee} />
                <div class="body">
                  <div class="title">{i.payee}</div>
                  <div class="meta">
                    {FREQ[i.frequency]} · {money(i.price_cents)}
                  </div>
                </div>
                <button class="btn" onClick={() => saveSubscription(i.key, null, i.override, `${i.payee} is a subscription again`, onChanged)}>
                  Restore
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

interface Candidate {
  key: string;
  payee: string;
  count: number;
  last_date: string;
  amount_cents: number;
  frequency: string | null;
  suggested_frequency: string | null;
}

/** Add a subscription detection missed: pick the merchant, then how often it bills. */
function AddSubscription({ items, onClose, onChanged }: { items: RecurringItem[]; onClose: () => void; onChanged: () => void }) {
  const scope = useScope();
  const { data, error } = useApi<{ payees: Candidate[] }>(`/recurring/candidates${qs({ ...scope.q })}`, [scope.key]);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Candidate | null>(null);
  const all = data?.payees ?? [];
  const found = q.trim()
    ? all
        .flatMap((c) => {
          const m = fuzzyMatch(q, c.payee);
          return m ? [{ c, score: m.score }] : [];
        })
        .sort((a, b) => b.score - a.score)
        .map((x) => x.c)
    : all;
  const add = (c: Candidate, frequency: string) => {
    onClose();
    const prev = items.find((i) => i.key === c.key)?.override ?? null;
    // Keep following the detected schedule unless a different one was picked.
    saveSubscription(c.key, { subscription: true, frequency: frequency === c.frequency ? null : frequency }, prev, `${c.payee} added to subscriptions`, onChanged);
  };
  const row = (c: Candidate) => (
    <span class="rec-payee">
      <Avatar name={c.payee} />
      <span>
        <strong>{c.payee}</strong>
        <span class="meta">
          {money(c.amount_cents)} · last {shortDate(c.last_date)}
        </span>
      </span>
    </span>
  );
  return (
    <Sheet open onClose={onClose} title="Add subscription">
      {error ? (
        <ErrorBox error={error} />
      ) : !data ? (
        <Loading h={240} />
      ) : picked ? (
        <div class="stack" style={{ gap: 10 }}>
          <div class="spread">
            {row(picked)}
            <button class="linkbtn" onClick={() => setPicked(null)}>
              Change
            </button>
          </div>
          <strong>How often does it bill?</strong>
          <FrequencyList hint={picked.suggested_frequency} onPick={(f) => add(picked, f)} />
        </div>
      ) : (
        <div class="stack" style={{ gap: 10 }}>
          <div class="search">
            <Icon.search />
            <input class="input" placeholder="Search merchants" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Search merchants" />
          </div>
          {found.length === 0 && <div class="empty small">{q.trim() ? "No merchants match" : "No other merchants with charges"}</div>}
          <div class="list">
            {found.slice(0, 50).map((c) => (
              <button class="catbtn" onClick={() => setPicked(c)}>
                {row(c)}
              </button>
            ))}
          </div>
          {found.length > 50 && <span class="muted small">Showing 50 of {found.length}. Search to narrow it down.</span>}
        </div>
      )}
    </Sheet>
  );
}

/** Table of recurring series: a header, then one row per series linking to its transactions. */
function RecurringRows({ items, onChanged }: { items: RecurringItem[]; onChanged: () => void }) {
  const { entities } = useApp();
  return (
    <>
      <div class="rec-head hide-sm">
        <span>Merchant</span>
        <span>Frequency</span>
        <span>Category</span>
        <span>Business</span>
        <span>Next</span>
        <span class="r">Amount</span>
        <span class="r">Per year</span>
        <span />
      </div>
      {items.map((i) => {
        const e = entities.find((x) => x.slug === i.entity);
        const soon = i.next_date <= monthEnd(thisMonth());
        return (
          <div
            class={`rec-row ${i.status}`}
            role="link"
            tabIndex={0}
            onClick={() => go(`/transactions?q=${encodeURIComponent(i.payee)}`)}
            onKeyDown={(ev) => ev.key === "Enter" && ev.target === ev.currentTarget && go(`/transactions?q=${encodeURIComponent(i.payee)}`)}
          >
            <span class="rec-payee">
              <Avatar name={i.payee} />
              <span>
                <strong>{i.payee}</strong>
                <span class="meta">
                  {i.count} payment{i.count === 1 ? "" : "s"} · last {shortDate(i.last_date)}
                </span>
              </span>
            </span>
            <span class="muted small">{FREQ[i.frequency]}</span>
            <span class="rec-cat">
              <CatName account={i.category} />
            </span>
            <span class="rec-biz">
              <AssignBusiness item={i} current={e ?? null} entities={entities} onDone={onChanged} />
            </span>
            <span class="small">
              {i.status === "inactive" ? <span class="pill zero">Stopped?</span> : i.status === "late" ? <span class="pill warn">Late · {shortDate(i.next_date)}</span> : <span class={soon ? "" : "muted"}>{shortDate(i.next_date)}</span>}
            </span>
            <span class={`r num rec-amt ${i.kind === "income" ? "in" : ""}`}>
              {i.variable && <span class="muted" title="Amount varies; showing the recent average">~</span>}
              {money(i.price_cents)}
            </span>
            <span class="r num muted hide-sm">{money(i.yearly_cents, true)}</span>
            <span class="rec-menu">{i.kind === "expense" && <RowMenu item={i} onChanged={onChanged} />}</span>
          </div>
        );
      })}
    </>
  );
}

/** Pick the business for a recurring series: retags all of its transactions, and (by default) future ones via a rule. */
function AssignBusiness({ item, current, entities, onDone }: { item: RecurringItem; current: Entity | null; entities: Entity[]; onDone: () => void }) {
  const [future, setFuture] = useState(true);
  const [busy, setBusy] = useState(false);
  const assign = async (slug: string, close: () => void) => {
    close();
    setBusy(true);
    try {
      const r = await api<{ transactions: number; updated: number; rule: { created: boolean } | null }>("/recurring/assign", { body: { key: item.key, entity: slug, future } });
      const name = entities.find((e) => e.slug === slug)?.name ?? slug;
      toast(`${item.payee}: ${r.updated ? `${r.updated} of ${r.transactions} transactions` : "all transactions"} tagged ${name}${r.rule ? "; future charges too" : ""}`);
      onDone();
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <CellMenu
      label={`Business for ${item.payee}`}
      width={290}
      value={
        busy ? (
          <span class="muted small">Tagging…</span>
        ) : item.entity_mixed ? (
          <span class="business-tag mixed">Mixed</span>
        ) : current ? (
          <span class="business-tag" style={businessStyle(current.slug, current.color)}>
            {current.type === "personal" ? "👤" : <Icon.folder />} {current.name}
          </span>
        ) : (
          <span class="muted small">Choose…</span>
        )
      }
    >
      {(close) => (
        <>
          <div class="menu-head">
            <strong>Tag {item.payee}</strong>
            <span class="muted tiny">
              Sets the business on all {item.count}+ transactions in this series{item.entity_mixed ? " (they're currently split across businesses)" : ""}.
            </span>
          </div>
          {entities.map((e, k) => (
            <MenuOption index={k} selected={!item.entity_mixed && current?.slug === e.slug} onClick={() => assign(e.slug, close)}>
              <span class="business-icon compact" style={businessStyle(e.slug, e.color)}>
                {e.type === "personal" ? "👤" : <Icon.folder />}
              </span>
              {e.name}
            </MenuOption>
          ))}
          <label class="menu-note switch-row" style={{ margin: "6px 0 0", display: "flex" }}>
            <input type="checkbox" checked={future} onChange={(ev) => setFuture((ev.target as HTMLInputElement).checked)} />
            <span>Also tag future charges from this payee</span>
          </label>
        </>
      )}
    </CellMenu>
  );
}

function Calendar({ items, month, setMonth }: { items: RecurringItem[]; month: string; setMonth: (m: string) => void }) {
  const first = new Date(`${month}-01T00:00:00Z`);
  const lead = (first.getUTCDay() + 6) % 7;
  const days = Number(monthEnd(month).slice(8, 10));
  const byDay = new Map<string, RecurringItem[]>();
  for (const i of items) for (const d of occurrences(i, `${month}-01`, monthEnd(month))) byDay.set(d, [...(byDay.get(d) ?? []), i]);
  // Past days of the current month show what was actually paid.
  for (const i of items) for (const h of i.history) if (h.date.startsWith(month) && h.date < today()) byDay.set(h.date, [...(byDay.get(h.date) ?? []).filter((x) => x.key !== i.key), { ...i, price_cents: h.cents, status: "active" }]);
  const total = [...byDay.values()].flat().filter((i) => i.kind === "expense").reduce((s, i) => s + i.price_cents, 0);
  const t = today();
  return (
    <div class="card">
      <div class="card-head">
        <div class="month-nav">
          <button class="icon-btn" onClick={() => setMonth(monthShift(month, -1))} aria-label="Previous month">
            <span class="flip"><Icon.chevron /></span>
          </button>
          <strong>{monthName(month, { month: "long", year: "numeric" })}</strong>
          <button class="icon-btn" onClick={() => setMonth(monthShift(month, 1))} aria-label="Next month">
            <Icon.chevron />
          </button>
        </div>
        <span class="muted small num">{money(total)} in recurring charges</span>
      </div>
      <div class="cal">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
          <div class="cal-dow">{d}</div>
        ))}
        {Array.from({ length: lead }, () => (
          <div class="cal-day blank" />
        ))}
        {Array.from({ length: days }, (_, k) => {
          const d = `${month}-${String(k + 1).padStart(2, "0")}`;
          const its = byDay.get(d) ?? [];
          return (
            <div class={`cal-day${d === t ? " today" : ""}${d < t ? " past" : ""}`}>
              <span class="cal-n">{k + 1}</span>
              {its.slice(0, 3).map((i) => (
                <span class={`cal-chip ${i.kind}`} title={`${i.payee} · ${money(i.price_cents)}`}>
                  <span aria-hidden>{categoryMeta(i.category).emoji}</span>
                  <span class="cal-chip-name">{i.payee}</span>
                  <span class="num">{money(i.price_cents, true)}</span>
                </span>
              ))}
              {its.length > 3 && <span class="muted tiny">+{its.length - 3} more</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
