/**
 * WG1 – Visual report builder: MDX query assembly + QueryCube tag round-trip.
 *
 * Turns a `VisualChartConfig` into the MDX-subset query accepted by the closed
 * cube grammar (`src/lib/cube/mdx.ts`) and into the single allowlisted
 * `<QueryCube … />` tag that is the persisted report artifact. The inverse
 * (`visualConfigFromMdx`) parses that artifact back into a config.
 *
 * PURE module (no React, no ECharts, no `server-only`, no node-only APIs):
 * importable from client components (WG2) and node scripts (WG3).
 *
 * ## MDX projection contract
 * - Measures are emitted in the bare engine-accepted form `Measures.<key>`
 *   (e.g. `Measures.offene`) – NOT `[Measures.offene]`, which the closed
 *   grammar rejects.
 * - Row dimension (length 1) is emitted as `{[<dim>].Members}` (e.g.
 *   `{[Queue].Members}`).
 * - No row dimension (length 0) ⇒ aggregates without `ON ROWS` (one "Gesamt" row).
 * - `rowDim` length > 1 is out of scope for v1: `buildQuery` THROWS
 *   `MdxQueryError`. Choice: a loud, type-safe failure (an error string return
 *   could silently be persisted as broken report MDX). The UI surfaces this via
 *   `visualConfigError` (which returns the same German message and never calls
 *   `buildQuery` for length > 1).
 * - `chartType` maps to the QueryCube fixed `chart` mapping: table→"off",
 *   bar→"bar", line→"line".
 * - Optional `title` / `description` are emitted as attributes when set. The
 *   publish guard (`queryCubeProps`/`queryCubeErrors` in `guard.ts`) only
 *   extracts `cube` + `query`, and the `QueryCube` widget ignores unknown
 *   props, so the extra `description` attribute is inert and allowlist-safe –
 *   it exists solely so the MDX round-trip is lossless for `description`.
 */

import { ALL_ROWS_DIM, MdxQueryError, parseMdx } from "../../../cube/mdx";
import type { ChartType, VisualChartConfig } from "./config";

/** Literal `name=…` attribute value (double or single quoted) from a tag body.
 *  Copied from `src/lib/cube/guard.ts` (module-private there; never imported). */
function attr(body: string, name: string): string | undefined {
  const am = new RegExp(`\\b${name}\\s*=\\s*("[^"]*"|'[^']*')`).exec(body);
  if (!am) return undefined;
  return am[1].slice(1, -1);
}

/** Fixed QueryCube `chart` mapping (interface of the query-cube widget). */
const CHART_TO_ATTR: Record<ChartType, string> = { table: "off", bar: "bar", line: "line" };

/** Inverse of `CHART_TO_ATTR`; `null` for anything not a v1 chart type. */
function attrToChartType(value: string | undefined): ChartType | null {
  if (value === undefined || value === "off") return "table";
  if (value === "bar") return "bar";
  if (value === "line") return "line";
  return null;
}

/**
 * Builds the MDX-subset query string for a visual config.
 *
 * Assumes a schema-valid config (the UI gate is `visualConfigError`); for
 * defensive direct calls it throws `MdxQueryError` when the result could not be
 * expressed in the closed grammar (empty measures, more than one row
 * dimension). Unknown cube/measure/dimension names are NOT checked here – the
 * publish guard (`validateCubeQuery`) and the report render reject them with a
 * German error, and `visualConfigError` flags them before PERSISTING.
 */
export function buildQuery(config: VisualChartConfig): string {
  if (config === null || typeof config !== "object") {
    throw new MdxQueryError("Ungültige Konfiguration.");
  }
  const measures = Array.isArray(config.measures) ? config.measures : [];
  const rowDim = Array.isArray(config.rowDim) ? config.rowDim : [];
  if (measures.length === 0) {
    throw new MdxQueryError("Es muss mindestens ein Measure gewählt werden.");
  }
  if (rowDim.length > 1) {
    throw new MdxQueryError("Höchstens eine Zeilendimension wird unterstützt.");
  }
  const columns = `{${measures.map((m) => `Measures.${m}`).join(", ")}}`;
  const rows = rowDim.length === 1 ? `, {[${rowDim[0]}].Members} ON ROWS` : "";
  return `SELECT ${columns} ON COLUMNS${rows} FROM [${config.cubeId}]`;
}

/**
 * Emits EXACTLY ONE allowlisted QueryCube tag (single line) for a config:
 * `<QueryCube cube="…" query="…" chart="off|bar|line" title="…" [description="…"] />`.
 * This is the artifact persisted via the existing PUT /api/reports/[slug].
 */
export function visualConfigToMdx(config: VisualChartConfig): string {
  const query = buildQuery(config);
  const parts = [`cube="${config.cubeId}"`, `query="${query}"`, `chart="${CHART_TO_ATTR[config.chartType]}"`];
  if (config.title !== undefined) parts.push(`title="${config.title}"`);
  if (config.description !== undefined) parts.push(`description="${config.description}"`);
  return `<QueryCube ${parts.join(" ")} />`;
}

/**
 * Inverse of `visualConfigToMdx`: returns the config iff `source` is EXACTLY
 * one buildable `QueryCube` tag (anchored match – no multi-block MDX, no
 * foreign tags, no wrapper markup) with a `cube` + `query` + chartable `chart`,
 * and the query parses into the v1 buildable shape (no `WHERE`, no explicit
 * member list – those cannot be rebuilt by the v1 builder).
 *
 * Returns `null` for any well-formed input that is not such an artifact –
 * never throws.
 */
export function visualConfigFromMdx(source: string): VisualChartConfig | null {
  if (typeof source !== "string") return null;

  const tag = /^\s*<QueryCube\b([^>]*?)\/?>\s*$/.exec(source);
  if (!tag) return null;
  const body = tag[1] ?? "";

  const cube = attr(body, "cube");
  const query = attr(body, "query");
  if (cube === undefined || cube === "") return null;
  if (query === undefined || query === "") return null;

  const chartType = attrToChartType(attr(body, "chart"));
  if (chartType === null) return null;

  // Recover measures / dimensions with the engine's own closed parser.
  let parsed;
  try {
    parsed = parseMdx(query);
  } catch {
    // Not parseable (unparseable but well-formed) ⇒ not a buildable visual report.
    return null;
  }
  // The FROM [cube] of the query must match the tag's cube attribute.
  if (parsed.cube !== cube) return null;
  // A WHERE filter or an explicit member list cannot be rebuilt by v1.
  if (parsed.where) return null;

  let rowDim: string[];
  if (parsed.rows.dim === ALL_ROWS_DIM) {
    rowDim = [];
  } else if (!parsed.rows.all) {
    // Explicit member list – out of the v1 buildable shape.
    return null;
  } else {
    rowDim = [parsed.rows.dim];
  }

  const title = attr(body, "title");
  const description = attr(body, "description");
  const config: VisualChartConfig = {
    cubeId: cube,
    measures: parsed.measures,
    rowDim,
    chartType,
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
  };
  return config;
}
