/**
 * The result of a cube query as a table: which header rows it has, which cell
 * spans what, and the body and total cells in column order.
 *
 * ONE description for every place that shows a result as a grid – the table of
 * the report editor, finished reports, dashboard tiles and the CSV export – so
 * they can never disagree about a header, a row header or a total.
 *
 * The header without a column dimension is one row; with one (a cross table) it
 * has three: the name of the field across the columns, its members, the measures.
 *
 *   ┌───────┬───────┬─────┬─────┐      ┌───────┬───────────────────────┬───────────┐
 *   │ Queue │ Alter │  A  │  B  │      │       │       Priorität       │           │
 *   ├───────┼───────┼─────┼─────┤      │       ├───────────┬───────────┤   Total   │
 *   │ VPS   │ < 24h │   3 │   1 │      │ Queue │   Hoch    │  Normal   │           │
 *   │       │ > 7 d │   2 │   0 │      │       ├─────┬─────┼─────┬─────┼─────┬─────┤
 *   ├───────┴───────┼─────┼─────┤      │       │  A  │  B  │  A  │  B  │  A  │  B  │
 *   │ Total         │   5 │   1 │      ├───────┼─────┼─────┼─────┼─────┼─────┼─────┤
 *   └───────────────┴─────┴─────┘      │ VPS   │   3 │   1 │   2 │   0 │   5 │   1 │
 *
 * Every field on an axis is named by its `label` (see `cubeField`): the level
 * that stands there, not the dimension it is a level of. That includes the field
 * across the columns – its members never stand in the header without saying what
 * they are members of.
 *
 * PURE module: no React, no DOM; importable from components, server code and scripts.
 */

import type { CubeResult, CubeResultField } from "./engine";

/** Label of the total row, the total column and the single row of a result without a row dimension. */
export const TOTAL_LABEL = "Total";

/** One column of the grid after the row header columns. */
export interface TableLeaf {
  /** "value": a column of the result. "total": one cell of the total column (one per selected measure). */
  kind: "value" | "total";
  /**
   * Index into `result.columnMeta`: the column itself, or for the total column the
   * first column of the same measure (its label, unit and rounding).
   */
  column: number;
  /** Position of the value in `row.values` (kind "value") or in `row.total` (kind "total"). */
  index: number;
  /** First column of a member of the column dimension, or of the total column. */
  starts: boolean;
  /** The column in one line, for flat exports: "Priorität: Hoch · Offene Tickets". Without the unit. */
  label: string;
}

export interface TableHeadCell {
  /**
   * - "corner": the empty cell above the row headers of a result without a row dimension
   * - "rowField": name of a field on the rows, above its members
   * - "columnField": name of the field across the columns, above its members
   * - "member": a member of the column dimension, above its measures
   * - "total": the heading of the total column
   * - "measure": a measure or calc column – the last header row, one cell per leaf
   */
  kind: "corner" | "rowField" | "columnField" | "member" | "total" | "measure";
  text: string;
  colSpan: number;
  rowSpan: number;
  /** "rowField": position of the field on the rows. "measure": index of its leaf in `leaves`. */
  index?: number;
  /** The cell opens a block of columns: a member of the column dimension or the total column. */
  starts?: boolean;
  /** Dimension and level in full ("Person · Firstname") for a level: the cell itself names only the level. */
  hint?: string;
}

/** A row header cell: one member of a row dimension. */
export interface TableRowHead {
  text: string;
  /** Key of the member; absent on the "Total" label of a result without a row dimension. */
  member?: string;
  /** Position of the member's field on the rows. */
  field: number;
  /**
   * How many rows the cell covers. A member of an outer row dimension stands once
   * for the consecutive rows it groups; the rows after the first carry 0 (covered
   * by the cell above – a flat export writes `text` again).
   */
  span: number;
}

export interface TableBodyRow {
  key: string;
  /** One cell per row header column. */
  heads: TableRowHead[];
  /** One value per leaf column; null = no data. */
  cells: (number | null)[];
}

export interface CubeTableLayout {
  /** Number of row header columns: one per row dimension, at least one. */
  rowHeads: number;
  /** One text per row header column for a flat export: the names of the row fields, "" above a single total row. */
  rowHeadLabels: string[];
  /** The header rows, top to bottom. Every row lists only the cells that start in it. */
  head: TableHeadCell[][];
  leaves: TableLeaf[];
  body: TableBodyRow[];
  /** The total row; absent when the query hides it or a total would only repeat the one row. */
  foot?: { text: string; cells: (number | null)[] };
}

