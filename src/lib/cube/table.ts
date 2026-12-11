/**
 * The result of a cube query as a table: which header rows it has, which cell
 * spans what, and the body and total cells in column order.
 *
 * ONE description for every place that shows a result as a grid – the table of
 * the report editor, finished reports, dashboard tiles and the CSV export – so
 * they can never disagree about a header, a row header or a total.
 *
 * v1 results (`result.columnFields === undefined`) keep their exact 1-row (flat)
 * or 3-row (single-column cross table) layout unchanged.
 *
 * v2 results (`result.columnFields !== undefined`) support arbitrary N-level
 * column and row dimensions, `Measures` on Rows / Columns (any position) / Pages,
 * hierarchy depth & inline expand/collapse metadata, `"All others"`, conditional
 * `cellFormats`, and `MeasureFormat` display formatting (`formatCellValue`).
 *
 * PURE module: no React, no DOM; importable from components, server code and scripts.
 */

import type { CellFormatStyle, CubeResult, CubeResultColumn, CubeResultField } from "./engine";
import { MEASURES_DIM, type MeasureFormatKind } from "./schema";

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
   * - "columnField": name of the field(s) across the columns, above its members
   * - "member": a member of a column dimension, above its sub-columns/measures
   * - "total": the heading of the total column
   * - "measure": leaf header cell – the last header row, one cell per leaf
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
  /** v2: 0-based level index on the column axis for grouped header cells. */
  level?: number;
  /** v2: Logical dimension key for column expand/collapse (`onToggleExpand(dim, path)`). */
  dim?: string;
  /** v2: Hierarchy depth of this column member. */
  depth?: number;
  /** v2: Unique hierarchy path of this column member. */
  path?: string;
  expandable?: boolean;
  expanded?: boolean;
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
  /** v2: Logical dimension key for inline expand/collapse (`onToggleExpand(dim, path)`). */
  dim?: string;
  /** v2: Hierarchy depth (0 = All root, 1+ = indented child levels). */
  depth?: number;
  /** v2: Unique hierarchy path (e.g. `"__ALL__"`, `"Jahr:2026"`). */
  path?: string;
  expandable?: boolean;
  expanded?: boolean;
}

export interface TableBodyRow {
  key: string;
  /** One cell per row header column. */
  heads: TableRowHead[];
  /** One value per leaf column; null = no data. */
  cells: (number | null)[];
  /** v2: True on the synthetic `"All others"` row from Top/Bottom N with `others: true`. */
  isOthers?: true;
  /** v2: Evaluated conditional cell formatting aligned 1:1 with `leaves`. */
  formats?: (CellFormatStyle | null)[];
  /** v2: Measure unit of this row when `measuresAxis === "rows"`. */
  unit?: string;
  /** v2: Measure decimals of this row when `measuresAxis === "rows"`. */
  decimals?: number;
  /** v2: Measure format preset of this row when `measuresAxis === "rows"`. */
  format?: MeasureFormatKind;
}

export interface CubeTableLayout {
  /** Number of row header columns: one per row dimension, at least one. */
  rowHeads: number;
  /** One text per row header column for a flat export: the names of the row fields, "" above a single total row. */
  rowHeadLabels: string[];
  /** v2: Number of stacked column-axis header levels (below the optional columnField banner). */
  columnLevels?: number;
  /** The header rows, top to bottom. Every row lists only the cells that start in it. */
  head: TableHeadCell[][];
  leaves: TableLeaf[];
  body: TableBodyRow[];
  /** The total row; absent when the query hides it or a total would only repeat the one row. */
  foot?: { text: string; cells: (number | null)[] };
}

// ── Pure value formatting (`MeasureFormatKind` + German locale) ──────────────

const numberFormatters = new Map<number, Intl.NumberFormat>();

function germanNumber(v: number, maxFractionDigits: number): string {
  const d = Math.max(0, Math.min(6, Math.trunc(maxFractionDigits)));
  let nf = numberFormatters.get(d);
  if (!nf) {
    nf = new Intl.NumberFormat("de-DE", { maximumFractionDigits: d });
    numberFormatters.set(d, nf);
  }
  return nf.format(v);
}

/**
 * Formats a numeric cell value according to optional `unit`, `decimals` and
 * v2 `MeasureFormatKind` (`durationHm`, `date`, `integer`, `intPercent`, …).
 * Matches `CubeView`'s v1 German formatting byte-for-byte when `format` is unset.
 */
