"use client";

import { useMemo, useState } from "react";
import { fmt } from "@/components/format";
import {
  COLUMN_ROLES,
  cubeFromDefinition,
  definitionError,
  TIME_PARTS,
  timePartLabel,
  type ColumnMapping,
  type ColumnRole,
  type CubeDefinition,
  type SourceRow,
} from "@/lib/cube/definition";

/**
 * The data mapping of one cube, in the style of an eazyBI data mapping: every
 * source column is one column of a transposed table with Field name, Data
 * type, Dimension, "Level or measure" and expandable advanced options. Below,
 * the result: the fields the report builder will offer. Built-in cubes are
 * shown read-only. The page is English (like the report editor); default
 * labels that are SAVED into the definition (e.g. "Anzahl nach …") stay as
 * they are, because they are data, not UI text.
 */

type Source = { label: string; kind: "sample" | "csv" | "api"; rowCount: number; asOf: string; columns: string[]; url?: string; fetchedBy?: string };

/** "As of" like the data page formats it: de-DE, Europe/Berlin. */
const STAND = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
function stand(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : STAND.format(d);
}

const AGG_LABEL = { sum: "Sum", avg: "Average", min: "Minimum", max: "Maximum" } as const;

/** The roles in English for this page (the shared `ROLE_LABEL` stays German for the other pages). */
const ROLE_EN: Record<ColumnRole, string> = { dimension: "Dimension", measure: "Measure", date: "Date", team: "Team", ignore: "Ignore" };
const ROLE_HELP_EN: Record<ColumnRole, string> = {
  dimension: "A property to split and filter by (e.g. queue).",
  measure: "A number that is summarized (sum, average, minimum, maximum).",
  date: "The date of an event. Creates the time dimension and counts the events.",
  team: "The team a row belongs to. Becomes the dimension “Team”; per-person cubes show leads only their own team.",
  ignore: "The column is not used.",
};

/** The eazyBI "Data type" row: derived from the role, informational only. */
const DATA_TYPE: Record<ColumnRole, string> = { dimension: "Text", team: "Text", ignore: "Text", measure: "Number", date: "Date" };

