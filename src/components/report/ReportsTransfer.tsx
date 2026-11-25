"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * The import/export pair of the Reports page, grouped in one div:
 *
 * - "Import reports": a file picker. Every definition (one JSON file per
 *   report, or the bundle from "Export reports") becomes a new draft report.
 * - "Export reports": downloads every report the user may see as one JSON
 *   file. The button shows the total count – the number only.
 */
export function ReportsTransfer({ count }: { count: number }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function onFiles(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      // one report per file, or all reports of an exported bundle
      const reports: unknown[] = [];
      for (const file of files) {
        const data: unknown = JSON.parse(await file.text());
        if (Array.isArray(data)) reports.push(...data);
        else if (data && typeof data === "object" && Array.isArray((data as { reports?: unknown[] }).reports))
          reports.push(...(data as { reports: unknown[] }).reports);
        else reports.push(data);
      }
      const res = await fetch("/api/reports/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reports }),
      });
      const out = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setErr(out?.error ?? "Der Import ist fehlgeschlagen.");
        return;
      }
      router.refresh();
    } catch {
      setErr("Datei konnte nicht gelesen werden – ein JSON-Report wird erwartet.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rp-transfer">
      <label className={busy ? "btn small busy" : "btn small"}>
        {busy ? "Importiere …" : "Import reports"}
        <input type="file" accept=".json,application/json" multiple hidden disabled={busy} onChange={(e) => void onFiles(e)} />
      </label>
      <button type="button" className="btn small" title="Alle sichtbaren Reports als JSON laden" onClick={() => (window.location.href = "/api/reports/export-all")}>
        Export reports <span className="btn-count">{count}</span>
      </button>
      {err && (
        <span className="report-create-err" role="alert">
          {err}
        </span>
      )}
    </div>
  );
}
