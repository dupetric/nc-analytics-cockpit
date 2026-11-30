"use client";

import { useMemo, useState } from "react";
import { fmt } from "@/components/format";
import {
  COLUMN_ROLES,
  cubeFromDefinition,
  definitionError,
  ROLE_HELP,
  ROLE_LABEL,
  TIME_PARTS,
  timePartLabel,
  type ColumnMapping,
  type ColumnRole,
  type CubeDefinition,
  type SourceRow,
} from "@/lib/cube/definition";

/**
 * The column mapping of one cube, in the style of an eazyBI data mapping:
 * every source column is one column with Feldname, Datentyp, Dimension,
 * "Level oder Kennzahl" and expandable advanced options. Below, the result:
 * the fields the report builder will offer. Built-in cubes are shown read-only.
 */

type Source = { label: string; kind: "sample" | "csv" | "api"; rowCount: number; asOf: string; columns: string[]; url?: string; fetchedBy?: string };

/** "Stand" like the data page formats it: de-DE, Europe/Berlin. */
const STAND = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
function stand(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : STAND.format(d);
}

const AGG_LABEL = { sum: "Summe", avg: "Durchschnitt", min: "Minimum", max: "Maximum" } as const;

/** The eazyBI "Datentyp" column: derived from the role, informational only. */
const DATA_TYPE: Record<ColumnRole, string> = { dimension: "Zeichenkette", team: "Zeichenkette", ignore: "Zeichenkette", measure: "Zahl", date: "Datum" };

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
  // the source as shown to the editor; a successful "Neu laden" updates this
  // local state from the A2 answer without reloading the page
  const [src, setSrc] = useState<Source>(source);
  const [previewRows, setPreviewRows] = useState<SourceRow[]>(preview);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [removedCols, setRemovedCols] = useState<string[] | null>(null);
  // which rows of the mapping table have their advanced options open
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set());

  const error = useMemo(() => definitionError(def, src.columns), [def, src.columns]);
  const cube = useMemo(() => cubeFromDefinition(def), [def]);
  const dirty = JSON.stringify(def) !== saved;
  const dates = def.columns.filter((c) => c.role === "date");
  const takenKeys = () => new Set([...def.columns.map((c) => c.key ?? ""), ...def.calculated.map((c) => c.key), def.rowCount?.key ?? ""]);

  // the dimension names (labels) already used in the mapping; the options of
  // the "Dimension" column of the table, like in eazyBI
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
      if (!res.ok) setMessage({ ok: false, text: data?.error ?? "Speichern fehlgeschlagen." });
      else {
        setSaved(JSON.stringify(def));
        setMessage({ ok: true, text: "Gespeichert. Der Cube steht im Report-Baukasten zur Verfügung." });
      }
    } catch {
      setMessage({ ok: false, text: "Netzwerkfehler beim Speichern." });
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm(`Cube „${def.label}“ und die hochgeladene Datei endgültig löschen? Reports, die ihn verwenden, zeigen dann einen Fehler.`)) return;
    const res = await fetch(`/api/data/cubes/${def.id}`, { method: "DELETE" });
    if (res.ok) window.location.href = "/data?tab=files";
    else setMessage({ ok: false, text: "Löschen fehlgeschlagen." });
  }

  /**
   * Reloads an API cube from its stored connection (A2). On success the
   * editor's own source state (rows, columns, "Stand", preview) comes from the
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
        setRefreshMsg({ ok: false, text: data?.error ?? "Neu laden fehlgeschlagen." });
        return;
      }
      setSrc((s) => ({ ...s, rowCount: data.rowCount ?? s.rowCount, columns: data.columns ?? s.columns, asOf: data.asOf ?? s.asOf }));
      if (data.preview) setPreviewRows(data.preview);
      setRemovedCols(data.removed ?? []);
      setRefreshMsg({ ok: true, text: `Aktualisiert: ${fmt(data.rowCount ?? 0)} Zeilen · Stand ${stand(data.asOf ?? "")}` });
    } catch {
      setRefreshMsg({ ok: false, text: "Netzwerkfehler beim Neu laden." });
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

  return (
    <div className="dm-editor">
      {builtin && (
        <p className="dm-banner">
          Dieser Cube wird mitgeliefert und kann nicht geändert werden. Er zeigt, wie eine Zuordnung aussieht: Eigene Cubes legst du
          unter Source Data → Source files an.
        </p>
      )}

      <div className="card dm-head">
        <div className="dm-head-fields">
          <label>
            Name
            <input className="dm-input" value={def.label} maxLength={80} disabled={readOnly} onChange={(e) => setDef({ ...def, label: e.target.value })} />
          </label>
          <label className="wide">
            Beschreibung
            <input
              className="dm-input"
              value={def.description}
              maxLength={300}
              disabled={readOnly}
              placeholder="Was zeigt dieser Cube?"
              onChange={(e) => setDef({ ...def, description: e.target.value })}
            />
          </label>
        </div>
        <p className="dm-muted">
          Quelle: <b>{src.label}</b> · {fmt(src.rowCount)} Zeilen · {src.columns.length} Spalten
          {src.kind === "sample" && " · Beispieldaten"}
          {src.kind === "csv" && " · CSV-Datei"}
          {src.kind === "api" && (
            <>
              {" · API-Quelle"}
              {" · Stand "}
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
          {" · Schlüssel "}
          <code>{def.id}</code>
        </p>
        {src.kind === "api" && !readOnly && (
          <div className="dm-api-bar">
            <button type="button" className="btn small" disabled={refreshing || busy} onClick={() => void refresh()}>
              {refreshing ? "Wird neu geladen…" : "Neu laden"}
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
          Diese Spalte{removedCols.length > 1 ? "n" : ""} gibt es in der Quelle nach dem Neu laden nicht mehr: {removedCols.map((c) => `„${c}“`).join(", ")}. Zuordnungen,
          die sie verwenden, sind markiert – der Cube ist erst wieder gültig, wenn die Spalte in der Quelle zurückkehrt oder die Zuordnung angepasst wird.
        </p>
      )}

      <section className="card">
        <h3>Welche Zeilen zählen</h3>
        <p className="sub">Standard: alle Zeilen der Quelle. Mit einer Bedingung zählt nur ein Teil, z. B. nur Tickets ohne Abschlussdatum.</p>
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
            <option value="">Alle Zeilen</option>
            <option value="empty">Nur Zeilen, in denen eine Spalte leer ist</option>
            <option value="notEmpty">Nur Zeilen, in denen eine Spalte gefüllt ist</option>
            <option value="equals">Nur Zeilen mit einem bestimmten Wert</option>
          </select>
          {def.rowFilter && (
            <select className="dm-input" disabled={readOnly} value={def.rowFilter.column} onChange={(e) => setDef({ ...def, rowFilter: { ...def.rowFilter!, column: e.target.value } })}>
              {src.columns.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          )}
          {def.rowFilter?.op === "equals" && (
            <input className="dm-input" disabled={readOnly} placeholder="Wert" value={def.rowFilter.value ?? ""} onChange={(e) => setDef({ ...def, rowFilter: { ...def.rowFilter!, value: e.target.value } })} />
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
            Zeilen zählen als Kennzahl
            {def.rowCount && (
              <input className="dm-input" disabled={readOnly} value={def.rowCount.label} maxLength={80} aria-label="Name der Kennzahl" onChange={(e) => setDef({ ...def, rowCount: { ...def.rowCount!, label: e.target.value } })} />
            )}
          </label>
        )}
      </section>

      <section className="card">
        <h3>Spalten zuordnen</h3>
        <p className="sub">Jede Spalte der Quelle als eigene Spalte: was die Spalte ist (Dimension), wie sie heißt (Level oder Kennzahl) und ihre erweiterten Optionen.</p>
        <div className="dm-legend">
          {COLUMN_ROLES.map((r) => (
            <span key={r} title={ROLE_HELP[r]}>
              <i className={`dm-dot ${r}`} />
              <b>{ROLE_LABEL[r]}</b> {ROLE_HELP[r]}
            </span>
          ))}
        </div>
        <div className="tablewrap">
          <table className="dm-map">
            <tbody>
              <tr>
                <th scope="row">Feldname:</th>
                {rows.map(({ column, index, extra }) => {
                  const c: ColumnMapping = index >= 0 ? def.columns[index] : { column, role: "ignore" };
                  const values = sample(column);
                  const rid = `${column}:${index}`;
                  return (
                    <td key={rid} className={c.role === "ignore" ? "ignored" : undefined}>
                      {extra ? (
                        <span className="dm-muted">↳ noch einmal</span>
                      ) : (
                        <>
                          <code>{column}</code>
                          {values.length > 0 && <div className="dm-muted">{values.join(" · ")}</div>}
                        </>
                      )}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Datentyp:</th>
                {rows.map(({ column, index }) => {
                  const c: ColumnMapping = index >= 0 ? def.columns[index] : { column, role: "ignore" };
                  const rid = `${column}:${index}`;
                  return (
                    <td key={rid} className={c.role === "ignore" ? "ignored" : undefined}>
                      <span className="dm-type" title="Wird aus der Rolle abgeleitet.">
                        {DATA_TYPE[c.role]}
                      </span>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Dimension:</th>
                {rows.map(({ column, index }) => {
                  const c: ColumnMapping = index >= 0 ? def.columns[index] : { column, role: "ignore" };
                  const rid = `${column}:${index}`;
                  // the value of the "Dimension" column: a role, the name of an
                  // existing dimension, or "new" – every dimension option maps
                  // to setRole(…, "dimension"), like the role select before
                  const dimValue = c.role === "dimension" ? (dimensionNames.includes(c.label ?? "") ? (c.label as string) : "__new") : c.role;
                  return (
                    <td key={rid} className={c.role === "ignore" ? "ignored" : undefined}>
                      <span className="dm-role">
                        <i className={`dm-dot ${c.role}`} />
                        <select
                          className="dm-input"
                          disabled={readOnly}
                          value={dimValue}
                          aria-label={`Dimension von ${column}`}
                          onChange={(e) => {
                            const v = e.target.value;
                            setRole(index, column, v === "measure" || v === "team" || v === "date" || v === "ignore" ? (v as ColumnRole) : "dimension");
                          }}
                        >
                          <option value="measure">(Kennzahl)</option>
                          <option value="team">(Team)</option>
                          <option value="date">(Zeit – Datum)</option>
                          <option value="ignore">(Ignorieren)</option>
                          {dimensionNames.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                          <option value="__new">Neue Dimension…</option>
                        </select>
                      </span>
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Level oder Kennzahl:</th>
                {rows.map(({ column, index }) => {
                  const c: ColumnMapping = index >= 0 ? def.columns[index] : { column, role: "ignore" };
                  const rid = `${column}:${index}`;
                  return (
                    <td key={rid} className={c.role === "ignore" ? "ignored" : undefined}>
                      {c.role === "dimension" || c.role === "measure" ? (
                        <input className="dm-input" disabled={readOnly} value={c.label ?? ""} maxLength={80} aria-label="Name" onChange={(e) => setColumn(index, column, { label: e.target.value })} />
                      ) : c.role === "date" ? (
                        <label className="dm-check">
                          <input
                            type="checkbox"
                            disabled={readOnly}
                            checked={!!c.key}
                            title="Zählt die Zeilen an diesem Datum als eigene Kennzahl"
                            onChange={(e) => setColumn(index, column, e.target.checked ? { key: keyFrom(column, takenKeys()), label: `Anzahl nach ${nice(column)}` } : { key: undefined, label: undefined })}
                          />
                          {c.key ? (
                            <input className="dm-input" disabled={readOnly} value={c.label ?? ""} maxLength={80} aria-label="Name der Zählung" onChange={(e) => setColumn(index, column, { label: e.target.value })} />
                          ) : (
                            "Ereignisse zählen"
                          )}
                        </label>
                      ) : (
                        <span className="dm-muted">{c.role === "team" ? "wird zur Dimension „Team“" : "–"}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
              <tr>
                <th scope="row">Erweiterte Optionen:</th>
                {rows.map(({ column, index, extra }) => {
                  const c: ColumnMapping = index >= 0 ? def.columns[index] : { column, role: "ignore" };
                  const rid = `${column}:${index}`;
                  const open = openRows.has(rid);
                  return (
                    <td key={rid} className={c.role === "ignore" ? "ignored" : undefined}>
                      <button type="button" className="dm-adv-btn" aria-expanded={open} aria-label={open ? "Erweiterte Optionen zuklappen" : "Erweiterte Optionen aufklappen"} onClick={() => toggleAdv(rid)}>
                        {open ? "–" : "+"}
                      </button>
                      {open && (
                        <div className="dm-inline dm-adv">
                          {c.role === "dimension" && (
                            <>
                              <input className="dm-input small" disabled={readOnly} placeholder="Gruppe" value={c.group ?? ""} maxLength={40} title="Überschrift in der Feldliste" onChange={(e) => setColumn(index, column, { group: e.target.value || undefined })} />
                              <label className="dm-check" title="Die Werte sind Personen. Der Cube ist dann nur für Teamleads und Leitung sichtbar.">
                                <input type="checkbox" disabled={readOnly} checked={!!c.personal} onChange={(e) => setColumn(index, column, { personal: e.target.checked || undefined })} />
                                Personenbezogen
                              </label>
                            </>
                          )}
                          {c.role === "measure" && (
                            <>
                              <select className="dm-input small" disabled={readOnly} value={c.aggregate ?? "sum"} aria-label="Zusammenfassung" onChange={(e) => setColumn(index, column, { aggregate: e.target.value as ColumnMapping["aggregate"] })}>
                                {(Object.keys(AGG_LABEL) as (keyof typeof AGG_LABEL)[]).map((a) => (
                                  <option key={a} value={a}>
                                    {AGG_LABEL[a]}
                                  </option>
                                ))}
                              </select>
                              <input className="dm-input tiny" disabled={readOnly} placeholder="Einheit" value={c.unit ?? ""} maxLength={12} onChange={(e) => setColumn(index, column, { unit: e.target.value || undefined })} />
                              {dates.length > 0 && (
                                <select className="dm-input small" disabled={readOnly} value={c.bookedBy ?? ""} title="An welchem Datum der Wert in der Zeitachse erscheint" onChange={(e) => setColumn(index, column, { bookedBy: e.target.value || undefined })}>
                                  <option value="">Datum wählen …</option>
                                  {dates.map((d) => (
                                    <option key={d.column} value={d.column}>
                                      nach {d.column}
                                    </option>
                                  ))}
                                </select>
                              )}
                              {!readOnly && !extra && (
                                <button
                                  type="button"
                                  className="linkbtn"
                                  title="Dieselbe Spalte noch einmal verwenden, z. B. als Durchschnitt und als Maximum"
                                  onClick={() => setDef((d) => ({ ...d, columns: [...d.columns, { ...c, key: keyFrom(`${column}_2`, takenKeys()), label: `${c.label ?? nice(column)} (2)` }] }))}
                                >
                                  + weitere Kennzahl
                                </button>
                              )}
                            </>
                          )}
                          {extra && !readOnly && (
                            <button type="button" className="linkbtn" onClick={() => setDef((d) => ({ ...d, columns: d.columns.filter((_, i) => i !== index) }))}>
                              entfernen
                            </button>
                          )}
                          {c.role === "date" && <span className="dm-muted">erzeugt die Zeit-Dimension: {(def.timeParts ?? TIME_PARTS).map(timePartLabel).join(", ")}</span>}
                          {c.role === "team" && <span className="dm-muted">zum Aufteilen und Filtern nach Team</span>}
                          {c.role === "ignore" && <span className="dm-muted">Keine Optionen.</span>}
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
        <h3>Berechnete Kennzahlen</h3>
        <p className="sub">
          Aus anderen Kennzahlen berechnet, nach dem Zusammenfassen. Erlaubt sind <code>+ - * /</code>, Klammern und die Schlüssel der Kennzahlen:{" "}
          {cube.measures.filter((m) => !m.calculated).map((m) => m.key).join(", ") || "–"}
        </p>
        {def.calculated.map((c, i) => {
          const set = (patch: Partial<(typeof def.calculated)[number]>) => setDef((d) => ({ ...d, calculated: d.calculated.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));
          return (
            <div className="dm-inline dm-calc" key={c.key}>
              <input className="dm-input" disabled={readOnly} value={c.label} maxLength={80} aria-label="Name" onChange={(e) => set({ label: e.target.value })} />
              <span>=</span>
              <input className="dm-input wide mono" disabled={readOnly} value={c.formula} maxLength={200} aria-label="Formel" placeholder="z. B. geschlossen / eingang * 100" onChange={(e) => set({ formula: e.target.value })} />
              <input className="dm-input tiny" disabled={readOnly} placeholder="Einheit" value={c.unit ?? ""} maxLength={12} onChange={(e) => set({ unit: e.target.value || undefined })} />
              {!readOnly && (
                <button type="button" className="linkbtn" onClick={() => setDef((d) => ({ ...d, calculated: d.calculated.filter((_, j) => j !== i) }))}>
                  entfernen
                </button>
              )}
            </div>
          );
        })}
        {def.calculated.length === 0 && <p className="empty">Keine berechneten Kennzahlen.</p>}
        {!readOnly && (
          <button
            type="button"
            className="btn small ghost"
            onClick={() => setDef((d) => ({ ...d, calculated: [...d.calculated, { key: keyFrom("berechnet", takenKeys()), label: "Neue Kennzahl", formula: "", decimals: 1 }] }))}
          >
            + Berechnete Kennzahl
          </button>
        )}
      </section>

      <section className="card">
        <h3>Ergebnis: Felder im Report-Baukasten</h3>
        <p className="sub">So erscheint der Cube beim Erstellen eines Reports.</p>
        <div className="dm-result">
          <div>
            <div className="rb-group">Kennzahlen</div>
            {cube.measures.filter((m) => !m.hidden).map((m) => (
              <div key={m.key} className="dm-field">
                <i className="dm-dot measure" />
                <b>{m.label}</b>
                <span className="dm-muted">
                  {m.calculated ? `= ${m.calculated}` : `${AGG_LABEL[m.aggregate ?? "sum"]} · ${m.from ?? ""}`}
                  {m.unit ? ` · ${m.unit}` : ""}
                </span>
              </div>
            ))}
            {cube.measures.length === 0 && <p className="empty">Noch keine Kennzahl.</p>}
          </div>
          <div>
            <div className="rb-group">Dimensionen</div>
            {cube.dimensions.map((d) => (
              <div key={d.key} className="dm-field">
                <i className="dm-dot dimension" />
                <b>{d.label}</b>
                <span className="dm-muted">
                  {d.group ? `${d.group} · ` : ""}aus {d.from}
                </span>
              </div>
            ))}
            {cube.dimensions.length === 0 && <p className="empty">Noch keine Dimension.</p>}
          </div>
        </div>
        {cube.perPerson && <p className="rb-hint">Enthält Personendaten: nur für Teamleads, Leitung und Admins sichtbar.</p>}
      </section>

      {previewRows.length > 0 && (
        <section className="card">
          <h3>Vorschau der Quelle</h3>
          <p className="sub">Die ersten {previewRows.length} Zeilen, unverändert.</p>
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
            {error ?? message?.text ?? (dirty ? "Ungespeicherte Änderungen" : "Gespeichert")}
          </span>
          <button type="button" className="btn small ghost danger" disabled={busy} onClick={() => void remove()}>
            Löschen
          </button>
          <button type="button" className="btn" disabled={busy || !!error || !dirty} onClick={() => void save()}>
            Zuordnung speichern
          </button>
        </div>
      )}
    </div>
  );
}
