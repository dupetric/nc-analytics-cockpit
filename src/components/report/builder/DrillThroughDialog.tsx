"use client";

import { useEffect, useState } from "react";
import { fmt } from "@/components/format";
import type { DrillThroughCell, DrillThroughResult } from "@/lib/cube/drillthrough";
import type { AnyCubeQuery } from "@/lib/cube/query";
import { download, fileName } from "./csv";
import { Dialog } from "@/components/Dialog";

/**
 * Drill-through dialog: loads the underlying mapped source rows for a clicked
 * cell or row via `POST /api/cubes/drillthrough` (enforced by server-side
 * `cubeScope` rights) and displays them in the standard `.cube-table` grid.
 */
export function DrillThroughDialog({
  cubeId,
  query,
  cell,
  title,
  onClose,
}: {
  cubeId: string;
  query: AnyCubeQuery;
  cell: DrillThroughCell;
  title: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<{ result: DrillThroughResult; sourceLabel: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let stale = false;
    setLoading(true);
    setError(null);
    fetch("/api/cubes/drillthrough", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cube: cubeId, query, cell, limit: 100 }),
    })
      .then(async (r) => ({
        ok: r.ok,
        body: (await r.json().catch(() => null)) as { result?: DrillThroughResult; sourceLabel?: string; error?: string } | null,
      }))
      .then(({ ok, body }) => {
        if (stale) return;
        if (ok && body?.result) {
          setData({ result: body.result, sourceLabel: body.sourceLabel ?? "" });
        } else {
          setError(body?.error ?? "Could not load detail rows.");
        }
      })
      .catch(() => !stale && setError("Network error – could not load detail rows."))
      .finally(() => !stale && setLoading(false));
    return () => {
      stale = true;
    };
  }, [cubeId, query, cell]);

  function exportCsv() {
    if (!data) return;
    const esc = (v: string | number | null | undefined) => {
      if (v === null || v === undefined) return "";
      const s = String(v);
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[";\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const header = data.result.columns.map((c) => esc(c.label)).join(";");
    const body = data.result.rows.map((r) => data.result.columns.map((c) => esc(r[c.key])).join(";"));
    const csv = [header, ...body].join("\r\n") + "\r\n";
    download(fileName(`drillthrough-${title}`, "csv"), new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  }

  return (
    <Dialog title={`Drill through: ${title}`} wide onClose={onClose} onSubmit={onClose}>
      {loading ? (
        <p className="eb-muted">Loading source rows…</p>
      ) : error ? (
        <p className="eb-formula-error" role="alert">
          {error}
        </p>
      ) : !data || data.result.rows.length === 0 ? (
        <p className="eb-muted">No matching source rows for this cell.</p>
      ) : (
        <>
          <p className="eb-muted">
            Showing {fmt(data.result.rows.length)} of {fmt(data.result.totalRows)} source {data.result.totalRows === 1 ? "row" : "rows"}
            {data.sourceLabel ? ` · Source: ${data.sourceLabel}` : ""}
            {data.result.truncated ? " (truncated to 100 rows)" : ""}
          </p>
          <div className="tablewrap cube-table eb-drill-wrap">
            <table>
              <thead>
                <tr>
                  {data.result.columns.map((col) => (
                    <th key={col.key} scope="col">
                      {col.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.result.rows.map((row, i) => (
                  <tr key={i}>
                    {data.result.columns.map((col) => {
                      const val = row[col.key];
                      const isNum = typeof val === "number";
                      return (
                        <td key={col.key} className={isNum ? "n" : undefined}>
                          {val === null || val === undefined ? "–" : isNum ? fmt(val) : val}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      <div className="eb-dialog-actions">
        {data && data.result.rows.length > 0 && (
          <button type="button" className="btn small" onClick={exportCsv}>
            Export CSV
          </button>
        )}
        <button type="button" className="btn small primary" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
