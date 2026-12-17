"use client";

import { useEffect, useRef, useState } from "react";
import { BarChart, GaugeChart, LineChart, PieChart, RadarChart, ScatterChart } from "echarts/charts";
import type {
  BarSeriesOption,
  GaugeSeriesOption,
  LineSeriesOption,
  PieSeriesOption,
  RadarSeriesOption,
  ScatterSeriesOption,
} from "echarts/charts";
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  RadarComponent,
  TooltipComponent,
} from "echarts/components";
import type {
  DataZoomComponentOption,
  GridComponentOption,
  LegendComponentOption,
  MarkLineComponentOption,
  RadarComponentOption,
  TooltipComponentOption,
} from "echarts/components";
import * as echarts from "echarts/core";
import type { ComposeOption } from "echarts/core";
import { LabelLayout } from "echarts/features";
import { SVGRenderer } from "echarts/renderers";
import { prefersReducedMotion } from "./motion";

// Tree-shaken: only what the cockpit uses. Add chart types here when needed.
echarts.use([
  LineChart,
  BarChart,
  PieChart,
  ScatterChart,
  GaugeChart,
  RadarChart,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
  // range selector of the "timeline" chart (slider below the chart and zoom inside it)
  DataZoomComponent,
  // coordinate system of the radar chart
  RadarComponent,
  // overlap avoidance for series value labels (`labelLayout: { hideOverlap: true }`)
  LabelLayout,
  SVGRenderer,
]);

export type ChartOption = ComposeOption<
  | LineSeriesOption
  | BarSeriesOption
  | PieSeriesOption
  | ScatterSeriesOption
  | GaugeSeriesOption
  | RadarSeriesOption
  | GridComponentOption
  | LegendComponentOption
  | MarkLineComponentOption
  | TooltipComponentOption
  | DataZoomComponentOption
  | RadarComponentOption
>;

export type ChartTheme = {
  ink: string;
  ink2: string;
  ink3: string;
  line: string;
  panel: string;
  accent: string;
  accent2: string;
  nc: string;
  bad: string;
  warn: string;
  good: string;
  lime: string;
  /** empty part of bars */
  track: string;
  /** axis-pointer shadow / hover background */
  hover: string;
  borderStrong: string;
  font: string;
  /** headline/figure font (Geist in Anexia, same as body font in netcup) */
  headFont: string;
  headWeight: number;
  /** big gauge detail figure color */
  chartDetail: string;
  /** calmer series color for reopened / negative count bars (falls back to bad) */
  chartReopen: string;
  /** ordered series palette (reads --chart-1 .. --chart-8) */
  series: string[];
};

/** Charts use the same CSS custom properties as the rest of the page – no second color list. */
export function chartTheme(): ChartTheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const bodyFont = getComputedStyle(document.body).fontFamily;
  const accent = v("--accent");
  const accent2 = v("--accent-2");
  const nc = v("--nc");
  const bad = v("--bad");
  const warn = v("--warn");
  const good = v("--good");
  const lime = v("--lime");
  const ink = v("--ink");
  const ink3 = v("--ink-3");
  const fallback = [accent, lime, warn, bad, accent2, good, ink3, nc];
  const series = fallback.map((fb, i) => v(`--chart-${i + 1}`) || fb);
  return {
    ink,
    ink2: v("--ink-2"),
    ink3,
    line: v("--line"),
    panel: v("--panel"),
    accent,
    accent2,
    nc,
    bad,
    warn,
    good,
    lime,
    track: v("--track"),
    hover: v("--hover"),
    borderStrong: v("--border-strong"),
    font: bodyFont,
    headFont: v("--font-head") || bodyFont,
    headWeight: Number(v("--font-head-weight")) || 700,
    chartDetail: v("--chart-detail") || ink,
    chartReopen: v("--chart-reopen") || bad,
    series,
  };
}

/** Shared look: transparent background, page font, tooltip in the floating surface of the current design. */
export function baseOption(t: ChartTheme): ChartOption {
  return {
    backgroundColor: "transparent",
    textStyle: { fontFamily: t.font, color: t.ink2 },
    tooltip: {
      backgroundColor: t.panel,
      borderColor: t.borderStrong,
      textStyle: { color: t.ink, fontFamily: t.font, fontSize: 12.5 },
      // the tooltip is a normal HTML element, so it can use the glass tokens directly
      extraCssText:
        "background: var(--glass); border-color: var(--glass-border); border-radius: var(--r-tip, 10px); box-shadow: var(--glass-shadow); -webkit-backdrop-filter: var(--glass-filter); backdrop-filter: var(--glass-filter);",
    },
  };
}

/** Re-renders when the light/dark theme or corporate design changes on <html>. */
function useThemeVersion(): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const mo = new MutationObserver(() => setVersion((v) => v + 1));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-design"] });
    return () => mo.disconnect();
  }, []);
  return version;
}

type Props = {
  /** Builds the option from the page theme; memoize it, a new function re-renders the chart */
  build: (theme: ChartTheme) => ChartOption;
  height: number;
  ariaLabel: string;
  /**
   * Called when a legend entry is clicked, with the series name and the click
   * position in the viewport. The entry then stays visible (no toggling):
   * the report editor opens the series settings instead.
   */
  onLegendClick?: (name: string, x: number, y: number) => void;
};

/** Thin React wrapper around an ECharts instance (SVG renderer, resizes with its container). */
export function EChart({ build, height, ariaLabel, onLegendClick }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const themeVersion = useThemeVersion();
  // the latest callback, so the chart is not set up again when it changes
  const legendClick = useRef(onLegendClick);
  legendClick.current = onLegendClick;

  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const c = echarts.init(node, null, { renderer: "svg" });
    chart.current = c;
    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => c.resize());
    });
    ro.observe(node);
    // where the last click was: the legend event itself carries no position
    let at = { x: 0, y: 0 };
    const down = (e: PointerEvent) => {
      at = { x: e.clientX, y: e.clientY };
    };
    node.addEventListener("pointerdown", down, true);
    c.on("legendselectchanged", (raw) => {
      const handler = legendClick.current;
      if (!handler) return;
      const p = raw as { name: string };
      c.dispatchAction({ type: "legendSelect", name: p.name });
      handler(p.name, at.x, at.y);
    });
    return () => {
      cancelAnimationFrame(resizeRaf);
      node.removeEventListener("pointerdown", down, true);
      ro.disconnect();
      c.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    const t = chartTheme();
    const base = baseOption(t);
    const option = build(t);
    // notMerge: the option is rebuilt from scratch every time. Merging (the default)
    // would keep whatever the previous chart left behind – e.g. an old line/area
    // series when the kind switches to pie, or dataZoom/stack from another kind.
    chart.current?.setOption(
      {
        ...base,
        animation: !prefersReducedMotion(),
        animationDuration: 700,
        animationEasing: "cubicOut",
        animationDurationUpdate: 480,
        animationEasingUpdate: "cubicOut",
        ...option,
        // The chart's own tooltip settings extend the shared look instead of replacing it
        tooltip: { ...(base.tooltip as object), ...(option.tooltip as object) },
      },
      { notMerge: true },
    );
  }, [build, themeVersion]);

  return <div ref={el} className="echart" style={{ height }} role="img" aria-label={ariaLabel} />;
}
