"use client";

import { useCallback } from "react";
import { EChart, type ChartOption, type ChartTheme } from "@/components/EChart";
import { barData } from "@/components/bars";
import { fmt } from "@/components/format";
import type { CubeResult, CubeResultColumn, CubeResultRow } from "@/lib/cube/engine";
import type { AxisOptions, ChartKind, SeriesStyles } from "@/lib/report/editor/builder/spec";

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

function value(v: number | null, unit?: string, decimals?: number): string {
  if (v === null) return "–";
  return unit ? `${num(v, decimals)} ${unit}` : num(v, decimals);
}

/** Member names come from the data; in a chart tooltip they would be rendered as HTML. */
function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function palette(t: ChartTheme): string[] {
  return [t.accent, t.lime, t.warn, t.bad, t.accent2, t.good, t.ink3, t.nc];
}

/** A result without a row dimension is one row over everything. */
function rowLabel(result: CubeResult, row: CubeResultRow): string {
  return result.rowDims.length === 0 ? "Total" : row.label;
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
    const col = all.find((c) => !c.calc) ?? all[0];
    const rows = result.rows.filter((r) => (r.values[col.index] ?? 0) > 0).slice(0, MAX_PIE);
    return {
      color: colors,
      tooltip: {
        trigger: "item",
        formatter: (raw: unknown) => {
          const p = raw as { name: string; value: number; percent: number };
          return `${esc(p.name)}<br><b>${value(p.value, col.unit, col.decimals)}</b> (${fmt(p.percent)} %)`;
        },
      },
      legend: { bottom: 0, type: "scroll", textStyle: { color: t.ink2, fontSize: 12 }, icon: "circle", itemWidth: 9, itemHeight: 9 },
      series: [
        {
          type: "pie",
          radius: ["46%", "72%"],
          center: ["50%", "44%"],
          itemStyle: { borderColor: t.panel, borderWidth: 2 },
          label: { color: t.ink2, formatter: "{b}: {d} %" },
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
      axisLabel: { color: t.ink2, formatter: (v: number) => (c.unit ? `${fmt(v)} ${c.unit}` : fmt(v)) },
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

  const cols = chart === "stacked" ? all.filter((c) => !c.calc) : all;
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
    axisLabel: { color: t.ink2, formatter: (v: number) => (unit ? `${fmt(v)} ${unit}` : fmt(v)) },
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
              selectedDataBackground: { lineStyle: { color: t.accent }, areaStyle: { color: t.accent, opacity: 0.15 } },
              handleStyle: { color: t.panel, borderColor: t.accent },
              moveHandleStyle: { color: t.ink3 },
              emphasis: { handleStyle: { borderColor: t.accent }, moveHandleStyle: { color: t.accent } },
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
      // a color the author picked for this series (a theme token, see SERIES_COLORS)
      ...(styleOf(c)?.color ? { color: t[styleOf(c)!.color!] } : {}),
      ...(chart === "stacked" ? { stack: "total" } : {}),
      data: type === "bar" && chart !== "stacked" ? barData(rows.map((r) => r.values[c.index]), horizontal, !!opts?.labels) : rows.map((r) => r.values[c.index]),
      // eazyBI "Data labels": the value on the bar or point, in the unit of the measure
      ...(opts?.labels
        ? {
            label: {
              show: true,
              color: t.ink2,
              fontSize: 11,
              position: horizontal ? "right" : "top",
              // many line points crowd each other: hide the labels that do not fit
              ...(type === "line" ? { hideOverlap: true } : {}),
              formatter: (raw: unknown) => {
                const p = raw as { value: number | null };
                return p.value === null || p.value === undefined ? "" : value(p.value, c.unit, c.decimals);
              },
            },
          }
        : {}),
      ...(type === "bar"
        ? { barMaxWidth: 28, itemStyle: { borderRadius: 0 } }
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
        progress: { show: v !== null, width: 12, roundCap: true, itemStyle: { color: t.accent } },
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
          color: t.ink,
          fontSize: 24,
          fontWeight: 700,
          fontFamily: t.font,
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

  if (result.rows.length === 0) {
    return <p className="empty cube-empty">Für diese Auswahl gibt es keine Daten. Prüfe die Filter oder wähle andere Felder.</p>;
  }

  if (chart === "kpi") {
    // without a row dimension: one tile per measure; with one: one tile per row of the first measure
    const single = result.rowDims.length === 0;
    const first = result.columnMeta[0];
    const tiles = single
      ? result.columnMeta.map((c, i) => ({ key: c.label, label: c.label, v: result.rows[0].values[i], unit: c.unit, decimals: c.decimals }))
      : result.rows.slice(0, MAX_TILES).map((r) => ({ key: r.key, label: r.label, v: r.values[0], unit: first?.unit, decimals: first?.decimals }));
    return (
      <>
        <div className="cube-tiles">
          {tiles.map((tile) => (
            <div className="cube-tile" key={tile.key}>
              <div className="l">{tile.label}</div>
              <div className="v">
                {tile.v === null ? "–" : num(tile.v, tile.decimals)}
                {tile.unit && tile.v !== null && <em> {tile.unit}</em>}
              </div>
            </div>
          ))}
        </div>
        {!single && <p className="cube-note">{first?.label}</p>}
      </>
    );
  }

  if (chart === "table") return <CubeTable result={result} {...table} />;

  if (chart === "gauge") return <Gauges result={result} height={height} />;

  if (chart === "scatter" && result.columnMeta.length < 2) {
    return <p className="empty cube-empty">Für ein Streudiagramm werden zwei Kennzahlen benötigt.</p>;
  }
  // with fewer spokes there is no shape to look at
  if (chart === "radar" && result.rows.length < 3) {
    return <p className="empty cube-empty">Für ein Netzdiagramm werden mindestens drei Zeilen benötigt.</p>;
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
 * The result as a table: one column per row dimension, then the values; totals at
 * the bottom and, for a cross table, optionally on the right. A cross table has two
 * header rows: the members of the column dimension above the measures.
 */
export function CubeTable({ result, onMeasureHeader, onRowMember, sortMark, marks }: { result: CubeResult } & CubeTableInteraction) {
  const cols = result.columnMeta;
  const heads = result.rowDims.length ? result.rowDims : [""];
  const cross = result.columnDim !== undefined;

  // consecutive columns of the same member form one group below a shared header
  const groups: { label: string; span: number }[] = [];
  const startsGroup = (i: number) => cross && (i === 0 || cols[i - 1].member !== cols[i].member);
  cols.forEach((c, i) => {
    if (startsGroup(i)) groups.push({ label: c.memberLabel ?? c.member ?? "", span: 1 });
    else if (cross) groups[groups.length - 1].span++;
  });

  // The total column has one cell per selected measure, in the order of the query:
  // the order of the base columns of any one member.
  const totalCols = cross && result.show.totalColumn ? cols.filter((c) => !c.calc && c.member === cols[0]?.member) : [];
  const showTotalRow = result.show.totalRow && result.rowDims.length > 0 && result.rows.length > 1;

  const sortedByLabel = sortMark?.key === "label";
  const sorted = sortMark && !sortedByLabel ? cols.findIndex((c) => c.measure === sortMark.key && (sortMark.member === undefined || c.member === sortMark.member)) : -1;
  const ariaSort = sortMark?.dir === "asc" ? "ascending" : "descending";
  const arrow = sortMark && (
    <span className="cube-sort" aria-hidden="true">
      {sortMark.dir === "asc" ? "↑" : "↓"}
    </span>
  );
  const badge = (key: string) => (marks?.[key] ? <span className="cube-mark">{marks[key]}</span> : null);
  const cellClass = (c: CubeResultColumn, i: number) => `n${c.calc ? " calc" : ""}${startsGroup(i) ? " cube-group" : ""}`;
  const totalClass = (i: number) => `n cube-total${i === 0 ? " cube-edge" : ""}`;

  const dimHeads = heads.map((h, i) => (
    <th key={`d${i}`} scope="col" aria-sort={sortedByLabel && i === 0 ? ariaSort : undefined}>
      {h}
      {sortedByLabel && i === 0 && arrow}
    </th>
  ));
  const columnHeads = cols.map((c, i) => {
    const content = (
      <>
        {cross ? c.measureLabel : c.label}
        {i === sorted && arrow}
        {badge(cubeColumnKey(c.measure, c.member))}
      </>
    );
    return (
      <th key={i} scope="col" className={cellClass(c, i)} aria-sort={i === sorted ? ariaSort : undefined}>
        {onMeasureHeader ? (
          <button type="button" className="cube-head" aria-haspopup="menu" onClick={(e) => onMeasureHeader(c, e.currentTarget.getBoundingClientRect())}>
            {content}
          </button>
        ) : (
          content
        )}
      </th>
    );
  });
  const totalHeads = totalCols.map((c, i) => (
    <th key={`t${i}`} scope="col" className={totalClass(i)}>
      {c.measureLabel}
      {badge(cubeColumnKey(c.measure))}
    </th>
  ));

  return (
    <div className="tablewrap cube-table">
      <table>
        <thead>
          {cross && (
            <tr className="cube-members">
              <td colSpan={heads.length} />
              {groups.map((g, i) => (
                <th key={i} scope="colgroup" colSpan={g.span} className="cube-group">
                  {g.label}
                </th>
              ))}
              {totalCols.length > 0 && (
                <th scope="colgroup" colSpan={totalCols.length} className="cube-total cube-edge">
                  Total
                </th>
              )}
            </tr>
          )}
          <tr>
            {dimHeads}
            {columnHeads}
            {totalHeads}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, ri) => (
            <tr key={row.key}>
              {result.rowDims.length === 0 ? (
                <td>{rowLabel(result, row)}</td>
              ) : (
                row.labels.map((l, i) => {
                  // repeat the first dimension only when it changes, like a grouped table
                  const repeat = i === 0 && row.labels.length > 1 && result.rows[ri - 1]?.labels[0] === l;
                  return (
                    <td key={i} className={repeat ? "cube-repeat" : undefined}>
                      {onRowMember && !repeat ? (
                        <button type="button" className="cube-member" aria-haspopup="menu" onClick={(e) => onRowMember(i, row.keys[i], l, e.currentTarget.getBoundingClientRect())}>
                          {l}
                        </button>
                      ) : (
                        l
                      )}
                    </td>
                  );
                })
              )}
              {row.values.map((v, i) => (
                <td key={i} className={cellClass(cols[i], i)}>
                  {value(v, cols[i].unit, cols[i].decimals)}
                </td>
              ))}
              {totalCols.map((c, i) => (
                <td key={`t${i}`} className={totalClass(i)}>
                  {value(row.total?.[i] ?? null, c.unit, c.decimals)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {showTotalRow && (
          <tfoot>
            <tr>
              <td colSpan={heads.length}>Total</td>
              {result.totals.map((v, i) => (
                <td key={i} className={cellClass(cols[i], i)}>
                  {value(v, cols[i].unit, cols[i].decimals)}
                </td>
              ))}
              {totalCols.map((c, i) => (
                <td key={`t${i}`} className={totalClass(i)}>
                  {value(result.grandTotal?.[i] ?? null, c.unit, c.decimals)}
                </td>
              ))}
            </tr>
          </tfoot>
        )}
      </table>
      {result.hiddenRows > 0 && <p className="cube-note">{fmt(result.hiddenRows)} weitere Zeilen sind ausgeblendet (Begrenzung).</p>}
    </div>
  );
}
