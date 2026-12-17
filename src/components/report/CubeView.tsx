"use client";

import type { CSSProperties } from "react";
import { useCallback, useMemo } from "react";
import { EChart, type ChartOption, type ChartTheme } from "@/components/EChart";
import { useBalancedRows } from "@/components/Kpis";
import { barData } from "@/components/bars";
import { fmt, keepUnits } from "@/components/format";
import type { CellFormatStyle, CubeResult, CubeResultColumn, CubeResultRow } from "@/lib/cube/engine";
import type { FormatTone } from "@/lib/cube/query";
import type { MeasureFormatKind } from "@/lib/cube/schema";
import { cubeTable, formatCellValue, TOTAL_LABEL, type TableBodyRow, type TableHeadCell, type TableLeaf, type TableRowHead } from "@/lib/cube/table";
import type { AxisOptions, ChartKind, SeriesColor, SeriesStyles } from "@/lib/report/editor/builder/spec";

/**
 * Renders the result of a cube query as a table, a chart or number tiles.
 * The one view for the report builder (live result) and for finished reports,
 * so both always look the same.
 *
 * The table can be made interactive (header and member menus of the builder)
 * through optional props. Without them it is plain text, which is what finished
 * reports and dashboard tiles show.
 */

const MAX_TILES = 12;
const MAX_PIE = 12;
const MAX_RADAR = 12;
/** Every gauge is a chart of its own, so their number is kept small. */
const MAX_GAUGES = 8;
const GAUGES_PER_ROW = 4;

/** What the table needs to act as the result grid of the report builder. All optional. */
export type CubeTableInteraction = {
  /** Click on the header of a measure or calc column; `anchor` is where to open a menu. */
  onMeasureHeader?: (column: CubeResultColumn, anchor: DOMRect) => void;
  /** Click on a row member; `dimIndex` is the position of its dimension on the rows. */
  onRowMember?: (dimIndex: number, memberKey: string, memberLabel: string, anchor: DOMRect) => void;
  /** Click on a value cell to drill through to the underlying source rows (builder only). */
  onCellDrillThrough?: (row: CubeResultRow, column: CubeResultColumn) => void;
  /** v2: Click on an inline `+` / `−` hierarchy toggle in a row or column header. */
  onToggleExpand?: (dim: string, path: string) => void;
  /**
   * The column the rows are ordered by: a measure key, a calc column key or
   * "label". Without `member` the first column of the measure is marked – the
   * same column the engine sorts by.
   */
  sortMark?: { key: string; member?: string; dir: "asc" | "desc" };
  /** Small text badge per column ("Top 5", "> 10"), keyed by `cubeColumnKey`. */
  marks?: Record<string, string>;
};

/**
 * Key of a column for `marks`: the measure key (or calc column key), in a cross
 * table together with the column member. Without a member it names the measure
 * as a whole: its only column, or in a cross table its cell in the total column.
 */
export function cubeColumnKey(measure: string, member?: string): string {
  return member === undefined ? measure : `${measure}\u0001${member}`;
}

const precise = new Map<number, Intl.NumberFormat>();

/** `fmt` shows one decimal at most; a measure defined with more decimals keeps them. */
function num(v: number, decimals = 0): string {
  if (decimals <= 1) return fmt(v);
  let nf = precise.get(decimals);
  if (!nf) {
    nf = new Intl.NumberFormat("de-DE", { maximumFractionDigits: decimals });
    precise.set(decimals, nf);
  }
  return nf.format(v);
}

function value(v: number | null, unit?: string, decimals?: number, format?: MeasureFormatKind): string {
  return formatCellValue(v, { unit, decimals, format });
}

function toneCssVar(tone: FormatTone): string {
  switch (tone) {
    case "good":
      return "var(--good)";
    case "warn":
      return "var(--warn)";
    case "bad":
      return "var(--bad)";
    case "accent":
      return "var(--accent)";
    case "muted":
      return "var(--ink-3)";
    case "bold":
      return "var(--ink)";
  }
}

function cellFormatProps(fmtStyle: CellFormatStyle | null | undefined): { cls: string; style?: CSSProperties } {
  if (!fmtStyle) return { cls: "" };
  if (fmtStyle.intensity !== undefined) {
    const t = Math.max(0, Math.min(1, fmtStyle.intensity));
    const mixPct = Math.round(t * 100);
    const alphaPct = Math.round(10 + t * 26);
    const lowVar = toneCssVar(fmtStyle.lowTone ?? "muted");
    const highVar = toneCssVar(fmtStyle.highTone ?? fmtStyle.tone);
    return {
      cls: " cube-heat",
      style: {
        backgroundColor: `color-mix(in srgb, color-mix(in srgb, ${highVar} ${mixPct}%, ${lowVar}) ${alphaPct}%, transparent)`,
      },
    };
  }
  return { cls: ` cube-tone-${fmtStyle.tone}` };
}

