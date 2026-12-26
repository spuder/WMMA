/** Building blocks shared by the report pages: ranges, KPI cards, breakdown bars, summaries, charts. */
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { CATEGORY_GROUPS, catEmoji, catLabel, categoryMeta, compact, dayLabel, humanize, money, monthEnd, monthShift, monthStart, store, thisMonth, today, useApi } from "../api";
import { businessStyle, go, useApp } from "../app";
import { Chart, esc, mix, type Theme, useTheme } from "./chart";
import { type Kind, openDrill } from "./drill";
import { Avatar, CatName, CellMenu, Icon, Loading, MenuOption } from "./ui";

// ---- query strings & ranges -------------------------------------------------

/** `?a=1&b=2`, skipping null/undefined/empty values. */
export function qs(params: Record<string, string | number | null | undefined>): string {
  const p = Object.entries(params).filter(([, v]) => v !== null && v !== undefined && v !== "");
  return p.length ? `?${p.map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&")}` : "";
}

export type RangeKey = "month" | "last" | "3m" | "6m" | "ytd" | "12m" | "lastyear" | "all";
export const RANGES: Array<[RangeKey, string]> = [
  ["month", "This month"],
  ["last", "Last month"],
  ["3m", "Last 3 months"],
  ["6m", "Last 6 months"],
  ["ytd", "Year to date"],
  ["12m", "Last 12 months"],
  ["lastyear", "Last year"],
  ["all", "All time"],
];

export function rangeDates(r: RangeKey): { from: string | null; to: string | null; label: string } {
  const m = thisMonth();
  const y = Number(m.slice(0, 4));
  const label = RANGES.find(([k]) => k === r)?.[1] ?? "";
  switch (r) {
    case "month":
      return { from: monthStart(m), to: monthEnd(m), label };
    case "last":
      return { from: monthStart(monthShift(m, -1)), to: monthEnd(monthShift(m, -1)), label };
    case "3m":
      return { from: monthStart(monthShift(m, -2)), to: monthEnd(m), label };
    case "6m":
      return { from: monthStart(monthShift(m, -5)), to: monthEnd(m), label };
    case "ytd":
      return { from: `${y}-01-01`, to: today(), label };
    case "12m":
      return { from: monthStart(monthShift(m, -11)), to: monthEnd(m), label };
    case "lastyear":
      return { from: `${y - 1}-01-01`, to: `${y - 1}-12-31`, label: String(y - 1) };
    case "all":
      return { from: null, to: null, label };
  }
}

/** A remembered per-viewer choice (localStorage), falling back to `initial`. */
export function useStored<T extends string>(key: string, initial: T, allowed?: readonly T[]): [T, (v: T) => void] {
  const saved = store.get(key) as T | null;
  const [v, setV] = useState<T>(saved && (!allowed || allowed.includes(saved)) ? saved : initial);
  return [
    v,
    (n: T) => {
      setV(n);
      store.set(key, n);
    },
  ];
}

export function RangeMenu({ value, onChange }: { value: RangeKey; onChange: (r: RangeKey) => void }) {
  return (
    <CellMenu
      tool
      label="Date range"
      width={220}
      value={
        <>
          <span class="tool-ico"><Icon.calendar /></span>
          {RANGES.find(([k]) => k === value)?.[1]}
        </>
      }
    >
      {(close) =>
        RANGES.map(([k, l], i) => (
          <MenuOption
            index={i}
            selected={k === value}
            onClick={() => {
              onChange(k);
              close();
            }}
          >
            {l}
          </MenuOption>
        ))
      }
    </CellMenu>
  );
}

/** A small segmented control. */
export function Seg<T extends string>({ value, options, onChange, label }: { value: T; options: Array<[T, ComponentChildren]>; onChange: (v: T) => void; label?: string }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map(([k, l]) => (
        <button class={value === k ? "active" : ""} aria-pressed={value === k} onClick={() => onChange(k)}>
          {l}
        </button>
      ))}
    </div>
  );
}

// ---- report filters (business scope + hidden categories) ----------------------

