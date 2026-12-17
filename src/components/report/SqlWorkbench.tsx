"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import { CubeView } from "@/components/report/CubeView";
import { downloadCsv } from "@/components/report/builder/csv";
import { Switch } from "@/components/report/builder/DimensionTile";
import { Icon } from "@/components/report/builder/icons";
import { Popover, useDropdown } from "@/components/report/builder/Popover";
import type { CubeResult } from "@/lib/cube/engine";
import {
  CHART_KINDS,
  CHART_LABEL,
  hasAxisOptions,
  type AxisOptions,
  type ChartKind,
} from "@/lib/report/editor/builder/spec";
import type { SqlColumnMeta } from "@/lib/sql/adapter";
import { sqlReportFromMdx, sqlReportToMdx } from "@/lib/sql/guard";
import type { SqlViewInfo } from "@/lib/sql/sandbox";

type SchemaPayload = {
  configured: boolean;
  database: string;
  personalTeams: string[] | null;
  views: SqlViewInfo[];
};

type SqlRunPayload = {
  ok: true;
  queryId: string;
  columns: SqlColumnMeta[];
  rows: unknown[][];
  cubeResult: CubeResult;
  truncated: boolean;
  stats: {
    elapsedMs: number;
    rowsRead: number;
    bytesRead: number;
    rowsReturned: number;
  };
};

export type SqlForkRequest = {
  id: number;
  sql: string;
  chart?: ChartKind;
};

const MAIN_CHART_KINDS: ChartKind[] = ["table", "bar", "line", "pie"];

const DEFAULT_STARTER_SQL = `SELECT
  toStartOfMonth(eingang) AS monat,
  count() AS anzahl
FROM eingang
WHERE eingang IS NOT NULL
GROUP BY monat
ORDER BY monat ASC`;

function createClientQueryId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 20)
      : Math.random().toString(36).slice(2, 14) + Date.now().toString(36);
  return `sql_ui_${rand}`;
}

