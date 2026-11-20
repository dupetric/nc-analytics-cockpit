/**
 * WG1 – Visual report builder: declarative chart config model.
 *
 * A `VisualChartConfig` is the small, declarative description of one cube chart
 * (the v1 visual builder): pick a cube, 1..N of its measures, optionally one
 * row-group dimension, a chart type (table/bar/line) and an optional per-chart
 * title. It is the frozen interface consumed by WG2 (visual editor UI) and WG3
 * (persistence/publish regression) and the persisted artifact is the MDX
 * produced by `visualConfigToMdx` in `mdx.ts` (a single allowlisted QueryCube
 * tag) – see mdxts for the exact projection.
 *
 * PURE module (no React, no ECharts, no `server-only`, no node-only APIs):
 * importable from client components (WG2) and node scripts (WG3) alike.
 * Only dependency is zod (already in the repo) plus the read-only cube engine.
 */

import { z } from "zod";
import { getCube } from "../../../cube/cubes";
import { cubeDimension, cubeMeasure } from "../../../cube/schema";
import { validateCubeQuery } from "../../../cube/run";
import { buildQuery } from "./mdx";

/** Order of the v1 chart types (Table / Bar / Line). Frozen for WG2/WG3. */
export const CHART_TYPES = ["table", "bar", "line"] as const;
export type ChartType = (typeof CHART_TYPES)[number];

/**
 * Declarative chart config for one cube chart.
 *
 * - `rowDim` length 0 ⇒ aggregates without `ON ROWS` (single "Gesamt" row);
 *   length 1 ⇒ `{[dim].Members} ON ROWS`; length > 1 is out of scope for v1
 *   (see `visualConfigError` / `buildQuery`).
 * - `title` / `description` are optional per-chart metadata. `title` is emitted
 *   as the QueryCube `title` attribute; `description` as an inert `description`
 *   attribute (the allowlist guard + render widget ignore it) so the MDX
 *   round-trip is lossless for both fields.
 */
export interface VisualChartConfig {
  cubeId: string;
  /** 1..N measure keys declared on the cube (base + calculated). */
  measures: string[];
  /** 0..1 row-group dimension keys declared on the cube (v1). */
  rowDim: string[];
  chartType: ChartType;
  /** Optional per-chart title (emitted as the QueryCube title attribute). */
  title?: string;
  /** Optional per-chart description (round-trips through the MDX tag). */
  description?: string;
}

/** Zod schema for a persisted visual report config. */
export const visualChartConfigSchema = z.object({
  cubeId: z.string().trim().min(1),
  // At least one measure; each a non-empty identifier.
  measures: z.array(z.string().trim().min(1)).min(1),
  // Row-group dimensions; may be empty (no ON ROWS), each a non-empty identifier.
  rowDim: z.array(z.string().trim().min(1)),
  chartType: z.enum(CHART_TYPES),
  title: z.string().optional(),
  description: z.string().optional(),
});

/** German message for the first schema-shape problem, or null when the shape is fine. */
function shapeError(config: unknown): string | null {
  if (config === null || typeof config !== "object") {
    return "Die Konfiguration ist ungültig.";
  }
  const parsed = visualChartConfigSchema.safeParse(config);
  if (parsed.success) return null;
  const first = parsed.error.issues[0];
  const path = first?.path?.[0];
  switch (path) {
    case "cubeId":
      return "Kein Cube ausgewählt.";
    case "measures":
      return "Es muss mindestens ein Measure gewählt werden.";
    case "rowDim":
      return "Ungültige Zeilendimension angegeben.";
    case "chartType":
      return "Ungültiger Diagrammtyp.";
    case "title":
      return "Ungültiger Titel.";
    case "description":
      return "Ungültige Beschreibung.";
    default:
      return "Die Konfiguration ist unvollständig.";
  }
}

/**
 * German error for the first invalid property of a visual config, or null when
 * the config is schema-valid AND cube-valid (every measure/dimension declared
 * for the cube, at most one row dimension, zero-measure case) .
 *
 * Order is significant: shape first, then unknown cube, then measure/dimension
 * membership, then the v1 one-row-dimension limit, and finally the cube engine's
 * own `validateCubeQuery(buildQuery(config))` as the definitive guard.
 */
export function visualConfigError(config: VisualChartConfig): string | null {
  const shape = shapeError(config);
  if (shape) return shape;

  const cube = getCube(config.cubeId);
  if (!cube) {
    return `Unbekannter Cube „[${config.cubeId}]“.`;
  }
  if (config.measures.length === 0) {
    return "Es muss mindestens ein Measure gewählt werden.";
  }
  for (const key of config.measures) {
    if (!cubeMeasure(cube, key)) {
      return `Unbekanntes Measure „{Measures.${key}}“ im Cube „[${cube.id}]“.`;
    }
  }
  for (const key of config.rowDim) {
    if (!cubeDimension(cube, key)) {
      return `Unbekannte Dimension „[${key}]“ im Cube „[${cube.id}]“.`;
    }
  }
  if (config.rowDim.length > 1) {
    return "Höchstens eine Zeilendimension wird unterstützt.";
  }

  // Final belt-and-suspenders pass through the cube engine itself.
  return validateCubeQuery(config.cubeId, buildQuery(config));
}
