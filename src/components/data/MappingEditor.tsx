"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { fmt } from "@/components/format";
import {
  cubeFromDefinition,
  DATE_FORMATS,
  definitionError,
  readDay,
  readNumber,
  readText,
  TIME_PARTS,
  timePartLabel,
  type ColumnMapping,
  type ColumnRole,
  type CubeDefinition,
  type DateFormat,
  type SourceRow,
  type TextPart,
} from "@/lib/cube/definition";
import type { SourceKind } from "@/lib/cube/exec/source-schema";

/**
 * The data mapping of one cube, laid out like eazyBI: one table column per
 * source field (an extra column when a field is used once more, e.g. as
 * average and maximum) with the rows Data type, Dimension, Level or Measure and
 * Advanced options (a popover), then the first source rows. Above it the
 * buttons Generate default names, Hide unmapped columns and Append row count
 * measure. Built-in
 * cubes are shown read-only. Shown on the page of a source without settings
 * (`/data/[id]`) and embedded in the Data Mapping tab of an API source. English
 * like the report editor; default labels that are SAVED into the definition
 * (e.g. "Anzahl nach …") stay German, because they are data, not UI text.
 */

type Source = {
  label: string;
  kind: SourceKind;
  rowCount: number;
  asOf: string;
  columns: string[];
  url?: string;
  fetchedBy?: string;
};

/** "As of" like the data page formats it: de-DE, Europe/Berlin. */
const STAND = new Intl.DateTimeFormat("de-DE", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Berlin",
});
function stand(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : STAND.format(d);
}

const AGG_LABEL = {
  sum: "Sum",
  avg: "Average",
  min: "Minimum",
  max: "Maximum",
} as const;

function keyFrom(text: string, taken: Set<string>): string {
  const base =
    text
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/Ä/g, "Ae")
      .replace(/Ö/g, "Oe")
      .replace(/Ü/g, "Ue")
      .replace(/ß/g, "ss")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 36) || "feld";
  let out = base;
  for (let i = 2; taken.has(out); i++) out = `${base}_${i}`;
  return out;
}

/** eazyBI's "Generate default names": every word of the field name capitalized (created_at → Created At). */
function titleName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

const DATE_FORMAT_LABEL: Record<DateFormat, string> = {
  dmy: "DD.MM.YYYY",
  mdy: "MM/DD/YYYY",
  ymd: "YYYYMMDD",
  unix: "Unix seconds",
  unixms: "Unix milliseconds",
};
const PART_LABEL: Record<TextPart["mode"], string> = {
  first: "First characters",
  last: "Last characters",
  before: "Text before",
  after: "Text after",
};

/**
 * The value transforms of one field in the advanced options: a part of the
 * text (dimension), a factor (measure), the date format (date) and new names
 * for the values (dimension, team). Declarative settings only, never code; the
 * engine applies them while reading the rows (`readText`/`readNumber`/`readDay`).
 * An example shows what the first source value becomes.
 */
