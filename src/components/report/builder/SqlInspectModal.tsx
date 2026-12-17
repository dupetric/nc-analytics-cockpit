"use client";

import { useEffect, useState } from "react";
import type { AnalysisV2, ChartKind } from "@/lib/report/editor/builder/spec";

type InspectResponse =
  | { ok: true; viewName: string; compiledSql: string; curatedSql: string }
  | { ok?: false; error?: string };

/**
 * Read-only "View SQL" modal opened from the Visual Builder toolbar.
 * Shows both the clean, runnable Curated View SQL and the exact compiled
 * ClickHouse OLAP engine SQL, plus a one-way "Open in SQL Editor" fork button.
 */
export function SqlInspectModal({
  analysis,
  onClose,
  onForkToSql,
}: {
  analysis: AnalysisV2;
  onClose: () => void;
  onForkToSql?: (sql: string, chart: ChartKind) => void;
}) {
  const [mode, setMode] = useState<"curated" | "compiled">("curated");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<{ viewName: string; curatedSql: string; compiledSql: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch("/api/sql/inspect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cube: analysis.cube, query: analysis.query }),
    })
      .then(async (res) => {
        const json = (await res.json().catch(() => null)) as InspectResponse | null;
        if (!active) return;
        if (!res.ok || !json || !json.ok) {
          setError((json && "error" in json && json.error) || `HTTP ${res.status}`);
          return;
        }
        setData({ viewName: json.viewName, curatedSql: json.curatedSql, compiledSql: json.compiledSql });
      })
      .catch(() => {
        if (active) setError("SQL konnte nicht geladen werden.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [analysis.cube, analysis.query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const shownSql = data ? (mode === "curated" ? data.curatedSql : data.compiledSql) : "";

  async function copySql() {
    if (!shownSql) return;
    try {
      await navigator.clipboard.writeText(shownSql);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard refusal */
    }
  }

  return (
    <div
      className="rp-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sql-inspect-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="rp-dialog sql-inspect-dialog">
        <div className="sql-inspect-head">
          <div>
            <h3 id="sql-inspect-title">Generiertes ClickHouse SQL</h3>
            <p className="sql-inspect-sub">
              {mode === "curated"
                ? "Lesbare SQL-Abfrage gegen die kuratierte Sandbox-View – direkt im SQL-Editor ausführbar und erweiterbar."
                : "Exakte kompilierte OLAP-Abfrage, die die ClickHouse-Engine für diesen Baukasten-Report ausführt."}
            </p>
          </div>
          <button type="button" className="btn small" onClick={onClose} aria-label="Schließen">
            ✕
          </button>
        </div>

        <div className="sql-inspect-tabs" role="tablist" aria-label="SQL-Ansicht">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "curated"}
            onClick={() => setMode("curated")}
          >
            Curated View SQL
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "compiled"}
            onClick={() => setMode("compiled")}
          >
            Engine OLAP SQL
          </button>
        </div>

        {loading ? (
          <div className="sql-inspect-loading">SQL wird kompiliert…</div>
        ) : error ? (
          <div className="sql-error" role="alert">
            {error}
          </div>
        ) : (
          <pre className="sql-inspect-code">
            <code>{shownSql}</code>
          </pre>
        )}

        <div className="rp-dialog-actions sql-inspect-actions">
          <button type="button" className="btn small" disabled={!shownSql} onClick={() => void copySql()}>
            {copied ? "Kopiert ✓" : "Kopieren"}
          </button>
          <div className="sql-inspect-spacer" />
          <button type="button" className="btn small" onClick={onClose}>
            Schließen
          </button>
          {onForkToSql && data && (
            <button
              type="button"
              className="btn small primary"
              onClick={() => {
                onForkToSql(data.curatedSql, analysis.chart);
                onClose();
              }}
            >
              Im SQL-Editor öffnen →
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
