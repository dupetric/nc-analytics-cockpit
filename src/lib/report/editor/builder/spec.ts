/**
 * Report builder: the model of one analysis and how it is stored.
 *
 * A report made with the builder is one analysis: a cube, a structured query
 * (measures, rows, columns, filters, sorting) and how to show it. It is stored
 * as a single allowlisted tag in the report's MDX body:
 *
 *   <QueryCube cube="eingang" spec='{"measures":["eingang"],"rows":["Zeit"]}' chart="line" title="…" />
 *
 * `analysisFromMdx` reads that tag back, including the old form with an MDX
 * `query="SELECT …"`, so reports from the first builder open in the new one.
 *
 * PURE module: importable from client components, server code and scripts.
 */

import { z } from "zod";
import { getCube } from "../../../cube/cubes";
import { parseMdx } from "../../../cube/mdx";
import {
  cubeQueryError,
  fromMdx,
  parseQuerySpec,
  querySpec,
  type AnyCubeQuery,
  type CubeQuery,
  type CubeQueryV2,
} from "../../../cube/query";

/**
 * The values of the `chart` attribute. They are stored in reports: a kind is only
 * ever added at the end, never renamed or removed.
 */
export const CHART_KINDS = ["table", "bar", "hbar", "stacked", "line", "area", "pie", "kpi", "scatter", "timeline", "gauge", "radar"] as const;
export type ChartKind = (typeof CHART_KINDS)[number];

/**
 * English names, as on the chart tabs of the editor. The tabs "Bar" and "Line"
 * cover several stored kinds (toggles "Stacked", "Vertical", "Area"); those
 * variants carry a name of their own here so that every kind can be told apart.
 */
export const CHART_LABEL: Record<ChartKind, string> = {
  table: "Table",
  bar: "Bar",
  hbar: "Horizontal bar",
  stacked: "Stacked bar",
  line: "Line",
  area: "Area",
  pie: "Pie",
  kpi: "KPI tiles",
  scatter: "Scatter",
  timeline: "Timeline",
  gauge: "Gauge",
  radar: "Radar",
};

const CHART_KIND_SET: ReadonlySet<string> = new Set(CHART_KINDS);

export function isChartKind(v: unknown): v is ChartKind {
  return typeof v === "string" && CHART_KIND_SET.has(v);
}

/** `chart` attribute → kind. "off" and "auto" are the values of the first builder. */
export function chartKindOf(attr: string | undefined, rowCount = 0): ChartKind {
  if (isChartKind(attr)) return attr;
  if (attr === "off") return "table";
  return rowCount > 3 ? "line" : "bar";
}

/**
 * eazyBI-style "Axes options" for the first value axis of a chart: a title and
 * the range (min/max/step). Stored as the flat tag attributes
 * axisTitle/axisMin/axisMax/axisStep.
 */
export type AxisOptions = {
  title?: string;
  min?: number;
  max?: number;
  step?: number;
};

export function hasAxisOptions(axis: AxisOptions): boolean {
  return axis.title !== undefined || axis.min !== undefined || axis.max !== undefined || axis.step !== undefined;
}