function hint(f: CubeResultField): { hint?: string } {
  return f.label !== f.dimension ? { hint: `${f.dimension} · ${f.label}` } : {};
}

export function cubeTable(result: CubeResult): CubeTableLayout {
  const cols = result.columnMeta;
  const fields = result.rowFields;
  // a column dimension without a single member has no columns to head
  const column = cols.length > 0 ? result.columnField : undefined;
  const headRows = column ? 3 : 1;

  const leaves: TableLeaf[] = cols.map((c, i) => ({
    kind: "value",
    column: i,
    index: i,
    starts: !!column && (i === 0 || cols[i - 1].member !== c.member),
    label: column ? `${column.label}: ${c.memberLabel ?? c.member ?? ""} · ${c.measureLabel}` : c.label,
  }));
  if (column && result.show.totalColumn) {
    // one cell per selected measure, in the order of the query: prefer a regular member
    // so the total column inherits the measure's own unit/decimals (not a calculated member's override)
    const sampleMember = (cols.find((c) => !c.calc && !c.calculatedMember) ?? cols[0]).member;
    let n = 0;
    cols.forEach((c, i) => {
      if (c.calc || c.member !== sampleMember) return;
      leaves.push({ kind: "total", column: i, index: n, starts: n === 0, label: `${TOTAL_LABEL} · ${c.measureLabel}` });
      n++;
    });
  }

  const lead: TableHeadCell[] = fields.length
    ? fields.map((f, i) => ({ kind: "rowField", text: f.label, colSpan: 1, rowSpan: headRows, index: i, ...hint(f) }))
    : [{ kind: "corner", text: "", colSpan: 1, rowSpan: headRows }];
  const measures: TableHeadCell[] = leaves.map((l, i) => ({
    kind: "measure",
    text: column ? cols[l.column].measureLabel : cols[l.column].label,
    colSpan: 1,
    rowSpan: 1,
    index: i,
    ...(l.starts ? { starts: true } : {}),
  }));

  let head: TableHeadCell[][];
  if (!column) {
    head = [[...lead, ...measures]];
  } else {
    const members: TableHeadCell[] = [];
    let values = 0;
    for (const l of leaves) {
      if (l.kind !== "value") continue;
      values++;
      const c = cols[l.column];
      if (l.starts) members.push({ kind: "member", text: c.memberLabel ?? c.member ?? "", colSpan: 1, rowSpan: 1, starts: true });
      else members[members.length - 1].colSpan++;
    }
    const totals = leaves.length - values;
    head = [
      [
        ...lead,
        { kind: "columnField", text: column.label, colSpan: values, rowSpan: 1, starts: true, ...hint(column) },
        ...(totals ? [{ kind: "total" as const, text: TOTAL_LABEL, colSpan: totals, rowSpan: 2, starts: true }] : []),
      ],
      members,
      measures,
    ];
  }

  const body: TableBodyRow[] = result.rows.map((row) => ({
    key: row.key,
    heads: fields.length
      ? fields.map((_, i) => ({ text: row.labels[i] ?? "", member: row.keys[i], field: i, span: 1 }))
      : [{ text: TOTAL_LABEL, field: 0, span: 1 }],
    cells: leaves.map((l) => (l.kind === "value" ? row.values[l.index] : row.total?.[l.index]) ?? null),
  }));
  // A member of an outer row dimension stands once for the rows it groups: as long
  // as it and every field before it stay the same from one row to the next. Compared
  // by key – two different members may carry the same label.
  for (let f = 0; f < fields.length - 1; f++) {
    let start = 0;
    for (let r = 1; r <= body.length; r++) {
      const same = r < body.length && result.rows[r].keys.slice(0, f + 1).every((k, i) => k === result.rows[start].keys[i]);
      if (same) {
        body[r].heads[f].span = 0;
      } else {
        body[start].heads[f].span = r - start;
        start = r;
      }
    }
  }

  const foot =
    result.show.totalRow && fields.length > 0 && result.rows.length > 1
      ? { text: TOTAL_LABEL, cells: leaves.map((l) => (l.kind === "value" ? result.totals[l.index] : result.grandTotal?.[l.index]) ?? null) }
      : undefined;

  return {
    rowHeads: lead.length,
    rowHeadLabels: lead.map((c) => c.text),
    head,
    leaves,
    body,
    ...(foot ? { foot } : {}),
  };
}
