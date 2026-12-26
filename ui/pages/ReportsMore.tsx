/** The exploratory report tabs: trends by month, period comparison, spending habits and the year in review. */
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { addDays, catEmoji, catLabel, categoryMeta, compact, dayLabel, leaf, money, monthEnd, monthName, monthShift, rangeLabel, thisMonth, today, useApi } from "../api";
import { go } from "../app";
import { openDrill } from "../components/drill";
import { csvMoney, downloadCsv, FlowBars, GROUP_EMOJI, Kpis, openSlice, openTotal, type Period, pct, qs, Seg, shortDate, useScope, useStored } from "../components/report-kit";
import { Avatar, CatName, ErrorBox, Icon, Loading } from "../components/ui";
import { Delta, heat } from "../components/widgets";

type Kind = "expense" | "income";
interface Range {
  from: string | null;
  to: string | null;
  label: string;
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const catSlice = (account: string) => ({ key: account, account, text: catLabel(account), emoji: catEmoji(account), label: "", cents: 0 });
const KINDS: Array<[Kind, string]> = [["expense", "Spending"], ["income", "Income"]];

// ---- trends -----------------------------------------------------------------------

/** Every category by month as a heat table. Each cell opens its transactions. */
export function TrendsReport({ from, to, label }: Range) {
  const scope = useScope();
  const [kind, setKind] = useStored<Kind>("reports.trends.kind", "expense", ["expense", "income"]);
  const [shut, setShut] = useState<Record<string, boolean>>({});
  const { data, error } = useApi(`/reports/series${qs({ from, to, ...scope.q, interval: "month", stack: kind, top: 100 })}`, [scope.key, from, to, kind]);
  if (error) return <ErrorBox error={error} />;
  if (!data?.stack) return <Loading h={480} />;
  const periods: any[] = data.periods;
  const n = periods.length;
  const rows: Array<{ account: string; values: number[]; total: number }> = data.stack.keys.map((k: string, i: number) => ({ account: k, values: data.stack.values[i], total: sum(data.stack.values[i]) }));
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const g = r.account === "Other" ? "Other" : categoryMeta(r.account).group;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  const blocks = [...groups].map(([name, rs]) => ({ name, rs, values: periods.map((_, i) => sum(rs.map((r) => r.values[i]!))), total: sum(rs.map((r) => r.total)) })).sort((a, b) => b.total - a.total);
  const totals = periods.map((p) => (kind === "income" ? p.income_cents : p.expenses_cents));
  const per = (i: number): Period => ({ from: periods[i].start, to: periods[i].end, q: scope.q });
  const all: Period = { from: data.from, to: data.to, q: scope.q };
  /** Tint against the row's own largest month, so small categories show their pattern too. */
  const tint = (v: number, max: number) => ({ background: v > 0 ? `color-mix(in srgb, var(--${kind === "income" ? "in" : "accent"}) ${Math.round((v / Math.max(1, max)) * 38)}%, transparent)` : undefined });
  const cell = (v: number, max: number, open: () => void, name: string) => (
    <td class="r">
      <button class="heat-cell num" style={tint(v, max)} onClick={open} disabled={v === 0} aria-label={`${name}: ${money(v)}`} title={money(v)}>
        {v === 0 ? "–" : compact(v)}
      </button>
    </td>
  );
  const at = (i: number) => monthName(periods[i].start.slice(0, 7), { month: "short", year: "numeric" });
  return (
    <div class="card trends">
      <div class="card-head">
        <div>
          <h2>Month by month</h2>
          <div class="sub">{label}. Darker means a bigger month for that row.</div>
        </div>
        <div class="row wrap">
          <Seg value={kind} onChange={setKind} label="Show" options={KINDS} />
          <button class="btn sm" onClick={() => downloadCsv(`trends-${kind}-${data.from}-${data.to}.csv`, [["category", ...periods.map((p) => p.start.slice(0, 7)), "total"], ...rows.map((r) => [r.account === "Other" ? "Other" : catLabel(r.account), ...r.values.map(csvMoney), csvMoney(r.total)])])}>
            <span class="tiny-ico"><Icon.download /></span> CSV
          </button>
        </div>
      </div>
      {rows.length === 0 ? (
        <div class="empty">Nothing in this period</div>
      ) : (
        <div class="st-scroll">
          <table class="table heat-table">
            <thead>
              <tr>
                <th>Category</th>
                {periods.map((p, i) => <th class="r"><span>{monthName(p.start.slice(0, 7))}</span>{(i === 0 || p.start.slice(5, 7) === "01") && <small> {p.start.slice(0, 4)}</small>}</th>)}
                <th class="r">Average</th>
                <th class="r">Total</th>
              </tr>
            </thead>
            <tbody>
              <tr class="heat-total">
                <th>All {kind === "income" ? "income" : "spending"}</th>
                {totals.map((v, i) => cell(v, Math.max(...totals), () => openTotal(kind, per(i)), `All, ${at(i)}`))}
                <td class="r num">{money(Math.round(sum(totals) / n), true)}</td>
                <td class="r num"><button class="numlink" onClick={() => openTotal(kind, all)}>{money(sum(totals), true)}</button></td>
              </tr>
              {blocks.map((b) => {
                const max = Math.max(...b.values);
                const children = b.rs.filter((r) => r.account !== "Other").map((r) => catSlice(r.account));
                const slice = { key: b.name, text: b.name, emoji: GROUP_EMOJI[b.name] ?? "📁", label: "", cents: b.total, children };
                const open = !shut[b.name];
                return (
                  <>
                    <tr class="heat-group">
                      <th>
                        <button aria-expanded={open} onClick={() => setShut({ ...shut, [b.name]: open })}>
                          <span class={`st-caret${open ? " open" : ""}`}><Icon.chevron /></span> {b.name}
                        </button>
                      </th>
                      {b.values.map((v, i) => cell(v, max, () => openSlice(slice, kind, per(i)), `${b.name}, ${at(i)}`))}
                      <td class="r num">{money(Math.round(b.total / n), true)}</td>
                      <td class="r num"><button class="numlink" onClick={() => openSlice(slice, kind, all)}>{money(b.total, true)}</button></td>
                    </tr>
                    {open &&
                      b.rs.map((r) => {
                        const m = Math.max(...r.values);
                        const s = catSlice(r.account);
                        return (
                          <tr>
                            <th class="heat-cat">{r.account === "Other" ? "Everything else" : <CatName account={r.account} label={leaf(r.account)} />}</th>
                            {r.values.map((v, i) => cell(v, m, () => r.account !== "Other" && openSlice(s, kind, per(i)), `${s.text}, ${at(i)}`))}
                            <td class="r num muted">{money(Math.round(r.total / n), true)}</td>
                            <td class="r num"><button class="numlink" onClick={() => r.account !== "Other" && openSlice(s, kind, all)}>{money(r.total, true)}</button></td>
                          </tr>
                        );
                      })}
                  </>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Totals before the first record would read as growth, so say when that is the case. */
function PartialNote({ d }: { d: any }) {
  return d.records_start ? <div class="filter-note">Your records start {shortDate(d.records_start)}, so {rangeLabel(d.prev_from, d.prev_to)} is incomplete and the changes look bigger than they were.</div> : null;
}

// ---- compare ----------------------------------------------------------------------

export function CompareReport({ from, to, label }: Range) {
  const scope = useScope();
  const [vs, setVs] = useStored<"previous" | "year">("reports.compare.vs", "previous", ["previous", "year"]);
  const [kind, setKind] = useStored<Kind>("reports.compare.kind", "expense", ["expense", "income"]);
  const [by, setBy] = useStored<"categories" | "merchants">("reports.compare.by", "categories", ["categories", "merchants"]);
  const [all, setAll] = useState(false);
  const { data: d, error } = useApi(`/reports/compare${qs({ from, to, vs, ...scope.q })}`, [scope.key, from, to, vs]);
  if (error) return <ErrorBox error={error} />;
  if (!d) return <Loading h={480} />;
  const now: Period = { from: d.from, to: d.to, q: scope.q };
  const then: Period = { from: d.prev_from, to: d.prev_to, q: scope.q };
  const k = kind === "income" ? d.income : d.expenses;
  const rows: any[] = k[by].filter((r: any) => r.cents !== r.prev_cents);
  const shown = all ? rows : rows.slice(0, 20);
  const max = Math.max(1, ...rows.map((r) => Math.max(r.cents, r.prev_cents)));
  const open = (r: any, p: Period) => (by === "merchants" ? openDrill({ kind, title: r.key, merchant: r.key, from: p.from, to: p.to, q: scope.q }) : openSlice(catSlice(r.key), kind, p));
  const net = d.income.total_cents - d.expenses.total_cents;
  const prevNet = d.income.prev_total_cents - d.expenses.prev_total_cents;
  const Tile = ({ name, a, b, goodUp, go: g }: { name: string; a: number; b: number; goodUp: boolean; go?: Kind }) => {
    const inner = (
      <>
        <span class="muted small">{name}</span>
        <span class="figure">{money(a, true)}</span>
        <span><Delta now={a} then={b} goodUp={goodUp} /> <span class="muted small">from {money(b, true)}</span></span>
      </>
    );
    return g ? <button class="card cmp-tile" onClick={() => openTotal(g, now)}>{inner}</button> : <div class="card cmp-tile">{inner}</div>;
  };
  return (
    <div class="stack">
      <div class="spread wrap">
        <div class="cmp-periods">
          <span><i class="now" />{rangeLabel(d.from, d.to)}</span>
          <span><i class="then" />{rangeLabel(d.prev_from, d.prev_to)}</span>
        </div>
        <Seg value={vs} onChange={setVs} label="Compare with" options={[["previous", "Period before"], ["year", "Year before"]]} />
      </div>
      <PartialNote d={d} />
      <div class="cmp-tiles">
        <Tile name="Income" a={d.income.total_cents} b={d.income.prev_total_cents} goodUp go="income" />
        <Tile name="Spending" a={d.expenses.total_cents} b={d.expenses.prev_total_cents} goodUp={false} go="expense" />
        <Tile name="Net" a={net} b={prevNet} goodUp />
      </div>
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Biggest changes</h2>
            <div class="sub">{label}. Click a bar to see that period's transactions.</div>
          </div>
          <div class="row wrap">
            <Seg value={kind} onChange={setKind} label="Show" options={KINDS} />
            <Seg value={by} onChange={setBy} label="Group by" options={[["categories", "Category"], ["merchants", kind === "income" ? "Payer" : "Merchant"]]} />
          </div>
        </div>
        {rows.length === 0 && <div class="empty">Nothing changed between these periods</div>}
        <div class="cmp">
          {shown.map((r) => (
            <div class="cmp-row">
              <span class="cmp-name">{by === "merchants" ? <span class="drill-m"><Avatar name={r.key} /> <span>{r.key}</span></span> : <CatName account={r.key} />}</span>
              <span class="cmp-bars">
                <button onClick={() => open(r, now)} disabled={!r.count} aria-label={`${rangeLabel(d.from, d.to)}: ${money(r.cents)}`}><i class="now" style={{ width: `${(Math.max(0, r.cents) / max) * 100}%` }} /><span class="num">{money(r.cents, true)}</span></button>
                <button onClick={() => open(r, then)} disabled={!r.prev_count} aria-label={`${rangeLabel(d.prev_from, d.prev_to)}: ${money(r.prev_cents)}`}><i class="then" style={{ width: `${(Math.max(0, r.prev_cents) / max) * 100}%` }} /><span class="num muted">{money(r.prev_cents, true)}</span></button>
              </span>
              <span class="cmp-delta"><Delta now={r.cents} then={r.prev_cents} goodUp={kind === "income"} /></span>
            </div>
          ))}
        </div>
        {rows.length > 20 && <button class="linkbtn" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${rows.length}`}</button>}
      </div>
    </div>
  );
}

// ---- habits -----------------------------------------------------------------------

const DOW = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** A year of days as a contribution-style grid. */
function YearGrid({ days, q }: { days: Array<{ start: string; expenses_cents: number }>; q: Period["q"] }) {
  const lead = (new Date(`${days[0]!.start}T00:00:00Z`).getUTCDay() + 6) % 7;
  // Rent-sized days shouldn't flatten the rest: the scale tops out at the 95th percentile.
  const spent = days.map((d) => d.expenses_cents).filter((v) => v > 0).sort((a, b) => a - b);
  const max = spent[Math.floor(spent.length * 0.95)] ?? 1;
  const cells = [...Array.from({ length: lead }, () => null), ...days];
  const weeks = Array.from({ length: Math.ceil(cells.length / 7) }, (_, i) => cells.slice(i * 7, i * 7 + 7));
  return (
    <div class="yeargrid-wrap">
      <div class="yeargrid" style={{ "--weeks": weeks.length }}>
        <span class="yg-corner" />
        {["Mon", "", "Wed", "", "Fri", "", ""].map((x, i) => <span class="yg-dow" style={{ gridRow: i + 2 }}>{x}</span>)}
        {weeks.map((w, i) => {
          const first = w.find((d) => d && d.start.endsWith("-01"));
          return first ? <span class="yg-month" style={{ gridColumn: `${i + 2} / span 4` }}>{monthName(first.start.slice(0, 7))}</span> : null;
        })}
        {weeks.flatMap((w, i) =>
          w.map((d, j) =>
            d ? (
              <button class={`h${heat(d.expenses_cents, max)}`} style={{ gridColumn: i + 2, gridRow: j + 2 }} title={`${dayLabel(d.start)}: ${d.expenses_cents > 0 ? money(d.expenses_cents) : "nothing spent"}`} aria-label={`${dayLabel(d.start)}: ${money(d.expenses_cents)}`} onClick={() => openDrill({ kind: "expense", title: "Spending", from: d.start, to: d.start, ...(q ? { q } : {}) })} />
            ) : null,
          ),
        )}
      </div>
      <div class="heat-key muted tiny"><span>Less</span>{[0, 1, 2, 3, 4, 5].map((k) => <i class={`h${k}`} />)}<span>More</span></div>
    </div>
  );
}

export function HabitsReport({ from, to, label }: Range) {
  const scope = useScope();
  const end = to && to < today() ? to : today();
  const yearBack = addDays(`${monthShift(end.slice(0, 7), -11)}-01`, 0);
  // Daily detail is limited to about two years; "All time" shows the last twelve months.
  const start = from && from > addDays(end, -760) ? from : yearBack;
  const se = useApi(`/reports/series${qs({ from: start, to: end, ...scope.q, interval: "day" })}`, [scope.key, start, end]);
  const ex = useApi(`/reports/explore${qs({ kind: "expense", from: start, to: end, limit: 1, ...scope.q })}`, [scope.key, start, end]);
  const error = se.error ?? ex.error;
  if (error) return <ErrorBox error={error} />;
  if (!se.data || !ex.data) return <Loading h={480} />;
  const days: any[] = se.data.periods;
  if (!days.length) return <div class="empty">Nothing in this period</div>;
  const quiet = days.filter((d) => d.expenses_cents <= 0).length;
  let streak = 0;
  let best = { n: 0, end: "" };
  for (const d of days) {
    streak = d.expenses_cents <= 0 ? streak + 1 : 0;
    if (streak > best.n) best = { n: streak, end: d.start };
  }
  const byDow = DOW.map((name, i) => {
    const mine = days.filter((d) => (new Date(`${d.start}T00:00:00Z`).getUTCDay() + 6) % 7 === i);
    const vals = mine.map((d) => Math.max(0, d.expenses_cents)).sort((a, b) => a - b);
    return { name, median: vals.length ? vals[Math.floor(vals.length / 2)]! : 0, quiet: mine.length ? mine.filter((d) => d.expenses_cents <= 0).length / mine.length : 0 };
  });
  const maxDow = Math.max(1, ...byDow.map((d) => d.median));
  const top = [...days].sort((a, b) => b.expenses_cents - a.expenses_cents).filter((d) => d.expenses_cents > 0).slice(0, 7);
  const often: any[] = [...ex.data.merchants].sort((a, b) => b.count - a.count).slice(0, 8);
  const day = (d: string) => openDrill({ kind: "expense", title: "Spending", from: d, to: d, q: scope.q });
  return (
    <div class="stack">
      <Kpis
        items={[
          { label: "No-spend days", value: `${quiet} of ${days.length}` },
          { label: best.n > 0 ? `Longest streak, ended ${shortDate(best.end)}` : "Longest no-spend streak", value: `${best.n} ${best.n === 1 ? "day" : "days"}` },
          { label: "Spent per day", value: money(Math.round(ex.data.total_cents / days.length), true), onClick: () => openTotal("expense", { from: start, to: end, q: scope.q }) },
          { label: "Purchases a week", value: ((ex.data.count / days.length) * 7).toFixed(1) },
        ]}
      />
      <div class="card">
        <div class="card-head"><div><h2>Every day</h2><div class="sub">{start === from ? label : "Last 12 months"}. Click a day to see what you bought.</div></div></div>
        <YearGrid days={days} q={scope.q} />
      </div>
      <div class="habits">
        <div class="card">
          <h2>Typical day</h2>
          <div class="sub">Median spending by weekday</div>
          <div class="dow">
            {byDow.map((d) => (
              <div class="dow-row"><span>{d.name}</span><span class="dow-bar"><i style={{ width: `${(d.median / maxDow) * 100}%` }} /></span><span class="num">{money(d.median, true)}</span><span class="muted tiny num">{Math.round(d.quiet * 100)}% no-spend</span></div>
            ))}
          </div>
        </div>
        <div class="card">
          <h2>Where you go most</h2>
          <div class="sub">By number of purchases</div>
          <div class="mer">
            {often.map((m) => (
              <button class="mer-row" onClick={() => openDrill({ kind: "expense", title: m.name, merchant: m.name, from: start, to: end, q: scope.q })}>
                <Avatar name={m.name} />
                <span class="mer-mid"><span class="spread"><strong>{m.name}</strong><span class="num">{m.count}×</span></span><span class="muted small">{money(Math.round(m.cents / m.count))} each time</span></span>
              </button>
            ))}
          </div>
        </div>
        <div class="card">
          <h2>Biggest days</h2>
          <div class="sub">Everything spent that day</div>
          <div class="up-list">
            {top.map((d) => <button class="up-row" onClick={() => day(d.start)}><span class="up-name"><strong>{dayLabel(d.start)}</strong></span><span class="num">{money(d.expenses_cents, true)}</span><Icon.chevron /></button>)}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---- year in review -----------------------------------------------------------------

function Fact({ emoji, label, value, sub, onClick }: { emoji: string; label: string; value: ComponentChildren; sub?: ComponentChildren; onClick?: () => void }) {
  const inner = (
    <>
      <span class="fact-emoji" aria-hidden="true">{emoji}</span>
      <span class="muted small">{label}</span>
      <strong class="fact-v">{value}</strong>
      {sub && <span class="muted small">{sub}</span>}
    </>
  );
  return onClick ? <button class="card fact" onClick={onClick}>{inner}</button> : <div class="card fact">{inner}</div>;
}

export function YearReport({ year }: { year: string }) {
  const scope = useScope();
  const from = `${year}-01-01`;
  const to = `${year}-12-31`;
  const p: Period = { from, to, q: scope.q };
  const end = to > today() ? today() : to;
  const cmp = useApi(`/reports/compare${qs({ from, to, vs: "year", ...scope.q })}`, [scope.key, year]);
  const mo = useApi(`/reports/series${qs({ from, to, ...scope.q, interval: "month" })}`, [scope.key, year]);
  const dy = useApi(`/reports/series${qs({ from, to: end, ...scope.q, interval: "day" })}`, [scope.key, year]);
  const ex = useApi(`/reports/explore${qs({ kind: "expense", from, to, limit: 1000, ...scope.q })}`, [scope.key, year]);
  const error = cmp.error ?? mo.error ?? dy.error ?? ex.error;
  const years = [0, 1, 2, 3].map((n) => String(Number(thisMonth().slice(0, 4)) - n));
  const picker = (
    <div class="spread wrap">
      <h2 class="period-title">Your {year} in money</h2>
      <Seg value={year} onChange={(y) => go(`/reports?tab=year&year=${y}`)} label="Year" options={(years.includes(year) ? years : [...years, year]).reverse().map((y) => [y, y])} />
    </div>
  );
  if (error) return <div class="stack">{picker}<ErrorBox error={error} /></div>;
  if (!cmp.data || !mo.data || !dy.data || !ex.data) return <div class="stack">{picker}<Loading h={480} /></div>;
  const c = cmp.data;
  const net = c.income.total_cents - c.expenses.total_cents;
  if (!c.income.total_cents && !c.expenses.total_cents) return <div class="stack">{picker}<div class="card empty">Nothing recorded in {year}</div></div>;
  const months: any[] = mo.data.periods.filter((m: any) => m.start <= end && (m.income_cents || m.expenses_cents));
  const best = [...months].sort((a, b) => b.net_cents - a.net_cents)[0];
  const priciest = [...months].sort((a, b) => b.expenses_cents - a.expenses_cents)[0];
  const quiet = dy.data.periods.filter((d: any) => d.expenses_cents <= 0).length;
  const merchants: any[] = ex.data.merchants;
  const regular = [...merchants].sort((a, b) => b.count - a.count)[0];
  const top = merchants[0];
  const known = ex.data.count <= ex.data.transactions.length;
  const biggest = [...ex.data.transactions].sort((a: any, b: any) => b.cents - a.cents)[0];
  const cats: any[] = c.expenses.categories;
  const hasPrev = c.expenses.prev_total_cents > 0 && !c.records_start;
  const up = hasPrev ? [...cats].sort((a, b) => b.cents - b.prev_cents - (a.cents - a.prev_cents))[0] : null;
  const down = hasPrev ? [...cats].sort((a, b) => a.cents - a.prev_cents - (b.cents - b.prev_cents))[0] : null;
  const mName = (m: any) => monthName(m.start.slice(0, 7), { month: "long" });
  const mer = (m: any) => () => openDrill({ kind: "expense", title: m.name, merchant: m.name, from, to, q: scope.q });
  const ranked = [...cats].filter((x) => x.cents > 0).sort((a, b) => b.cents - a.cents).slice(0, 10);
  const rate = c.income.total_cents > 0 ? (net / c.income.total_cents) * 100 : null;
  return (
    <div class="stack">
      {picker}
      <section class="card year-hero">
        <div>
          <span class="muted">{net >= 0 ? "You kept" : "You overspent by"}</span>
          <div class={`year-big ${net < 0 ? "neg" : ""}`}>{money(Math.abs(net), true)}</div>
          <p>
            <button class="numlink" onClick={() => openTotal("income", p)}>{money(c.income.total_cents, true)}</button> came in and <button class="numlink" onClick={() => openTotal("expense", p)}>{money(c.expenses.total_cents, true)}</button> went out{rate !== null && rate > 0 ? <>, a savings rate of <strong>{pct(rate, 0)}</strong></> : null}.
          </p>
          {hasPrev && <p class="muted small">Spending: <Delta now={c.expenses.total_cents} then={c.expenses.prev_total_cents} goodUp={false} /> vs {rangeLabel(c.prev_from, c.prev_to)}</p>}
        </div>
        <FlowBars periods={mo.data.periods} interval="month" height="chart" onSelect={(i, kind) => openTotal(kind, { from: mo.data.periods[i].start, to: monthEnd(mo.data.periods[i].start.slice(0, 7)), q: scope.q })} />
      </section>
      <div class="facts">
        {best && <Fact emoji="🏆" label="Best month" value={mName(best)} sub={`${money(best.net_cents, true)} left over`} onClick={() => go(`/?m=${best.start.slice(0, 7)}`)} />}
        {priciest && <Fact emoji="🔥" label="Priciest month" value={mName(priciest)} sub={`${money(priciest.expenses_cents, true)} spent`} onClick={() => openTotal("expense", { from: priciest.start, to: priciest.end, q: scope.q })} />}
        {top && <Fact emoji="🛍️" label="Most spent at" value={top.name} sub={`${money(top.cents, true)} over ${top.count} ${top.count === 1 ? "purchase" : "purchases"}`} onClick={mer(top)} />}
        {regular && regular !== top && <Fact emoji="👋" label="Most visited" value={regular.name} sub={`${regular.count} times, ${money(Math.round(regular.cents / regular.count))} each`} onClick={mer(regular)} />}
        {known && biggest && <Fact emoji="💎" label="Biggest purchase" value={money(biggest.cents, true)} sub={`${biggest.payee}, ${dayLabel(biggest.date)}`} {...(biggest.id ? { onClick: () => go(`/transactions?id=${biggest.id}`) } : {})} />}
        <Fact emoji="🌱" label="No-spend days" value={quiet} sub={`of ${dy.data.periods.length}`} onClick={() => go("/reports?tab=habits")} />
        {up && up.cents > up.prev_cents && <Fact emoji="📈" label="Grew the most" value={leaf(up.key)} sub={`${money(up.cents - up.prev_cents, true)} more than the year before`} onClick={() => openSlice(catSlice(up.key), "expense", p)} />}
        {down && down.cents < down.prev_cents && <Fact emoji="📉" label="Shrank the most" value={leaf(down.key)} sub={`${money(down.prev_cents - down.cents, true)} less than the year before`} onClick={() => openSlice(catSlice(down.key), "expense", p)} />}
      </div>
      <div class="card">
        <h2>Where it all went</h2>
        <div class="bud" style={{ marginTop: 12 }}>
          {ranked.map((r) => (
            <button class="bud-row" onClick={() => openSlice(catSlice(r.key), "expense", p)}>
              <span class="spread"><CatName account={r.key} /><span class="num small"><strong>{money(r.cents, true)}</strong> <span class="muted">{Math.round((r.cents / c.expenses.total_cents) * 100)}%</span></span></span>
              <span class="bar neutral"><div style={{ width: `${(r.cents / ranked[0].cents) * 100}%` }} /></span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