function formatNumber(n: number): string {
  return n.toLocaleString("de-DE");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function shortType(chType: string): string {
  return chType.replace(/^Nullable\((.*)\)$/, "$1");
}

/**
 * ClickHouse 24.8 Sandboxed SQL Workbench inside the Report Editor (`SQL` tab).
 *
 * Features:
 *  - Authorized Schema Browser (curated `SQL SECURITY DEFINER` views & typed columns)
 *  - Monospaced SQL editor with synced line-number gutter, Tab indent, `Ctrl+Enter` run
 *  - Server-side `KILL QUERY` cancellation & live telemetry (elapsed ms, scanned rows)
 *  - Instant visualization via existing `<CubeView />` (Table, Bar, Line, Pie, etc.)
 *  - Saves cleanly into the report MDX as `<QuerySql sqlB64="..." />`
 *  - Admin action: "Save as Cube Dataset" (`POST /api/sql/dataset`)
 */
export function SqlWorkbench({
  active,
  mdx,
  reportTitle,
  isAdmin,
  forkRequest,
  onMdxChange,
}: {
  active: boolean;
  mdx: string;
  reportTitle: string;
  isAdmin: boolean;
  forkRequest: SqlForkRequest | null;
  onMdxChange: (next: string) => void;
}) {
  const initialParsed = useMemo(() => sqlReportFromMdx(mdx), []); // eslint-disable-line react-hooks/exhaustive-deps

  const [sql, setSql] = useState<string>(initialParsed?.sql ?? DEFAULT_STARTER_SQL);
  const [chart, setChart] = useState<ChartKind>(initialParsed?.chart ?? "table");
  const [labels, setLabels] = useState<boolean>(Boolean(initialParsed?.labels));
  const [axis, setAxis] = useState<AxisOptions | undefined>(initialParsed?.axis);

  const [schema, setSchema] = useState<SchemaPayload | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [schemaFilter, setSchemaFilter] = useState("");
  const [schemaCollapsed, setSchemaCollapsed] = useState(false);
  const [openViews, setOpenViews] = useState<Record<string, boolean>>({});

  const [running, setRunning] = useState(false);
  const [activeQueryId, setActiveQueryId] = useState<string | null>(null);
  const [execResult, setExecResult] = useState<SqlRunPayload | null>(null);
  const [execError, setExecError] = useState<{ message: string; code?: string } | null>(null);

  // "Save as Cube Dataset" dialog state (Admin only)
  const [datasetModal, setDatasetModal] = useState(false);
  const [datasetName, setDatasetName] = useState("");
  const [datasetBusy, setDatasetBusy] = useState(false);
  const [datasetError, setDatasetError] = useState<string | null>(null);
  const [datasetCreated, setDatasetCreated] = useState<{ id: string; rowCount: number } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const lastMdxEmittedRef = useRef<string>(mdx);
  const lastForkIdRef = useRef<number>(0);
  const initialAutoRanRef = useRef(false);

  const moreKinds = useDropdown();
  const chartOpts = useDropdown();

  const emitMdx = useCallback(
    (nextSql: string, nextChart: ChartKind, nextLabels: boolean, nextAxis?: AxisOptions) => {
      const cleanAxis = nextAxis && hasAxisOptions(nextAxis) ? nextAxis : undefined;
      const serialized = sqlReportToMdx({
        sql: nextSql,
        chart: nextChart,
        ...(nextLabels ? { labels: true } : {}),
        ...(cleanAxis ? { axis: cleanAxis } : {}),
      });
      if (serialized !== lastMdxEmittedRef.current) {
        lastMdxEmittedRef.current = serialized;
        onMdxChange(serialized);
      }
    },
    [onMdxChange],
  );

  // Sync external MDX edits (e.g. from the Source tab) back into SQL Workbench state
  useEffect(() => {
    if (mdx === lastMdxEmittedRef.current) return;
    lastMdxEmittedRef.current = mdx;
    const parsed = sqlReportFromMdx(mdx);
    if (parsed) {
      setSql(parsed.sql);
      setChart(parsed.chart);
      setLabels(Boolean(parsed.labels));
      setAxis(parsed.axis);
    }
  }, [mdx]);

  // Load authorized schema when the SQL tab becomes active
  useEffect(() => {
    if (!active || schema !== null) return;
    let alive = true;
    const ctrl = new AbortController();
    setSchemaLoading(true);
    setSchemaError(null);
    fetch("/api/sql/schema", { signal: ctrl.signal })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as (SchemaPayload & { error?: string }) | null;
        if (!alive) return;
        if (!res.ok || !data) {
          setSchemaError(data?.error ?? `HTTP ${res.status}`);
          return;
        }
        setSchema(data);
        if (data.views.length > 0) {
          setOpenViews({ [data.views[0]!.name]: true });
        }
      })
      .catch((err) => {
        if (alive && !(err instanceof Error && err.name === "AbortError")) {
          setSchemaError("Schema konnte nicht geladen werden.");
        }
      })
      .finally(() => {
        if (alive) setSchemaLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [active, schema]);

  const runQuery = useCallback(
    async (overrideSql?: string, opts?: { syncMdx?: boolean; nextChart?: ChartKind }) => {
      const queryText = (overrideSql ?? sql).trim();
      if (!queryText) {
        setExecError({ message: "Bitte gib eine ClickHouse SELECT-Abfrage ein." });
        return;
      }

      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;

      const qid = createClientQueryId();
      setActiveQueryId(qid);
      setRunning(true);
      setExecError(null);

      try {
        const res = await fetch("/api/sql/execute", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sql: queryText,
            queryId: qid,
            label: reportTitle || "SQL",
          }),
          signal: ctrl.signal,
        });
        const data = (await res.json().catch(() => null)) as
          | SqlRunPayload
          | { ok?: false; error?: string; errorCode?: string }
          | null;
        if (!res.ok || !data || !data.ok) {
          setExecError({
            message: (data && "error" in data && data.error) || `HTTP ${res.status}`,
            code: data && "errorCode" in data ? data.errorCode : undefined,
          });
          return;
        }
        setExecResult(data);
        const usedChart = opts?.nextChart ?? chart;
        if (opts?.syncMdx !== false) {
          emitMdx(queryText, usedChart, labels, axis);
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          setExecError({ message: "Abfrage abgebrochen.", code: "E_SQL_CANCELLED" });
        } else {
          setExecError({ message: "Netzwerkfehler bei der SQL-Ausführung." });
        }
      } finally {
        setRunning(false);
        setActiveQueryId(null);
      }
    },
    [sql, reportTitle, chart, labels, axis, emitMdx],
  );

  // Auto-run saved SQL reports once when opened
  useEffect(() => {
    if (!active || initialAutoRanRef.current) return;
    if (initialParsed) {
      initialAutoRanRef.current = true;
      void runQuery(initialParsed.sql, { syncMdx: false });
    }
  }, [active, initialParsed, runQuery]);

  // Handle one-way fork from Visual Builder ("View SQL" -> "Im SQL-Editor öffnen")
  useEffect(() => {
    if (!forkRequest || forkRequest.id === lastForkIdRef.current) return;
    lastForkIdRef.current = forkRequest.id;
    const nextChart = forkRequest.chart ?? chart;
    setSql(forkRequest.sql);
    setChart(nextChart);
    void runQuery(forkRequest.sql, { syncMdx: true, nextChart });
  }, [forkRequest, chart, runQuery]);

  async function cancelRunningQuery() {
    const qid = activeQueryId;
    abortRef.current?.abort();
    if (!qid) return;
    try {
      await fetch("/api/sql/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ queryId: qid }),
      });
    } catch {
      /* ignore cancel transport failure */
    }
  }

  function insertAtCursor(snippet: string) {
    const el = textareaRef.current;
    if (!el) {
      setSql((prev) => (prev ? `${prev} ${snippet}` : snippet));
      return;
    }
    const start = el.selectionStart ?? sql.length;
    const end = el.selectionEnd ?? sql.length;
    const next = sql.slice(0, start) + snippet + sql.slice(end);
    setSql(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  }

  function onEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void runQuery();
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      insertAtCursor("  ");
    }
  }

  function onChartSelect(nextChart: ChartKind) {
    setChart(nextChart);
    if (execResult) {
      emitMdx(sql, nextChart, labels, axis);
    }
  }

  function onPatchChartOpts(patch: { labels?: boolean; axis?: AxisOptions }) {
    const nextLabels = patch.labels !== undefined ? patch.labels : labels;
    const nextAxis = "axis" in patch ? patch.axis : axis;
    if (patch.labels !== undefined) setLabels(nextLabels);
    if ("axis" in patch) setAxis(nextAxis);
    if (execResult) {
      emitMdx(sql, chart, nextLabels, nextAxis);
    }
  }

  async function createDataset(e: React.FormEvent) {
    e.preventDefault();
    if (!datasetName.trim()) {
      setDatasetError("Bitte gib einen Namen für das Cube-Dataset an.");
      return;
    }
    setDatasetBusy(true);
    setDatasetError(null);
    try {
      const res = await fetch("/api/sql/dataset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: datasetName.trim(), sql }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: true; id?: string; rowCount?: number; error?: string }
        | null;
      if (!res.ok || !data?.id) {
        setDatasetError(data?.error ?? `HTTP ${res.status}`);
        return;
      }
      setDatasetCreated({ id: data.id, rowCount: data.rowCount ?? 0 });
      // Refresh schema browser so the new cube view appears too
      setSchema(null);
    } catch {
      setDatasetError("Netzwerkfehler beim Speichern des Datasets.");
    } finally {
      setDatasetBusy(false);
    }
  }

  const lineCount = Math.max(8, sql.split("\n").length);
  const filteredViews = useMemo(() => {
    if (!schema) return [];
    const q = schemaFilter.trim().toLowerCase();
    if (!q) return schema.views;
    return schema.views.filter(
      (v) =>
        v.name.toLowerCase().includes(q) ||
        v.label.toLowerCase().includes(q) ||
        v.columns.some((c) => c.name.toLowerCase().includes(q) || c.label.toLowerCase().includes(q)),
    );
  }, [schema, schemaFilter]);

  const shownKinds = MAIN_CHART_KINDS.includes(chart)
    ? MAIN_CHART_KINDS
    : [...MAIN_CHART_KINDS.slice(0, 3), chart];
  const restKinds = CHART_KINDS.filter((k) => !shownKinds.includes(k));

  const scopeBadge = !schema
    ? null
    : schema.personalTeams === null
      ? "Admin · alle Views"
      : schema.personalTeams.length > 0
        ? `Team-Scope: ${schema.personalTeams.join(", ")}`
        : "Ohne Personenbezug";

  return (
    <div className={`sql-wb${schemaCollapsed ? " schema-collapsed" : ""}`}>
      {/* ── Left: Authorized ClickHouse Schema Browser ── */}
      <aside className="card sql-schema" aria-label="ClickHouse SQL Schema Browser">
        <div className="sql-schema-head">
          <div className="sql-schema-title">
            <strong>ClickHouse Views</strong>
            {schema && <span className="sql-db-pill mono">{schema.database}</span>}
          </div>
          <button
            type="button"
            className="eb-card-btn"
            title={schemaCollapsed ? "Schema einblenden" : "Schema ausblenden"}
            aria-label={schemaCollapsed ? "Schema einblenden" : "Schema ausblenden"}
            onClick={() => setSchemaCollapsed((v) => !v)}
          >
            {schemaCollapsed ? "»" : "«"}
          </button>
        </div>

        {!schemaCollapsed && (
          <>
            {scopeBadge && (
              <div className="sql-scope-note">
                <span className="sql-lock-dot" aria-hidden="true" />
                <span>Read-Only · {scopeBadge}</span>
              </div>
            )}

            <input
              type="search"
              className="sql-schema-search"
              placeholder="Views & Spalten filtern…"
              aria-label="Views und Spalten filtern"
              value={schemaFilter}
              onChange={(e) => setSchemaFilter(e.target.value)}
            />

            <div className="sql-schema-list">
              {schemaLoading && <p className="empty">Lade ClickHouse-Schema…</p>}
              {schemaError && <div className="sql-error">{schemaError}</div>}
              {schema && !schema.configured && (
                <p className="empty">ClickHouse ist nicht konfiguriert (CLICKHOUSE_URL fehlt).</p>
              )}
              {schema?.configured && filteredViews.length === 0 && (
                <p className="empty">Keine passenden Views gefunden.</p>
              )}
              {filteredViews.map((view) => {
                const isOpen = Boolean(openViews[view.name]) || schemaFilter.trim().length > 0;
                return (
                  <div key={view.name} className="sql-view">
                    <div className="sql-view-head">
                      <button
                        type="button"
                        className="sql-view-toggle"
                        aria-expanded={isOpen}
                        onClick={() => setOpenViews((prev) => ({ ...prev, [view.name]: !prev[view.name] }))}
                      >
                        <span className="sql-view-caret" aria-hidden="true">
                          {isOpen ? "▾" : "▸"}
                        </span>
                        <span className="sql-view-name mono">{view.name}</span>
                        {view.perPerson && <span className="sql-view-tag">Persönlich</span>}
                      </button>
                      <div className="sql-view-actions">
                        <button
                          type="button"
                          className="sql-mini-btn"
                          title={`"${view.name}" am Cursor einfügen`}
                          onClick={() => insertAtCursor(view.name)}
                        >
                          +
                        </button>
                        <button
                          type="button"
                          className="sql-mini-btn"
                          title="Beispiel-Abfrage laden und ausführen"
                          onClick={() => {
                            setSql(view.sampleQuery);
                            void runQuery(view.sampleQuery, { syncMdx: true });
                          }}
                        >
                          Beispiel
                        </button>
                      </div>
                    </div>
                    {isOpen && (
                      <ul className="sql-col-list">
                        {view.columns.map((col) => (
                          <li key={col.name}>
                            <button
                              type="button"
                              className="sql-col-btn"
                              title={`${col.label} (${col.type}) – Klick zum Einfügen`}
                              onClick={() => insertAtCursor(col.name)}
                            >
                              <span className={`sql-col-dot role-${col.role}`} aria-hidden="true" />
                              <span className="sql-col-name mono">{col.name}</span>
                              <span className="sql-col-type mono">{shortType(col.type)}</span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}
      </aside>

      {/* ── Right: SQL Editor + Live Visualization ── */}
      <div className="sql-main">
        <div className="card sql-editor-card">
          <div className="sql-editor-bar">
            <div className="sql-editor-meta">
              <strong>ClickHouse SQL</strong>
              <span className="sql-pill">readonly = 1</span>
              <span className="sql-shortcut">Ctrl + Enter</span>
            </div>
            <div className="sql-editor-actions">
              {isAdmin && (
                <button
                  type="button"
                  className="btn small"
                  disabled={running || !sql.trim()}
                  onClick={() => {
                    setDatasetName(reportTitle && reportTitle !== "Neuer Report" ? reportTitle : "");
                    setDatasetError(null);
                    setDatasetCreated(null);
                    setDatasetModal(true);
                  }}
                >
                  Als Cube-Dataset speichern
                </button>
              )}
              {running ? (
                <button type="button" className="btn small danger" onClick={() => void cancelRunningQuery()}>
                  Abbrechen
                </button>
              ) : (
                <button
                  type="button"
                  className="btn small primary"
                  disabled={!sql.trim()}
                  onClick={() => void runQuery()}
                >
                  Ausführen
                </button>
              )}
            </div>
          </div>

          <div className="sql-code-wrap">
            <div ref={gutterRef} className="sql-gutter mono" aria-hidden="true">
              {Array.from({ length: lineCount }, (_, i) => (
                <span key={i}>{i + 1}</span>
              ))}
            </div>
            <textarea
              ref={textareaRef}
              className="sql-textarea mono"
              value={sql}
              spellCheck={false}
              aria-label="ClickHouse SQL-Abfrage"
              placeholder={DEFAULT_STARTER_SQL}
              onChange={(e) => setSql(e.target.value)}
              onKeyDown={onEditorKeyDown}
              onScroll={(e) => {
                if (gutterRef.current) {
                  gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                }
              }}
            />
          </div>

          <div className="sql-status-bar">
            {running ? (
              <span className="sql-stat">Abfrage läuft in der ClickHouse Sandbox…</span>
            ) : execResult ? (
              <>
                <span className="sql-stat ok">
                  {execResult.stats.elapsedMs} ms · {formatNumber(execResult.stats.rowsRead)} Zeilen gescannt (
                  {formatBytes(execResult.stats.bytesRead)}) · {formatNumber(execResult.stats.rowsReturned)} Ergebniszeilen
                </span>
                {execResult.truncated && (
                  <span className="sql-pill warn">Auf 5.000 Zeilen begrenzt</span>
                )}
              </>
            ) : (
              <span className="sql-stat">
                SELECT / WITH gegen kuratierte Views · Max. 15 s · Max. 5.000 Zeilen
              </span>
            )}
          </div>

          {execError && (
            <div className="sql-error" role="alert">
              {execError.code && <span className="sql-error-code mono">{execError.code}</span>}
              <span>{execError.message}</span>
            </div>
          )}
        </div>

        {/* ── Result & Chart Preview Card ── */}
        <div className="card sql-result-card">
          <div className="eb-toolbar">
            <div className="rb-kinds" role="radiogroup" aria-label="Darstellung">
              {shownKinds.map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={chart === k}
                  title={CHART_LABEL[k]}
                  onClick={() => onChartSelect(k)}
                >
                  <ChartIcon kind={k} />
                  <span>{CHART_LABEL[k]}</span>
                </button>
              ))}
              <button type="button" className="rb-kinds-more" title="Weitere Diagrammtypen" {...moreKinds.trigger}>
                <span>Weitere</span>
                <Icon name="caret" />
              </button>
            </div>

            {moreKinds.anchor && (
              <Popover anchor={moreKinds.anchor} onClose={moreKinds.close} label="Weitere Diagrammtypen">
                {restKinds.map((k) => (
                  <button
                    key={k}
                    type="button"
                    role="menuitemradio"
                    aria-checked={chart === k}
                    className="eb-item"
                    title={CHART_LABEL[k]}
                    onClick={() => {
                      moreKinds.close();
                      onChartSelect(k);
                    }}
                  >
                    <span className="eb-item-tick">{chart === k && <Icon name="check" />}</span>
                    <ChartIcon kind={k} />
                    <span className="eb-item-text">{CHART_LABEL[k]}</span>
                  </button>
                ))}
              </Popover>
            )}

            <span className="eb-toolbar-actions">
              <button
                type="button"
                className="eb-iconbtn"
                title="Diagramm-Optionen"
                aria-label="Diagramm-Optionen"
                {...chartOpts.trigger}
              >
                <Icon name="sliders" />
              </button>
              <button
                type="button"
                className="btn small eb-csv"
                title="Als CSV exportieren"
                disabled={!execResult}
                onClick={() => execResult && downloadCsv(reportTitle || "sql-export", execResult.cubeResult)}
              >
                <Icon name="export" /> CSV
              </button>
            </span>
          </div>

          {chartOpts.anchor && (
            <Popover
              anchor={chartOpts.anchor}
              onClose={chartOpts.close}
              label="Diagramm-Optionen"
              role="dialog"
              className="eb-chartopts"
              align="right"
            >
              <Switch
                label="Datenbeschriftungen"
                checked={labels}
                onChange={(v) => onPatchChartOpts({ labels: v })}
              />
              <div className="eb-divider" />
              <div className="eb-opt-head">Y-Achse</div>
              <label className="eb-opt-row">
                <span>Titel</span>
                <input
                  className="eb-input"
                  value={axis?.title ?? ""}
                  maxLength={40}
                  onChange={(e) => onPatchChartOpts({ axis: { ...axis, title: e.target.value || undefined } })}
                />
              </label>
            </Popover>
          )}

          <div className="sql-result-body">
            {execResult ? (
              <CubeView
                result={execResult.cubeResult}
                chart={chart}
                labels={labels || undefined}
                axis={axis}
              />
            ) : (
              <div className="sql-empty-state">
                <p className="empty">
                  Wähle links eine View oder klicke auf <strong>Ausführen</strong> (<code>Ctrl+Enter</code>), um das Ergebnis live als Tabelle oder Diagramm anzuzeigen.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Admin Modal: Save SQL as Reusable Cube Dataset ── */}
      {datasetModal && (
        <div
          className="rp-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sql-dataset-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !datasetBusy) setDatasetModal(false);
          }}
        >
          <form className="rp-dialog" onSubmit={createDataset}>
            <h3 id="sql-dataset-title">Als Cube-Dataset speichern</h3>
            {datasetCreated ? (
              <>
                <p className="sql-inspect-sub">
                  Das Cube-Dataset wurde erfolgreich mit <strong>{formatNumber(datasetCreated.rowCount)}</strong> Zeilen in ClickHouse angelegt. Du kannst es jetzt direkt im Datenmodell anpassen oder im visuellen Baukasten nutzen.
                </p>
                <div className="rp-dialog-actions">
                  <button type="button" className="btn small" onClick={() => setDatasetModal(false)}>
                    Schließen
                  </button>
                  <Link className="btn small primary" href={`/data/${datasetCreated.id}`}>
                    Zum Cube-Mapping →
                  </Link>
                </div>
              </>
            ) : (
              <>
                <p className="sql-inspect-sub">
                  Materialisiert das Ergebnis deiner SELECT-Abfrage als aktualisierbare SQL-Datenquelle und legt automatisch einen Cube dafür an.
                </p>
                <label>
                  <span>Name des Cubes / Datasets</span>
                  <input
                    className="field-input"
                    value={datasetName}
                    maxLength={80}
                    autoFocus
                    placeholder="z. B. Monatliche SLA-Übersicht"
                    onChange={(e) => setDatasetName(e.target.value)}
                  />
                </label>
                {datasetError && (
                  <div className="sql-error" role="alert">
                    {datasetError}
                  </div>
                )}
                <div className="rp-dialog-actions">
                  <button
                    type="button"
                    className="btn small"
                    disabled={datasetBusy}
                    onClick={() => setDatasetModal(false)}
                  >
                    Abbrechen
                  </button>
                  <button type="submit" className="btn small primary" disabled={datasetBusy || !datasetName.trim()}>
                    {datasetBusy ? "Wird materialisiert…" : "Cube anlegen"}
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      )}
    </div>
  );
}
