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
 * The column mapping of one data area, in the style of an import mapping: every
 * source column is listed with example values, and you say what it is – a
 * dimension, a measure, a date, the team – or ignore it. Below, the result: the
 * fields the report builder will offer. Built-in data areas are shown read-only.
 */

type Source = { label: string; kind: "sample" | "csv"; rowCount: number; asOf: string; columns: string[] };

const AGG_LABEL = { sum: "Summe", avg: "Durchschnitt", min: "Minimum", max: "Maximum" } as const;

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

  const error = useMemo(() => definitionError(def, source.columns), [def, source.columns]);
  const cube = useMemo(() => cubeFromDefinition(def), [def]);
  const dirty = JSON.stringify(def) !== saved;
  const dates = def.columns.filter((c) => c.role === "date");
  const takenKeys = () => new Set([...def.columns.map((c) => c.key ?? ""), ...def.calculated.map((c) => c.key), def.rowCount?.key ?? ""]);

  // one entry per source column, plus extra mappings of the same column (e.g. Ø and maximum)
  const rows = source.columns.flatMap((column) => {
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

  const sample = (column: string) => {
    const seen: string[] = [];
    for (const r of preview) {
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
          Quelle: <b>{source.label}</b> · {fmt(source.rowCount)} Zeilen · {source.columns.length} Spalten
          {source.kind === "sample" ? " · Beispieldaten" : " · CSV-Datei"} · Schlüssel <code>{def.id}</code>
        </p>
      </div>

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
              setDef({ ...def, rowFilter: op ? { column: def.rowFilter?.column ?? source.columns[0], op, value: def.rowFilter?.value } : undefined });
            }}
          >
            <option value="">Alle Zeilen</option>
            <option value="empty">Nur Zeilen, in denen eine Spalte leer ist</option>
            <option value="notEmpty">Nur Zeilen, in denen eine Spalte gefüllt ist</option>
            <option value="equals">Nur Zeilen mit einem bestimmten Wert</option>
          </select>
          {def.rowFilter && (
            <select className="dm-input" disabled={readOnly} value={def.rowFilter.column} onChange={(e) => setDef({ ...def, rowFilter: { ...def.rowFilter!, column: e.target.value } })}>
              {source.columns.map((c) => (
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
        <p className="sub">Jede Spalte der Quelle mit Beispielwerten. Lege fest, was sie im Cube ist.</p>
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
            <thead>
              <tr>
                <th>Spalte der Quelle</th>
                <th>Verwenden als</th>
                <th>Name im Baukasten</th>
                <th>Einstellungen</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ column, index, extra }) => {
                const c: ColumnMapping = index >= 0 ? def.columns[index] : { column, role: "ignore" };
                const values = sample(column);
                return (
                  <tr key={`${column}:${index}`} className={c.role === "ignore" ? "ignored" : undefined}>
                    <td>
                      {extra ? (
                        <span className="dm-muted">↳ noch einmal</span>
                      ) : (
                        <>
                          <code>{column}</code>
                          {values.length > 0 && <div className="dm-muted">{values.join(" · ")}</div>}
                        </>
                      )}
                    </td>
                    <td>
                      <span className="dm-role">
                        <i className={`dm-dot ${c.role}`} />
                        <select className="dm-input" disabled={readOnly} value={c.role} aria-label={`Verwendung von ${column}`} onChange={(e) => setRole(index, column, e.target.value as ColumnRole)}>
                          {COLUMN_ROLES.map((r) => (
                            <option key={r} value={r}>
                              {ROLE_LABEL[r]}
                            </option>
                          ))}
                        </select>
                      </span>
                    </td>
                    <td>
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
                    <td>
                      <div className="dm-inline">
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
                      </div>
                    </td>
                  </tr>
                );
              })}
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

      {preview.length > 0 && (
        <section className="card">
          <h3>Vorschau der Quelle</h3>
          <p className="sub">Die ersten {preview.length} Zeilen, unverändert.</p>
          <div className="tablewrap dm-preview">
            <table>
              <thead>
                <tr>
                  {source.columns.map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {preview.map((r, i) => (
                  <tr key={i}>
                    {source.columns.map((c) => (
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
