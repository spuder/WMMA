/**
 * Drill-down drawer: any slice of income or spending (a category, a group, a
 * merchant, a day, a month) opened from any chart. Levels stack, and each one is
 * a browser-history entry, so Back steps out one level and reopens it after a
 * detour to a transaction.
 */
import { createPortal } from "preact/compat";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { addDays, api, catEmoji, catLabel, compact, dataChanged, dayLabel, leaf, money, monthEnd, monthName, monthShift, monthStart, rangeLabel, useApi } from "../api";
import { businessStyle, go, useApp } from "../app";
import { Chart, type Theme } from "./chart";
import { Avatar, CategoryPicker, CatName, ErrorBox, Icon, Loading, Sheet, toast } from "./ui";

export type Kind = "expense" | "income";
export interface Drill {
  kind: Kind;
  title: string;
  emoji?: string;
  from: string;
  to: string;
  /** Only these categories (none = all). */
  accounts?: string[];
  merchant?: string;
  /** The page's business and category filters (entity, entities, exclude_categories). */
  q?: Record<string, string | null | undefined>;
}

let setStack: ((s: Drill[]) => void) | null = null;
let current: Drill[] = [];
const save = (stack: Drill[], how: "pushState" | "replaceState") => {
  try {
    history[how]({ drill: stack }, "");
  } catch {
    // History can be unavailable in embedded pages; the drawer still works without Back.
  }
};

/** Open the drawer, or go one level deeper when it is already open. */
export function openDrill(d: Drill) {
  const next = [...current, d];
  save(next, "pushState");
  setStack?.(next);
}

/** The same slice over another period, without adding a level. */
function retarget(from: string, to: string) {
  const next = [...current.slice(0, -1), { ...current.at(-1)!, from, to }];
  save(next, "replaceState");
  setStack?.(next);
}

/** Mounted once by the shell. */
export function DrillHost() {
  const [stack, set] = useState<Drill[]>([]);
  current = stack;
  useEffect(() => {
    setStack = (s) => {
      current = s;
      set(s);
    };
    const on = (e: PopStateEvent) => setStack?.((e.state as { drill?: Drill[] } | null)?.drill ?? []);
    window.addEventListener("popstate", on);
    return () => {
      window.removeEventListener("popstate", on);
      setStack = null;
    };
  }, []);
  const depth = stack.length;
  useEffect(() => {
    document.body.classList.toggle("drill-open", depth > 0);
  }, [depth > 0]);
  if (!depth) return null;
  const close = () => {
    setStack?.([]);
    if ((history.state as { drill?: Drill[] } | null)?.drill) history.go(-depth);
  };
  return createPortal(<Drawer d={stack[depth - 1]!} parent={stack[depth - 2]} onClose={close} />, document.body);
}

const drillPath = (d: Drill) => {
  const p = new URLSearchParams({ kind: d.kind, from: d.from, to: d.to });
  if (d.accounts?.length) p.set("accounts", d.accounts.join(","));
  if (d.merchant) p.set("merchant", d.merchant);
  for (const [k, v] of Object.entries(d.q ?? {})) if (v) p.set(k, v);
  return `/reports/explore?${p}`;
};

const isMonth = (d: Drill) => d.from.endsWith("-01") && d.to === monthEnd(d.from.slice(0, 7));
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

type Part = "categories" | "merchants" | "weekdays" | "entities";