const ENTITIES_KEY = "reports.entities";
const CATS_KEY = "reports.excludeCategories";
const scopeListeners = new Set<() => void>();
function readList(key: string): string[] {
  try {
    const v = JSON.parse(store.get(key) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function writeList(key: string, xs: string[]) {
  store.set(key, xs.length ? JSON.stringify([...new Set(xs)].sort()) : null);
  scopeListeners.forEach((l) => l());
}
// The earlier "untick to exclude" filter; forgotten so nobody is stuck with a hidden filter.
store.set("reports.exclude", null);

/**
 * What the report pages include: the selected businesses (none selected = all,
 * as in Monarch) and the hidden categories. Shared by every report page and
 * remembered in this browser.
 */
export function useScope() {
  const [state, setState] = useState(() => ({ entities: readList(ENTITIES_KEY), cats: readList(CATS_KEY) }));
  useEffect(() => {
    const on = () => setState({ entities: readList(ENTITIES_KEY), cats: readList(CATS_KEY) });
    scopeListeners.add(on);
    return () => {
      scopeListeners.delete(on);
    };
  }, []);
  const { entities, cats } = state;
  const param = entities.length ? entities.join(",") : null;
  const catParam = cats.length ? cats.join(",") : null;
  return {
    /** Selected businesses; empty means all. */
    entities,
    excludeCategories: cats,
    /** The `entities` query parameter (businesses only), or null for all. */
    param,
    /** Query parameters for both filters, to spread into qs(). */
    q: { entities: param, exclude_categories: catParam },
    /** Changes whenever either filter changes (for fetch dependencies). */
    key: `${param ?? ""}|${catParam ?? ""}`,
    set: (xs: string[]) => writeList(ENTITIES_KEY, xs),
    setCategories: (xs: string[]) => writeList(CATS_KEY, xs),
    clear: () => {
      store.set(ENTITIES_KEY, null);
      writeList(CATS_KEY, []);
    },
    keep: (e: string | null) => entities.length === 0 || (e !== null && entities.includes(e)),
    keepCategory: (a: string) => !cats.some((c) => a === c || a.startsWith(`${c}:`)),
  };
}

/** Clear + Filters (categories) + Business, as in Monarch's report toolbar. */
export function ReportFilters({ categories = true, children }: { categories?: boolean; children?: ComponentChildren }) {
  const scope = useScope();
  const active = scope.entities.length > 0 || (categories && scope.excludeCategories.length > 0);
  return (
    <div class="scope">
      {active && (
        <button class="linkbtn" onClick={() => (categories ? scope.clear() : scope.set([]))}>
          Clear
        </button>
      )}
      {children}
      <BusinessFilter />
      {categories && <CategoryFilter />}
    </div>
  );
}

/**
 * Monarch-style "Business" filter: select one or more businesses to show only
 * them ("Mixed" when several); nothing selected shows everything.
 */
export function BusinessFilter() {
  const { entities } = useApp();
  const scope = useScope();
  const sel = new Set(scope.entities.filter((s) => entities.some((e) => e.slug === s)));
  const chosen = entities.filter((e) => sel.has(e.slug));
  const label = chosen.length === 0 ? "Business" : chosen.length === 1 ? chosen[0]!.name : "Mixed";
  const toggle = (slug: string) => scope.set(sel.has(slug) ? [...sel].filter((s) => s !== slug) : [...sel, slug]);
  if (entities.length < 2) return null;
  return (
    <div class={`biz-filter${chosen.length ? " active" : ""}`}>
      <CellMenu
        tool
        label="Businesses in this report"
        width={280}
        value={
          <>
            <span class="tool-ico"><Icon.folder /></span>
            {label}
          </>
        }
      >
        {() => (
          <>
            {entities.map((e, i) => {
              const on = sel.has(e.slug);
              return (
                <button class={`menu-opt biz-opt${on ? " on" : ""}`} style={{ animationDelay: `${i * 18}ms` }} role="menuitemcheckbox" aria-checked={on} onClick={() => toggle(e.slug)}>
                  <span class="business-icon compact" style={businessStyle(e.slug, e.color)}>
                    {e.type === "personal" ? "🏠" : <Icon.folder />}
                  </span>
                  <span class="scope-name">{e.name}</span>
                  {on && (
                    <span class="menu-check">
                      <Icon.check />
                    </span>
                  )}
                </button>
              );
            })}
            <div class="menu-note">{chosen.length === 0 ? "Showing every business. Select one or more to show only those." : `Showing ${chosen.length === 1 ? chosen[0]!.name : `${chosen.length} businesses`} only.`}</div>
          </>
        )}
      </CellMenu>
      {chosen.length > 0 && <span class="biz-dot" aria-label="filtered" />}
    </div>
  );
}

/** "Filters": hide categories (transfers, taxes, a one-off purchase…) from report totals. */
export function CategoryFilter() {
  const { categories } = useApp();
  const scope = useScope();
  const [q, setQ] = useState("");
  const off = new Set(scope.excludeCategories);
  const n = scope.excludeCategories.length;
  const all = [...categories].sort((a, b) => catLabel(a).localeCompare(catLabel(b)));
  const shown = q ? all.filter((c) => catLabel(c).toLowerCase().includes(q.toLowerCase()) || categoryMeta(c).group.toLowerCase().includes(q.toLowerCase())) : all;
  const groups = CATEGORY_GROUPS.map((g) => ({ g, cats: shown.filter((c) => categoryMeta(c).group === g) })).filter((x) => x.cats.length > 0);
  const setOff = (xs: Iterable<string>) => scope.setCategories([...xs]);
  const toggle = (c: string) => {
    const next = new Set(off);
    if (next.has(c)) next.delete(c);
    else next.add(c);
    setOff(next);
  };
  const toggleGroup = (cats: string[]) => {
    const next = new Set(off);
    const allOff = cats.every((c) => next.has(c));
    for (const c of cats) allOff ? next.delete(c) : next.add(c);
    setOff(next);
  };
  return (
    <CellMenu
      tool
      label="Hide categories"
      width={340}
      value={
        <>
          <span class="tool-ico"><Icon.filter /></span>
          Filters
          {n > 0 && <span class="count-badge">{n}</span>}
        </>
      }
    >
      {() => (
        <>
          <div class="search">
            <Icon.search />
            <input class="input" placeholder="Search categories" value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} aria-label="Search categories" />
          </div>
          <div class="menu-head">
            <strong>Show categories</strong>
            <span class="muted tiny">Untick a category to leave it out of totals, charts and recurring.</span>
          </div>
          {groups.length === 0 && <div class="empty small">No categories match</div>}
          {groups.map(({ g, cats }) => {
            const offCount = cats.filter((c) => off.has(c)).length;
            return (
              <div class="cat-filter-group">
                <button class={`menu-opt scope-opt group${offCount < cats.length ? " checked" : ""}`} role="menuitemcheckbox" aria-checked={offCount === 0 ? "true" : offCount === cats.length ? "false" : "mixed"} onClick={() => toggleGroup(cats)}>
                  <span class={`scope-box${offCount === 0 ? " on" : offCount < cats.length ? " mixed" : ""}`}>{offCount === 0 ? <Icon.check /> : offCount < cats.length ? "–" : null}</span>
                  <strong class="scope-name">{g}</strong>
                  <span class="muted tiny">{cats.length - offCount}/{cats.length}</span>
                </button>
                {cats.map((c) => (
                  <button class={`menu-opt scope-opt sub${off.has(c) ? "" : " checked"}`} role="menuitemcheckbox" aria-checked={!off.has(c)} onClick={() => toggle(c)}>
                    <span class={`scope-box${off.has(c) ? "" : " on"}`}>{!off.has(c) && <Icon.check />}</span>
                    <span class="scope-name">
                      <CatName account={c} />
                    </span>
                  </button>
                ))}
              </div>
            );
          })}
          {n > 0 && (
            <div class="menu-note spread">
              <span>{n} hidden</span>
              <button class="linkbtn" style={{ padding: 0, fontSize: 13 }} onClick={() => setOff([])}>
                Show all
              </button>
            </div>
          )}
        </>
      )}
    </CellMenu>
  );
}

// ---- period labels -----------------------------------------------------------

export type Interval = "day" | "week" | "month" | "quarter" | "year";
export function periodLabel(start: string, interval: Interval | "total", long = false): string {
  const d = new Date(`${start}T00:00:00Z`);
  const o = (x: Intl.DateTimeFormatOptions) => d.toLocaleDateString("en-US", { ...x, timeZone: "UTC" });
  switch (interval) {
    case "day":
    case "week":
      return o({ month: "short", day: "numeric", ...(long ? { year: "numeric" } : {}) });
    case "month":
      return long ? o({ month: "long", year: "numeric" }) : o({ month: "short" });
    case "quarter":
      return `Q${Math.floor(d.getUTCMonth() / 3) + 1}${long ? " " : " '"}${long ? d.getUTCFullYear() : String(d.getUTCFullYear()).slice(2)}`;
    case "year":
    case "total":
      return String(d.getUTCFullYear());
  }
}
export const shortDate = (d: string | null) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "—");
export const signed = (cents: number) => `${cents > 0 ? "+" : ""}${money(cents)}`;
export const pct = (n: number | null | undefined, digits = 1) => (n === null || n === undefined || !Number.isFinite(n) ? "—" : `${n.toFixed(digits)}%`);

// ---- KPI & summary cards -------------------------------------------------------

export function Kpis({ items }: { items: Array<{ label: string; value: ComponentChildren; tone?: "in" | "out" | "neg" | ""; onClick?: (() => void) | undefined }> }) {
  return (
    <div class="kpis">
      {items.map((k) => {
        const Tag = k.onClick ? "button" : "div";
        return (
          <Tag class={`card kpi${k.onClick ? " tap" : ""}`} onClick={k.onClick}>
            <div class={`kpi-value num ${k.tone ?? ""}`}>{k.value}</div>
            <div class="kpi-label">{k.label}</div>
          </Tag>
        );
      })}
    </div>
  );
}

export function Summary({ title = "Summary", rows, footer, sub }: { title?: string; rows: Array<[string, ComponentChildren, string?]>; footer?: ComponentChildren; sub?: ComponentChildren }) {
  return (
    <div class="card summary">
      <div class="summary-head">
        <h2>{title}</h2>
      </div>
      {sub && <div class="summary-sub">{sub}</div>}
      <dl>
        {rows.map(([k, v, tone]) => (
          <>
            <dt>{k}</dt>
            <dd class={`num ${tone ?? ""}`}>{v}</dd>
          </>
        ))}
      </dl>
      {footer && <div class="summary-foot">{footer}</div>}
    </div>
  );
}

export function downloadCsv(name: string, rows: Array<Array<string | number | null>>) {
  const esc = (v: string | number | null) => {
    const s = v === null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const blob = new Blob([rows.map((r) => r.map(esc).join(",")).join("\n")], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export const csvMoney = (cents: number) => (cents / 100).toFixed(2);

// ---- breakdown bars ---------------------------------------------------------

export type By = "category" | "group" | "merchant";
export const BY_OPTIONS: Array<[By, string]> = [
  ["category", "Category"],
  ["group", "Group"],
  ["merchant", "Merchant"],
];
export const GROUP_EMOJI: Record<string, string> = {
  Income: "💰",
  "Food & Dining": "🍽️",
  Housing: "🏡",
  "Bills & Utilities": "💡",
  "Auto & Transport": "🚗",
  "Travel & Lifestyle": "✈️",
  Shopping: "🛍️",
  Children: "👶",
  Education: "🏫",
  "Health & Wellness": "💊",
  "Gifts & Donations": "🎁",
  Financial: "🏦",
  Business: "💼",
  Other: "🏷️",
  Transfers: "🔄",
};

/**
 * One colour per category group, so Housing is the same blue in every chart and
 * month. Groups past the eight palette colours get quieter tones of their own.
 */
const GROUP_SLOT: Record<string, number> = { Housing: 0, "Food & Dining": 1, "Health & Wellness": 2, "Travel & Lifestyle": 3, "Bills & Utilities": 4, Shopping: 5, "Auto & Transport": 6, Children: 7 };
const GROUP_EXTRA: Record<string, [light: string, dark: string]> = { Business: ["#a8785a", "#cf9f80"], Financial: ["#7f88a3", "#a0a9c4"], "Gifts & Donations": ["#b3476b", "#dd7f9f"], Education: ["#4a6fa5", "#8db0e0"] };
export function groupColor(group: string, t: Theme): string {
  if (group === "Income") return t.in;
  const slot = GROUP_SLOT[group];
  return slot !== undefined ? t.palette[slot]! : (GROUP_EXTRA[group]?.[t.dark ? 1 : 0] ?? t.palette.at(-1)!);
}
/** A colour per slice: its group's colour, lighter for each further slice from the same group. Income has one group, so it uses the palette in order. */
export function sliceColors(items: Slice[], t: Theme): string[] {
  const seen = new Map<string, number>();
  return items.map((s, i) => {
    if (s.key === "Other") return t.palette.at(-1)!;
    if (s.group === "Income") return [t.in, ...t.palette.filter((_, k) => k !== 2)][i % t.palette.length]!;
    const g = s.group ?? "Other";
    const n = seen.get(g) ?? 0;
    seen.set(g, n + 1);
    return mix(groupColor(g, t), t.surface, Math.min(n * 0.2, 0.6));
  });
}

export interface Slice {
  key: string;
  label: ComponentChildren;
  text: string;
  /** Category (or group / merchant's category) emoji, for charts and tooltips. */
  emoji: string;
  /** Group slices: the categories inside them (for the treemap). */
  children?: Slice[];
  cents: number;
  count?: number;
  account?: string;
  merchant?: boolean;
  /** Category group, which decides the colour. */
  group?: string;
}

/** Turn an overview kind into slices by category, group or merchant. */
export function slices(kind: { categories: Array<{ account: string; cents: number; count: number }>; merchants: Array<{ name: string; cents: number; count: number; category: string | null }> }, by: By): Slice[] {
  if (by === "merchant")
    return kind.merchants.map((m) => ({
      key: m.name,
      text: m.name,
      emoji: m.category ? categoryMeta(m.category).emoji : "🏷️",
      merchant: true,
      ...(m.category ? { group: categoryMeta(m.category).group } : {}),
      cents: m.cents,
      count: m.count,
      label: (
        <span class="catname">
          <span class="merchant-dot" aria-hidden>{m.category ? categoryMeta(m.category).emoji : "🏷️"}</span>
          <span class="catname-text">{m.name}</span>
        </span>
      ),
    }));
  const cats = kind.categories.map((c): Slice => ({ key: c.account, account: c.account, group: categoryMeta(c.account).group, text: catLabel(c.account), emoji: categoryMeta(c.account).emoji, cents: c.cents, count: c.count, label: <CatName account={c.account} /> }));
  if (by === "group") {
    const g = new Map<string, Slice[]>();
    for (const c of cats) {
      const k = categoryMeta(c.account!).group;
      g.set(k, [...(g.get(k) ?? []), c]);
    }
    return [...g]
      .map(([k, children]) => ({ k, children, cents: children.reduce((s, c) => s + c.cents, 0) }))
      .sort((a, b) => b.cents - a.cents)
      .map(({ k, children, cents }) => ({
        key: k,
        group: k,
        text: k,
        emoji: GROUP_EMOJI[k] ?? "🏷️",
        cents,
        children,
        label: (
          <span class="catname">
            <span class="cat-emoji" aria-hidden>{GROUP_EMOJI[k] ?? "🏷️"}</span>
            <span class="catname-text">{k}</span>
          </span>
        ),
      }));
  }
  return cats;
}

/** Monarch-style filled bars: each row's tint width is its share of the largest row. */
export function BarList({ items, tone, limit = 12, onPick }: { items: Slice[]; tone: "in" | "out"; limit?: number; onPick?: (s: Slice) => void }) {
  const [all, setAll] = useState(false);
  if (items.length === 0) return <div class="empty small">Nothing in this period</div>;
  const total = items.reduce((s, i) => s + Math.max(0, i.cents), 0) || 1;
  const max = Math.max(1, ...items.map((i) => i.cents));
  const shown = all ? items : items.slice(0, limit);
  return (
    <div class="barlist">
      {shown.map((i) => (
        <button class={`barrow ${tone}`} onClick={() => onPick?.(i)} disabled={!onPick} title={i.text}>
          <span class="barfill" style={{ width: `${Math.max(1.5, (Math.max(0, i.cents) / max) * 100)}%` }} />
          <span class="barlabel">{i.label}</span>
          <span class="barvalue num">
            {money(i.cents)} <span class="muted">({((i.cents / total) * 100).toFixed(1)}%)</span>
          </span>
        </button>
      ))}
      {items.length > limit && (
        <button class="linkbtn" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      )}
    </div>
  );
}

export interface Period {
  from: string;
  to: string;
  q?: Record<string, string | null | undefined>;
}
/** Open the drill-down drawer on a slice of a report's period. */
export function openSlice(s: Slice, kind: Kind, p: Period) {
  const accounts = s.account ? [s.account] : s.children?.flatMap((c) => (c.account ? [c.account] : []));
  if (!s.merchant && !accounts?.length) return;
  openDrill({ kind, title: s.text, emoji: s.emoji, from: p.from, to: p.to, ...(p.q ? { q: p.q } : {}), ...(s.merchant ? { merchant: s.text } : { accounts: accounts! }) });
}
/** All income or all spending in a period. */
export const openTotal = (kind: Kind, p: Period) => openDrill({ kind, title: kind === "income" ? "Income" : "Spending", from: p.from, to: p.to, ...(p.q ? { q: p.q } : {}) });

// ---- charts -----------------------------------------------------------------

export const axis = (t: Theme) => ({
  axisLine: { lineStyle: { color: t.line } },
  axisTick: { show: false },
  axisLabel: { color: t.muted, fontSize: 11.5 },
});
export const valueAxis = (t: Theme) => ({
  type: "value" as const,
  splitLine: { lineStyle: { color: t.line } },
  axisLabel: { color: t.muted, fontSize: 11.5, formatter: (v: number) => compact(v) },
});

export interface FlowPeriod {
  start: string;
  end: string;
  income_cents: number;
  expenses_cents: number;
  net_cents: number;
}

/** Income up, expenses down, net as a line. Click a period to select it; `kind` says which side of zero was clicked. */
export function FlowBars({ periods, interval, selected, onSelect, height = "chart tall" }: { periods: FlowPeriod[]; interval: Interval; selected?: number | null; onSelect?: (i: number, kind: Kind) => void; height?: string }) {
  const option = useCallback(
    (t: Theme) => {
      const fade = (i: number, c: string) => (selected === null || selected === undefined || selected === i ? c : `${c}55`);
      return {
        grid: { left: 4, right: 10, top: periods.some((p, i) => i > 0 && p.start.slice(0, 4) !== periods[i - 1]!.start.slice(0, 4)) && interval !== "year" ? 30 : 16, bottom: 0, containLabel: true },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow", shadowStyle: { color: `${t.muted}14` } },
          formatter: (ps: any[]) => {
            const p = periods[ps[0]?.dataIndex ?? 0];
            if (!p) return "";
            const rate = p.income_cents > 0 ? Math.max(0, p.net_cents / p.income_cents) * 100 : 0;
            const row = (dot: string, k: string, v: string) => `<div style="display:flex;justify-content:space-between;gap:24px"><span><span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:${dot};margin-right:6px"></span>${k}</span><b>${v}</b></div>`;
            return `<div style="font-weight:700;margin-bottom:6px">${periodLabel(p.start, interval, true)}</div>${row(t.in, "Income", money(p.income_cents))}${row(t.out, "Expenses", money(p.expenses_cents))}${row(t.ink, "Net income", money(p.net_cents))}${row(t.muted, "Savings rate", `${rate.toFixed(0)}%`)}`;
          },
        },
        xAxis: { type: "category", data: periods.map((p) => periodLabel(p.start, interval)), ...axis(t) },
        yAxis: valueAxis(t),
        series: [
          { name: "Income", type: "bar", stack: "flow", barMaxWidth: 42, data: periods.map((p, i) => ({ value: p.income_cents, itemStyle: { color: fade(i, t.in), borderRadius: [5, 5, 0, 0] } })) },
          { name: "Expenses", type: "bar", stack: "flow", barMaxWidth: 42, data: periods.map((p, i) => ({ value: -p.expenses_cents, itemStyle: { color: fade(i, t.out), borderRadius: [0, 0, 5, 5] } })) },
          {
            name: "Net",
            type: "line",
            data: periods.map((p) => p.net_cents),
            symbol: "circle",
            symbolSize: 5,
            lineStyle: { width: 2.2, color: t.ink },
            itemStyle: { color: t.ink },
            z: 5,
            // Year dividers like Monarch's "← 2025 | 2026 →".
            markLine:
              interval === "year"
                ? undefined
                : {
                    silent: true,
                    symbol: "none",
                    lineStyle: { color: t.line, type: "solid", width: 1 },
                    label: { position: "end", color: t.muted, fontSize: 11, formatter: (m: any) => `← ${Number(m.name) - 1}   ${m.name} →` },
                    data: periods.flatMap((p, i) => (i > 0 && p.start.slice(0, 4) !== periods[i - 1]!.start.slice(0, 4) ? [{ xAxis: i - 0.5, name: p.start.slice(0, 4) }] : [])),
                  },
          },
        ],
      };
    },
    [periods, interval, selected],
  );
  return <Chart option={option} class={height} label="Income and expenses per period" onBand={onSelect ? (i, y) => periods[i] && onSelect(i, y < 0 ? "expense" : "income") : undefined} />;
}

/**
 * Money flow: income categories -> income (or each business) -> category groups
 * -> categories. Hover traces a path; click any node or band to drill in.
 */
export function MoneyFlow({ data, split = false, detail = true, p, height = "chart xtall" }: { data: any; split?: boolean; detail?: boolean; p: Period; height?: string }) {
  const { entities } = useApp();
  const nodes: Array<{ id: string; label: string; cents: number; color: (t: Theme) => string; open?: (() => void) | undefined }> = [];
  const links = new Map<string, { source: string; target: string; value: number; open?: (() => void) | undefined }>();
  const link = (source: string, target: string, value: number, open?: (() => void) | undefined) => {
    if (value <= 0) return;
    const k = `${source}>${target}`;
    const l = links.get(k);
    links.set(k, { source, target, value: (l?.value ?? 0) + value, open });
  };
  const forEntity = (e: string | null): Period => (split && e ? { ...p, q: { ...p.q, entity: e } } : p);
  /** Money without a business can't be drilled into separately once the chart is split. */
  const can = (e: string | null, open: () => void) => (split && !e ? undefined : open);
  type Row = { entity: string | null; account: string; cents: number };
  const flat = (kind: any): Row[] => (split ? kind.by_entity : kind.categories.map((c: any) => ({ entity: null, account: c.account, cents: c.cents }))).filter((r: Row) => r.cents > 0);
  const inc = flat(data.income);
  const exp = flat(data.expenses);
  const totalIn = inc.reduce((s, r) => s + r.cents, 0);
  const totalOut = exp.reduce((s, r) => s + r.cents, 0);
  const total = Math.max(totalIn, totalOut, 1);
  const hub = (e: string | null) => (split ? `e:${e ?? ""}` : "hub");
  const cat = (account: string): Slice => ({ key: account, account, text: catLabel(account), emoji: catEmoji(account), cents: 0, label: "" });

  for (const r of inc) {
    const id = `i:${split ? r.entity : ""}:${r.account}`;
    const open = can(r.entity, () => openSlice(cat(r.account), "income", forEntity(r.entity)));
    nodes.push({ id, label: `${catEmoji(r.account)} ${catLabel(r.account)}`, cents: r.cents, color: (t) => t.in, open });
    link(id, hub(r.entity), r.cents, open);
  }
  const hubs = [...new Set([...inc, ...exp].map((r) => r.entity))];
  for (const e of hubs) {
    const ent = entities.find((x) => x.slug === e);
    const i = inc.filter((r) => r.entity === e).reduce((s, r) => s + r.cents, 0);
    const o = exp.filter((r) => r.entity === e).reduce((s, r) => s + r.cents, 0);
    nodes.push({ id: hub(e), label: split ? (ent?.name ?? "No business") : "Income", cents: Math.max(i, o), color: (t) => (split && ent ? businessStyle(ent.slug, ent.color).color! : t.accent), open: can(e, () => openTotal(i >= o ? "income" : "expense", forEntity(e))) });
    if (i > o) link(hub(e), "saved", i - o);
    if (o > i) link("short", hub(e), o - i);
  }
  const saved = [...links.values()].filter((l) => l.target === "saved").reduce((s, l) => s + l.value, 0);
  const short = [...links.values()].filter((l) => l.source === "short").reduce((s, l) => s + l.value, 0);
  if (saved) nodes.push({ id: "saved", label: "🌱 Saved", cents: saved, color: (t) => t.in });
  if (short) nodes.push({ id: "short", label: "From savings", cents: short, color: (t) => t.muted });

  const groups = new Map<string, Map<string, number>>();
  for (const r of exp) {
    const g = categoryMeta(r.account).group;
    const m = groups.get(g) ?? new Map<string, number>();
    m.set(r.account, (m.get(r.account) ?? 0) + r.cents);
    groups.set(g, m);
  }
  const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  for (const [g, m] of [...groups].sort((a, b) => sum(b[1]) - sum(a[1]))) {
    const slice = (accounts: string[]): Slice => ({ key: g, text: g, emoji: GROUP_EMOJI[g] ?? "🏷️", cents: 0, label: "", children: accounts.map(cat) });
    const accounts = [...m.keys()];
    nodes.push({ id: `g:${g}`, label: `${GROUP_EMOJI[g] ?? "🏷️"} ${g}`, cents: sum(m), color: (t) => groupColor(g, t), open: () => openSlice(slice(accounts), "expense", p) });
    for (const e of hubs) {
      const own = exp.filter((r) => r.entity === e && m.has(r.account));
      link(hub(e), `g:${g}`, own.reduce((s, r) => s + r.cents, 0), can(e, () => openSlice(slice(own.map((r) => r.account)), "expense", forEntity(e))));
    }
    if (!detail || (m.size === 1 && accounts[0] && catLabel(accounts[0]) === g)) continue;
    // Slivers too thin to label are folded together within their group.
    const ranked = [...m].sort((a, b) => b[1] - a[1]);
    const big = ranked.filter(([, c], i) => c / total > 0.012 || i === 0);
    const rest = ranked.slice(big.length);
    for (const [a, c] of big) {
      const open = () => openSlice(cat(a), "expense", p);
      nodes.push({ id: `c:${a}`, label: `${catEmoji(a)} ${catLabel(a)}`, cents: c, color: (t) => mix(groupColor(g, t), t.surface, 0.15), open });
      link(`g:${g}`, `c:${a}`, c, open);
    }
    if (rest.length) {
      const c = rest.reduce((s, [, v]) => s + v, 0);
      const open = () => openSlice({ ...slice(rest.map(([a]) => a)), text: `Smaller ${g}` }, "expense", p);
      nodes.push({ id: `r:${g}`, label: rest.length === 1 ? `${catEmoji(rest[0]![0])} ${catLabel(rest[0]![0])}` : `${rest.length} smaller`, cents: c, color: (t) => mix(groupColor(g, t), t.surface, 0.45), open });
      link(`g:${g}`, `r:${g}`, c, open);
    }
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const option = useCallback(
    (t: Theme) => ({
      tooltip: {
        trigger: "item",
        formatter: (x: any) => {
          const name = x.dataType === "edge" ? `${byId.get(x.data.source)?.label} → ${byId.get(x.data.target)?.label}` : (byId.get(x.name)?.label ?? "");
          return `<b>${money(x.value)}</b> <span style="opacity:.7">${((x.value / total) * 100).toFixed(1)}%</span><br>${esc(name)}`;
        },
      },
      series: [
        {
          type: "sankey",
          left: 2,
          // Room for the last column's labels outside the chart, clear of the ribbons.
          right: detail ? 232 : 146,
          top: 8,
          bottom: 8,
          nodeWidth: 12,
          nodeGap: detail ? 12 : 14,
          draggable: false,
          layoutIterations: 32,
          emphasis: { focus: "trajectory" },
          blur: { itemStyle: { opacity: 0.18 }, lineStyle: { opacity: 0.05 }, label: { opacity: 0.25 } },
          lineStyle: { color: "gradient", curveness: 0.5, opacity: t.dark ? 0.35 : 0.28 },
          label: { color: t.ink, fontSize: 12, rich: { v: { color: t.muted, fontSize: 11.5 } } },
          data: nodes.map((n) => ({ name: n.id, itemStyle: { color: n.color(t), borderWidth: 0, borderRadius: 3 }, label: { show: detail || n.id !== "hub" && !(n.id.startsWith("i:") && n.cents / total < 0.06), position: "right", formatter: `${n.label.replace(/[{}|]/g, "")}  {v|${compact(n.cents)}}` } })),
          links: [...links.values()].map(({ open: _o, ...l }) => l),
        },
      ],
    }),
    [data, split, detail, entities],
  );
  if (!links.size) return <div class="empty">No income or spending in this period</div>;
  return <Chart option={option} class={height} label="Money flow from income to spending categories" onClick={(x) => (x.dataType === "edge" ? links.get(`${x.data.source}>${x.data.target}`)?.open?.() : byId.get(x.name)?.open?.())} />;
}

/** True when the viewport is phone-sized (tracks rotation and resizing). */
export function usePhone(): boolean {
  const mq = matchMedia("(max-width: 699.98px)");
  const [phone, set] = useState(mq.matches);
  useEffect(() => {
    const on = () => set(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

/** The money-flow chart for a report's period, fetched with the report's filters. */
export function FlowSankey({ from, to, split = false }: { from: string | null; to: string | null; split?: boolean }) {
  const scope = useScope();
  const phone = usePhone();
  const { data } = useApi(`/reports/overview${qs({ from, to, ...scope.q })}`, [scope.key, from, to]);
  if (!data) return <Loading h={460} />;
  return <MoneyFlow data={data} split={split} detail={!phone} p={{ from: data.from, to: data.to, q: scope.q }} height={split || !phone ? "chart xxtall" : "chart xtall"} />;
}

const share = (cents: number, total: number) => (total ? ((cents / total) * 100).toFixed(1) : "0.0");
const tipRow = (color: string, name: string, cents: number, total: number) =>
  `<div style="display:flex;gap:8px;align-items:flex-start"><span style="width:9px;height:9px;border-radius:5px;background:${color};margin-top:5px"></span><div><div style="font-weight:650">${esc(name)}</div><div>${money(cents)} (${share(cents, total)}%)</div></div></div>`;

/** Donut with a Monarch-style legend grid beside it. Slices and legend entries highlight each other and drill in. */
export function Donut({ items, total, label, onPick }: { items: Slice[]; total: number; label: string; onPick?: (s: Slice) => void }) {
  const theme = useTheme();
  const [all, setAll] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [lit, setLit] = useState<number | null>(null);
  const top = items.slice(0, 11);
  const tail = items.slice(11);
  const rest = tail.reduce((s, i) => s + i.cents, 0);
  const data: Slice[] = rest > 0 ? [...top, { key: "Other", text: "Everything else", emoji: "…", cents: rest, label: "Everything else", ...(tail[0]?.merchant ? {} : { children: tail.flatMap((x) => x.children ?? [x]) }) }] : top;
  const colors = theme ? sliceColors(data, theme) : [];
  const allColors = theme ? sliceColors(items, theme) : [];
  const option = useCallback(
    (t: Theme) => {
      const cs = sliceColors(data, t);
      return {
        tooltip: { trigger: "item", formatter: (p: any) => tipRow(p.color, p.name, p.value, total) },
        series: [
          {
            type: "pie",
            radius: ["66%", "90%"],
            padAngle: 1,
            cursor: onPick ? "pointer" : "default",
            itemStyle: { borderRadius: 4, borderColor: t.surface, borderWidth: 1 },
            label: { show: false },
            emphasis: { scaleSize: 7, focus: "self" },
            blur: { itemStyle: { opacity: 0.35 } },
            data: data.map((s, i) => ({ name: `${s.emoji} ${s.text}`, value: Math.max(0, s.cents), itemStyle: { color: cs[i] } })),
          },
        ],
      };
    },
    [items, total],
  );
  if (items.length === 0) return <div class="empty">Nothing in this period</div>;
  const focus = hover === null ? null : data[hover];
  const legend = all ? items : data;
  return (
    <div class="donut-wrap">
      <div class="donut">
        <Chart option={option} class="chart donut-chart" label={`${label} by category`} highlight={lit} onHover={setHover} onClick={onPick ? (p) => data[p.dataIndex] && onPick(data[p.dataIndex]!) : undefined} />
        <div class="donut-center">
          <div class="donut-total">{money(focus ? focus.cents : total)}</div>
          <div class="muted small">{focus ? `${focus.text} · ${share(focus.cents, total)}%` : label}</div>
        </div>
      </div>
      <div class="legend-side">
        <div class="legend-grid">
          {legend.map((s, i) => (
            <button class={`legend-item${hover === i && !all ? " on" : ""}`} disabled={!onPick} onClick={() => onPick?.(s)} onMouseEnter={() => !all && setLit(i)} onMouseLeave={() => setLit(null)} onFocus={() => !all && setLit(i)} onBlur={() => setLit(null)}>
              <span class="legend-dot" style={{ background: (all ? allColors : colors)[i] }} />
              <span class="legend-text">
                <span class="legend-name">{s.label}</span>
                <span class="num legend-amt">
                  {money(s.cents)} <span class="muted">({share(s.cents, total)}%)</span>
                </span>
              </span>
            </button>
          ))}
        </div>
        {tail.length > 0 && (
          <button class="linkbtn" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : `Show all ${items.length}`}
          </button>
        )}
      </div>
    </div>
  );
}

/** Proportional rectangles; by group, each group holds its categories. */
export function Treemap({ items, total, onPick }: { items: Slice[]; total: number; onPick?: (s: Slice) => void }) {
  const byKey = new Map<string, Slice>(items.flatMap((s) => [[s.key, s] as const, ...(s.children ?? []).map((c) => [c.key, c] as const)]));
  const option = useCallback(
    (t: Theme) => {
      const colors = sliceColors(items, t);
      const node = (s: Slice, i: number, depth = 0): any => ({
        id: s.key,
        name: `${s.emoji} ${s.text}`,
        value: Math.max(0, s.cents),
        ...(depth === 0 ? { itemStyle: { color: colors[i] } } : {}),
        ...(s.children ? { children: s.children.map((c, k) => node(c, k, depth + 1)) } : {}),
      });
      return {
        tooltip: { formatter: (p: any) => tipRow(p.color, p.name, p.value, total) },
        series: [
          {
            type: "treemap",
            roam: false,
            nodeClick: false,
            breadcrumb: { show: false },
            left: 0,
            right: 0,
            top: 0,
            bottom: 0,
            itemStyle: { borderColor: t.surface, borderWidth: 2, gapWidth: 2, borderRadius: 6 },
            upperLabel: { show: items.some((s) => s.children), height: 24, color: "#fff", fontWeight: 650, formatter: (p: any) => `${p.name}  ${compact(p.value)}` },
            levels: [{ itemStyle: { gapWidth: 3 } }, { colorSaturation: [0.35, 0.6], itemStyle: { gapWidth: 1, borderColorSaturation: 0.6 } }],
            label: { color: "#fff", fontSize: 12.5, fontWeight: 600, overflow: "truncate", formatter: (p: any) => `${p.name}\n${money(p.value)} (${share(p.value, total)}%)`, lineHeight: 17 },
            data: items.map((s, i) => node(s, i)).filter((n) => n.value > 0),
          },
        ],
      };
    },
    [items, total],
  );
  if (items.length === 0) return <div class="empty">Nothing in this period</div>;
  return <Chart option={option} class="chart xtall" label="Spending as proportional rectangles" onClick={onPick ? (p) => byKey.has(p.data?.id) && onPick(byKey.get(p.data.id)!) : undefined} />;
}

// ---- chart type & grouping menus -----------------------------------------------

export type ChartKind = "pie" | "breakdown" | "treemap" | "trend" | "sankey";
const THUMB = {
  pie: (
    <svg viewBox="0 0 40 40">
      <circle cx="20" cy="20" r="14" fill="none" stroke="#b9e6ef" stroke-width="7" />
      <path d="M20 6a14 14 0 0 1 13.4 10" fill="none" stroke="#f9c9c9" stroke-width="7" />
      <path d="M33.4 16A14 14 0 0 1 26 32.6" fill="none" stroke="#cdd8fb" stroke-width="7" />
      <path d="M8 26A14 14 0 0 1 9 12" fill="none" stroke="#cdeedd" stroke-width="7" />
    </svg>
  ),
  breakdown: (
    <svg viewBox="0 0 60 40">
      <rect x="2" y="4" width="54" height="6" rx="2" fill="#cdeedd" />
      <rect x="2" y="13" width="34" height="6" rx="2" fill="#cdeedd" />
      <rect x="2" y="22" width="40" height="6" rx="2" fill="#f9c9c9" />
      <rect x="2" y="31" width="26" height="6" rx="2" fill="#f9c9c9" />
    </svg>
  ),
  treemap: (
    <svg viewBox="0 0 60 40">
      <rect x="2" y="2" width="30" height="36" rx="2" fill="#b9e6ef" />
      <rect x="34" y="2" width="24" height="16" rx="2" fill="#fbe39a" />
      <rect x="34" y="20" width="11" height="18" rx="2" fill="#f9c9c9" />
      <rect x="47" y="20" width="11" height="18" rx="2" fill="#cdeedd" />
    </svg>
  ),
  trend: (
    <svg viewBox="0 0 60 40">
      <rect x="6" y="14" width="9" height="24" rx="1.5" fill="#cdeedd" />
      <rect x="18" y="20" width="9" height="18" rx="1.5" fill="#f9c9c9" />
      <rect x="32" y="6" width="9" height="32" rx="1.5" fill="#cdeedd" />
      <rect x="44" y="18" width="9" height="20" rx="1.5" fill="#f9c9c9" />
      <path d="M8 30 30 22 52 14" fill="none" stroke="#9aa0a6" stroke-width="1.5" />
    </svg>
  ),
  sankey: (
    <svg viewBox="0 0 60 40">
      <rect x="2" y="6" width="5" height="28" rx="1.5" fill="#9fd9b9" />
      <rect x="53" y="2" width="5" height="12" rx="1.5" fill="#f4a9a9" />
      <rect x="53" y="17" width="5" height="9" rx="1.5" fill="#f4a9a9" />
      <rect x="53" y="29" width="5" height="9" rx="1.5" fill="#b9e6ef" />
      <path d="M7 8C30 8 30 4 53 4v8C30 12 30 18 7 18z" fill="#f9c9c980" />
      <path d="M7 18C30 18 30 19 53 19v5C30 24 30 25 7 25z" fill="#f9c9c980" />
      <path d="M7 25C30 25 30 31 53 31v5C30 36 30 33 7 33z" fill="#b9e6ef80" />
    </svg>
  ),
};
function chartInfo(k: ChartKind, noun: string): [string, string] {
  switch (k) {
    case "pie":
      return ["Pie", `Your ${noun} breakdown at a glance`];
    case "breakdown":
      return ["Breakdown", noun === "income" ? "Income streams, biggest to smallest" : "Expenses, biggest to smallest"];
    case "treemap":
      return ["Treemap", "Proportional category breakdown"];
    case "trend":
      return ["Trend bars", noun === "cash flow" ? "Income and expenses over time" : noun === "income" ? "Your income over time" : "Your spending behavior over time"];
    case "sankey":
      return ["Sankey", "Where money comes from and where it goes"];
  }
}

/** Monarch's chart picker: a thumbnail, a name and what each chart is for. */
export function ChartMenu({ value, options, onChange, noun = "expense" }: { value: ChartKind; options: ChartKind[]; onChange: (k: ChartKind) => void; noun?: string }) {
  return (
    <CellMenu
      tool
      label="Chart type"
      width={330}
      value={
        <>
          <span class="chart-thumb small">{THUMB[value]}</span>
          {chartInfo(value, noun)[0]}
        </>
      }
    >
      {(close) =>
        options.map((k, i) => {
          const [name, desc] = chartInfo(k, noun);
          return (
            <button
              class={`chart-opt${k === value ? " on" : ""}`}
              style={{ animationDelay: `${i * 22}ms` }}
              aria-pressed={k === value}
              onClick={() => {
                onChange(k);
                close();
              }}
            >
              <span class="chart-thumb">{THUMB[k]}</span>
              <span>
                <strong>{name}</strong>
                <span class="muted small">{desc}</span>
              </span>
            </button>
          );
        })
      }
    </CellMenu>
  );
}

/** A plain toolbar dropdown (Monarch's "Monthly ▾", "Grouped ▾"). */
export function PickMenu<T extends string>({ value, options, onChange, label, width = 200 }: { value: T; options: Array<[T, string]>; onChange: (v: T) => void; label: string; width?: number }) {
  return (
    <CellMenu tool label={label} width={width} value={<>{options.find(([k]) => k === value)?.[1] ?? value}</>}>
      {(close) =>
        options.map(([k, l], i) => (
          <MenuOption
            index={i}
            selected={k === value}
            onClick={() => {
              onChange(k);
              close();
            }}
          >
            {l}
          </MenuOption>
        ))
      }
    </CellMenu>
  );
}

/** Monarch's chart card top: the title, then a toolbar row (chart picker left, options right) over a divider. */
export function ChartCardHead({ title, sub, left, right }: { title: ComponentChildren; sub?: ComponentChildren; left?: ComponentChildren; right?: ComponentChildren }) {
  return (
    <div class="chart-head">
      <div class="chart-title">
        <h2>{title}</h2>
        {sub && <span class="muted small">{sub}</span>}
      </div>
      {(left || right) && (
        <div class="chart-toolbar">
          <div class="row wrap">{left}</div>
          <div class="row wrap chart-toolbar-right">{right}</div>
        </div>
      )}
    </div>
  );
}

export function ByMenu({ value, onChange }: { value: By; onChange: (b: By) => void }) {
  return (
    <CellMenu tool label="Group by" width={200} value={<>By {value}</>}>
      {(close) =>
        BY_OPTIONS.map(([k, l], i) => (
          <MenuOption
            index={i}
            selected={k === value}
            onClick={() => {
              onChange(k);
              close();
            }}
          >
            By {l.toLowerCase()}
          </MenuOption>
        ))
      }
    </CellMenu>
  );
}

/** Stacked bars of the top categories per period. */
export function StackBars({ periods, interval, stack, tone, onPick }: { periods: FlowPeriod[]; interval: Interval; stack: { keys: string[]; values: number[][] }; tone: "in" | "out"; onPick?: (account: string | null, period: FlowPeriod) => void }) {
  const option = useCallback(
    (t: Theme) => ({
      grid: { left: 4, right: 10, top: 40, bottom: 0, containLabel: true },
      legend: { type: "scroll", top: 0, left: 0, itemWidth: 10, itemHeight: 10, icon: "circle", textStyle: { color: t.muted } },
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" }, valueFormatter: (v: number) => money(v) },
      xAxis: { type: "category", data: periods.map((p) => periodLabel(p.start, interval)), ...axis(t) },
      yAxis: valueAxis(t),
      series: stack.keys.map((k, i) => ({
        name: k === "Other" ? "Other" : `${categoryMeta(k).emoji} ${catLabel(k)}`,
        cursor: onPick ? "pointer" : "default",
        emphasis: { focus: "series" },
        type: "bar",
        stack: "s",
        barMaxWidth: 42,
        data: stack.values[i],
        itemStyle: { borderRadius: i === stack.keys.length - 1 ? [5, 5, 0, 0] : 0, color: sliceColors(stack.keys.map((x) => ({ key: x, group: x === "Other" ? "Other" : categoryMeta(x).group, text: x, emoji: "", cents: 0, label: "" })), t)[i], borderColor: t.surface, borderWidth: 1 },
      })),
    }),
    [periods, stack, tone],
  );
  return <Chart option={option} class="chart tall" label="Top categories per period" onClick={onPick ? (p) => onPick(stack.keys[p.seriesIndex] === "Other" ? null : (stack.keys[p.seriesIndex] ?? null), periods[p.dataIndex]!) : undefined} />;
}

/** Tiny line for account rows. */
export function Spark({ values, tone }: { values: number[]; tone?: "in" | "out" | undefined }) {
  if (values.length < 2) return <svg class="spark" />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(1)},${(28 - ((v - min) / span) * 24).toFixed(1)}`).join(" ");
  const up = values.at(-1)! >= values[0]!;
  return (
    <svg class="spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden>
      <polyline points={pts} fill="none" stroke={`var(--${tone ?? (up ? "in" : "out")})`} stroke-width="1.8" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
    </svg>
  );
}

// ---- transactions in a period -------------------------------------------------

/** Recent transactions of one kind in [from, to], grouped by day like Activity. */
type TxSort = "newest" | "oldest" | "largest" | "smallest";
const TX_SORTS: Array<[TxSort, string]> = [
  ["newest", "Date (newest)"],
  ["oldest", "Date (oldest)"],
  ["largest", "Amount (largest)"],
  ["smallest", "Amount (smallest)"],
];
const accountLabel = (a: string) => humanize(a.split(":").pop() ?? a);

/** Transactions of one kind in [from, to], as a card: grouped by day (or a flat list when sorted by amount). */
export function PeriodTransactions({ from, to, kind }: { from: string | null; to: string | null; kind: "income" | "expense" }) {
  const { keep, keepCategory } = useScope();
  const { entities } = useApp();
  const [limit, setLimit] = useState(60);
  const [sort, setSort] = useStored<TxSort>("reports.tx.sort", "newest", TX_SORTS.map(([k]) => k));
  const { data, loading } = useApi(`/transactions${qs({ from, to, limit: 1000 })}`, [from, to]);
  const re = kind === "income" ? /^Income:/ : /^Expenses:/;
  const rows = ((data?.transactions ?? []) as any[])
    .map((t) => {
      const ps = t.postings.filter((p: any) => re.test(p.account) && keep(p.entity) && keepCategory(p.account));
      if (!ps.length) return null;
      const bank = t.postings.find((p: any) => /^(Assets|Liabilities):/.test(p.account));
      return { t, cat: ps[0].account as string, entity: (ps[0].entity ?? t.tags?.entity ?? null) as string | null, account: bank ? accountLabel(bank.account) : "", cents: ps.reduce((s: number, p: any) => s + p.amount_cents, 0) * (kind === "income" ? -1 : 1) };
    })
    .filter((x): x is { t: any; cat: string; entity: string | null; account: string; cents: number } => x !== null);
  if (sort === "oldest") rows.reverse();
  if (sort === "largest") rows.sort((a, b) => b.cents - a.cents);
  if (sort === "smallest") rows.sort((a, b) => a.cents - b.cents);
  const byDate = sort === "newest" || sort === "oldest";
  const groups: Array<[string | null, typeof rows]> = [];
  for (const r of rows.slice(0, limit)) {
    const last = groups.at(-1);
    if (byDate && last && last[0] === r.t.date) last[1].push(r);
    else if (byDate) groups.push([r.t.date, [r]]);
    else if (last) last[1].push(r);
    else groups.push([null, [r]]);
  }
  const Row = ({ r }: { r: (typeof rows)[number] }) => {
    const e = entities.find((x) => x.slug === r.entity);
    return (
      <button class="ptx-row" onClick={() => go(`/transactions?id=${r.t.wmma_id}`)}>
        <span class="ptx-payee">
          <Avatar name={r.t.payee} />
          <span>
            {r.t.payee}
            {!byDate && <span class="ptx-date">{shortDate(r.t.date)}</span>}
          </span>
        </span>
        <span class="ptx-cat hide-sm">
          <CatName account={r.cat} />
        </span>
        <span class="ptx-acct hide-sm">{r.account}</span>
        <span class="ptx-biz hide-sm">
          {e && (
            <span class="business-tag" style={businessStyle(e.slug, e.color)}>
              {e.type === "personal" ? "🏠" : <Icon.folder />} {e.name}
            </span>
          )}
        </span>
        <span class={`num ptx-amt ${kind === "income" ? "in" : ""}`}>{kind === "income" ? `+${money(r.cents)}` : money(r.cents)}</span>
        <span class="muted" style={{ display: "inline-flex" }}>
          <Icon.chevron />
        </span>
      </button>
    );
  };
  return (
    <>
      <div class="ptx-head">
        <h2>Transactions</h2>
        <PickMenu value={sort} options={TX_SORTS} onChange={setSort} label="Sort transactions" width={210} />
      </div>
      {loading || !data ? (
        <Loading h={300} />
      ) : rows.length === 0 ? (
        <div class="empty">No {kind === "income" ? "income" : "spending"} in this period</div>
      ) : (
        <div class="ptx">
          {groups.map(([d, rs]) => (
            <>
              {d && (
                <div class="ptx-day">
                  <span>{shortDate(d)}</span>
                  <span class="num">{kind === "income" ? "+" : ""}{money(rs.reduce((s, r) => s + r.cents, 0))}</span>
                </div>
              )}
              {rs.map((r) => (
                <Row r={r} />
              ))}
            </>
          ))}
          {rows.length > limit && (
            <button class="linkbtn" onClick={() => setLimit(limit + 100)}>
              Show more ({rows.length - limit} left)
            </button>
          )}
        </div>
      )}
    </>
  );
}