export function formatCellValue(
  v: number | null | undefined,
  opts?: { unit?: string; decimals?: number; format?: MeasureFormatKind },
): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "–";
  const norm = v === 0 ? 0 : v;
  const format = opts?.format;

  if (format === "durationHm") {
    const sign = norm < 0 ? "-" : "";
    const totalMin = Math.round(Math.abs(norm) * 60);
    const hours = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    return `${sign}${hours}h ${String(mins).padStart(2, "0")}m`;
  }

  if (format === "date") {
    const abs = Math.abs(norm);
    const ms = abs >= 1e11 ? norm : abs >= 1e8 ? norm * 1000 : norm * 86_400_000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "–";
    const dd = String(d.getUTCDate()).padStart(2, "0");
    const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
    return `${dd}.${mm}.${yyyy}`;
  }

  const decimals = opts?.decimals ?? 0;
  const maxFrac = format === "integer" || format === "intPercent" ? decimals : Math.max(1, decimals);
  const formatted = germanNumber(norm, maxFrac);
  return opts?.unit ? `${formatted}\u00A0${opts.unit}` : formatted;
}

// ── Shared helpers ───────────────────────────────────────────────────────────

function hint(f: CubeResultField): { hint?: string } {
  return f.label !== f.dimension ? { hint: `${f.dimension} · ${f.label}` } : {};
}

// ── v1 table layout (unchanged for Golden Master & `table:check` parity) ────