function Drawer({ d, parent, onClose }: { d: Drill; parent: Drill | undefined; onClose: () => void }) {
  const { entities, categories, refreshReview } = useApp();
  const { data, error, loading } = useApi<any>(drillPath(d));
  const [part, setPart] = useState<Part | null>(null);
  const [shown, setShown] = useState(40);
  const [recat, setRecat] = useState<any | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const id = `${d.kind}|${d.title}|${d.merchant ?? ""}|${d.accounts?.join() ?? ""}`;
  useEffect(() => {
    setPart(null);
    setShown(40);
    body.current?.scrollTo({ top: 0 });
  }, [id]);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    return () => before?.focus?.({ preventScroll: true });
  }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // A sheet on top (the category picker) takes Escape first.
      if (document.querySelector(".sheet")) return;
      if (e.key === "Escape") onClose();
      // Keep Tab inside the dialog.
      if (e.key === "Tab" && panel.current) {
        const f = [...panel.current.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input")];
        const first = f[0];
        const last = f.at(-1);
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) (e.preventDefault(), last?.focus());
        else if (!e.shiftKey && document.activeElement === last) (e.preventDefault(), first?.focus());
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);

  const day = d.from === d.to;
  const step = isMonth(d) || day ? (n: number) => (day ? retarget(addDays(d.from, n), addDays(d.to, n)) : retarget(monthStart(monthShift(d.from.slice(0, 7), n)), monthEnd(monthShift(d.from.slice(0, 7), n)))) : null;
  const history_: any[] = data?.history ?? [];
  const usual: number | null = data?.monthly_average_cents ?? null;
  const bars = useCallback(
    (t: Theme) => {
      const base = d.kind === "income" ? t.in : t.accent;
      return {
        grid: { left: 4, right: 0, top: 18, bottom: 0, containLabel: true },
        tooltip: { trigger: "axis", axisPointer: { type: "shadow", shadowStyle: { color: `${t.muted}14` } }, formatter: (ps: any[]) => {
          const h = history_[ps[0].dataIndex];
          return h ? `<b>${money(h.cents)}</b><br><span style="opacity:.7">${rangeLabel(h.start, h.end)} · ${h.count} transaction${h.count === 1 ? "" : "s"}</span>` : "";
        } },
        xAxis: { type: "category", data: history_.map((h) => monthName(h.start.slice(0, 7))), axisTick: { show: false }, axisLine: { lineStyle: { color: t.line } }, axisLabel: { color: t.muted, fontSize: 11 } },
        yAxis: { type: "value", splitNumber: 3, splitLine: { lineStyle: { color: t.line } }, axisLabel: { color: t.muted, fontSize: 11, formatter: (v: number) => compact(v) } },
        series: [
          {
            type: "bar",
            barMaxWidth: 24,
            data: history_.map((h) => ({ value: h.cents, itemStyle: { color: h.end >= d.from && h.start <= d.to ? base : `${base}55`, borderRadius: [4, 4, 0, 0] } })),
            markLine: usual ? { silent: true, symbol: "none", lineStyle: { color: t.muted, type: [6, 4], width: 1.5 }, label: { formatter: `Average ${compact(usual)}`, position: "insideEndTop", color: t.ink, fontSize: 11, backgroundColor: `${t.surface}d9`, padding: [1, 4], borderRadius: 3 }, data: [{ yAxis: usual }] } : undefined,
          },
        ],
      };
    },
    [data, d.from, d.to],
  );

  const parts: Array<[Part, string]> = data
    ? ([
        ["categories", "Categories", data.categories.length > 1],
        ["merchants", d.kind === "income" ? "Payers" : "Merchants", data.merchants.length > 1],
        ["entities", "Businesses", data.entities.length > 1],
        ["weekdays", "Weekdays", !day && data.count > 1],
      ] as Array<[Part, string, boolean]>)
        .filter(([, , on]) => on)
        .map(([k, l]) => [k, l])
    : [];
  const active = part && parts.some(([k]) => k === part) ? part : parts[0]?.[0] ?? null;
  const sub = (x: Partial<Drill> & { title: string }): Drill => {
    const { emoji: _e, ...rest } = d;
    return { ...rest, ...x };
  };
  const rows: Array<{ label: any; cents: number; count?: number; go?: Drill }> = !data
    ? []
    : active === "categories"
      ? data.categories.map((c: any) => ({ label: <CatName account={c.account} />, cents: c.cents, count: c.count, go: sub({ title: catLabel(c.account), emoji: catEmoji(c.account), accounts: [c.account] }) }))
      : active === "merchants"
        ? data.merchants.slice(0, 12).map((m: any) => ({ label: <span class="drill-m"><Avatar name={m.name} /> <span>{m.name}</span></span>, cents: m.cents, count: m.count, go: sub({ title: m.name, merchant: m.name }) }))
        : active === "entities"
          ? data.entities.map((e: any) => {
              const ent = entities.find((x) => x.slug === e.entity);
              return { label: ent?.name ?? e.entity ?? "No business", cents: e.cents, ...(e.entity ? { go: sub({ title: `${d.title} · ${ent?.name ?? e.entity}`, ...(d.emoji ? { emoji: d.emoji } : {}), q: { ...d.q, entity: e.entity } }) } : {}) };
            })
          : data.weekdays.map((w: any, i: number) => ({ label: DOW[i], cents: w.cents, count: w.count }));
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.cents)));

  const move = async (to: string) => {
    const t = recat;
    setRecat(null);
    try {
      await api(`/transactions/${t.id}`, { method: "PATCH", body: { category: { to, from: t.category } } });
      toast(`Moved to ${leaf(to)}`);
      dataChanged();
      refreshReview();
    } catch (e) {
      toast((e as Error).message);
    }
  };

  const prev = data?.previous;
  const diff = prev ? data.total_cents - prev.total_cents : 0;
  const worse = d.kind === "expense" ? diff > 0 : diff < 0;
  const all = new URLSearchParams({ from: d.from, to: d.to });
  if (d.merchant) all.set("q", d.merchant);
  if (d.accounts?.length === 1) all.set("account", d.accounts[0]!);
  const groups: Array<[string, any[]]> = [];
  for (const t of (data?.transactions ?? []).slice(0, shown)) groups.at(-1)?.[0] === t.date ? groups.at(-1)![1].push(t) : groups.push([t.date, [t]]);

  return (
    <>
      <div class="drill-scrim" onClick={onClose} />
      <aside class="drill" role="dialog" aria-modal="true" aria-label={d.title} tabIndex={-1} ref={panel}>
        <header class="drill-head">
          {parent && (
            <button class="icon-btn" onClick={() => history.back()} aria-label={`Back to ${parent.title}`} title={`Back to ${parent.title}`}>
              <span class="flip"><Icon.chevron /></span>
            </button>
          )}
          {d.merchant ? <Avatar name={d.merchant} /> : <span class={`drill-emoji ${d.kind}`} aria-hidden="true">{d.emoji ?? (d.kind === "income" ? "💰" : "💸")}</span>}
          <div class="drill-title">
            <strong>{d.title}</strong>
            {parent && <span class="muted tiny">in {parent.title}</span>}
          </div>
          <button class="icon-btn" onClick={onClose} aria-label="Close">
            <Icon.x />
          </button>
        </header>
        <div class={`drill-body${loading && data ? " stale" : ""}`} ref={body}>
          <div class="drill-period">
            {step && <button class="icon-btn sm" onClick={() => step(-1)} aria-label={day ? "Previous day" : "Previous month"}><span class="flip"><Icon.chevron /></span></button>}
            <span>{rangeLabel(d.from, d.to)}</span>
            {step && <button class="icon-btn sm" onClick={() => step(1)} disabled={!!data && d.to >= data.today} aria-label={day ? "Next day" : "Next month"}><Icon.chevron /></button>}
          </div>
          {error && <ErrorBox error={error} />}
          {!data && !error && <Loading h={420} />}
          {data && (
            <>
              <div class="drill-total">{money(data.total_cents)}</div>
              {(prev.total_cents !== 0 || data.total_cents !== 0) && (
                <div class="drill-delta">
                  {diff === 0 ? (
                    <span class="delta">No change</span>
                  ) : (
                    <span class={`delta ${worse ? "down" : "up"}`}>
                      {diff > 0 ? "↑" : "↓"} {money(Math.abs(diff), true)}
                      {prev.total_cents > 0 && ` (${Math.round((Math.abs(diff) / prev.total_cents) * 100)}%)`}
                    </span>
                  )}
                  <span class="muted small">vs {money(prev.total_cents, true)} in {rangeLabel(prev.from, prev.to)}</span>
                </div>
              )}
              <dl class="drill-stats">
                <div><dt>Transactions</dt><dd>{data.count}</dd></div>
                <div><dt>Average</dt><dd>{money(data.average_cents)}</dd></div>
                <div><dt>Largest</dt><dd>{money(data.largest_cents)}</dd></div>
                <div><dt>Usual month</dt><dd>{usual === null ? "—" : money(usual, true)}</dd></div>
              </dl>
              <section>
                <h3>Last 12 months</h3>
                <Chart option={bars} class="chart drill-chart" onBand={(i) => history_[i] && retarget(history_[i].start, history_[i].end)} label={`${d.title} per month. Click a month to see it.`} />
              </section>
              {active && (
                <section>
                  <div class="tabs drill-tabs" role="group" aria-label="Break down by">
                    {parts.map(([k, l]) => (
                      <button class={`tab${k === active ? " active" : ""}`} aria-pressed={k === active} onClick={() => setPart(k)}>{l}</button>
                    ))}
                  </div>
                  <div class="drill-rows">
                    {rows.map((r) => {
                      const inner = (
                        <>
                          <span class="drill-row-l">{r.label}</span>
                          <span class="drill-row-v num">{money(r.cents)}<small class="muted">{data.total_cents > 0 ? `${Math.round((r.cents / data.total_cents) * 100)}%` : ""}</small></span>
                          <span class={`drill-row-b ${d.kind}`}><i style={{ width: `${(Math.max(0, r.cents) / max) * 100}%` }} /></span>
                        </>
                      );
                      return r.go ? <button class="drill-row" onClick={() => openDrill(r.go!)}>{inner}</button> : <div class="drill-row">{inner}</div>;
                    })}
                  </div>
                </section>
              )}
              <section>
                <div class="spread">
                  <h3>Transactions</h3>
                  {(!d.accounts || d.accounts.length === 1) && data.count > 0 && <a class="card-link" href={`#/transactions?${all}`}>Open in Transactions <Icon.chevron /></a>}
                </div>
                {data.count === 0 && <div class="empty small">Nothing in this period.</div>}
                {groups.map(([date, ts]) => (
                  <div>
                    <div class="drill-day"><span>{dayLabel(date)}</span></div>
                    {ts.map((t) => {
                      const e = entities.find((x) => x.slug === t.entity);
                      return (
                        <div class="drill-tx">
                          <button class="drill-tx-main" onClick={() => t.id && go(`/transactions?id=${t.id}`)} title="Open transaction">
                            <Avatar name={t.payee} />
                            <span class="drill-tx-name">{t.payee}</span>
                            <span class={`num ${d.kind === "income" ? "in" : ""}`}>{d.kind === "income" ? "+" : ""}{money(t.cents)}</span>
                          </button>
                          <span class="drill-tx-meta">
                            {t.single && t.id ? (
                              <button class="cat-chip" onClick={() => setRecat(t)} title="Change category" aria-label={`Category: ${catLabel(t.category)}. Change`}><CatName account={t.category} /><Icon.down /></button>
                            ) : (
                              <span class="cat-chip"><CatName account={t.category} /></span>
                            )}
                            {e && entities.length > 1 && <span class="business-tag" style={businessStyle(e.slug, e.color)}>{e.name}</span>}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ))}
                {data.transactions.length > shown && <button class="linkbtn" onClick={() => setShown(shown + 80)}>Show more ({data.count - shown} left)</button>}
                {data.count > data.transactions.length && shown >= data.transactions.length && <div class="muted small">Showing the latest {data.transactions.length} of {data.count}.</div>}
              </section>
            </>
          )}
        </div>
      </aside>
      <Sheet open={!!recat} onClose={() => setRecat(null)} title={recat ? `Category for ${recat.payee}` : ""}>
        {recat && <CategoryPicker categories={categories} direction={d.kind === "income" ? "in" : "out"} onPick={(a) => (a === recat.category ? setRecat(null) : move(a))} />}
      </Sheet>
    </>
  );
}
