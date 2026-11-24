/**
 * Report editor: the current result as a CSV file, made in the browser from the
 * grid that is already there. Written for Excel with German settings: `;` between
 * the cells, decimal comma, UTF-8 with a byte order mark.
 */

import type { CubeResult } from "@/lib/cube/engine";

const number = new Intl.NumberFormat("de-DE", { useGrouping: false, maximumFractionDigits: 6 });

/**
 * A text cell. Names come from the data: a cell starting with `=`, `+`, `-` or `@`
 * would be run as a formula by a spreadsheet, so it gets a leading apostrophe.
 */
function text(s: string): string {
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function value(v: number | null | undefined): string {
  return v === null || v === undefined ? "" : number.format(v);
}

/** The table as shown in the editor: same columns, same total row and total column. */
export function resultCsv(result: CubeResult): string {
  const cols = result.columnMeta;
  const heads = result.rowDims.length ? result.rowDims : [""];
  const cross = result.columnDim !== undefined;
  // one total cell per selected measure, in the order of the query (as in `CubeTable`)
  const totalCols = cross && result.show.totalColumn ? cols.filter((c) => !c.calc && c.member === cols[0]?.member) : [];
  const withUnit = (label: string, unit?: string) => (unit ? `${label} (${unit})` : label);

  const lines: string[][] = [
    [...heads, ...cols.map((c) => withUnit(c.label, c.unit)), ...totalCols.map((c) => withUnit(`Total · ${c.measureLabel}`, c.unit))],
  ];
  for (const row of result.rows) {
    const labels = result.rowDims.length ? row.labels : ["Total"];
    lines.push([...labels.map(text), ...row.values.map(value), ...totalCols.map((_, i) => value(row.total?.[i]))]);
  }
  if (result.show.totalRow && result.rowDims.length > 0 && result.rows.length > 1) {
    lines.push([text("Total"), ...heads.slice(1).map(() => ""), ...result.totals.map(value), ...totalCols.map((_, i) => value(result.grandTotal?.[i]))]);
  }
  lines[0] = lines[0].map(text);
  return lines.map((l) => l.join(";")).join("\r\n") + "\r\n";
}

/** A file name from the report title: letters, digits and dashes only. */
export function fileName(title: string, extension: string): string {
  const base = title
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${base || "report"}.${extension}`;
}

/** Hands a file to the browser without leaving the page. */
export function download(name: string, content: Blob): void {
  const url = URL.createObjectURL(content);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // the click only starts the download; give it a moment before the data is released
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadCsv(title: string, result: CubeResult): void {
  // the byte order mark makes Excel read the file as UTF-8
  download(fileName(title, "csv"), new Blob(["﻿", resultCsv(result)], { type: "text/csv;charset=utf-8" }));
}
