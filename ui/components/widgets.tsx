/** Dashboard widgets. Each takes the month's payload and opens the drill-down drawer from anything that shows a number. */
import type { ComponentChildren } from "preact";
import { useCallback, useState } from "preact/hooks";
import { addDays, catEmoji, catLabel, compact, dayLabel, leaf, money, monthEnd, monthName, monthShift, monthStart, rangeLabel, today, useApi } from "../api";
import { businessStyle, go, useApp } from "../app";
import { type AccountSeries, KIND_GROUPS, SPANS, type Span, spanRange, trimLeading } from "../pages/NetWorth";
import { type Item, occurrences } from "../pages/Recurring";
import { Chart, type Theme, useTheme } from "./chart";
import { openDrill } from "./drill";
import { axis, FlowBars, MoneyFlow, openSlice, openTotal, type Period, periodLabel, pct, qs, Seg, sliceColors, slices, usePhone, useStored, valueAxis } from "./report-kit";
import { Avatar, CatName, ErrorBox, Icon, Loading } from "./ui";

export interface Ctx {
  /** /reports/dashboard for the month. */
  d: any;
  month: string;
  p: Period;
  entity: string | null;
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const running = (xs: number[]) => {
  let s = 0;
  return xs.map((x) => (s += x));
};

export function Card({ title, sub, href, link = "View all", right, children, class: cls = "" }: { title: ComponentChildren; sub?: ComponentChildren; href?: string; link?: string; right?: ComponentChildren; children: ComponentChildren; class?: string }) {
  return (
    <section class={`card w-card ${cls}`}>
      <div class="card-hd">
        <div class="w-title">
          <h2>{title}</h2>
          {sub && <span class="muted small">{sub}</span>}
        </div>
        <div class="w-tools">
          {right}
          {href && (
            <a class="card-link" href={href} aria-label={`${link}: ${typeof title === "string" ? title : ""}`}>
              <span class="hide-sm">{link}</span> <Icon.chevron />
            </a>
          )}
        </div>
      </div>
      {children}
    </section>
  );
}

/** "↑ $350 (10%)", green when the change is good news. */
export function Delta({ now, then, goodUp, whole = true }: { now: number; then: number; goodUp: boolean; whole?: boolean }) {
  const diff = now - then;
  if (diff === 0) return <span class="delta">No change</span>;
  return (
    <span class={`delta ${diff > 0 === goodUp ? "up" : "down"}`}>
      {diff > 0 ? "↑" : "↓"} {money(Math.abs(diff), whole)}
      {then > 0 && ` (${Math.round((Math.abs(diff) / then) * 100)}%)`}
    </span>
  );
}

// ---- insights ----------------------------------------------------------------

export function Insights({ c }: { c: Ctx }) {
  const list: any[] = c.d.insights;
  if (!list.length) return null;
  const byNow = c.d.current ? " by now" : "";
  const view = (i: any): { icon: string; tone: string; head: ComponentChildren; text: ComponentChildren; open: () => void } => {
    const cat = (account: string) => () => openDrill({ kind: "expense", title: catLabel(account), emoji: catEmoji(account), accounts: [account], from: c.p.from, to: c.p.to, ...(c.p.q ? { q: c.p.q } : {}) });
    switch (i.type) {
      case "projection": {
        const over = i.cents - i.typical_cents;
        return { icon: "🔭", tone: over > 0 ? "warn" : "good", head: <>On track to spend {money(i.cents, true)}</>, text: <>{money(Math.abs(over), true)} {over > 0 ? "more" : "less"} than your usual month</>, open: () => openTotal("expense", c.p) };
      }
      case "category_up":
        return { icon: catEmoji(i.account), tone: "warn", head: <>{catLabel(i.account)} is up {money(i.cents - i.typical_cents, true)}</>, text: i.typical_cents > 0 ? <>{money(i.cents, true)}, usually {money(i.typical_cents, true)}{byNow}</> : <>{money(i.cents, true)}, usually nothing{byNow}</>, open: cat(i.account) };
      case "category_down":
        return { icon: catEmoji(i.account), tone: "good", head: <>{catLabel(i.account)} is down {money(i.typical_cents - i.cents, true)}</>, text: <>{money(i.cents, true)}, usually {money(i.typical_cents, true)}{byNow}</>, open: cat(i.account) };
      case "large":
        return { icon: "🔍", tone: "info", head: <>{money(i.cents, true)} at {i.payee}</>, text: <>A typical {catLabel(i.account)} charge is {money(i.typical_cents, true)}</>, open: () => (i.id ? go(`/transactions?id=${i.id}`) : cat(i.account)()) };
      case "price_change":
        return { icon: "📈", tone: "warn", head: <>{i.payee} went up to {money(i.cents)}</>, text: <>From {money(i.prev_cents)}, which adds {money(i.yearly_cents, true)} a year</>, open: () => openDrill({ kind: "expense", title: i.payee, merchant: i.payee, from: c.p.from, to: c.p.to, ...(c.p.q ? { q: c.p.q } : {}) }) };
      case "due_soon":
        return { icon: "🗓️", tone: "info", head: <>{money(i.cents, true)} due in the next 7 days</>, text: i.payees.slice(0, 3).join(", ") + (i.count > 3 ? ` and ${i.count - 3} more` : ""), open: () => go("/recurring") };
      case "uncategorized":
        return { icon: "❓", tone: "info", head: <>{i.count} uncategorized {i.count === 1 ? "transaction" : "transactions"}</>, text: <>{money(i.cents, true)} missing from your categories</>, open: () => go("/review") };
      default:
        return { icon: "🏆", tone: "good", head: <>You saved {pct(i.rate, 0)} in {monthName(i.month, { month: "long" })}</>, text: <>Your best rate in {i.months} months</>, open: () => go(`/?m=${i.month}`) };
    }
  };
  return (
    <div class="insights" role="list" aria-label="Insights">
      {list.map((i) => {
        const v = view(i);
        return (
          <button class={`card insight ${v.tone}`} role="listitem" onClick={v.open}>
            <span class="insight-ico" aria-hidden="true">{v.icon}</span>
            <span class="insight-text">
              <strong>{v.head}</strong>
              <span class="muted small">{v.text}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---- headline numbers -----------------------------------------------------------

export function Headline({ c }: { c: Ctx }) {
  const { overview: o, compare: k, months } = c.d;
  const last12: any[] = months.slice(-12);
  const rate = (m: any) => (m.income_cents > 0 ? Math.max(0, (m.net_cents / m.income_cents) * 100) : 0);
  const prevNet = k.income.prev_total_cents - k.expenses.prev_total_cents;
  const prevRate = k.income.prev_total_cents > 0 ? Math.max(0, (prevNet / k.income.prev_total_cents) * 100) : 0;
  const vs = `vs ${rangeLabel(k.prev_from, k.prev_to).replace(/, \d{4}$/, "")}`;
  const points = Math.round(o.savings_rate - prevRate);
  const tiles: Array<{ label: string; value: string; tone: string; delta: ComponentChildren; bars: number[]; fmt: (v: number) => string; open: () => void; color: string }> = [
    { label: "Income", value: money(o.income.total_cents, true), tone: "in", delta: <Delta now={o.income.total_cents} then={k.income.prev_total_cents} goodUp />, bars: last12.map((m) => m.income_cents), fmt: (v) => money(v, true), open: () => openTotal("income", c.p), color: "var(--in)" },
    { label: "Spending", value: money(o.expenses.total_cents, true), tone: "", delta: <Delta now={o.expenses.total_cents} then={k.expenses.prev_total_cents} goodUp={false} />, bars: last12.map((m) => m.expenses_cents), fmt: (v) => money(v, true), open: () => openTotal("expense", c.p), color: "var(--out)" },
    { label: o.net_cents < 0 ? "Overspent" : "Left over", value: money(Math.abs(o.net_cents), true), tone: o.net_cents < 0 ? "neg" : "", delta: <Delta now={o.net_cents} then={prevNet} goodUp />, bars: last12.map((m) => m.net_cents), fmt: (v) => money(v, true), open: () => go("/cashflow"), color: "var(--c0)" },
    { label: "Savings rate", value: pct(o.savings_rate, 0), tone: "", delta: <span class={`delta ${points === 0 ? "" : points > 0 ? "up" : "down"}`}>{points === 0 ? "No change" : `${points > 0 ? "↑" : "↓"} ${Math.abs(points)} points`}</span>, bars: last12.map(rate), fmt: (v) => pct(v, 0), open: () => go("/reports?tab=cashflow"), color: "var(--c3)" },
  ];
  return (
    <div class="headline">
      {tiles.map((t) => {
        const max = Math.max(1, ...t.bars.map(Math.abs));
        return (
          <button class="card headline-tile" onClick={t.open}>
            <span class="headline-label">{t.label}</span>
            <span class={`headline-value ${t.tone}`}>{t.value}</span>
            <span class="headline-delta">{t.delta} <span class="muted tiny">{vs}</span></span>
            <span class="headline-bars" aria-hidden="true">
              {t.bars.map((v, i) => (
                <i title={`${monthName(last12[i].start.slice(0, 7), { month: "short", year: "numeric" })}: ${t.fmt(v)}`} style={{ height: `${Math.max(4, (Math.abs(v) / max) * 100)}%`, background: v < 0 ? "var(--out)" : t.color, opacity: last12[i].start.slice(0, 7) === c.month ? 1 : 0.32 }} />
              ))}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// ---- spending pace -----------------------------------------------------------------

export function Pace({ c }: { c: Ctx }) {
  const { pace: pc, elapsed_days: elapsed, current } = c.d;
  const [show, setShow] = useStored<"last" | "usual" | "both">("dash.pace", "both", ["last", "usual", "both"]);
  const [hover, setHover] = useState<number | null>(null);
  const mine = running(pc.spent_cents).slice(0, elapsed);
  const last: number[] | null = pc.previous_spent_cents ? running(pc.previous_spent_cents) : null;
  const usual: number[] | null = pc.typical_cumulative_cents;
  const prevName = monthName(pc.previous_month, { month: "long" });
  const thisName = monthName(c.month, { month: "long" });
  const n = pc.days;
  const at = hover === null ? Math.max(0, elapsed - 1) : hover;
  const now = mine[Math.min(at, mine.length - 1)] ?? 0;
  const then = last ? last[Math.min(at, last.length - 1)]! : null;
  const option = useCallback(
    (t: Theme) => {
      const days = Array.from({ length: n }, (_, i) => i + 1);
      const pad = (xs: number[]) => days.map((_, i) => xs[i] ?? null);
      return {
        grid: { left: 4, right: 12, top: 12, bottom: 0, containLabel: true },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "line", lineStyle: { color: t.muted, width: 1 } },
          formatter: (ps: any[]) => {
            const i = ps[0].dataIndex;
            const row = (color: string, k: string, v: number | null | undefined) => (v === null || v === undefined ? "" : `<div style="display:flex;justify-content:space-between;gap:22px"><span><span style="display:inline-block;width:12px;height:3px;border-radius:2px;background:${color};margin-right:7px;vertical-align:middle"></span>${k}</span><b>${money(v, true)}</b></div>`);
            const spent = i < elapsed ? pc.spent_cents[i] : null;
            return `<div style="font-weight:650;margin-bottom:4px">Through day ${i + 1}</div>${row(t.accent, thisName, mine[i])}${show !== "usual" ? row(t.muted, prevName, last?.[i]) : ""}${show !== "last" ? row(t.palette[0]!, "Usual", usual?.[i]) : ""}${spent !== null ? `<div style="opacity:.7;margin-top:4px">${money(spent, true)} on this day</div>` : ""}`;
          },
        },
        xAxis: { type: "category", boundaryGap: false, data: days, ...axis(t), axisLabel: { color: t.muted, fontSize: 11.5, interval: (i: number) => i === 0 || (i + 1) % 5 === 0, formatter: (v: string) => `Day ${v}`, hideOverlap: true } },
        yAxis: { ...valueAxis(t), splitNumber: 4 },
        series: [
          ...(last && show !== "usual" ? [{ name: prevName, type: "line", data: pad(last), symbol: "none", lineStyle: { width: 2, color: t.muted }, itemStyle: { color: t.muted }, z: 2 }] : []),
          ...(usual && show !== "last" ? [{ name: "Usual", type: "line", data: pad(usual), symbol: "none", lineStyle: { width: 2, color: t.palette[0], type: [5, 4] }, itemStyle: { color: t.palette[0] }, z: 1 }] : []),
          {
            name: thisName,
            type: "line",
            data: pad(mine),
            symbol: "circle",
            symbolSize: 9,
            showSymbol: true,
            showAllSymbol: true,
            itemStyle: { color: t.accent, borderColor: t.surface, borderWidth: 2 },
            symbolKeepAspect: true,
            lineStyle: { width: 2.6, color: t.accent },
            areaStyle: { color: { type: "linear", x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: `${t.accent}38` }, { offset: 1, color: `${t.accent}00` }] } },
            z: 5,
          },
        ].map((s: any) => (s.symbol === "circle" ? { ...s, symbolSize: (_v: any, p: any) => (p.dataIndex === elapsed - 1 ? 9 : 0) } : s)),
      };
    },
    [c.d, show],
  );
  return (
    <Card
      title="Spending"
      sub={hover === null ? (current ? "this month so far" : `in ${thisName}`) : `through ${monthName(c.month)} ${Math.min(at, elapsed - 1) + 1}`}
      href={`#/reports?tab=spending`}
      right={last || usual ? <Seg value={show} onChange={setShow} label="Compare with" options={[["last", prevName.slice(0, 3)], ["usual", "Usual"], ["both", "Both"]]} /> : null}
    >
      <div class="w-figure">
        <button class="figure-btn" onClick={() => openTotal("expense", c.p)}>{money(now, true)}</button>
        {then !== null && elapsed > 0 && (
          <span>
            <Delta now={now} then={then} goodUp={false} /> <span class="muted small">vs {prevName} by day {Math.min(at, elapsed - 1) + 1}</span>
          </span>
        )}
      </div>
      <Chart option={option} class="chart fill" label="Running total of spending this month against last month and your usual month. Click a day to see it." onHover={setHover} onBand={(i) => i >= 0 && i < elapsed && openDrill({ kind: "expense", title: "Spending", from: addDays(c.p.from, i), to: addDays(c.p.from, i), ...(c.p.q ? { q: c.p.q } : {}) })} />
      <div class="line-legend">
        <span><i style={{ background: "var(--accent)" }} />{thisName}</span>
        {last && show !== "usual" && <span><i style={{ background: "var(--muted)" }} />{prevName}</span>}
        {usual && show !== "last" && <span title={`Average of the ${pc.typical_months} months before`}><i class="dash" style={{ color: "var(--c0)" }} />Usual ({pc.typical_months}-month average)</span>}
      </div>
    </Card>
  );
}

// ---- where it went --------------------------------------------------------------

export function WhereItWent({ c }: { c: Ctx }) {
  const theme = useTheme();
  const [by, setBy] = useStored<"group" | "category" | "merchant">("dash.where.by", "group", ["group", "category", "merchant"]);
  const [hover, setHover] = useState<number | null>(null);
  const [lit, setLit] = useState<number | null>(null);
  const k = c.d.overview.expenses;
  const items = slices(k, by).filter((s) => s.cents > 0);
  const top = items.slice(0, 7);
  const tail = items.slice(7);
  const rest = sum(tail.map((x) => x.cents)) + (by === "merchant" ? Math.max(0, k.total_cents - sum(items.map((x) => x.cents))) : 0);
  const data = rest > 0 ? [...top, { key: "Other", text: "Everything else", emoji: "…", cents: rest, label: "Everything else", ...(by === "merchant" ? {} : { children: tail.flatMap((x) => x.children ?? [x]) }) }] : top;
  const pick = (i: number) => {
    const s = data[i];
    if (!s) return;
    if (s.key === "Other" && by === "merchant") return go("/reports?tab=spending");
    openSlice(s, "expense", c.p);
  };
  const colors = theme ? sliceColors(data, theme) : [];
  const option = useCallback(
    (t: Theme) => {
      const cs = sliceColors(data, t);
      return {
        tooltip: { show: false },
        series: [
          {
            type: "pie",
            radius: ["67%", "90%"],
            padAngle: 1.5,
            itemStyle: { borderRadius: 5, borderColor: t.surface, borderWidth: 1 },
            label: { show: false },
            emphasis: { scaleSize: 6, focus: "self" },
            blur: { itemStyle: { opacity: 0.35 } },
            data: data.map((s, i) => ({ name: s.text, value: s.cents, itemStyle: { color: cs[i] } })),
          },
        ],
      };
    },
    [c.d, by],
  );
  const f = hover === null ? (lit === null ? null : data[lit]) : data[hover];
  const total = k.total_cents;
  return (
    <Card title="Where it went" href="#/reports?tab=spending" right={<Seg value={by} onChange={setBy} label="Group by" options={[["group", "Group"], ["category", "Category"], ["merchant", "Merchant"]]} />}>
      {items.length === 0 ? (
        <div class="empty">No spending in {monthName(c.month, { month: "long" })}</div>
      ) : (
        <div class="where">
          <div class="where-donut">
            <Chart option={option} class="chart" label="Spending by category. Click a slice to see its transactions." highlight={lit} onHover={setHover} onClick={(p) => pick(p.dataIndex)} />
            <div class="donut-center">
              <div class="where-total">{f ? money(f.cents, true) : money(total, true)}</div>
              <div class="muted tiny">{f ? `${f.text} · ${total ? Math.round((f.cents / total) * 100) : 0}%` : "Total"}</div>
            </div>
          </div>
          <div class="where-list">
            {data.map((s, i) => (
              <button class={`where-row${hover === i ? " on" : ""}`} onClick={() => pick(i)} onMouseEnter={() => setLit(i)} onMouseLeave={() => setLit(null)} onFocus={() => setLit(i)} onBlur={() => setLit(null)}>
                <span class="legend-dot" style={{ background: colors[i] }} />
                <span class="where-name">{s.label}</span>
                <span class="num">{money(s.cents, true)}</span>
                <span class="num muted where-pct">{total ? Math.round((s.cents / total) * 100) : 0}%</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}

// ---- net worth ------------------------------------------------------------------

export function Worth({ c }: { c: Ctx }) {
  const [span, setSpan] = useStored<Span>("dash.worth.span", "1y", SPANS.map(([k]) => k));
  const [kind, setKind] = useState<string | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const r = spanRange(span);
  const { data: raw, error } = useApi(`/reports/balances${qs({ from: r.from, interval: r.interval, entity: c.entity })}`);
  const data = raw ? trimLeading(raw) : null;
  const accounts: AccountSeries[] = data?.accounts ?? [];
  const groups = KIND_GROUPS.map((g) => {
    const mine = accounts.filter((a) => a.kind === g.kind);
    return { ...g, n: mine.length, values: (data?.periods ?? []).map((_: any, i: number) => sum(mine.map((a) => a.balance_cents[i]!)) * (g.liability ? -1 : 1)) as number[] };
  }).filter((g) => g.n > 0 && g.values.some((v) => v !== 0));
  const g = groups.find((x) => x.kind === kind);
  const values: number[] = g ? g.values : (data?.net_worth_cents ?? []);
  const at = hover ?? values.length - 1;
  const now = values[at] ?? 0;
  const first = values[0] ?? 0;
  const option = useCallback(
    (t: Theme) => {
      const color = g ? (t.palette[Number(/--c(\d)/.exec(g.color)?.[1] ?? -1)] ?? t.accent) : t.accent;
      return {
        grid: { left: 4, right: 22, top: 10, bottom: 0, containLabel: true },
        tooltip: { trigger: "axis", axisPointer: { type: "line", lineStyle: { color: t.muted } }, formatter: (ps: any[]) => `<b>${money(ps[0].value, true)}</b><br><span style="opacity:.7">${rangeLabel(data!.periods[ps[0].dataIndex].end, data!.periods[ps[0].dataIndex].end)}</span>` },
        xAxis: { type: "category", boundaryGap: false, data: (data?.periods ?? []).map((p: any) => (r.interval === "month" ? `${periodLabel(p.start, "month")} '${p.start.slice(2, 4)}` : periodLabel(p.start, r.interval))), ...axis(t), axisLabel: { color: t.muted, fontSize: 11.5, hideOverlap: true } },
        yAxis: { ...valueAxis(t), scale: true, splitNumber: 4 },
        series: [{ type: "line", smooth: 0.2, symbol: "circle", symbolSize: 8, showSymbol: false, itemStyle: { color, borderColor: t.surface, borderWidth: 2 }, lineStyle: { width: 2.4, color }, areaStyle: { color: { type: "linear", x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: `${color}38` }, { offset: 1, color: `${color}00` }] } }, data: values }],
      };
    },
    [raw, kind],
  );
  return (
    <Card title={g ? g.label : "Net worth"} sub={hover === null ? null : data ? rangeLabel(data.periods[at].end, data.periods[at].end) : null} href="#/networth" right={<Seg value={span} onChange={setSpan} label="Timeframe" options={SPANS.filter(([k]) => k !== "5y")} />}>
      {error && <ErrorBox error={error} />}
      {!data && !error && <Loading h={300} />}
      {data && (
        <>
          <div class="w-figure">
            <span class="figure">{money(now, true)}</span>
            {first !== now && (
              <span>
                <Delta now={now} then={first} goodUp={!g?.liability} /> <span class="muted small">{r.label}</span>
              </span>
            )}
          </div>
          <Chart option={option} class="chart fill" label="Balance over time" onHover={setHover} />
          <div class="worth-kinds" role="group" aria-label="Show one kind of account">
            {groups.map((x) => (
              <button class={kind === x.kind ? "on" : ""} aria-pressed={kind === x.kind} onClick={() => setKind(kind === x.kind ? null : x.kind)}>
                <span><i style={{ background: x.color }} />{x.label}</span>
                <strong class="num">{compact(x.values.at(-1)!)}</strong>
              </button>
            ))}
          </div>
        </>
      )}
    </Card>
  );
}

// ---- income vs spending ------------------------------------------------------------

export function InOut({ c }: { c: Ctx }) {
  const [n, setN] = useStored<"6" | "12" | "24">("dash.inout", "12", ["6", "12", "24"]);
  const months: any[] = c.d.months.slice(-Number(n));
  const sel = months.findIndex((m) => m.start.slice(0, 7) === c.month);
  const income = sum(months.map((m) => m.income_cents));
  const net = sum(months.map((m) => m.net_cents));
  return (
    <Card title="Income and spending" href="#/cashflow" right={<Seg value={n} onChange={setN} label="Months" options={[["6", "6M"], ["12", "1Y"], ["24", "2Y"]]} />}>
      <div class="w-figure">
        <span class="figure">{money(net, true)}</span>
        <span class="muted small">{net < 0 ? "overspent" : "kept"} over {months.length} months{income > 0 && net > 0 ? `, ${Math.round((net / income) * 100)}% of income` : ""}</span>
      </div>
      <FlowBars periods={months} interval="month" selected={sel < 0 ? null : sel} height="chart fill" onSelect={(i, kind) => openTotal(kind, { from: months[i].start, to: months[i].end, ...(c.p.q ? { q: c.p.q } : {}) })} />
      <div class="line-legend">
        <span><i class="sq" style={{ background: "var(--in)" }} />Income</span>
        <span><i class="sq" style={{ background: "var(--out)" }} />Spending</span>
        <span><i style={{ background: "var(--ink)" }} />Net</span>
      </div>
    </Card>
  );
}

// ---- what changed ----------------------------------------------------------------

export function Movers({ c }: { c: Ctx }) {
  const [vs, setVs] = useStored<"previous" | "year">("dash.movers", "previous", ["previous", "year"]);
  const year = useApi(vs === "year" ? `/reports/compare${qs({ from: c.p.from, to: c.p.to, vs: "year", ...c.p.q })}` : null, [vs]);
  const cmp = vs === "year" ? year.data : c.d.compare;
  const thin = cmp?.records_start;
  const rows: any[] = (cmp?.expenses.categories ?? []).filter((r: any) => r.cents !== r.prev_cents).slice(0, 7);
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.cents - r.prev_cents)));
  const diff = cmp ? cmp.expenses.total_cents - cmp.expenses.prev_total_cents : 0;
  return (
    <Card title="What changed" href="#/reports?tab=compare" link="Compare" right={<Seg value={vs} onChange={setVs} label="Compare with" options={[["previous", "Month"], ["year", "Year"]]} />}>
      {!cmp ? (
        <Loading h={260} />
      ) : rows.length === 0 ? (
        <div class="empty small">Nothing to compare yet</div>
      ) : (
        <>
          <p class="movers-sum">
            Spending is <strong class={diff > 0 ? "neg" : "in"}>{money(Math.abs(diff), true)} {diff > 0 ? "higher" : "lower"}</strong> than {rangeLabel(cmp.prev_from, cmp.prev_to)}.{thin && <span class="muted"> Records start {dayLabel(thin)}, so that period is incomplete.</span>}
          </p>
          <div class="movers">
            {rows.map((r) => {
              const v = r.cents - r.prev_cents;
              return (
                <button class="mover" onClick={() => openSlice({ key: r.key, account: r.key, text: catLabel(r.key), emoji: catEmoji(r.key), label: "", cents: r.cents }, "expense", c.p)} title={`${money(r.prev_cents)} to ${money(r.cents)}`}>
                  <span class="mover-name"><CatName account={r.key} label={leaf(r.key)} /></span>
                  <span class="mover-bar">
                    <i class={v > 0 ? "up" : "down"} style={{ width: `${(Math.abs(v) / max) * 50}%` }} />
                  </span>
                  <span class="num mover-v">{v > 0 ? "+" : "−"}{money(Math.abs(v), true)}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
    </Card>
  );
}

// ---- calendar ---------------------------------------------------------------------

/** 0 (nothing) to 5, on a square-root scale so one big day doesn't wash out the rest. */
export const heat = (cents: number, max: number) => (cents <= 0 ? 0 : Math.min(5, Math.ceil(Math.sqrt(cents / Math.max(1, max)) * 5)));

export function SpendCalendar({ c }: { c: Ctx }) {
  const spent: number[] = c.d.pace.spent_cents;
  const elapsed: number = c.d.elapsed_days;
  // One rent payment shouldn't flatten everything else: scale to the second-largest day.
  const max = [...spent].sort((a, b) => b - a)[1] || Math.max(...spent, 1);
  const lead = (new Date(`${c.p.from}T00:00:00Z`).getUTCDay() + 6) % 7;
  const quiet = spent.slice(0, elapsed).filter((v) => v <= 0).length;
  const due = new Map<string, Item[]>();
  if (c.p.to >= c.d.today) for (const i of c.d.recurring as Item[]) if (i.kind === "expense" && i.status !== "inactive") for (const o of occurrences(i, c.d.today, c.p.to)) due.set(o, [...(due.get(o) ?? []), i]);
  return (
    <Card title="Day by day" sub={quiet > 0 ? `${quiet} no-spend ${quiet === 1 ? "day" : "days"}` : null} href="#/reports?tab=habits" link="Habits">
      <div class="heatcal">
        {["M", "T", "W", "T", "F", "S", "S"].map((x) => <span class="heatcal-dow">{x}</span>)}
        {Array.from({ length: lead }, () => <span />)}
        {spent.map((v, i) => {
          const date = addDays(c.p.from, i);
          const future = i >= elapsed;
          const bills = due.get(date) ?? [];
          const name = `${dayLabel(date)}: ${future ? (bills.length ? `${bills.map((b) => b.payee).join(", ")} due` : "upcoming") : v > 0 ? `${money(v)} spent` : "nothing spent"}`;
          return (
            <button class={`heatday h${future ? "f" : heat(v, max)}${date === c.d.today ? " today" : ""}`} disabled={future} title={name} aria-label={name} onClick={() => openDrill({ kind: "expense", title: "Spending", from: date, to: date, ...(c.p.q ? { q: c.p.q } : {}) })}>
              <span>{i + 1}</span>
              {!future && v > 0 && <b class="num">{compact(v)}</b>}
              {future && bills.length > 0 && <em aria-hidden="true" />}
            </button>
          );
        })}
      </div>
      <div class="heat-key muted tiny"><span>Less</span>{[1, 2, 3, 4, 5].map((k) => <i class={`h${k}`} />)}<span>More</span>{due.size > 0 && <span class="heat-due"><em />Bill due</span>}</div>
    </Card>
  );
}

// ---- upcoming bills ----------------------------------------------------------------

export function Upcoming({ c }: { c: Ctx }) {
  const t = today();
  const until = addDays(t, 14);
  const rows = (c.d.recurring as Item[])
    .filter((i) => i.status !== "inactive")
    .flatMap((i) => occurrences(i, t, until).map((date) => ({ date, i })))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : b.i.average_cents - a.i.average_cents));
  const out = sum(rows.filter((r) => r.i.kind === "expense").map((r) => r.i.average_cents));
  const inn = sum(rows.filter((r) => r.i.kind === "income").map((r) => r.i.average_cents));
  const days = (d: string) => Math.round((Date.parse(d) - Date.parse(t)) / 86_400_000);
  return (
    <Card title="Coming up" sub="next 14 days" href="#/recurring">
      {rows.length === 0 ? (
        <div class="empty small">No bills or paychecks expected in the next two weeks.</div>
      ) : (
        <>
          <div class="up-sum">
            <span><span class="muted small">Going out</span><strong>{money(out, true)}</strong></span>
            <span><span class="muted small">Coming in</span><strong class="in">{money(inn, true)}</strong></span>
          </div>
          <div class="up-list">
            {rows.slice(0, 6).map(({ date, i }) => (
              <button class="up-row" onClick={() => openDrill({ kind: i.kind, title: i.payee, merchant: i.payee, from: c.p.from, to: c.p.to, ...(c.p.q ? { q: c.p.q } : {}) })}>
                <Avatar name={i.payee} />
                <span class="up-name"><strong>{i.payee}</strong><span class="muted small">{dayLabel(date)}{days(date) > 1 ? `, in ${days(date)} days` : days(date) === 1 ? ", tomorrow" : ""}</span></span>
                <span class={`num ${i.kind === "income" ? "in" : ""}`}>{i.kind === "income" ? "+" : ""}{money(i.average_cents, i.variable)}</span>
              </button>
            ))}
          </div>
          {rows.length > 6 && <a class="card-link up-more" href="#/recurring">{rows.length - 6} more <Icon.chevron /></a>}
        </>
      )}
    </Card>
  );
}

// ---- money flow --------------------------------------------------------------------

export function Flow({ c }: { c: Ctx }) {
  const { entities } = useApp();
  const phone = usePhone();
  const many = !c.entity && c.d.businesses.filter((b: any) => b.income_cents || b.expenses_cents).length > 1;
  const [split, setSplit] = useStored<"all" | "split">("dash.flow", "all", ["all", "split"]);
  return (
    <Card title="Money flow" sub={rangeLabel(c.p.from, c.p.to)} href="#/reports?tab=cashflow" right={many && entities.length > 1 ? <Seg value={split} onChange={setSplit} label="Split" options={[["all", "Combined"], ["split", "By business"]]} /> : null}>
      <MoneyFlow data={c.d.overview} split={many && split === "split"} detail={!phone} p={c.p} height={(many && split === "split") || !phone ? "chart xxtall" : "chart xtall"} />
    </Card>
  );
}

// ---- budget --------------------------------------------------------------------------

export function BudgetWidget({ c }: { c: Ctx }) {
  const { entities } = useApp();
  const ent = c.entity ?? entities.find((e) => e.type === "personal")?.slug ?? entities[0]?.slug ?? null;
  const { data } = useApi(ent ? `/reports/budget?entity=${encodeURIComponent(ent)}&month=${c.month}` : null);
  const lines: any[] = (data?.lines ?? []).filter((l: any) => l.budgeted_cents > 0).map((l: any) => ({ ...l, share: l.activity_cents / l.budgeted_cents })).sort((a: any, b: any) => b.share - a.share);
  const planned = sum(lines.map((l) => l.budgeted_cents));
  const used = sum(lines.map((l) => l.activity_cents));
  const through = c.d.current ? c.d.elapsed_days / c.d.pace.days : 1;
  return (
    <Card title="Budget" sub={!c.entity && entities.length > 1 ? entities.find((e) => e.slug === ent)?.name : null} href="#/budget">
      {!data ? (
        <Loading h={240} />
      ) : lines.length === 0 ? (
        <div class="empty small">
          <p>Set a limit on a category and track it here.</p>
          <a class="btn sm" href="#/budget">Create a budget</a>
        </div>
      ) : (
        <>
          <div class="w-figure">
            <span class={`figure ${used > planned ? "neg" : ""}`}>{money(Math.abs(planned - used), true)}</span>
            <span class="muted small">{used > planned ? "over" : "left of"} {money(planned, true)}</span>
          </div>
          <div class="bud">
            {lines.slice(0, 6).map((l) => {
              const state = l.share > 1 ? "over" : l.share > Math.max(through, 0.2) + 0.1 ? "warn" : "";
              return (
                <button class="bud-row" onClick={() => openSlice({ key: l.account, account: l.account, text: catLabel(l.account), emoji: catEmoji(l.account), label: "", cents: 0 }, "expense", { ...c.p, q: { ...c.p.q, entity: ent } })}>
                  <span class="spread"><CatName account={l.account} label={leaf(l.account)} /><span class="num small"><strong>{money(l.activity_cents, true)}</strong> <span class="muted">of {money(l.budgeted_cents, true)}</span></span></span>
                  <span class={`bar ${state}`}>
                    <div style={{ width: `${Math.min(100, l.share * 100)}%` }} />
                    {c.d.current && <i style={{ left: `${through * 100}%` }} />}
                  </span>
                </button>
              );
            })}
          </div>
          {c.d.current && <div class="muted tiny bud-key"><i /> Where an even month would be today</div>}
        </>
      )}
    </Card>
  );
}

// ---- merchants -------------------------------------------------------------------------

export function Merchants({ c }: { c: Ctx }) {
  const [sort, setSort] = useStored<"spent" | "visits">("dash.merchants", "spent", ["spent", "visits"]);
  const all: any[] = c.d.overview.expenses.merchants;
  const rows = [...all].sort((a, b) => (sort === "visits" ? b.count - a.count || b.cents - a.cents : b.cents - a.cents)).slice(0, 7);
  const v = (m: any) => (sort === "visits" ? m.count : m.cents);
  const max = Math.max(1, ...rows.map(v));
  return (
    <Card title="Top merchants" right={<Seg value={sort} onChange={setSort} label="Rank by" options={[["spent", "Spent"], ["visits", "Visits"]]} />}>
      {rows.length === 0 && <div class="empty small">No spending yet</div>}
      <div class="mer">
        {rows.map((m) => (
          <button class="mer-row" onClick={() => openDrill({ kind: "expense", title: m.name, merchant: m.name, from: c.p.from, to: c.p.to, ...(c.p.q ? { q: c.p.q } : {}) })}>
            <Avatar name={m.name} />
            <span class="mer-mid">
              <span class="spread"><strong>{m.name}</strong><span class="num">{sort === "visits" ? `${m.count}×` : money(m.cents, true)}</span></span>
              <span class="mer-bar"><i style={{ width: `${(v(m) / max) * 100}%` }} /></span>
            </span>
          </button>
        ))}
      </div>
    </Card>
  );
}

// ---- businesses --------------------------------------------------------------------------

export function Businesses({ c }: { c: Ctx }) {
  const { setEntity } = useApp();
  const rows: any[] = c.d.businesses;
  const max = Math.max(1, ...rows.flatMap((b) => [b.income_cents, b.expenses_cents]));
  return (
    <Card title="Businesses" sub={monthName(c.month, { month: "long" })} href="#/reports?tab=pnl" link="P&L">
      <div class="biz">
        {rows.map((b) => (
          <div class="biz-row">
            <button class="biz-who" onClick={() => setEntity(b.slug)} title={`Show only ${b.name}`}>
              <span class="business-icon" style={businessStyle(b.slug, b.color)}>{b.type === "personal" ? "🏠" : <Icon.folder />}</span>
              <strong>{b.name}</strong>
            </button>
            <span class="biz-bars">
              <button onClick={() => openTotal("income", { ...c.p, q: { entity: b.slug } })} title={`Income ${money(b.income_cents)}`} aria-label={`${b.name} income ${money(b.income_cents)}`}><i class="in-bar" style={{ width: `${(b.income_cents / max) * 100}%` }} /><span class="num">{compact(b.income_cents)}</span></button>
              <button onClick={() => openTotal("expense", { ...c.p, q: { entity: b.slug } })} title={`Spending ${money(b.expenses_cents)}`} aria-label={`${b.name} spending ${money(b.expenses_cents)}`}><i class="out-bar" style={{ width: `${(b.expenses_cents / max) * 100}%` }} /><span class="num">{compact(b.expenses_cents)}</span></button>
            </span>
            <span class={`num biz-n ${b.net_cents < 0 ? "neg" : "in"}`}>{money(b.net_cents, true)}</span>
          </div>
        ))}
      </div>
    </Card>
  );
}

