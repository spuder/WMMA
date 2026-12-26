/** ECharts, tree-shaken, themed from the CSS tokens and re-themed on light/dark changes. */
import { BarChart, LineChart, PieChart, SankeyChart, TreemapChart } from "echarts/charts";
import { GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent, TooltipComponent, VisualMapPiecewiseComponent } from "echarts/components";
import * as echarts from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { useEffect, useRef, useState } from "preact/hooks";

echarts.use([LineChart, BarChart, PieChart, SankeyChart, TreemapChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent, MarkAreaComponent, VisualMapPiecewiseComponent, CanvasRenderer]);

export type ChartOption = echarts.EChartsCoreOption;

export interface Theme {
  ink: string;
  muted: string;
  line: string;
  surface: string;
  accent: string;
  in: string;
  out: string;
  warn: string;
  palette: string[];
  dark: boolean;
}

function readTheme(): Theme {
  const cs = getComputedStyle(document.documentElement);
  // The CSS minifier shortens #ffffff to #fff; charts append alpha digits, so expand it again.
  const v = (n: string) => cs.getPropertyValue(n).trim().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, "#$1$1$2$2$3$3");
  const dark = cs.colorScheme.includes("dark") || matchMedia("(prefers-color-scheme: dark)").matches && document.documentElement.dataset["theme"] !== "light";
  return {
    ink: v("--ink"),
    muted: v("--muted"),
    line: v("--line"),
    surface: v("--surface"),
    accent: v("--accent"),
    in: v("--in"),
    out: v("--out"),
    warn: v("--warn"),
    dark,
    // Bright, distinguishable categorical palette (matches --c0…--c7 in styles.css).
    palette: dark
      ? ["#6aa3ff", "#ff8a5c", "#3fcc97", "#b993f7", "#f5c35a", "#f283b2", "#4cc4d8", "#a5bc5f", "#9a9894"]
      : ["#4f8ef7", "#ff7a45", "#2fb886", "#a77bf3", "#f2b33d", "#ec6aa0", "#33b3c9", "#8ea64a", "#a39e98"],
  };
}

export function useTheme(): Theme | null {
  const [t, setT] = useState<Theme | null>(null);
  useEffect(() => {
    setT(readTheme());
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setT(readTheme());
    mq.addEventListener("change", on);
    window.addEventListener("wmma-theme", on);
    return () => {
      mq.removeEventListener("change", on);
      window.removeEventListener("wmma-theme", on);
    };
  }, []);
  return t;
}

/** Escape text for ECharts' HTML tooltips: payees and category names come from bank files. */
export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Blend two #rrggbb colours: `p` = 0 is all `a`, 1 is all `b`. */
export function mix(a: string, b: string, p: number): string {
  const ch = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2].map((i) => Math.round(ch(a, i) * (1 - p) + ch(b, i) * p).toString(16).padStart(2, "0")).join("")}`;
}

export function Chart({
  option,
  class: cls = "chart",
  onClick,
  onBand,
  onHover,
  highlight,
  label,
}: {
  option: (t: Theme) => ChartOption;
  class?: string;
  /** A mark (bar, slice, node…) was clicked. */
  onClick?: ((p: any) => void) | undefined;
  /** Anywhere in a category's column was clicked: easier to hit than a thin bar. `y` is the value at the pointer. */
  onBand?: ((index: number, y: number) => void) | undefined;
  /** Hovered data index (null when the pointer leaves). */
  onHover?: ((index: number | null) => void) | undefined;
  /** Emphasise this data item, e.g. while its legend row is hovered. */
  highlight?: number | null | undefined;
  /** What the chart shows, for screen readers. */
  label?: string | undefined;
}) {
  const el = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const theme = useTheme();
  // Handlers are read when the event fires, so charts never act on a stale closure.
  const on = useRef({ onClick, onBand, onHover });
  on.current = { onClick, onBand, onHover };
  useEffect(() => {
    if (!el.current) return;
    const c = echarts.init(el.current, undefined, { renderer: "canvas" });
    inst.current = c;
    c.on("click", (p: any) => on.current.onClick?.(p));
    c.on("mouseover", (p: any) => p.dataIndex !== undefined && on.current.onHover?.(p.dataIndex));
    c.on("mouseout", () => on.current.onHover?.(null));
    c.on("updateAxisPointer", (e: any) => on.current.onHover?.(e.axesInfo?.[0]?.value ?? null));
    c.on("globalout", () => on.current.onHover?.(null));
    c.getZr().on("click", (e: any) => {
      if (!on.current.onBand || !c.containPixel("grid", [e.offsetX, e.offsetY])) return;
      const [x, y] = c.convertFromPixel({ xAxisIndex: 0, yAxisIndex: 0 }, [e.offsetX, e.offsetY]) as [number, number];
      on.current.onBand(Math.round(x), y);
    });
    c.getZr().on("mousemove", (e: any) => {
      if (on.current.onBand) c.getZr().setCursorStyle(c.containPixel("grid", [e.offsetX, e.offsetY]) ? "pointer" : "default");
    });
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current);
    return () => {
      ro.disconnect();
      c.dispose();
      inst.current = null;
    };
  }, []);
  useEffect(() => {
    if (!inst.current || !theme) return;
    const base: ChartOption = {
      color: theme.palette,
      textStyle: { fontFamily: getComputedStyle(document.body).fontFamily, color: theme.muted },
      animationDuration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 500,
      tooltip: {
        backgroundColor: theme.surface,
        borderColor: theme.line,
        textStyle: { color: theme.ink, fontSize: 13 },
        padding: [8, 12],
        extraCssText: "border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.12);",
        confine: true,
      },
    };
    const o = option(theme);
    inst.current.setOption({ ...base, ...o, tooltip: { ...(base["tooltip"] as object), ...((o["tooltip"] as object) ?? {}) } }, true);
  }, [theme, option]);
  useEffect(() => {
    if (!inst.current || highlight === undefined) return;
    inst.current.dispatchAction({ type: "downplay", seriesIndex: 0 });
    if (highlight !== null) inst.current.dispatchAction({ type: "highlight", seriesIndex: 0, dataIndex: highlight });
  }, [highlight, theme, option]);
  return <div ref={el} class={cls} role="img" aria-label={label} />;
}