function cubeTableV1(result: CubeResult): CubeTableLayout {
  const cols = result.columnMeta;
  const fields = result.rowFields;
  // a column dimension without a single member has no columns to head
  const column = cols.length > 0 ? result.columnField : undefined;
  const headRows = column ? 3 : 1;

  const leaves: TableLeaf[] = cols.map((c, i) => ({
    kind: "value",
    column: i,
    index: i,
    starts: !!column && (i === 0 || cols[i - 1]?.member !== c.member),
    label: column ? `${column.label}: ${c.memberLabel ?? c.member ?? ""} · ${c.measureLabel}` : c.label,
  }));
  if (column && result.show.totalColumn) {
    // one cell per selected measure, in the order of the query: prefer a regular member
    // so the total column inherits the measure's own unit/decimals (not a calculated member's override)
    const sampleMember = (cols.find((c) => !c.calc && !c.calculatedMember) ?? cols[0])?.member;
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
  const measures: TableHeadCell[] = leaves.map((l, i) => {
    const col = cols[l.column];
    return {
      kind: "measure",
      text: column ? (col?.measureLabel ?? "") : (col?.label ?? ""),
      colSpan: 1,
      rowSpan: 1,
      index: i,
      ...(l.starts ? { starts: true } : {}),
    };
  });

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
      const prev = members[members.length - 1];
      if (l.starts || !prev) {
        members.push({ kind: "member", text: c?.memberLabel ?? c?.member ?? "", colSpan: 1, rowSpan: 1, starts: true });
      } else {
        prev.colSpan++;
      }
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
      const curRow = result.rows[r];
      const startRow = result.rows[start];
      const same =
        r < body.length &&
        curRow !== undefined &&
        startRow !== undefined &&
        curRow.keys.slice(0, f + 1).every((k, i) => k === startRow.keys[i]);
      const curBody = body[r];
      const startBody = body[start];
      if (same && curBody?.heads[f]) {
        curBody.heads[f].span = 0;
      } else {
        if (startBody?.heads[f]) startBody.heads[f].span = r - start;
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

// ── v2 N-level table layout ──────────────────────────────────────────────────

function colHierarchyMeta(
  col: CubeResultColumn | undefined,
  field: CubeResultField | undefined,
  lvl: number,
): Partial<Pick<TableHeadCell, "dim" | "depth" | "path" | "expandable" | "expanded">> {
  if (!col || !field || field.dim === MEASURES_DIM || field.key === MEASURES_DIM) return {};
  const dim = field.dim ?? field.key;
  const depth = col.coordDepths?.[lvl];
  const path = col.coordPaths?.[lvl];
  const expandable = col.coordExpandable?.[lvl];
  const expanded = col.coordExpanded?.[lvl];
  return {
    ...(dim ? { dim } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(path ? { path } : {}),
    ...(expandable !== undefined ? { expandable } : {}),
    ...(expanded !== undefined ? { expanded } : {}),
  };
}

function prefixEqual(a: readonly string[], b: readonly string[], upTo: number): boolean {
  for (let i = 0; i <= upTo; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cubeTableV2(result: CubeResult, colFields: readonly CubeResultField[]): CubeTableLayout {
  const cols = result.columnMeta;
  const fields = result.rowFields;
  const measuresAxis = result.measuresAxis ?? "columns";
  const hasCalcs = cols.some((c) => c.calc !== undefined);
  const nonMeasureColFields = colFields.filter((f) => f.dim !== MEASURES_DIM && f.key !== MEASURES_DIM);
  const hasNonMeasureColDim = nonMeasureColFields.length > 0;
  const measuresIsLastCol =
    measuresAxis === "columns" &&
    colFields.length > 0 &&
    (colFields[colFields.length - 1]?.dim === MEASURES_DIM || colFields[colFields.length - 1]?.key === MEASURES_DIM);

  // Empty column result: 1-row header with only row fields / corner
  if (cols.length === 0) {
    const lead: TableHeadCell[] = fields.length
      ? fields.map((f, i) => ({ kind: "rowField", text: f.label, colSpan: 1, rowSpan: 1, index: i, ...hint(f) }))
      : [{ kind: "corner", text: "", colSpan: 1, rowSpan: 1 }];
    const body: TableBodyRow[] = buildBodyRowsV2(result, fields, []);
    return {
      rowHeads: lead.length,
      rowHeadLabels: lead.map((c) => c.text),
      columnLevels: 0,
      head: [lead],
      leaves: [],
      body,
    };
  }

  // Flat single-row header when no non-Measure dimension sits on Columns
  const isFlat = !hasNonMeasureColDim;

  // Stacked column levels (excluding the top columnField banner):
  // - measuresAxis === "columns": `colFields.length` (e.g. [Team, Prioritaet, Measures] => 3)
  // - measuresAxis === "pages": `colFields.length + (hasCalcs ? 1 : 0)`
  // - measuresAxis === "rows": `colFields.length`
  const extraMeasureLeafLevel = measuresAxis === "pages" && hasCalcs;
  const levelCount = isFlat ? 1 : colFields.length + (extraMeasureLeafLevel ? 1 : 0);
  const headRows = isFlat ? 1 : 1 + levelCount;

  // Build parallel key/text tuples of length `levelCount` for each value column
  const tupleKeys: string[][] = cols.map((c) => {
    if (isFlat) return [c.measure || c.label];
    const keys: string[] = [];
    for (let lvl = 0; lvl < colFields.length; lvl++) {
      const f = colFields[lvl];
      const isMeasureSlot = f?.dim === MEASURES_DIM || f?.key === MEASURES_DIM;
      keys.push(c.coord?.[lvl] ?? (isMeasureSlot ? c.measure : (c.member ?? "")));
    }
    if (extraMeasureLeafLevel) keys.push(c.measure);
    return keys;
  });

  const tupleTexts: string[][] = cols.map((c) => {
    if (isFlat) return [c.label];
    const texts: string[] = [];
    for (let lvl = 0; lvl < colFields.length; lvl++) {
      const f = colFields[lvl];
      const isMeasureSlot = f?.dim === MEASURES_DIM || f?.key === MEASURES_DIM;
      texts.push(c.coordLabels?.[lvl] ?? (isMeasureSlot ? c.measureLabel : (c.memberLabel ?? c.member ?? "")));
    }
    if (extraMeasureLeafLevel) texts.push(c.measureLabel);
    return texts;
  });

  // Build value leaves
  const leaves: TableLeaf[] = cols.map((c, i) => {
    const starts = !isFlat && (i === 0 || tupleKeys[i]?.[0] !== tupleKeys[i - 1]?.[0]);
    let label: string;
    if (isFlat) {
      label = c.label;
    } else if (measuresAxis === "columns") {
      if (measuresIsLastCol) {
        const prefix = colFields
          .slice(0, -1)
          .map((f, idx) => `${f.label}: ${tupleTexts[i]?.[idx] ?? ""}`)
          .join(" · ");
        label = `${prefix} · ${c.measureLabel}`;
      } else {
        label = colFields
          .map((f, idx) => {
            const valText = tupleTexts[i]?.[idx] ?? "";
            return f.dim === MEASURES_DIM || f.key === MEASURES_DIM ? valText : `${f.label}: ${valText}`;
          })
          .join(" · ");
      }
    } else if (measuresAxis === "pages") {
      const prefix = colFields.map((f, idx) => `${f.label}: ${tupleTexts[i]?.[idx] ?? ""}`).join(" · ");
      label = `${prefix} · ${c.measureLabel}`;
    } else {
      // measuresAxis === "rows"
      label = colFields.map((f, idx) => `${f.label}: ${tupleTexts[i]?.[idx] ?? ""}`).join(" · ");
    }
    return { kind: "value", column: i, index: i, starts, label };
  });

  // Append total column leaves when `show.totalColumn` is active
  const valueCount = leaves.length;
  if (hasNonMeasureColDim && result.show.totalColumn) {
    if (measuresAxis === "rows") {
      leaves.push({ kind: "total", column: 0, index: 0, starts: true, label: TOTAL_LABEL });
    } else if (measuresAxis === "pages") {
      const sampleIdx = cols.findIndex((c) => !c.calc && !c.calculatedMember);
      const colIdx = sampleIdx >= 0 ? sampleIdx : 0;
      const sampleCol = cols[colIdx];
      leaves.push({
        kind: "total",
        column: colIdx,
        index: 0,
        starts: true,
        label: sampleCol ? `${TOTAL_LABEL} · ${sampleCol.measureLabel}` : TOTAL_LABEL,
      });
    } else {
      // measuresAxis === "columns": one total leaf per unique non-calc measure in order of appearance
      const seen = new Set<string>();
      const orderedMeasures: string[] = [];
      for (const c of cols) {
        if (!c.calc && !seen.has(c.measure)) {
          seen.add(c.measure);
          orderedMeasures.push(c.measure);
        }
      }
      orderedMeasures.forEach((mk, n) => {
        const regIdx = cols.findIndex((c) => !c.calc && !c.calculatedMember && c.measure === mk);
        const colIdx = regIdx >= 0 ? regIdx : cols.findIndex((c) => !c.calc && c.measure === mk);
        const col = cols[colIdx >= 0 ? colIdx : 0];
        leaves.push({
          kind: "total",
          column: colIdx >= 0 ? colIdx : 0,
          index: n,
          starts: n === 0,
          label: `${TOTAL_LABEL} · ${col?.measureLabel ?? mk}`,
        });
      });
    }
  }
  const totalCount = leaves.length - valueCount;
  const totalHasSubRow = totalCount > 0 && (measuresAxis === "columns" || extraMeasureLeafLevel);

  // Build header rows
  const lead: TableHeadCell[] = fields.length
    ? fields.map((f, i) => ({ kind: "rowField", text: f.label, colSpan: 1, rowSpan: headRows, index: i, ...hint(f) }))
    : [{ kind: "corner", text: "", colSpan: 1, rowSpan: headRows }];

  let head: TableHeadCell[][];
  if (isFlat) {
    const measuresRow: TableHeadCell[] = leaves.map((l, i) => ({
      kind: "measure",
      text: cols[l.column]?.label ?? "",
      colSpan: 1,
      rowSpan: 1,
      index: i,
    }));
    head = [[...lead, ...measuresRow]];
  } else {
    const bannerFields = measuresIsLastCol ? colFields.slice(0, -1) : colFields;
    const bannerText = bannerFields.map((f) => f.label).join(" · ");
    const bannerHint = bannerFields.length === 1 && bannerFields[0] ? hint(bannerFields[0]) : {};

    const topRow: TableHeadCell[] = [
      ...lead,
      { kind: "columnField", text: bannerText, colSpan: valueCount, rowSpan: 1, starts: true, ...bannerHint },
      ...(totalCount > 0
        ? [
            {
              kind: "total" as const,
              text: TOTAL_LABEL,
              colSpan: totalCount,
              rowSpan: totalHasSubRow ? headRows - 1 : headRows,
              starts: true,
            },
          ]
        : []),
    ];

    const intermediateRows: TableHeadCell[][] = [];
    for (let lvl = 0; lvl < levelCount - 1; lvl++) {
      const rowCells: TableHeadCell[] = [];
      let start = 0;
      while (start < valueCount) {
        let end = start + 1;
        const startKeys = tupleKeys[start] ?? [];
        while (end < valueCount && prefixEqual(startKeys, tupleKeys[end] ?? [], lvl)) {
          end++;
        }
        const prevKeys = start > 0 ? (tupleKeys[start - 1] ?? []) : undefined;
        const starts = start === 0 || lvl === 0 || (prevKeys !== undefined && !prefixEqual(startKeys, prevKeys, lvl - 1));
        rowCells.push({
          kind: "member",
          text: tupleTexts[start]?.[lvl] ?? "",
          colSpan: end - start,
          rowSpan: 1,
          level: lvl,
          ...(starts ? { starts: true } : {}),
          ...colHierarchyMeta(cols[start], colFields[lvl], lvl),
        });
        start = end;
      }
      intermediateRows.push(rowCells);
    }

    const lastLvl = levelCount - 1;
    const lastField = lastLvl < colFields.length ? colFields[lastLvl] : undefined;
    const leafRow: TableHeadCell[] = [];
    for (let i = 0; i < valueCount; i++) {
      const leaf = leaves[i];
      leafRow.push({
        kind: "measure",
        text: tupleTexts[i]?.[lastLvl] ?? "",
        colSpan: 1,
        rowSpan: 1,
        index: i,
        ...(leaf?.starts ? { starts: true } : {}),
        ...colHierarchyMeta(cols[i], lastField, lastLvl),
      });
    }
    if (totalHasSubRow) {
      for (let i = valueCount; i < leaves.length; i++) {
        const leaf = leaves[i];
        const col = leaf ? cols[leaf.column] : undefined;
        leafRow.push({
          kind: "measure",
          text: col?.measureLabel ?? TOTAL_LABEL,
          colSpan: 1,
          rowSpan: 1,
          index: i,
          ...(leaf?.starts ? { starts: true } : {}),
        });
      }
    }

    head = [topRow, ...intermediateRows, leafRow];
  }

  const body = buildBodyRowsV2(result, fields, leaves);

  const foot =
    result.show.totalRow && fields.length > 0 && result.rows.length > 1
      ? { text: TOTAL_LABEL, cells: leaves.map((l) => (l.kind === "value" ? result.totals[l.index] : result.grandTotal?.[l.index]) ?? null) }
      : undefined;

  return {
    rowHeads: lead.length,
    rowHeadLabels: lead.map((c) => c.text),
    columnLevels: levelCount,
    head,
    leaves,
    body,
    ...(foot ? { foot } : {}),
  };
}

function buildBodyRowsV2(
  result: CubeResult,
  fields: readonly CubeResultField[],
  leaves: readonly TableLeaf[],
): TableBodyRow[] {
  const body: TableBodyRow[] = result.rows.map((row) => {
    const formats = row.cellFormats
      ? leaves.map((l) => (l.kind === "value" ? (row.cellFormats?.[l.index] ?? null) : null))
      : undefined;
    return {
      key: row.key,
      heads: fields.length
        ? fields.map((f, i) => {
            const dim = f.dim ?? f.key;
            const depth = row.depths?.[i];
            const path = row.paths?.[i];
            const expandable = row.expandable?.[i];
            const expanded = row.expanded?.[i];
            return {
              text: row.labels[i] ?? "",
              member: row.keys[i],
              field: i,
              span: 1,
              ...(dim && dim !== MEASURES_DIM ? { dim } : {}),
              ...(depth !== undefined ? { depth } : {}),
              ...(path ? { path } : {}),
              ...(expandable !== undefined ? { expandable } : {}),
              ...(expanded !== undefined ? { expanded } : {}),
            };
          })
        : [{ text: TOTAL_LABEL, field: 0, span: 1 }],
      cells: leaves.map((l) => (l.kind === "value" ? row.values[l.index] : row.total?.[l.index]) ?? null),
      ...(row.isOthers ? { isOthers: true as const } : {}),
      ...(formats ? { formats } : {}),
      ...(row.unit ? { unit: row.unit } : {}),
      ...(row.decimals !== undefined ? { decimals: row.decimals } : {}),
      ...(row.format ? { format: row.format } : {}),
    };
  });

  // Merge consecutive outer row dimension headers when keys & paths match and neither row is `"All others"`
  for (let f = 0; f < fields.length - 1; f++) {
    let start = 0;
    for (let r = 1; r <= body.length; r++) {
      const curRow = result.rows[r];
      const startRow = result.rows[start];
      const same =
        r < body.length &&
        curRow !== undefined &&
        startRow !== undefined &&
        !curRow.isOthers &&
        !startRow.isOthers &&
        curRow.keys.slice(0, f + 1).every((k, i) => k === startRow.keys[i]) &&
        (curRow.paths === undefined ||
          startRow.paths === undefined ||
          curRow.paths.slice(0, f + 1).every((p, i) => p === startRow.paths?.[i]));
      const curBody = body[r];
      const startBody = body[start];
      if (same && curBody?.heads[f]) {
        curBody.heads[f].span = 0;
      } else {
        if (startBody?.heads[f]) startBody.heads[f].span = r - start;
        start = r;
      }
    }
  }

  return body;
}

export function cubeTable(result: CubeResult): CubeTableLayout {
  if (result.columnFields === undefined) return cubeTableV1(result);
  return cubeTableV2(result, result.columnFields);
}