/** The flat axis attributes of a stored tag → options; unparseable numbers are dropped. */
export function axisOptionsFrom(title: string | undefined, min: string | undefined, max: string | undefined, step: string | undefined): AxisOptions | undefined {
  const num = (v: string | undefined): number | undefined => {
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const axis: AxisOptions = {};
  const t = title?.trim();
  if (t) axis.title = t;
  const m = num(min);
  if (m !== undefined) axis.min = m;
  const x = num(max);
  if (x !== undefined) axis.max = x;
  const s = num(step);
  if (s !== undefined) axis.step = s;
  return hasAxisOptions(axis) ? axis : undefined;
}

/**
 * The colors a series may get (eazyBI: click a legend entry → color). Theme
 * tokens, never hex values: each one has a dark and a light value
 * (`chartTheme()`), so a picked color follows the theme and the branding.
 */
export const SERIES_COLORS = ["accent", "lime", "warn", "bad", "accent2", "good", "nc", "ink3"] as const;
export type SeriesColor = (typeof SERIES_COLORS)[number];

/** Settings of one series, by column key (`cubeColumnKey`: measure, in a cross table with its member). */
export type SeriesStyle = {
  color?: SeriesColor;
  /** eazyBI "Show on right axis": the value axis the series is read against. */
  axis?: "left" | "right";
};
export type SeriesStyles = Record<string, SeriesStyle>;

const seriesStylesSchema = z.record(
  z.string().max(200),
  z.object({ color: z.enum(SERIES_COLORS).optional(), axis: z.enum(["left", "right"]).optional() }).strict(),
);

/** Drops empty entries; undefined when nothing is left. */
export function cleanSeriesStyles(styles: SeriesStyles | undefined): SeriesStyles | undefined {
  if (!styles) return undefined;
  const out: SeriesStyles = {};
  for (const [key, st] of Object.entries(styles)) {
    const clean: SeriesStyle = {};
    if (st.color) clean.color = st.color;
    if (st.axis === "right") clean.axis = "right";
    if (Object.keys(clean).length) out[key] = clean;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The `series` attribute → styles. It is JSON in single quotes like `spec`; keys
 * with a quote or angle bracket cannot be written and are never read.
 */
export function seriesStylesFrom(raw: string | undefined): SeriesStyles | undefined {
  if (!raw) return undefined;
  try {
    const parsed = seriesStylesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? cleanSeriesStyles(parsed.data) : undefined;
  } catch {
    return undefined;
  }
}

function seriesAttr(styles: SeriesStyles): string | null {
  const safe = Object.fromEntries(Object.entries(styles).filter(([k]) => !/['"<>{}]/.test(k)));
  return Object.keys(safe).length ? JSON.stringify(safe) : null;
}

export type Analysis = {
  cube: string;
  query: CubeQuery;
  chart: ChartKind;
  title?: string;
  description?: string;
  /** eazyBI "Data labels": show the value on the bars or points. */
  labels?: boolean;
  /** eazyBI "Axes options" for the first value axis. */
  axis?: AxisOptions;
  /** Color and value axis per series (legend entry). */
  series?: SeriesStyles;
};

/** Stored analysis whose query may be either v1 (`CubeQuery`) or v2 (`CubeQueryV2`). */
export type AnyAnalysis = Omit<Analysis, "query"> & { query: AnyCubeQuery };
/** Builder analysis working exclusively on `CubeQueryV2` (`v: 2`). */
export type AnalysisV2 = Omit<Analysis, "query"> & { query: CubeQueryV2 };

/** German message when the analysis cannot be saved yet, or null. */
export function analysisError(a: AnyAnalysis): string | null {
  const cube = getCube(a.cube);
  if (!cube) return "Wähle zuerst einen Cube.";
  if (a.query.measures.length === 0) return "Ziehe mindestens eine Kennzahl in „Werte“.";
  return cubeQueryError(cube, a.query);
}

/** Attribute values are literal strings in the tag: no quotes or angle brackets. */
function attrText(s: string): string {
  return s.replace(/["<>{}]/g, "").replace(/\s+/g, " ").trim();
}

function attr(body: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*("[^"]*"|'[^']*')`).exec(body);
  return m ? m[1].slice(1, -1) : undefined;
}

/** The stored form of an analysis (v1 or v2): exactly one `<QueryCube … />` tag. */
export function analysisToMdx(a: AnyAnalysis): string {
  const parts = [`cube="${a.cube}"`, `spec='${querySpec(a.query)}'`, `chart="${a.chart}"`];
  if (a.title?.trim()) parts.push(`title="${attrText(a.title)}"`);
  if (a.description?.trim()) parts.push(`description="${attrText(a.description)}"`);
  if (a.labels) parts.push(`labels="on"`);
  if (a.axis) {
    if (a.axis.title?.trim()) parts.push(`axisTitle="${attrText(a.axis.title)}"`);
    if (a.axis.min !== undefined) parts.push(`axisMin="${a.axis.min}"`);
    if (a.axis.max !== undefined) parts.push(`axisMax="${a.axis.max}"`);
    if (a.axis.step !== undefined) parts.push(`axisStep="${a.axis.step}"`);
  }
  const series = a.series && seriesAttr(a.series);
  if (series) parts.push(`series='${series}'`);
  return `<QueryCube ${parts.join(" ")} />`;
}

/**
 * Reads a v1 or v2 analysis from a report body, or null when the body is not
 * a single valid `<QueryCube … />` tag.
 */
export function anyAnalysisFromMdx(source: string): AnyAnalysis | null {
  if (typeof source !== "string") return null;
  const tag = /^\s*<QueryCube\b([^>]*?)\/?>\s*$/.exec(source);
  if (!tag) return null;
  const body = tag[1] ?? "";

  const cubeId = attr(body, "cube");
  const cube = cubeId ? getCube(cubeId) : undefined;
  if (!cubeId || !cube) return null;

  let query: AnyCubeQuery;
  const spec = attr(body, "spec");
  if (spec) {
    const parsed = parseQuerySpec(spec, { allowV2: true });
    if (!parsed.ok) return null;
    query = parsed.query;
  } else {
    const mdx = attr(body, "query");
    if (!mdx) return null;
    try {
      const parsed = parseMdx(mdx);
      if (parsed.cube !== cubeId) return null;
      query = fromMdx(parsed);
    } catch {
      return null;
    }
  }
  if (cubeQueryError(cube, query)) return null;

  // The spec holds free text (names of report-specific measures, filter members).
  // The attributes written after it are read from the tag without the spec, so a
  // name like "chart=" inside the JSON can never be taken for an attribute.
  const withoutSpec = spec ? body.replace(/\bspec\s*=\s*'[^']*'/, " ") : body;
  // `series` is JSON too (member names as keys): read it, then leave it out like the spec
  const series = seriesStylesFrom(attr(withoutSpec, "series"));
  const rest = withoutSpec.replace(/\bseries\s*=\s*'[^']*'/, " ");
  const chartAttr = attr(rest, "chart");
  const chart = chartKindOf(chartAttr === "auto" || chartAttr === undefined ? "off" : chartAttr);
  const title = attr(rest, "title");
  const description = attr(rest, "description");
  const labels = attr(rest, "labels") === "on" ? true : undefined;
  const axis = axisOptionsFrom(attr(rest, "axisTitle"), attr(rest, "axisMin"), attr(rest, "axisMax"), attr(rest, "axisStep"));
  return {
    cube: cubeId,
    query,
    chart,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(axis ? { axis } : {}),
    ...(series ? { series } : {}),
  };
}

/**
 * Reads a v1 or v2 analysis from a report body for the visual builder, or null
 * when the body is not a single valid `<QueryCube … />` (hand-written MDX
 * reports still open in "Source").
 */
export function analysisFromMdx(source: string): AnyAnalysis | null {
  return anyAnalysisFromMdx(source);
}