function keyFrom(text: string, taken: Set<string>): string {
  const base =
    text
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/Ä/g, "Ae").replace(/Ö/g, "Oe").replace(/Ü/g, "Ue").replace(/ß/g, "ss")
      .replace(/[^A-Za-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 36) || "feld";
  let out = base;
  for (let i = 2; taken.has(out); i++) out = `${base}_${i}`;
  return out;
}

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
}: {
  initial: CubeDefinition;
  source: Source;
  /** First rows of the source; empty for viewers who may not see raw rows. */
  preview: SourceRow[];
  readOnly: boolean;
  builtin: boolean;
}) {
  const [def, setDef] = useState<CubeDefinition>(initial);
  const [saved, setSaved] = useState(JSON.stringify(initial));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  // the source as shown to the editor; a successful "Reload" updates this
  // local state from the A2 answer without reloading the page
  const [src, setSrc] = useState<Source>(source);
  const [previewRows, setPreviewRows] = useState<SourceRow[]>(preview);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [removedCols, setRemovedCols] = useState<string[] | null>(null);
  // which columns of the mapping table have their advanced options open
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set());

  const error = useMemo(() => definitionError(def, src.columns), [def, src.columns]);
  const cube = useMemo(() => cubeFromDefinition(def), [def]);
  const dirty = JSON.stringify(def) !== saved;
  const dates = def.columns.filter((c) => c.role === "date");
  const takenKeys = () => new Set([...def.columns.map((c) => c.key ?? ""), ...def.calculated.map((c) => c.key), def.rowCount?.key ?? ""]);

  // the dimension names (labels) already used in the mapping; the options of
  // the "Dimension" row of the table, like in eazyBI
  const dimensionNames: string[] = [];
  for (const c of def.columns) {
    if (c.role !== "dimension") continue;
    const n = c.label ?? c.key ?? "";
    if (n && !dimensionNames.includes(n)) dimensionNames.push(n);
  }

  function toggleAdv(id: string) {
    setOpenRows((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  // one entry per source column, plus extra mappings of the same column (e.g. Ø and maximum)
  const rows = src.columns.flatMap((column) => {
    const idx = def.columns.map((c, i) => (c.column === column ? i : -1)).filter((i) => i >= 0);
    return idx.length ? idx.map((i, n) => ({ column, index: i, extra: n > 0 })) : [{ column, index: -1, extra: false }];
  });

  function setColumn(index: number, column: string, patch: Partial<ColumnMapping>) {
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
        patch.bookedBy = dates.length ? (current?.bookedBy ?? dates[0].column) : undefined;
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
      const res = await fetch(`/api/data/cubes/${def.id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(def) });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) setMessage({ ok: false, text: data?.error ?? "Saving failed." });
      else {
        setSaved(JSON.stringify(def));
        setMessage({ ok: true, text: "Saved. The cube is available in the report builder." });
      }
    } catch {
      setMessage({ ok: false, text: "Network error while saving." });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm(`Delete cube “${def.label}” and its uploaded file permanently? Reports that use it will show an error.`)) return;
    const res = await fetch(`/api/data/cubes/${def.id}`, { method: "DELETE" });
    if (res.ok) window.location.href = "/data?tab=files";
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
      const res = await fetch(`/api/data/cubes/${def.id}/refresh`, { method: "POST" });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; rowCount?: number; columns?: string[]; asOf?: string; removed?: string[]; preview?: SourceRow[]; error?: string }
        | null;
      if (!res.ok || data?.ok !== true) {
        setRefreshMsg({ ok: false, text: data?.error ?? "Reloading failed." });
        return;
      }
      setSrc((s) => ({ ...s, rowCount: data.rowCount ?? s.rowCount, columns: data.columns ?? s.columns, asOf: data.asOf ?? s.asOf }));
      if (data.preview) setPreviewRows(data.preview);
      setRemovedCols(data.removed ?? []);
      setRefreshMsg({ ok: true, text: `Updated: ${fmt(data.rowCount ?? 0)} rows · as of ${stand(data.asOf ?? "")}` });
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
  const mappingOf = (column: string, index: number): ColumnMapping => (index >= 0 ? def.columns[index] : { column, role: "ignore" });

  return (
    <div className="dm-editor">
      {builtin && (
        <p className="dm-banner">
          This cube ships with the cockpit and cannot be changed. It shows what a mapping looks like: create your own cubes under Source Data → Source
          files.
        </p>
      )}

      <div className="card dm-head">
        <div className="dm-head-fields">
          <label>
            Name
            <input className="dm-input" value={def.label} maxLength={80} disabled={readOnly} onChange={(e) => setDef({ ...def, label: e.target.value })} />
          </label>
          <label className="wide">
            Description
            <input
              className="dm-input"
              value={def.description}
              maxLength={300}
              disabled={readOnly}
              placeholder="What does this cube show?"
              onChange={(e) => setDef({ ...def, description: e.target.value })}
            />
          </label>
        </div>
        <p className="dm-muted">
          Source: <b>{src.label}</b> · {fmt(src.rowCount)} rows · {src.columns.length} columns
          {src.kind === "sample" && " · sample data"}
          {src.kind === "csv" && " · CSV file"}
          {src.kind === "api" && (
            <>
              {" · API source"}
              {" · as of "}
              <b>{stand(src.asOf)}</b>
              {src.url && (
                <>
                  {" · "}
                  <a className="dm-api-url" href={src.url} target="_blank" rel="noreferrer">
                    {src.url}
                  </a>
                </>
              )}
            </>
          )}
          {" · key "}
          <code>{def.id}</code>
        </p>
        {src.kind === "api" && !readOnly && (
          <div className="dm-api-bar">
            <button type="button" className="btn small" disabled={refreshing || busy} onClick={() => void refresh()}>
              {refreshing ? "Reloading…" : "Reload"}
            </button>
            {refreshMsg && (
              <span className={refreshMsg.ok ? "dm-refresh-msg ok" : "dm-refresh-msg err"} role="status">
                {refreshMsg.text}
              </span>
            )}
          </div>
        )}
      </div>

      {removedCols && removedCols.length > 0 && (
        <p className="dm-banner dm-removed" role="alert">
          {removedCols.length > 1 ? "These columns no longer exist" : "This column no longer exists"} in the source after reloading:{" "}
          {removedCols.map((c) => `“${c}”`).join(", ")}. Mappings that use {removedCols.length > 1 ? "them" : "it"} are marked – the cube is valid again once
          the column returns in the source or the mapping is changed.
        </p>
      )}

      <section className="card">
        <h3>Which rows count</h3>
        <p className="sub">Default: all rows of the source. With a condition only some of them count, e.g. only tickets without a closing date.</p>
        <div className="dm-inline">
          <select
            className="dm-input"
            disabled={readOnly}
            value={def.rowFilter ? def.rowFilter.op : ""}
            onChange={(e) => {
              const op = e.target.value as "" | "empty" | "notEmpty" | "equals";
              setDef({ ...def, rowFilter: op ? { column: def.rowFilter?.column ?? src.columns[0], op, value: def.rowFilter?.value } : undefined });
            }}
          >
            <option value="">All rows</option>
            <option value="empty">Only rows where a column is empty</option>
            <option value="notEmpty">Only rows where a column is filled</option>
            <option value="equals">Only rows with a certain value</option>
          </select>
          {def.rowFilter && (
            <select className="dm-input" disabled={readOnly} value={def.rowFilter.column} onChange={(e) => setDef({ ...def, rowFilter: { ...def.rowFilter!, column: e.target.value } })}>
              {src.columns.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          )}
          {def.rowFilter?.op === "equals" && (
            <input className="dm-input" disabled={readOnly} placeholder="Value" value={def.rowFilter.value ?? ""} onChange={(e) => setDef({ ...def, rowFilter: { ...def.rowFilter!, value: e.target.value } })} />
          )}
        </div>
        {dates.length === 0 && (
          <label className="dm-check">
            <input
              type="checkbox"
              disabled={readOnly}
              checked={!!def.rowCount}
              onChange={(e) => setDef({ ...def, rowCount: e.target.checked ? { key: keyFrom("anzahl", takenKeys()), label: "Anzahl" } : undefined })}
            />
            Count rows as a measure
            {def.rowCount && (
              <input className="dm-input" disabled={readOnly} value={def.rowCount.label} maxLength={80} aria-label="Name of the measure" onChange={(e) => setDef({ ...def, rowCount: { ...def.rowCount!, label: e.target.value } })} />
            )}
          </label>
        )}
      </section>

      <section className="dm-mapping">
        <div className="section-head">
          <h3>Data mapping</h3>
        </div>
        <div className="dm-legend">
          {COLUMN_ROLES.map((r) => (
            <span key={r} title={ROLE_HELP_EN[r]}>
              <i className={`dm-dot ${r}`} />
              <b>{ROLE_EN[r]}</b> {ROLE_HELP_EN[r]}
            </span>
          ))}
        </div>
        <div className="table-card dm-map-card">
          <table className="dm-map">
            <tbody>
              <tr>
                <th scope="row">Field name</th>
                {rows.map(({ column, index, extra }) => {
                  const c = mappingOf(column, index);
                  const values = sample(column);
                  return (
                    <td key={`${column}:${index}`} className={c.role === "ignore" ? "ignored" : undefined}>
                      {extra ? (
                        <span className="dm-muted">↳ again</span>
                      ) : (
                        <>
                          <code className="dm-field-name">{column}</code>
                          {values.length > 0 && (
                            <div className="dm-sample" title={values.join(" · ")}>
                              {values.join(" · ")}
                            </div>
                          )}
                        </>
                      )}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Data type</th>
                {rows.map(({ column, index }) => {
                  const c = mappingOf(column, index);
                  return (
                    <td key={`${column}:${index}`} className={c.role === "ignore" ? "ignored" : undefined}>
                      <span className="dm-type" title="Derived from the role.">
                        {DATA_TYPE[c.role]}
                      </span>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Dimension</th>
                {rows.map(({ column, index }) => {
                  const c = mappingOf(column, index);
                  // the value of the "Dimension" row: a role, the name of an
                  // existing dimension, or "new" – every dimension option maps
                  // to setRole(…, "dimension"), like the role select before
                  const dimValue = c.role === "dimension" ? (dimensionNames.includes(c.label ?? "") ? (c.label as string) : "__new") : c.role;
                  return (
                    <td key={`${column}:${index}`} className={c.role === "ignore" ? "ignored" : undefined}>
                      <span className="dm-role">
                        <i className={`dm-dot ${c.role}`} />
                        <select
                          className="dm-input"
                          disabled={readOnly}
                          value={dimValue}
                          aria-label={`Dimension of ${column}`}
                          onChange={(e) => {
                            const v = e.target.value;
                            setRole(index, column, v === "measure" || v === "team" || v === "date" || v === "ignore" ? (v as ColumnRole) : "dimension");
                          }}
                        >
                          <option value="measure">(Measure)</option>
                          <option value="team">(Team)</option>
                          <option value="date">(Time – date)</option>
                          <option value="ignore">(Ignore)</option>
                          {dimensionNames.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                          <option value="__new">New dimension…</option>
                        </select>
                      </span>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Level or measure</th>
                {rows.map(({ column, index }) => {
                  const c = mappingOf(column, index);
                  return (
                    <td key={`${column}:${index}`} className={c.role === "ignore" ? "ignored" : undefined}>
                      {c.role === "dimension" || c.role === "measure" ? (
                        <input className="dm-input" disabled={readOnly} value={c.label ?? ""} maxLength={80} aria-label="Name" onChange={(e) => setColumn(index, column, { label: e.target.value })} />
                      ) : c.role === "date" ? (
                        <label className="dm-check">
                          <input
                            type="checkbox"
                            disabled={readOnly}
                            checked={!!c.key}
                            title="Counts the rows on this date as a measure of its own"
                            onChange={(e) => setColumn(index, column, e.target.checked ? { key: keyFrom(column, takenKeys()), label: `Anzahl nach ${nice(column)}` } : { key: undefined, label: undefined })}
                          />
                          {c.key ? (
                            <input className="dm-input" disabled={readOnly} value={c.label ?? ""} maxLength={80} aria-label="Name of the count" onChange={(e) => setColumn(index, column, { label: e.target.value })} />
                          ) : (
                            "Count events"
                          )}
                        </label>
                      ) : (
                        <span className="dm-muted">{c.role === "team" ? "becomes the dimension “Team”" : "–"}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Advanced options</th>
                {rows.map(({ column, index, extra }) => {
                  const c = mappingOf(column, index);
                  const rid = `${column}:${index}`;
                  const open = openRows.has(rid);
                  return (
                    <td key={rid} className={c.role === "ignore" ? "ignored" : undefined}>
                      <button type="button" className="dm-adv-btn" aria-expanded={open} aria-label={open ? "Hide advanced options" : "Show advanced options"} onClick={() => toggleAdv(rid)}>
                        {open ? "–" : "+"}
                      </button>
                      {open && (
                        <div className="dm-inline dm-adv">
                          {c.role === "dimension" && (
                            <>
                              <input className="dm-input" disabled={readOnly} placeholder="Group" value={c.group ?? ""} maxLength={40} title="Heading in the field list" onChange={(e) => setColumn(index, column, { group: e.target.value || undefined })} />
                              <label className="dm-check" title="The values are people. The cube is then only visible to team leads and heads.">
                                <input type="checkbox" disabled={readOnly} checked={!!c.personal} onChange={(e) => setColumn(index, column, { personal: e.target.checked || undefined })} />
                                Per person
                              </label>
                            </>
                          )}
                          {c.role === "measure" && (
                            <>
                              <select className="dm-input" disabled={readOnly} value={c.aggregate ?? "sum"} aria-label="Summary" onChange={(e) => setColumn(index, column, { aggregate: e.target.value as ColumnMapping["aggregate"] })}>
                                {(Object.keys(AGG_LABEL) as (keyof typeof AGG_LABEL)[]).map((a) => (
                                  <option key={a} value={a}>
                                    {AGG_LABEL[a]}
                                  </option>
                                ))}
                              </select>
                              <input className="dm-input" disabled={readOnly} placeholder="Unit" value={c.unit ?? ""} maxLength={12} onChange={(e) => setColumn(index, column, { unit: e.target.value || undefined })} />
                              {dates.length > 0 && (
                                <select className="dm-input" disabled={readOnly} value={c.bookedBy ?? ""} title="The date at which the value appears on the time axis" onChange={(e) => setColumn(index, column, { bookedBy: e.target.value || undefined })}>
                                  <option value="">Choose date…</option>
                                  {dates.map((d) => (
                                    <option key={d.column} value={d.column}>
                                      by {d.column}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {!readOnly && !extra && (
                                <button
                                  type="button"
                                  className="linkbtn"
                                  title="Use the same column once more, e.g. as average and as maximum"
                                  onClick={() => setDef((d) => ({ ...d, columns: [...d.columns, { ...c, key: keyFrom(`${column}_2`, takenKeys()), label: `${c.label ?? nice(column)} (2)` }] }))}
                                >
                                  + Another measure
                                </button>
                              )}
                            </>
                          )}
                          {extra && !readOnly && (
                            <button type="button" className="linkbtn" onClick={() => setDef((d) => ({ ...d, columns: d.columns.filter((_, i) => i !== index) }))}>
                              Remove
                            </button>
                          )}
                          {c.role === "date" && <span className="dm-muted">creates the time dimension: {(def.timeParts ?? TIME_PARTS).map(timePartLabel).join(", ")}</span>}
                          {c.role === "team" && <span className="dm-muted">to split and filter by team</span>}
                          {c.role === "ignore" && <span className="dm-muted">No options.</span>}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h3>Calculated measures</h3>
        <p className="sub">
          Calculated from other measures, after summarizing. Allowed are <code>+ - * /</code>, parentheses and the keys of the measures:{" "}
          {cube.measures.filter((m) => !m.calculated).map((m) => m.key).join(", ") || "–"}
        </p>
        {def.calculated.map((c, i) => {
          const set = (patch: Partial<(typeof def.calculated)[number]>) => setDef((d) => ({ ...d, calculated: d.calculated.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));
          return (
            <div className="dm-inline dm-calc" key={c.key}>
              <input className="dm-input" disabled={readOnly} value={c.label} maxLength={80} aria-label="Name" onChange={(e) => set({ label: e.target.value })} />
              <span>=</span>
              <input className="dm-input wide mono" disabled={readOnly} value={c.formula} maxLength={200} aria-label="Formula" placeholder="e.g. geschlossen / eingang * 100" onChange={(e) => set({ formula: e.target.value })} />
              <input className="dm-input tiny" disabled={readOnly} placeholder="Unit" value={c.unit ?? ""} maxLength={12} onChange={(e) => set({ unit: e.target.value || undefined })} />
              {!readOnly && (
                <button type="button" className="linkbtn" onClick={() => setDef((d) => ({ ...d, calculated: d.calculated.filter((_, j) => j !== i) }))}>
                  Remove
                </button>
              )}
            </div>
          );
        })}
        {def.calculated.length === 0 && <p className="empty">No calculated measures.</p>}
        {!readOnly && (
          <button
            type="button"
            className="btn small"
            onClick={() => setDef((d) => ({ ...d, calculated: [...d.calculated, { key: keyFrom("berechnet", takenKeys()), label: "Neue Kennzahl", formula: "", decimals: 1 }] }))}
          >
            + Calculated measure
          </button>
        )}
      </section>

      {previewRows.length > 0 && (
        <section className="card">
          <h3>Source preview</h3>
          <p className="sub">The first {previewRows.length} rows, unchanged.</p>
          <div className="tablewrap dm-preview">
            <table>
              <thead>
                <tr>
                  {src.columns.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {previewRows.map((r, i) => (
                  <tr key={i}>
                    {src.columns.map((c) => (
                      <td key={c}>{String(r[c] ?? "")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {!readOnly && (
        <div className="dm-savebar">
          <span className={error || message?.ok === false ? "err" : ""} role="status">
            {error ?? message?.text ?? (dirty ? "Unsaved changes" : "Saved")}
          </span>
          <button type="button" className="btn small danger" disabled={busy} onClick={() => void remove()}>
            Delete
          </button>
          <button type="button" className="btn primary" disabled={busy || !!error || !dirty} onClick={() => void save()}>
            Save mapping
          </button>
        </div>
      )}
    </div>
  );
}