/** Member names come from the data; in a chart tooltip they would be rendered as HTML. */
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function palette(t: ChartTheme): string[] {
  return t.series;
}

/** Maps stored series color keys onto the active design's --chart-1 .. --chart-8 palette. */
const SERIES_COLOR_INDEX: Record<SeriesColor, number> = {
  accent: 0,
  lime: 1,
  warn: 2,
  bad: 3,
  accent2: 4,
  good: 5,
  ink3: 6,
  nc: 7,
};

/** A result without a row dimension is one row over everything. */
function rowLabel(result: CubeResult, row: CubeResultRow): string {
  return result.rowFields.length === 0 ? TOTAL_LABEL : row.label;
}

/** Round numbers a scale may end at, as multiples of a power of ten. */
const COARSE_STEPS = [1, 2, 5, 10];
const FINE_STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];

/** The next round number at or above `v`: one of `steps` times a power of ten. */
function niceCeil(v: number, steps: number[]): number {
  if (!Number.isFinite(v) || v <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  const step = steps.find((s) => v / pow <= s + 1e-9) ?? 10;
  return step * pow;
}

/** A column together with its position in `row.values`. */
type Plotted = CubeResultColumn & { index: number };

function legend(t: ChartTheme) {
  return { top: 0, left: 0, type: "scroll" as const, textStyle: { color: t.ink2, fontSize: 12 }, icon: "roundRect", itemWidth: 12, itemHeight: 6 };
}

/** The chart options the author can set (eazyBI: "Data labels", "Axes options"). */
export type ChartOptions = {
  /** Show the value on the bars or points (not needed for pie/kpi/gauge/table). */
  labels?: boolean;
  /** Title and range of the first value axis. */
  axis?: AxisOptions;
  /** Color and value axis per series, by `cubeColumnKey`. */
  series?: SeriesStyles;
};

/**
 * The ECharts option for every chart kind that is one chart ("gauge" is one chart
 * per column, see `gaugeOption`; "table" and "kpi" are HTML). Every column is
 * plotted, calc columns included – except in "stacked" and "pie", where a share
 * or a running sum next to its own base measure would be counted twice.
 */
export function cubeChartOption(result: CubeResult, chart: ChartKind, t: ChartTheme, opts?: ChartOptions): ChartOption {
  const colors = palette(t);
  const all: Plotted[] = result.columnMeta.map((c, index) => ({ ...c, index }));

  if (chart === "pie") {
    const col = all.find((c) => !c.calc && !c.calculatedMember) ?? all[0];
    const rows = result.rows.filter((r) => !r.calculated && (r.values[col.index] ?? 0) > 0).slice(0, MAX_PIE);
    return {
      color: colors,
      tooltip: {
        trigger: "item",
        formatter: (raw: unknown) => {
          const p = raw as { name: string; value: number; percent: number };
          return `${esc(p.name)}<br><b>${value(p.value, col.unit, col.decimals)}</b> (${fmt(p.percent)}\u00A0%)`;
        },
      },
      legend: { bottom: 0, type: "scroll", textStyle: { color: t.ink2, fontSize: 12 }, icon: "circle", itemWidth: 9, itemHeight: 9 },
      series: [
        {
          type: "pie",
          radius: ["46%", "72%"],
          center: ["50%", "44%"],
          itemStyle: { borderColor: t.panel, borderWidth: 2 },
          label: { color: t.ink2, formatter: "{b}: {d}\u00A0%" },
          labelLayout: { hideOverlap: true },
          data: rows.map((r) => ({ name: rowLabel(result, r), value: r.values[col.index] as number })),
        },
      ],
    };
  }

  if (chart === "scatter") {
    // the caller makes sure there are two columns
    const [x, y] = all;
    const axis = (c: Plotted) => ({
      type: "value" as const,
      name: c.label,
      nameTextStyle: { color: t.ink2, fontSize: 12 },
      // start at the data instead of at zero: the cloud should fill the plot
      scale: true,
      splitLine: { lineStyle: { color: t.line } },
      axisLine: { lineStyle: { color: t.line } },
      axisLabel: { color: t.ink2, hideOverlap: true, formatter: (v: number) => (c.unit ? `${fmt(v)}\u00A0${c.unit}` : fmt(v)) },
    });
    return {
      color: colors,
      // room for the axis names, which are not part of `containLabel`
      grid: { left: 8, right: 16, top: 30, bottom: 26, containLabel: true },
      tooltip: {
        trigger: "item",
        formatter: (raw: unknown) => {
          const p = raw as { name: string; value: [number, number] };
          return `<b>${esc(p.name)}</b><br>${esc(x.label)}: <b>${value(p.value[0], x.unit, x.decimals)}</b><br>${esc(y.label)}: <b>${value(p.value[1], y.unit, y.decimals)}</b>`;
        },
      },
      // "Axes options" address the second measure: the axis the points are read against
      xAxis: { ...axis(x), nameLocation: "middle", nameGap: 28 },
      yAxis: {
        ...axis(y),
        name: opts?.axis?.title ?? y.label,
        nameLocation: "end",
        nameTextStyle: { color: t.ink2, fontSize: 12, align: "left" },
        ...(opts?.axis?.min !== undefined ? { min: opts.axis.min } : {}),
        ...(opts?.axis?.max !== undefined ? { max: opts.axis.max } : {}),
        ...(opts?.axis?.step !== undefined ? { interval: opts.axis.step } : {}),
      },
      series: [
        {
          type: "scatter",
          symbolSize: 11,
          itemStyle: { opacity: 0.85 },
          // a point needs both values
          data: result.rows.flatMap((r) => {
            const a = r.values[x.index];
            const b = r.values[y.index];
            return a === null || b === null ? [] : [{ name: rowLabel(result, r), value: [a, b] }];
          }),
          ...(opts?.labels
            ? {
                label: {
                  show: true,
                  color: t.ink2,
                  fontSize: 11,
                  position: "top",
                  // the second measure is the value a point stands for
                  formatter: (raw: unknown) => {
                    const p = raw as { value: [number, number] };
                    return value(p.value[1], y.unit, y.decimals);
                  },
                },
                labelLayout: { hideOverlap: true },
              }
            : {}),
        },
      ],
    } as ChartOption;
  }

  if (chart === "radar") {
    const rows = result.rows.slice(0, MAX_RADAR);
    // One scale for all spokes: only then the shape of a series says something.
    const values = rows.flatMap((r) => all.map((c) => r.values[c.index])).filter((v): v is number => v !== null);
    const high = Math.max(0, ...values);
    const low = Math.min(0, ...values);
    // The scale ends closely above the largest value, so the shapes use the space.
    const max = high > 0 ? niceCeil(high, FINE_STEPS) : low < 0 ? 0 : 1;
    const min = low < 0 ? -niceCeil(-low, FINE_STEPS) : 0;
    return {
      color: colors,
      legend: all.length > 1 ? legend(t) : undefined,
      tooltip: {
        trigger: "item",
        formatter: (raw: unknown) => {
          const p = raw as { dataIndex: number; marker: string; value: (number | null)[] };
          const c = all[p.dataIndex];
          const lines = rows.map((r, i) => `${esc(rowLabel(result, r))}: <b>${value(p.value[i] ?? null, c.unit, c.decimals)}</b>`);
          return `${p.marker}<b>${esc(c.label)}</b><br>${lines.join("<br>")}`;
        },
      },
      radar: {
        center: ["50%", all.length > 1 ? "56%" : "50%"],
        radius: "66%",
        indicator: rows.map((r) => ({ name: rowLabel(result, r), min, max })),
        axisName: { color: t.ink2, fontSize: 12, width: 120, overflow: "truncate" },
        axisLine: { lineStyle: { color: t.line } },
        splitLine: { lineStyle: { color: t.line } },
        splitArea: { show: false },
      },
      series: [
        {
          type: "radar",
          symbol: "circle",
          symbolSize: 5,
          lineStyle: { width: 2 },
          areaStyle: { opacity: 0.12 },
          data: all.map((c) => ({ name: c.label, value: rows.map((r) => r.values[c.index]) })),
        },
      ],
    } as ChartOption;
  }

  const cols = chart === "stacked" ? all.filter((c) => !c.calc && !c.calculatedMember) : all;
  const horizontal = chart === "hbar";
  // "timeline" is a line chart with a range selector below it
  const zoom = chart === "timeline";
  // horizontal bars read top-down, ECharts draws the first category at the bottom
  const rows = horizontal ? [...result.rows].reverse() : result.rows;
  const categories = rows.map((r) => rowLabel(result, r));
  // measures with another unit (e.g. % next to counts) get the second value axis
  const units = [...new Set(cols.map((c) => c.unit ?? ""))];
  const twoAxes = units.length === 2 && !horizontal && chart !== "stacked";
  const styleOf = (c: Plotted) => opts?.series?.[cubeColumnKey(c.measure, c.member)];
  // eazyBI "Show on right axis": once the author puts a series on the right, the
  // axes follow that choice instead of the units
  const manual = !horizontal && chart !== "stacked" && cols.some((c) => styleOf(c)?.axis === "right");
  const dual = manual || twoAxes;
  const axisOf = (c: Plotted) => (manual ? (styleOf(c)?.axis === "right" ? 1 : 0) : twoAxes ? units.indexOf(c.unit ?? "") : 0);
  // the unit an axis shows: the one unit of its series, else none
  const axisUnit = (i: number) => {
    const on = [...new Set(cols.filter((c) => axisOf(c) === i).map((c) => c.unit ?? ""))];
    return on.length === 1 ? on[0] : "";
  };
  const type = chart === "line" || chart === "area" || zoom ? "line" : "bar";

  const valueAxis = (unit: string, second: boolean) => ({
    type: "value" as const,
    splitLine: { show: !second, lineStyle: { color: t.line } },
    axisLabel: { color: t.ink2, hideOverlap: true, formatter: (v: number) => (unit ? `${fmt(v)}\u00A0${unit}` : fmt(v)) },
    // "Axes options" address the first value axis (the left one, or the bottom
    // one of horizontal bars); a second axis of another unit keeps its own range
    ...(opts?.axis && !second
      ? {
          ...(opts.axis.min !== undefined ? { min: opts.axis.min } : {}),
          ...(opts.axis.max !== undefined ? { max: opts.axis.max } : {}),
          ...(opts.axis.step !== undefined ? { interval: opts.axis.step } : {}),
          ...(opts.axis.title ? { name: opts.axis.title, nameTextStyle: { color: t.ink2, fontSize: 12 } } : {}),
        }
      : {}),
  });
  const categoryAxis = {
    type: "category" as const,
    data: categories,
    axisLine: { lineStyle: { color: t.line } },
    axisTick: { show: false },
    axisLabel: { color: t.ink2, margin: 10, hideOverlap: true, ...(horizontal ? { width: 150, overflow: "truncate" as const } : {}) },
  };

  return {
    color: colors,
    // a vertical value axis carries its title above the top of the axis and
    // needs its own room (horizontal bars read it at the right end, no room)
    grid: { left: 8, right: dual ? 8 : 16, top: Math.max(cols.length > 1 ? 36 : 14, opts?.axis?.title && !horizontal ? 44 : 0), bottom: zoom ? 44 : 4, containLabel: true },
    legend: cols.length > 1 ? legend(t) : undefined,
    tooltip: {
      trigger: "axis",
      axisPointer: type === "bar" ? { type: "shadow", shadowStyle: { color: t.hover } } : { type: "line", lineStyle: { color: t.ink3, type: "dashed" } },
      formatter: (raw: unknown) => {
        const items = raw as { dataIndex: number; seriesIndex: number; marker: string; value: number | null }[];
        const i = items[0]?.dataIndex ?? 0;
        const lines = items.map((p) => {
          const c = cols[p.seriesIndex];
          return `${p.marker}${esc(c.label)}: <b>${value(p.value ?? null, c.unit, c.decimals)}</b>`;
        });
        return `<b>${esc(categories[i] ?? "")}</b><br>${lines.join("<br>")}`;
      },
    },
    xAxis: horizontal ? valueAxis(units[0] ?? "", false) : categoryAxis,
    yAxis: horizontal ? categoryAxis : dual ? [valueAxis(axisUnit(0), false), valueAxis(axisUnit(1), true)] : valueAxis(units.length === 1 ? units[0] : "", false),
    ...(zoom
      ? {
          dataZoom: [
            { type: "inside" },
            {
              type: "slider",
              height: 24,
              bottom: 6,
              // ECharts' own slider colors do not follow the page theme
              borderColor: t.line,
              backgroundColor: "transparent",
              fillerColor: t.hover,
              dataBackground: { lineStyle: { color: t.ink3 }, areaStyle: { color: t.track } },
              selectedDataBackground: { lineStyle: { color: t.series[0] }, areaStyle: { color: t.series[0], opacity: 0.15 } },
              handleStyle: { color: t.panel, borderColor: t.series[0] },
              moveHandleStyle: { color: t.ink3 },
              emphasis: { handleStyle: { borderColor: t.series[0] }, moveHandleStyle: { color: t.series[0] } },
              textStyle: { color: t.ink2 },
              brushSelect: false,
            },
          ],
        }
      : {}),
    series: cols.map((c) => ({
      name: c.label,
      type,
      ...(dual ? { yAxisIndex: axisOf(c) } : {}),
      // a color the author picked for this series (stored key resolved via the active design's chart palette)
      ...(styleOf(c)?.color ? { color: colors[SERIES_COLOR_INDEX[styleOf(c)!.color!]] } : {}),
      ...(chart === "stacked" ? { stack: "total" } : {}),
      data: type === "bar" && chart !== "stacked" ? barData(rows.map((r) => r.values[c.index]), horizontal, !!opts?.labels) : rows.map((r) => r.values[c.index]),
      // eazyBI "Data labels": the value on the bar or point, in the unit of the measure
      ...(opts?.labels
        ? {
            label: {
              show: true,
              color: t.ink2,
              fontSize: 11,
              fontWeight: 500,
              distance: 6,
              position: horizontal ? "right" : "top",
              formatter: (raw: unknown) => {
                const p = raw as { value: number | null };
                return p.value === null || p.value === undefined ? "" : value(p.value, c.unit, c.decimals);
              },
            },
            labelLayout: { hideOverlap: true },
          }
        : {}),
      ...(type === "bar"
        ? {
            barMaxWidth: 28,
            ...(chart !== "stacked" && cols.length > 1 ? { barGap: "30%", barCategoryGap: "32%" } : {}),
            itemStyle: { borderRadius: 0 },
          }
        : { symbol: "circle", symbolSize: 6, lineStyle: { width: 2.4 }, ...(chart === "area" ? { areaStyle: { opacity: 0.14 } } : {}) }),
    })),
  } as ChartOption;
}

/**
 * One gauge: a 240° arc filled up to the value. The scale ends at a round number
 * above the value, percentages run to 100. A negative value gets a scale that is
 * symmetric around zero, so the filled part still reads as "how far along".
 */
export function gaugeOption(v: number | null, column: Pick<CubeResultColumn, "unit" | "decimals">, t: ChartTheme): ChartOption {
  const size = Math.abs(v ?? 0);
  const max = column.unit === "%" && size <= 100 ? 100 : niceCeil(size, COARSE_STEPS);
  const min = v !== null && v < 0 ? -max : 0;
  return {
    // nothing to add to the number in the middle
    tooltip: { show: false },
    series: [
      {
        type: "gauge",
        min,
        max,
        startAngle: 210,
        endAngle: -30,
        center: ["50%", "60%"],
        radius: "92%",
        progress: { show: v !== null, width: 12, roundCap: true, itemStyle: { color: t.series[0] } },
        axisLine: { roundCap: true, lineStyle: { width: 12, color: [[1, t.track]] } },
        pointer: { show: false },
        // hidden ticks still push the labels inwards by their length
        axisTick: { show: false, length: 0 },
        splitLine: { show: false, length: 0 },
        // only the two ends of the scale are labelled, just inside the ends of the arc
        splitNumber: 1,
        axisLabel: { distance: 6, color: t.ink3, fontSize: 11, formatter: (x: number) => fmt(x) },
        title: { show: false },
        detail: {
          offsetCenter: [0, 0],
          color: t.chartDetail,
          fontSize: 24,
          fontWeight: t.headWeight,
          fontFamily: t.headFont,
          formatter: () => value(v, column.unit, column.decimals),
        },
        data: [{ value: v ?? min }],
      },
    ],
  } as ChartOption;
}

function Gauge({ v, unit, decimals, height, ariaLabel }: { v: number | null; unit?: string; decimals: number; height: number; ariaLabel: string }) {
  const build = useCallback((t: ChartTheme) => gaugeOption(v, { unit, decimals }, t), [v, unit, decimals]);
  return <EChart build={build} height={height} ariaLabel={ariaLabel} />;
}

/** One gauge per column. A gauge shows one number: the only row, or the total of all rows. */
function Gauges({ result, height }: { result: CubeResult; height: number }) {
  const total = result.rows.length > 1;
  const cols = result.columnMeta.slice(0, MAX_GAUGES);
  const lines = Math.ceil(cols.length / GAUGES_PER_ROW);
  // the caption below every gauge takes about 28px
  const each = Math.max(110, Math.floor(height / lines) - 28);
  const more = result.columnMeta.length - cols.length;
  return (
    <>
      <div className="cube-gauges">
        {cols.map((c, i) => {
          const v = total ? result.totals[i] : result.rows[0].values[i];
          return (
            <figure className="cube-gauge" key={i}>
              <Gauge v={v} unit={c.unit} decimals={c.decimals} height={each} ariaLabel={`${c.label}: ${value(v, c.unit, c.decimals)}`} />
              <figcaption title={c.label}>{c.label}</figcaption>
            </figure>
          );
        })}
      </div>
      {total && <p className="cube-note">Gezeigt wird der Gesamtwert aller Zeilen.</p>}
      {more > 0 && <p className="cube-note">{fmt(more)} weitere Spalten werden nicht angezeigt.</p>}
    </>
  );
}

function KpiTiles({ result }: { result: CubeResult }) {
  // without a row dimension: one tile per measure; with one: one tile per row of the first measure
  const single = result.rowFields.length === 0;
  const first = result.columnMeta[0];
  const tiles = single
    ? result.columnMeta.map((c, i) => ({ key: c.label, label: c.label, v: result.rows[0].values[i], unit: c.unit, decimals: c.decimals, format: c.format }))
    : result.rows.slice(0, MAX_TILES).map((r) => ({ key: r.key, label: r.label, v: r.values[0], unit: r.unit ?? first?.unit, decimals: r.decimals ?? first?.decimals, format: r.format ?? first?.format }));
  const [ref, spans] = useBalancedRows(tiles.length);
  return (
    <>
      <div ref={ref} className="cube-tiles" style={{ "--kpi-cols": Math.min(tiles.length, 4) } as React.CSSProperties}>
        {tiles.map((tile, i) => (
          <div className="cube-tile" key={tile.key} style={spans ? ({ "--kpi-span": spans[i] } as React.CSSProperties) : undefined}>
            <div className="l">{keepUnits(tile.label)}</div>
            <div className="v">
              {tile.v === null
                ? "–"
                : tile.format === "durationHm" || tile.format === "date"
                  ? formatCellValue(tile.v, { format: tile.format })
                  : num(tile.v, tile.decimals)}
              {tile.unit && tile.v !== null && tile.format !== "durationHm" && tile.format !== "date" && (
                <em>{"\u00A0"}{tile.unit}</em>
              )}
            </div>
          </div>
        ))}
      </div>
      {!single && <p className="cube-note">{first?.label}</p>}
    </>
  );
}

export function CubeView({
  result,
  chart,
  height = 320,
  labels,
  axis,
  series,
  onSeriesClick,
  ...table
}: {
  result: CubeResult;
  chart: ChartKind;
  height?: number;
  labels?: boolean;
  axis?: AxisOptions;
  series?: SeriesStyles;
  /** Report editor: a legend entry was clicked (column key, click position in the viewport). */
  onSeriesClick?: (key: string, x: number, y: number) => void;
} & CubeTableInteraction) {
  // `labels`, `axis` and `series` are stable values of the analysis: a new function
  // only when one of them really changes, so ECharts does not re-render for nothing
  const build = useCallback(
    (t: ChartTheme) => cubeChartOption(result, chart, t, labels || axis || series ? { labels, axis, series } : undefined),
    [result, chart, labels, axis, series],
  );
  // legend entries are named by the column label
  const legendClick = onSeriesClick
    ? (name: string, x: number, y: number) => {
        const c = result.columnMeta.find((m) => m.label === name);
        if (c) onSeriesClick(cubeColumnKey(c.measure, c.member), x, y);
      }
    : undefined;

  // no rows, or a column dimension without a single member: nothing to show in any view
  if (result.rows.length === 0 || result.columnMeta.length === 0) {
    return <p className="empty cube-empty">Für diese Auswahl gibt es keine Daten. Prüfe die Filter oder wähle andere Felder.</p>;
  }

  if (chart === "kpi") return <KpiTiles result={result} />;

  if (chart === "table") return <CubeTable result={result} {...table} />;

  if (chart === "gauge") return <Gauges result={result} height={height} />;

  if (chart === "scatter" && result.columnMeta.length < 2) {
    return <p className="empty cube-empty">Für ein Streudiagramm werden zwei Kennzahlen benötigt.</p>;
  }
  // with fewer spokes there is no shape to look at
  if (chart === "radar" && result.rows.length < 3) {
    return <p className="empty cube-empty">Für ein Netzdiagramm werden mindestens drei Zeilen benötigt.</p>;
  }
  if (chart === "pie") {
    const col = result.columnMeta.findIndex((c) => !c.calc && !c.calculatedMember);
    const ci = col >= 0 ? col : 0;
    if (!result.rows.some((r) => !r.calculated && (r.values[ci] ?? 0) > 0)) {
      return <p className="empty cube-empty">Für ein Kreisdiagramm werden positive Werte benötigt.</p>;
    }
  }

  return (
    <EChart
      build={build}
      height={chart === "hbar" ? Math.max(height, Math.min(result.rows.length, 30) * 30 + 60) : height}
      ariaLabel={`${result.cubeLabel}: ${result.columns.join(", ")}`}
      onLegendClick={legendClick}
    />
  );
}

/**
 * The result as a real table: a grid in which the header cells (captions, members
 * of the column dimension, measures) and the row headers (members of the row
 * dimensions) are shaded and the values stand on the card. Totals at the bottom
 * and, for a cross table, optionally on the right.
 *
 * What stands where – header rows, spans, row headers, totals – is decided by
 * `cubeTable` in the cube layer. This component only draws that layout and adds
 * what the report builder needs: header and member menus, sort mark, badges.
 */
export function CubeTable({
  result,
  onMeasureHeader,
  onRowMember,
  onCellDrillThrough,
  onToggleExpand,
  sortMark,
  marks,
}: { result: CubeResult } & CubeTableInteraction) {
  const table = useMemo(() => cubeTable(result), [result]);
  const cols = result.columnMeta;
  const measuresOnRows = result.measuresAxis === "rows";

  const sortedByLabel = sortMark?.key === "label";
  const sorted = sortMark && !sortedByLabel ? cols.findIndex((c) => c.measure === sortMark.key && (sortMark.member === undefined || c.member === sortMark.member)) : -1;
  const ariaSort = sortMark?.dir === "asc" ? "ascending" : "descending";
  const arrow = sortMark && (
    <span className="cube-sort" aria-hidden="true">
      {sortMark.dir === "asc" ? "↑" : "↓"}
    </span>
  );
  const badge = (key: string) => (marks?.[key] ? <span className="cube-mark">{marks[key]}</span> : null);
  /** Numbers stand right; a derived column steps back; the total column is set off by a strong line. */
  const leafClass = (leaf: TableLeaf) => {
    if (leaf.kind === "total") return `n cube-total${leaf.starts ? " cube-edge" : ""}`;
    const col = cols[leaf.column];
    return `n${col?.calc ? " calc" : ""}${leaf.starts && (table.columnLevels ?? 0) >= 2 ? " cube-group-start" : ""}`;
  };
  const valueCell = (v: number | null, i: number, bodyRow?: TableBodyRow, rawRow?: CubeResultRow) => {
    const leaf = table.leaves[i];
    if (!leaf) return <td key={i} className="n">–</td>;
    const col = cols[leaf.column];
    if (!col) return <td key={i} className="n">–</td>;
    const unit = bodyRow?.unit ?? (measuresOnRows ? undefined : col.unit);
    const decimals = bodyRow?.decimals ?? col.decimals;
    const format = bodyRow?.format ?? col.format;
    const formatted = value(v, unit, decimals, format);
    const tone = cellFormatProps(bodyRow?.formats?.[i]);
    const drillHandler = onCellDrillThrough;
    const canDrill = Boolean(drillHandler && rawRow && !rawRow.isOthers && v !== null && leaf.kind === "value");
    return (
      <td key={i} className={`${leafClass(leaf)}${tone.cls}`} style={tone.style} data-label={leaf.label}>
        {canDrill && drillHandler && rawRow ? (
          <button
            type="button"
            className="cube-cellbtn"
            title="Drill through to source rows"
            aria-label={`${rawRow.label}, ${leaf.label}: ${formatted} – show source rows`}
            onClick={() => drillHandler(rawRow, col)}
          >
            {formatted}
          </button>
        ) : (
          formatted
        )}
      </td>
    );
  };

  const expandBtn = (dim: string | undefined, path: string | undefined, expandable: boolean | undefined, expanded: boolean | undefined, label: string) => {
    if (!onToggleExpand || !expandable || !dim || !path) return null;
    const isExp = Boolean(expanded);
    return (
      <button
        type="button"
        className="cube-exp"
        aria-expanded={isExp}
        aria-label={`${isExp ? "Zuklappen" : "Aufklappen"}: ${label}`}
        onClick={() => onToggleExpand(dim, path)}
      >
        {isExp ? "−" : "+"}
      </button>
    );
  };

  const headCell = (c: TableHeadCell, key: number) => {
    const span = { colSpan: c.colSpan > 1 ? c.colSpan : undefined, rowSpan: c.rowSpan > 1 ? c.rowSpan : undefined };
    if (c.kind === "corner") return <td key={key} className="cube-corner" {...span} />;
    if (c.kind === "rowField") {
      // the rows are ordered by their label: marked on the first row dimension
      const isSorted = sortedByLabel && c.index === 0;
      return (
        <th key={key} scope="col" className="cube-field" title={c.hint} aria-sort={isSorted ? ariaSort : undefined} {...span}>
          {c.text}
          {isSorted && arrow}
        </th>
      );
    }
    if (c.kind === "columnField" || c.kind === "member" || c.kind === "total") {
      const cls =
        c.kind === "columnField"
          ? "cube-across cube-field"
          : c.kind === "total"
            ? "cube-across cube-total cube-edge"
            : `cube-across${c.starts && (c.level ?? 0) === 0 ? " cube-group-start" : ""}`;
      const toggle = c.kind === "member" ? expandBtn(c.dim, c.path, c.expandable, c.expanded, c.text) : null;
      return (
        <th key={key} scope="colgroup" className={cls} title={c.hint} {...span}>
          {toggle ? (
            <span className="cube-colmember-in">
              {toggle}
              <span>{c.text}</span>
            </span>
          ) : (
            c.text
          )}
        </th>
      );
    }
    const leaf = table.leaves[c.index ?? 0];
    if (!leaf) return <th key={key} scope="col" {...span}>{c.text}</th>;
    const col = cols[leaf.column];
    if (!col) return <th key={key} scope="col" className={leafClass(leaf)} {...span}>{c.text}</th>;
    if (leaf.kind === "total") {
      return (
        <th key={key} scope="col" className={leafClass(leaf)} {...span}>
          {c.text}
          {badge(cubeColumnKey(col.measure))}
        </th>
      );
    }
    const isSorted = leaf.index === sorted;
    const toggle = expandBtn(c.dim, c.path, c.expandable, c.expanded, c.text);
    const content = (
      <>
        {c.text}
        {isSorted && arrow}
        {badge(cubeColumnKey(col.measure, col.member))}
      </>
    );
    const inner = onMeasureHeader ? (
      <button type="button" className="cube-head" aria-haspopup="menu" onClick={(e) => onMeasureHeader(col, e.currentTarget.getBoundingClientRect())}>
        {content}
      </button>
    ) : (
      content
    );
    return (
      <th key={key} scope="col" className={leafClass(leaf)} aria-sort={isSorted ? ariaSort : undefined} {...span}>
        {toggle ? (
          <span className="cube-colmember-in">
            {toggle}
            {inner}
          </span>
        ) : (
          inner
        )}
      </th>
    );
  };

  const rowHead = (h: TableRowHead, key: number) => {
    // covered by the cell of the same member in a row above
    if (h.span === 0) return null;
    const member = h.member;
    const depth = h.depth ?? 0;
    const toggle = expandBtn(h.dim, h.path, h.expandable, h.expanded, h.text);
    const labelNode =
      onRowMember && member !== undefined ? (
        <button type="button" className="cube-member" aria-haspopup="menu" onClick={(e) => onRowMember(h.field, member, h.text, e.currentTarget.getBoundingClientRect())}>
          {h.text}
        </button>
      ) : (
        h.text
      );
    return (
      <th key={key} scope="row" className="cube-rowhead" data-label={table.rowHeadLabels[h.field] || undefined} rowSpan={h.span > 1 ? h.span : undefined}>
        {depth > 0 || toggle ? (
          <span className="cube-rowhead-in" style={depth > 0 ? { paddingLeft: `${depth * 16}px` } : undefined}>
            {toggle}
            {labelNode}
          </span>
        ) : (
          labelNode
        )}
      </th>
    );
  };

  const hiddenCols = result.hiddenColumns ?? 0;

  return (
    <div className="tablewrap cube-table">
      <table>
        <thead>
          {table.head.map((row, r) => (
            <tr key={r}>{row.map(headCell)}</tr>
          ))}
        </thead>
        <tbody>
          {table.body.map((row, ri) => (
            <tr key={row.key} className={row.isOthers ? "cube-others" : undefined}>
              {row.heads.map(rowHead)}
              {row.cells.map((v, ci) => valueCell(v, ci, row, result.rows[ri]))}
            </tr>
          ))}
        </tbody>
        {table.foot && (
          <tfoot>
            <tr>
              <th scope="row" className="cube-rowhead" colSpan={table.rowHeads > 1 ? table.rowHeads : undefined}>
                {table.foot.text}
              </th>
              {table.foot.cells.map((v, ci) => valueCell(v, ci))}
            </tr>
          </tfoot>
        )}
      </table>
      {result.hiddenRows > 0 && <p className="cube-note">{fmt(result.hiddenRows)} weitere Zeilen sind ausgeblendet (Begrenzung).</p>}
      {hiddenCols > 0 && <p className="cube-note">{fmt(hiddenCols)} weitere Spalten sind ausgeblendet (Begrenzung).</p>}
    </div>
  );
}