function TransformFields({
  c,
  set,
  values,
  readOnly,
}: {
  c: ColumnMapping;
  set: (patch: Partial<ColumnMapping>) => void;
  values: unknown[];
  readOnly: boolean;
}) {
  const first = values.find(
    (v) => v !== null && v !== undefined && String(v).trim() !== "",
  );
  const example = (() => {
    if (first === undefined) return null;
    if (c.role === "dimension") return readText(first, c.textPart);
    if (c.role === "measure") {
      const n = readNumber(first, c.scale);
      return n === null ? null : String(Math.round(n * 10_000) / 10_000);
    }
    if (c.role === "date") return readDay(first, c.dateFormat);
    return null;
  })();
  const distinct =
    c.role === "dimension" || c.role === "team"
      ? [
          ...new Set([
            ...values
              .map((v) =>
                c.role === "team" ? readText(v) : readText(v, c.textPart),
              )
              .filter((v): v is string => v !== null),
            ...Object.keys(c.memberLabels ?? {}),
          ]),
        ].slice(0, 30)
      : [];
  const rename = (value: string, text: string) => {
    const next = { ...(c.memberLabels ?? {}) };
    if (text.trim()) next[value] = text;
    else delete next[value];
    set({ memberLabels: Object.keys(next).length ? next : undefined });
  };
  const counts = c.textPart?.mode === "first" || c.textPart?.mode === "last";

  return (
    <>
      {c.role === "dimension" && (
        <div className="dm-adv-pair">
          <label className="dm-field">
            Use
            <select
              className="dm-input"
              disabled={readOnly}
              value={c.textPart?.mode ?? ""}
              onChange={(e) => {
                const mode = e.target.value as TextPart["mode"] | "";
                if (!mode) return set({ textPart: undefined });
                const nowCounts = mode === "first" || mode === "last";
                const arg =
                  c.textPart && nowCounts === counts
                    ? c.textPart.arg
                    : nowCounts
                      ? "10"
                      : "-";
                set({ textPart: { mode, arg } });
              }}
            >
              <option value="">Whole value</option>
              {(Object.keys(PART_LABEL) as TextPart["mode"][]).map((m) => (
                <option key={m} value={m}>
                  {PART_LABEL[m]}
                </option>
              ))}
            </select>
          </label>
          {c.textPart && (
            <label className="dm-field">
              {counts ? "Count" : "Separator"}
              {counts ? (
                <input
                  className="dm-input"
                  type="number"
                  min={1}
                  max={999}
                  disabled={readOnly}
                  value={c.textPart.arg}
                  onChange={(e) => {
                    const n = Math.trunc(Number(e.target.value));
                    if (n >= 1 && n <= 999)
                      set({ textPart: { ...c.textPart!, arg: String(n) } });
                  }}
                />
              ) : (
                <input
                  className="dm-input"
                  disabled={readOnly}
                  value={c.textPart.arg}
                  maxLength={20}
                  onChange={(e) => {
                    if (e.target.value)
                      set({
                        textPart: { ...c.textPart!, arg: e.target.value },
                      });
                  }}
                />
              )}
            </label>
          )}
        </div>
      )}
      {c.role === "measure" && (
        <div className="dm-adv-pair">
          <label className="dm-field">
            Convert
            <select
              className="dm-input"
              disabled={readOnly}
              value={c.scale?.op ?? ""}
              onChange={(e) => {
                const op = e.target.value as "mul" | "div" | "";
                set({
                  scale: op
                    ? { op, by: c.scale?.by ?? (op === "div" ? 60 : 100) }
                    : undefined,
                });
              }}
            >
              <option value="">No conversion</option>
              <option value="mul">Multiply by</option>
              <option value="div">Divide by</option>
            </select>
          </label>
          {c.scale && (
            <label className="dm-field">
              Factor
              <input
                key={c.scale.op}
                className="dm-input"
                type="number"
                step="any"
                disabled={readOnly}
                defaultValue={c.scale.by}
                onChange={(e) => {
                  const by = Number(e.target.value);
                  if (e.target.value !== "" && Number.isFinite(by) && by !== 0)
                    set({ scale: { ...c.scale!, by } });
                }}
              />
            </label>
          )}
        </div>
      )}
      {c.role === "date" && (
        <label className="dm-field">
          Date format
          <select
            className="dm-input"
            disabled={readOnly}
            value={c.dateFormat ?? ""}
            onChange={(e) =>
              set({
                dateFormat: (e.target.value || undefined) as
                  DateFormat | undefined,
              })
            }
          >
            <option value="">Automatic (ISO or DD.MM.YYYY)</option>
            {DATE_FORMATS.map((f) => (
              <option key={f} value={f}>
                {DATE_FORMAT_LABEL[f]}
              </option>
            ))}
          </select>
        </label>
      )}
      {first !== undefined &&
        (c.role === "dimension" ||
          c.role === "measure" ||
          c.role === "date") && (
          <p className="dm-adv-example">
            Example <code>{String(first)}</code> →{" "}
            {example === null ? (
              <span className="err">
                {c.role === "date"
                  ? "not a date"
                  : c.role === "measure"
                    ? "not a number"
                    : "empty"}
              </span>
            ) : (
              <code>{example}</code>
            )}
          </p>
        )}
      {distinct.length > 0 && (
        <div className="dm-field">
          Rename values
          <div className="dm-rename">
            {distinct.map((v) => (
              <label key={v}>
                <code title={v}>{v}</code>
                <input
                  className="dm-input"
                  disabled={readOnly}
                  value={c.memberLabels?.[v] ?? ""}
                  placeholder={v}
                  maxLength={120}
                  onChange={(e) => rename(v, e.target.value)}
                />
              </label>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

/** The data type shown for a field: from its role, else from its sample values. */
function dataType(role: ColumnRole, values: string[]): string {
  if (role === "date") return "Date";
  if (role === "measure") return "Number";
  if (
    values.length > 0 &&
    values.every(
      (v) => v.trim() !== "" && Number.isFinite(Number(v.replace(",", "."))),
    )
  )
    return "Number";
  return "Text";
}

/** What the "Dimension" row offers: the role of a field in eazyBI's words. */
const DIMENSION_OPTION: Record<ColumnRole, string> = {
  ignore: "—",
  measure: "Measures",
  date: "Time",
  team: "Team",
  dimension: "Dimension",
};
const DIMENSION_ORDER: ColumnRole[] = [
  "ignore",
  "dimension",
  "measure",
  "date",
  "team",
];

function nice(name: string): string {
  const s = name.replace(/[_-]+/g, " ").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function MappingEditor({
  initial,
  source,
  preview,
  readOnly,
  builtin,
  embedded,
}: {
  initial: CubeDefinition;
  source: Source;
  /** First rows of the source; empty for viewers who may not see raw rows. */
  preview: SourceRow[];
  readOnly: boolean;
  builtin: boolean;
  /** Inside the settings of a source: no source line, the save row is part of the page, deleting returns to `afterDelete`. */
  embedded?: { afterDelete: string };
}) {
  const [def, setDef] = useState<CubeDefinition>(initial);
  const [saved, setSaved] = useState(JSON.stringify(initial));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(
    null,
  );
  // the source as shown to the editor; a successful "Reload" updates this
  // local state from the A2 answer without reloading the page
  const [src, setSrc] = useState<Source>(source);
  const [previewRows, setPreviewRows] = useState<SourceRow[]>(preview);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [removedCols, setRemovedCols] = useState<string[] | null>(null);
  const [hideUnmapped, setHideUnmapped] = useState(false);
  // the field whose advanced options are open, and where the popover sits (fixed, it must not be clipped by the scrolling table)
  const [adv, setAdv] = useState<{
    at: string;
    top?: number;
    bottom?: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const advRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!adv) return;
    const close = (e: Event) => {
      if (
        advRef.current &&
        e.target instanceof Node &&
        advRef.current.contains(e.target)
      )
        return;
      setAdv(null);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setAdv(null);
    document.addEventListener("mousedown", close);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", key);
    };
  }, [adv]);

  const error = useMemo(
    () => definitionError(def, src.columns),
    [def, src.columns],
  );
  const cube = useMemo(() => cubeFromDefinition(def), [def]);
  const dirty = JSON.stringify(def) !== saved;
  const dates = def.columns.filter((c) => c.role === "date");
  const takenKeys = () =>
    new Set([
      ...def.columns.map((c) => c.key ?? ""),
      ...def.calculated.map((c) => c.key),
      def.rowCount?.key ?? "",
    ]);

  // one entry per source column, plus extra mappings of the same column (e.g. Ø and maximum)
  const rows = src.columns.flatMap((column) => {
    const idx = def.columns
      .map((c, i) => (c.column === column ? i : -1))
      .filter((i) => i >= 0);
    return idx.length
      ? idx.map((i, n) => ({ column, index: i, extra: n > 0 }))
      : [{ column, index: -1, extra: false }];
  });

  function setColumn(
    index: number,
    column: string,
    patch: Partial<ColumnMapping>,
  ) {
    setMessage(null);
    setDef((d) => {
      const columns = [...d.columns];
      if (index < 0) columns.push({ column, role: "ignore", ...patch });
      else columns[index] = { ...columns[index], ...patch };
      return { ...d, columns };
    });
  }

  function setRole(index: number, column: string, role: ColumnRole) {
    const current = index >= 0 ? def.columns[index] : undefined;
    const taken = takenKeys();
    const patch: Partial<ColumnMapping> = { role };
    if (role === "dimension" || role === "measure") {
      patch.key = current?.key ?? keyFrom(column, taken);
      patch.label = current?.label ?? nice(column);
      if (role === "measure") {
        patch.aggregate = current?.aggregate ?? "sum";
        patch.bookedBy = dates.length
          ? (current?.bookedBy ?? dates[0].column)
          : undefined;
      }
    }
    if (role === "date") {
      patch.key = current?.key ?? keyFrom(column, taken);
      patch.label = current?.label ?? `Anzahl nach ${nice(column)}`;
    }
    setColumn(index, column, patch);
  }

  async function save() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/data/cubes/${def.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(def),
      });
      const data = (await res.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!res.ok)
        setMessage({ ok: false, text: data?.error ?? "Saving failed." });
      else {
        setSaved(JSON.stringify(def));
        setMessage({ ok: true, text: "Saved" });
      }
    } catch {
      setMessage({ ok: false, text: "Network error while saving." });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (
      !window.confirm(
        `Delete cube “${def.label}” and its uploaded file permanently? Reports that use it will show an error.`,
      )
    )
      return;
    const res = await fetch(`/api/data/cubes/${def.id}`, { method: "DELETE" });
    if (res.ok)
      window.location.href = embedded?.afterDelete ?? "/data?tab=files";
    else setMessage({ ok: false, text: "Deleting failed." });
  }

  /**
   * Reloads an API cube from its stored connection (A2). On success the
   * editor's own source state (rows, columns, "as of", preview) comes from the
   * answer — no page reload. On any error (422 …) the state stays untouched.
   */
  async function refresh() {
    setRefreshing(true);
    setRefreshMsg(null);
    try {
      const res = await fetch(`/api/data/cubes/${def.id}/refresh`, {
        method: "POST",
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        rowCount?: number;
        columns?: string[];
        asOf?: string;
        removed?: string[];
        preview?: SourceRow[];
        error?: string;
      } | null;
      if (!res.ok || data?.ok !== true) {
        setRefreshMsg({ ok: false, text: data?.error ?? "Reloading failed." });
        return;
      }
      setSrc((s) => ({
        ...s,
        rowCount: data.rowCount ?? s.rowCount,
        columns: data.columns ?? s.columns,
        asOf: data.asOf ?? s.asOf,
      }));
      if (data.preview) setPreviewRows(data.preview);
      setRemovedCols(data.removed ?? []);
      setRefreshMsg({
        ok: true,
        text: `Updated: ${fmt(data.rowCount ?? 0)} rows · as of ${stand(data.asOf ?? "")}`,
      });
    } catch {
      setRefreshMsg({ ok: false, text: "Network error while reloading." });
    } finally {
      setRefreshing(false);
    }
  }

  const sample = (column: string) => {
    const seen: string[] = [];
    for (const r of previewRows) {
      const v = r[column];
      const s = v === null || v === undefined ? "" : String(v);
      if (s !== "" && !seen.includes(s)) seen.push(s);
      if (seen.length === 3) break;
    }
    return seen;
  };

  /** The mapping of one table column (a source column, or an extra mapping of it). */
  const mappingOf = (column: string, index: number): ColumnMapping =>
    index >= 0 ? def.columns[index] : { column, role: "ignore" };

  const removable = (index: number, extra: boolean) =>
    extra && index >= 0 && !readOnly;
  // the columns of the rotated mapping table, with what every cell needs
  const cols = rows.map((r) => ({
    ...r,
    c: mappingOf(r.column, r.index),
    values: sample(r.column),
  }));
  const cellClass = (role: ColumnRole, extra: boolean, base?: string) =>
    [base, role === "ignore" ? "ignored" : "", extra ? "extra" : ""]
      .filter(Boolean)
      .join(" ") || undefined;

  /** "Generate default names": the names of all mapped fields from their field names (keys stay). */
  function defaultNames() {
    setMessage(null);
    setDef((d) => ({
      ...d,
      columns: d.columns.map((c, i) => {
        const extra = d.columns.findIndex((x) => x.column === c.column) !== i;
        if (extra) return c;
        if (c.role === "dimension" || c.role === "measure")
          return { ...c, label: titleName(c.column) };
        if (c.role === "date" && c.key)
          return { ...c, label: `Anzahl nach ${titleName(c.column)}` };
        return c;
      }),
    }));
  }

  function openAdvanced(at: string, el: HTMLElement) {
    if (adv?.at === at) return setAdv(null);
    const r = el.getBoundingClientRect();
    const width = 300;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    // below the button; above it when there is clearly more room there (phone)
    const below = window.innerHeight - r.bottom - 14;
    const above = r.top - 14;
    setAdv(
      below >= 320 || below >= above
        ? { at, top: r.bottom + 6, left, maxHeight: Math.min(440, below) }
        : {
            at,
            bottom: window.innerHeight - r.top + 6,
            left,
            maxHeight: Math.min(440, above),
          },
    );
  }

  const shownCols = hideUnmapped
    ? cols.filter((x) => x.c.role !== "ignore")
    : cols;
  const hasRowCount = !!def.rowCount;
  const advCol = adv
    ? cols.find((x) => `${x.column}:${x.index}` === adv.at)
    : undefined;
  const timeParts = def.timeParts ?? [...TIME_PARTS];

  return (
    <div className={embedded ? "dm-editor embedded" : "dm-editor"}>
      <div className="card dm-head">
        {/* the cube's name is edited here only where no cube picker sits above (the page of a CSV or sample source) */}
        {!embedded && (
          <div className="dm-head-fields">
            <label>
              Cube
              <input
                className="dm-input"
                value={def.label}
                maxLength={80}
                disabled={readOnly}
                onChange={(e) => setDef({ ...def, label: e.target.value })}
              />
            </label>
          </div>
        )}
        <div className="dm-toolbar">
          {builtin && <span className="pill-tag">Read-only</span>}
          {!embedded && (
            <span className="dm-source-kind">
              {src.kind === "sample"
                ? "Sample data"
                : src.kind === "csv"
                  ? "CSV file"
                  : src.kind === "clickhouse"
                    ? "ClickHouse"
                    : "API"}
              {src.url && (
                <>
                  {" · "}
                  <a
                    className="dm-api-url"
                    href={src.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {src.url}
                  </a>
                </>
              )}
            </span>
          )}
          {!readOnly && (
            <button type="button" className="btn small" onClick={defaultNames}>
              Generate default names
            </button>
          )}
          <button
            type="button"
            className="btn small"
            aria-pressed={hideUnmapped}
            onClick={() => setHideUnmapped((h) => !h)}
          >
            {hideUnmapped ? "Show unmapped columns" : "Hide unmapped columns"}
          </button>
          {!readOnly && (
            <button
              type="button"
              className="btn small"
              disabled={hasRowCount || dates.length > 0}
              title={
                dates.length > 0
                  ? "Only for cubes without a date column: there, the dates count the rows."
                  : hasRowCount
                    ? "The row count measure is already there."
                    : undefined
              }
              onClick={() =>
                setDef((d) => ({
                  ...d,
                  rowCount: {
                    key: keyFrom("anzahl", takenKeys()),
                    label: "Anzahl",
                  },
                }))
              }
            >
              Append row count measure
            </button>
          )}
          {src.kind === "api" && !readOnly && (
            <span className="dm-api-bar">
              {refreshMsg && (
                <span
                  className={
                    refreshMsg.ok ? "dm-refresh-msg ok" : "dm-refresh-msg err"
                  }
                  role="status"
                >
                  {refreshMsg.text}
                </span>
              )}
              <button
                type="button"
                className="btn small"
                disabled={refreshing || busy}
                onClick={() => void refresh()}
              >
                {refreshing ? "Importing…" : "Import"}
              </button>
            </span>
          )}
        </div>
      </div>

      {removedCols && removedCols.length > 0 && (
        <p className="dm-banner dm-removed" role="alert">
          No longer in the source: {removedCols.map((c) => `“${c}”`).join(", ")}
        </p>
      )}

      <section className="dm-mapping">
        {/* embedded, the tab is already called "Data Mapping" */}
        {!embedded && (
          <div className="section-head">
            <h2>Data mapping</h2>
          </div>
        )}
        <div className="table-card">
          {/* rotated like an eazyBI data mapping: one column per field, the properties as rows, the first source rows below */}
          <table className="dm-table">
            <thead>
              <tr>
                <th scope="col" className="dm-corner">
                  Field name
                </th>
                {shownCols.map(({ column, index, extra, c }) => (
                  <th
                    key={`${column}:${index}`}
                    scope="col"
                    className={cellClass(c.role, extra)}
                  >
                    <span className="dm-col-head">
                      <span className="dm-col">
                        {extra && <span className="dm-again">↳</span>}
                        <code className="dm-field-name">{column}</code>
                      </span>
                      <span className="dm-col-actions">
                        {c.role === "measure" && !extra && !readOnly && (
                          <button
                            type="button"
                            className="dm-icon-btn"
                            title="Use this field once more"
                            aria-label={`Use ${column} once more`}
                            onClick={() =>
                              setDef((d) => ({
                                ...d,
                                columns: [
                                  ...d.columns,
                                  {
                                    ...c,
                                    key: keyFrom(`${column}_2`, takenKeys()),
                                    label: `${c.label ?? nice(column)} (2)`,
                                  },
                                ],
                              }))
                            }
                          >
                            +
                          </button>
                        )}
                        {removable(index, extra) && (
                          <button
                            type="button"
                            className="dm-icon-btn"
                            title="Remove"
                            aria-label={`Remove this mapping of ${column}`}
                            onClick={() =>
                              setDef((d) => ({
                                ...d,
                                columns: d.columns.filter(
                                  (_, i) => i !== index,
                                ),
                              }))
                            }
                          >
                            ×
                          </button>
                        )}
                      </span>
                    </span>
                  </th>
                ))}
                {hasRowCount && (
                  <th scope="col">
                    <span className="dm-col-head">
                      <span className="dm-col dm-muted">Row count</span>
                      {!readOnly && (
                        <span className="dm-col-actions">
                          <button
                            type="button"
                            className="dm-icon-btn"
                            title="Remove"
                            aria-label="Remove the row count measure"
                            onClick={() =>
                              setDef((d) => ({ ...d, rowCount: undefined }))
                            }
                          >
                            ×
                          </button>
                        </span>
                      )}
                    </span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">Data type</th>
                {shownCols.map(({ column, index, extra, c, values }) => (
                  <td
                    key={`${column}:${index}`}
                    className={cellClass(c.role, extra, "dm-type")}
                  >
                    {dataType(c.role, values)}
                  </td>
                ))}
                {hasRowCount && <td className="dm-type">Number</td>}
              </tr>
              <tr>
                <th scope="row">Dimension</th>
                {shownCols.map(({ column, index, extra, c }) => (
                  <td
                    key={`${column}:${index}`}
                    className={cellClass(c.role, extra, "dm-role-cell")}
                  >
                    <span className="dm-stack">
                      <span className="dm-role">
                        <i className={`dm-dot ${c.role}`} aria-hidden="true" />
                        <select
                          className="dm-input"
                          disabled={readOnly || extra}
                          value={c.role}
                          aria-label={`Dimension of ${column}`}
                          onChange={(e) =>
                            setRole(index, column, e.target.value as ColumnRole)
                          }
                        >
                          {DIMENSION_ORDER.map((r) => (
                            <option key={r} value={r}>
                              {DIMENSION_OPTION[r]}
                            </option>
                          ))}
                        </select>
                      </span>
                      {/* a dimension's name: several fields with the same name become the levels of one dimension (stored as its group) */}
                      {c.role === "dimension" && (
                        <input
                          className="dm-input"
                          disabled={readOnly}
                          value={c.group ?? ""}
                          placeholder={c.label || nice(column)}
                          maxLength={40}
                          aria-label={`Dimension name of ${column}`}
                          onChange={(e) =>
                            setColumn(index, column, {
                              group: e.target.value || undefined,
                            })
                          }
                        />
                      )}
                    </span>
                  </td>
                ))}
                {hasRowCount && (
                  <td className="dm-role-cell">
                    <span className="dm-role">
                      <i className="dm-dot measure" aria-hidden="true" />
                      <span>Measures</span>
                    </span>
                  </td>
                )}
              </tr>
              <tr>
                <th scope="row">Level or Measure</th>
                {shownCols.map(({ column, index, extra, c }) => (
                  <td
                    key={`${column}:${index}`}
                    className={cellClass(c.role, extra, "dm-name")}
                  >
                    {c.role === "dimension" || c.role === "measure" ? (
                      <input
                        className="dm-input"
                        disabled={readOnly}
                        value={c.label ?? ""}
                        maxLength={80}
                        aria-label={`${c.role === "measure" ? "Measure" : "Level"} name of ${column}`}
                        onChange={(e) =>
                          setColumn(index, column, { label: e.target.value })
                        }
                      />
                    ) : c.role === "date" ? (
                      <span className="dm-stack">
                        <label className="dm-check">
                          <input
                            type="checkbox"
                            disabled={readOnly}
                            checked={!!c.key}
                            onChange={(e) =>
                              setColumn(
                                index,
                                column,
                                e.target.checked
                                  ? {
                                      key: keyFrom(column, takenKeys()),
                                      label: `Anzahl nach ${nice(column)}`,
                                    }
                                  : { key: undefined, label: undefined },
                              )
                            }
                          />
                          Count as measure
                        </label>
                        {c.key && (
                          <input
                            className="dm-input"
                            disabled={readOnly}
                            value={c.label ?? ""}
                            maxLength={80}
                            aria-label={`Measure name of the count by ${column}`}
                            onChange={(e) =>
                              setColumn(index, column, {
                                label: e.target.value,
                              })
                            }
                          />
                        )}
                      </span>
                    ) : c.role === "team" ? (
                      <span className="dm-muted">Team</span>
                    ) : (
                      <span className="dm-muted">–</span>
                    )}
                  </td>
                ))}
                {hasRowCount && (
                  <td className="dm-name">
                    <input
                      className="dm-input"
                      disabled={readOnly}
                      value={def.rowCount!.label}
                      maxLength={80}
                      aria-label="Name of the row count measure"
                      onChange={(e) =>
                        setDef((d) => ({
                          ...d,
                          rowCount: { ...d.rowCount!, label: e.target.value },
                        }))
                      }
                    />
                  </td>
                )}
              </tr>
              <tr>
                <th scope="row">Advanced options</th>
                {shownCols.map(({ column, index, extra, c }) => {
                  const at = `${column}:${index}`;
                  return (
                    <td
                      key={at}
                      className={cellClass(c.role, extra, "dm-adv-cell")}
                    >
                      {c.role === "ignore" ? (
                        <span className="dm-muted">–</span>
                      ) : (
                        <button
                          type="button"
                          className="linkbtn"
                          aria-expanded={adv?.at === at}
                          aria-haspopup="dialog"
                          aria-label={`Advanced options of ${column}`}
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => openAdvanced(at, e.currentTarget)}
                        >
                          edit
                        </button>
                      )}
                    </td>
                  );
                })}
                {hasRowCount && (
                  <td className="dm-adv-cell">
                    <span className="dm-muted">–</span>
                  </td>
                )}
              </tr>
            </tbody>
            {previewRows.length > 0 && (
              <tbody className="dm-rows">
                {previewRows.map((r, i) => (
                  <tr key={i}>
                    <th scope="row" className="dm-rownum">
                      {i + 1}
                    </th>
                    {shownCols.map(({ column, index, extra, c }) => (
                      <td
                        key={`${column}:${index}`}
                        className={cellClass(c.role, extra, "dm-value")}
                      >
                        {String(r[column] ?? "")}
                      </td>
                    ))}
                    {hasRowCount && <td className="dm-value">1</td>}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>
      </section>

      {adv && advCol && (
        <div
          ref={advRef}
          className="dm-adv-pop"
          role="dialog"
          aria-label={`Advanced options of ${advCol.column}`}
          style={{
            top: adv.top,
            bottom: adv.bottom,
            left: adv.left,
            maxHeight: adv.maxHeight,
          }}
        >
          <div className="dm-adv-head">
            <code className="dm-field-name">{advCol.column}</code>
            <button
              type="button"
              className="dm-icon-btn"
              aria-label="Close"
              onClick={() => setAdv(null)}
            >
              ×
            </button>
          </div>
          {(() => {
            const { column, index, c } = advCol;
            const set = (patch: Partial<ColumnMapping>) =>
              setColumn(index, column, patch);
            return (
              <>
                {c.role === "measure" && (
                  <>
                    <label className="dm-field">
                      Aggregation
                      <select
                        className="dm-input"
                        disabled={readOnly}
                        value={c.aggregate ?? "sum"}
                        onChange={(e) =>
                          set({
                            aggregate: e.target
                              .value as ColumnMapping["aggregate"],
                          })
                        }
                      >
                        {(
                          Object.keys(AGG_LABEL) as (keyof typeof AGG_LABEL)[]
                        ).map((a) => (
                          <option key={a} value={a}>
                            {AGG_LABEL[a]}
                          </option>
                        ))}
                      </select>
                    </label>
                    <div className="dm-adv-pair">
                      <label className="dm-field">
                        Unit
                        <input
                          className="dm-input"
                          disabled={readOnly}
                          value={c.unit ?? ""}
                          maxLength={12}
                          onChange={(e) =>
                            set({ unit: e.target.value || undefined })
                          }
                        />
                      </label>
                      <label className="dm-field">
                        Decimals
                        <select
                          className="dm-input"
                          disabled={readOnly}
                          value={c.decimals ?? ""}
                          onChange={(e) =>
                            set({
                              decimals:
                                e.target.value === ""
                                  ? undefined
                                  : Number(e.target.value),
                            })
                          }
                        >
                          <option value="">Auto</option>
                          {[0, 1, 2, 3, 4].map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {dates.length > 0 && (
                      <label className="dm-field">
                        Booked by date
                        <select
                          className="dm-input"
                          disabled={readOnly}
                          value={c.bookedBy ?? ""}
                          onChange={(e) =>
                            set({ bookedBy: e.target.value || undefined })
                          }
                        >
                          <option value="">No date</option>
                          {dates.map((d) => (
                            <option key={d.column} value={d.column}>
                              {d.column}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}
                {c.role === "dimension" && (
                  <label className="dm-check">
                    <input
                      type="checkbox"
                      disabled={readOnly}
                      checked={!!c.personal}
                      onChange={(e) =>
                        set({ personal: e.target.checked || undefined })
                      }
                    />
                    Values identify a person
                  </label>
                )}
                {c.role === "date" && (
                  <div className="dm-field">
                    Time levels
                    <span className="dm-chips">
                      {TIME_PARTS.map((p) => {
                        const on = timeParts.includes(p);
                        return (
                          <button
                            key={p}
                            type="button"
                            className={on ? "chip on" : "chip"}
                            aria-pressed={on}
                            disabled={
                              readOnly || (on && timeParts.length === 1)
                            }
                            onClick={() =>
                              setDef((d) => ({
                                ...d,
                                timeParts: on
                                  ? timeParts.filter((x) => x !== p)
                                  : [...timeParts, p],
                              }))
                            }
                          >
                            {timePartLabel(p)}
                          </button>
                        );
                      })}
                    </span>
                  </div>
                )}
                <TransformFields
                  c={c}
                  set={set}
                  values={previewRows.map((r) => r[column])}
                  readOnly={readOnly}
                />
                {(c.role === "dimension" || c.role === "measure") && (
                  <label className="dm-check">
                    <input
                      type="checkbox"
                      disabled={readOnly}
                      checked={!!c.hidden}
                      onChange={(e) =>
                        set({ hidden: e.target.checked || undefined })
                      }
                    />
                    Hidden in reports
                  </label>
                )}
                <label className="dm-field">
                  Description
                  <textarea
                    className="dm-input"
                    rows={2}
                    disabled={readOnly}
                    value={c.description ?? ""}
                    maxLength={300}
                    onChange={(e) =>
                      set({ description: e.target.value || undefined })
                    }
                  />
                </label>
                {c.key && (
                  <p className="dm-adv-key">
                    Key <code>{c.key}</code>
                  </p>
                )}
              </>
            );
          })()}
        </div>
      )}

      <section className="card">
        <h3>Rows</h3>
        <div className="dm-inline">
          <select
            className="dm-input"
            disabled={readOnly}
            aria-label="Which rows count"
            value={def.rowFilter ? def.rowFilter.op : ""}
            onChange={(e) => {
              const op = e.target.value as "" | "empty" | "notEmpty" | "equals";
              setDef({
                ...def,
                rowFilter: op
                  ? {
                      column: def.rowFilter?.column ?? src.columns[0],
                      op,
                      value: def.rowFilter?.value,
                    }
                  : undefined,
              });
            }}
          >
            <option value="">All rows</option>
            <option value="empty">Only rows where a column is empty</option>
            <option value="notEmpty">Only rows where a column is filled</option>
            <option value="equals">Only rows with a certain value</option>
          </select>
          {def.rowFilter && (
            <select
              className="dm-input"
              disabled={readOnly}
              aria-label="Column"
              value={def.rowFilter.column}
              onChange={(e) =>
                setDef({
                  ...def,
                  rowFilter: { ...def.rowFilter!, column: e.target.value },
                })
              }
            >
              {src.columns.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          )}
          {def.rowFilter?.op === "equals" && (
            <input
              className="dm-input"
              disabled={readOnly}
              placeholder="Value"
              value={def.rowFilter.value ?? ""}
              onChange={(e) =>
                setDef({
                  ...def,
                  rowFilter: { ...def.rowFilter!, value: e.target.value },
                })
              }
            />
          )}
        </div>
      </section>

      <section className="card">
        <h3>Calculated measures</h3>
        {def.calculated.map((c, i) => {
          const set = (patch: Partial<(typeof def.calculated)[number]>) =>
            setDef((d) => ({
              ...d,
              calculated: d.calculated.map((x, j) =>
                j === i ? { ...x, ...patch } : x,
              ),
            }));
          return (
            <div className="dm-inline dm-calc" key={c.key}>
              <input
                className="dm-input"
                disabled={readOnly}
                value={c.label}
                maxLength={80}
                aria-label="Name"
                onChange={(e) => set({ label: e.target.value })}
              />
              <span>=</span>
              <input
                className="dm-input wide mono"
                disabled={readOnly}
                value={c.formula}
                maxLength={200}
                aria-label="Formula"
                placeholder={
                  cube.measures
                    .filter((m) => !m.calculated)
                    .map((m) => m.key)
                    .slice(0, 3)
                    .join(" + ") || "Formula"
                }
                onChange={(e) => set({ formula: e.target.value })}
              />
              <input
                className="dm-input tiny"
                disabled={readOnly}
                placeholder="Unit"
                value={c.unit ?? ""}
                maxLength={12}
                onChange={(e) => set({ unit: e.target.value || undefined })}
              />
              {!readOnly && (
                <button
                  type="button"
                  className="dm-icon-btn"
                  title="Remove"
                  aria-label={`Remove ${c.label}`}
                  onClick={() =>
                    setDef((d) => ({
                      ...d,
                      calculated: d.calculated.filter((_, j) => j !== i),
                    }))
                  }
                >
                  ×
                </button>
              )}
            </div>
          );
        })}
        {def.calculated.length === 0 && <p className="empty">None</p>}
        {!readOnly && (
          <button
            type="button"
            className="btn small"
            onClick={() =>
              setDef((d) => ({
                ...d,
                calculated: [
                  ...d.calculated,
                  {
                    key: keyFrom("berechnet", takenKeys()),
                    label: "Neue Kennzahl",
                    formula: "",
                    decimals: 1,
                  },
                ],
              }))
            }
          >
            + Calculated measure
          </button>
        )}
      </section>

      {!readOnly && (
        <div className="dm-savebar">
          <span
            className={error || message?.ok === false ? "err" : ""}
            role="status"
          >
            {error ?? message?.text ?? (dirty ? "Unsaved changes" : "Saved")}
          </span>
          <button
            type="button"
            className="btn small danger"
            disabled={busy}
            onClick={() => void remove()}
          >
            Delete cube
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !!error || !dirty}
            onClick={() => void save()}
          >
            Save mapping
          </button>
        </div>
      )}
    </div>
  );
}
