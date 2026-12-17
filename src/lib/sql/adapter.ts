/**
 * Pure adapter converting a flat ClickHouse `JSONCompact` result set
 * (`meta: { name, type }[]` + `data: unknown[][]`) into a `CubeResult` so
 * `CubeView.tsx` can render any SQL query as Table, Bar, Line, Area, Pie,
 * Scatter, Radar, KPI, or Gauge — and export it as CSV — with zero duplicate
 * chart code.
 *
 * PURE module: safe for both server and client components.
 */

import type { CubeResult, CubeResultColumn, CubeResultRow } from "@/lib/cube/engine";

export type SqlColumnMeta = {
  name: string;
  type: string;
};

/** True when a ClickHouse column type represents a numeric quantity (including Nullable/LowCardinality wrappers). */
export function isClickHouseNumericType(chType: string): boolean {
  const unwrapped = chType
    .replace(/^(?:Nullable|LowCardinality)\((.+)\)$/i, "$1")
    .replace(/^(?:Nullable|LowCardinality)\((.+)\)$/i, "$1")
    .trim();
  return /^(?:U?Int(?:8|16|32|64|128|256)|Float(?:32|64)|BFloat16|Decimal(?:32|64|128|256)?\b)/i.test(unwrapped);
}

/** True when a ClickHouse numeric type is floating-point / decimal (keeps decimal precision). */
function isClickHouseDecimalType(chType: string): boolean {
  const unwrapped = chType
    .replace(/^(?:Nullable|LowCardinality)\((.+)\)$/i, "$1")
    .replace(/^(?:Nullable|LowCardinality)\((.+)\)$/i, "$1")
    .trim();
  return /^(?:Float(?:32|64)|BFloat16|Decimal)/i.test(unwrapped);
}

function toNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return JSON.stringify(v);
}

/**
 * Converts flat SQL columns + rows into a `CubeResult` compatible with `CubeView`:
 * - Non-numeric columns become row dimensions (`rowFields` / `cells`).
 * - Numeric columns become plottable measures (`columnMeta` / `values`).
 * - If a query returns ONLY numeric columns (e.g. `SELECT count() AS total`),
 *   there are 0 row dimensions (single-row KPI / Gauge / Table!).
 * - If a query returns ONLY text/date columns (zero numeric columns), all columns
 *   stay as row dimensions with a synthetic hidden-free 0-measure fallback or
 *   text cells so the Table view still displays every column cleanly.
 */
export function sqlResultToCubeResult(
  columns: readonly SqlColumnMeta[],
  data: readonly (readonly unknown[])[],
  label = "SQL",
): CubeResult {
  const dimIndices: number[] = [];
  const measIndices: number[] = [];

  for (let i = 0; i < columns.length; i += 1) {
    if (isClickHouseNumericType(columns[i]!.type)) {
      measIndices.push(i);
    } else {
      dimIndices.push(i);
    }
  }

  // Edge case: text-only SQL result (no numeric columns at all).
  // Keep every column as a dimension and attach a row counter only if needed for CubeView's `columnMeta.length > 0` check.
  const textOnly = measIndices.length === 0 && columns.length > 0;

  const rowFields = dimIndices.map((idx) => {
    const name = columns[idx]!.name;
    return { key: name, label: name, dimension: name };
  });

  const columnMeta: CubeResultColumn[] = textOnly
    ? [{ measure: "_rows", label: "Zeilen", measureLabel: "Zeilen", decimals: 0 }]
    : measIndices.map((idx) => {
        const name = columns[idx]!.name;
        return {
          measure: name,
          label: name,
          measureLabel: name,
          decimals: isClickHouseDecimalType(columns[idx]!.type) ? 2 : 0,
        };
      });

  const rows: CubeResultRow[] = data.map((rec, rowIdx) => {
    const keys: string[] = [];
    const labels: string[] = [];
    for (const idx of dimIndices) {
      const text = toText(rec[idx]);
      keys.push(text || `(leer #${rowIdx})`);
      labels.push(text || "–");
    }
    const values = textOnly
      ? [1]
      : measIndices.map((idx) => toNumber(rec[idx]));
    return {
      key: keys.length > 0 ? keys.join("\u0001") : `row_${rowIdx}`,
      keys,
      label: labels.length > 0 ? labels.join(" · ") : "Gesamt",
      labels,
      values,
    };
  });

  // Compute column totals (sum of finite numeric values; null when empty)
  const totals: (number | null)[] = columnMeta.map((_, ci) => {
    let sum = 0;
    let count = 0;
    for (const r of rows) {
      const v = r.values[ci];
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        sum += v;
        count += 1;
      }
    }
    return count > 0 ? Math.round(sum * 1e6) / 1e6 : null;
  });

  return {
    cubeId: "sql",
    cubeLabel: label,
    columns: columnMeta.map((c) => c.label),
    columnMeta,
    rowFields,
    rows,
    totals,
    show: { totalRow: rows.length > 1 && !textOnly, totalColumn: false },
    hiddenRows: 0,
  };
}
