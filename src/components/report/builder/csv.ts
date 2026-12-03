/**
 * Report editor: the current result as a CSV file, made in the browser from the
 * grid that is already there. Written for Excel with German settings: `;` between
 * the cells, decimal comma, UTF-8 with a byte order mark.
 */

import type { CubeResult } from "@/lib/cube/engine";
import { cubeTable } from "@/lib/cube/table";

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

/**
 * The table as shown in the editor – the same layout (`cubeTable`), written flat:
 * one header line, the row headers repeated on every line, the same total row and
 * total column. A column of a cross table names its dimension, its member and its
 * measure ("Priorität: Hoch · Offene Tickets"), so a line of the file is complete
 * without the header rows above it.
 */
export function resultCsv(result: CubeResult): string {
  const table = cubeTable(result);
  const withUnit = (label: string, unit?: string) => (unit ? `${label} (${unit})` : label);

  const lines: string[][] = [[...table.rowHeadLabels, ...table.leaves.map((l) => withUnit(l.label, result.columnMeta[l.column].unit))].map(text)];
  for (const row of table.body) lines.push([...row.heads.map((h) => text(h.text)), ...row.cells.map(value)]);
  if (table.foot) lines.push([text(table.foot.text), ...Array.from({ length: table.rowHeads - 1 }, () => ""), ...table.foot.cells.map(value)]);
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
