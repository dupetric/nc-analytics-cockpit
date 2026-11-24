"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import type { SourceConnection, SourceFetchResult } from "@/lib/source-types";

/**
 * Verbindungstest: feuert serverseitig (POST /api/admin/sources/test) einen
 * echten Request gegen die konfigurierte Verbindung und zeigt Status,
 * Laufzeit, erkannte Felder und eine Zeilen-Vorschau – eazyBI-ähnlich als
 * „Validate“-Schritt, nur vor dem Speichern und ohne JS-Code.
 */
export function SourceTestPanel({
  connection,
  onResult,
}: {
  connection: SourceConnection;
  onResult?: (r: SourceFetchResult) => void;
}) {
  const t = useTranslations("settings.sources");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SourceFetchResult | null>(null);

  async function run() {
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/admin/sources/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ connection }),
      });
      const data = (await res.json().catch(() => null)) as SourceFetchResult | null;
      const out: SourceFetchResult = data && typeof data === "object" && "ok" in data
        ? data
        : { ok: false, error: `HTTP ${res.status}` };
      setResult(out);
      onResult?.(out);
    } catch (e) {
      const out: SourceFetchResult = { ok: false, error: e instanceof Error ? e.message : String(e) };
      setResult(out);
      onResult?.(out);
    } finally {
      setBusy(false);
    }
  }

  const fields = result?.ok ? (result.fields ?? []) : [];
  const rows = result?.ok ? (result.rows ?? []) : [];

  return (
    <div className="test-block">
      <div className="test-actions">
        <button type="button" className="btn" onClick={run} disabled={busy}>
          {busy ? t("wizard.testing") : t("wizard.test")}
        </button>
        <span className="hint-text">{t("wizard.testHint")}</span>
      </div>

      {result && (
        <div className={`test-panel${result.ok ? " ok" : " err"}`} role="status">
          {result.ok ? (
            <>
              <div className="test-line">
                <span className="test-chip ok">{t("wizard.testOk")}</span>
                <span className="test-meta">
                  {result.status ? `HTTP ${result.status} · ` : ""}
                  {result.ms ?? 0} ms · {t("wizard.testRows", { rows: rows.length })}
                  {(result.pages ?? 1) > 1 ? ` · ${t("wizard.testPages", { pages: result.pages ?? 1 })}` : ""}
                </span>
              </div>
              {rows.length === 0 ? (
                <p className="hint-text">{t("wizard.testEmptyRows")}</p>
              ) : (
                <>
                  <div className="test-fields">
                    <span className="test-label">{t("wizard.testFields")}:</span>
                    {fields.map((f) => (
                      <span className="chip mono" key={f}>
                        {f}
                      </span>
                    ))}
                  </div>
                  <div className="tablewrap test-table">
                    <table className="admin-table">
                      <thead>
                        <tr>
                          {fields.map((f) => (
                            <th key={f}>{f}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {(result.sample ?? []).map((r, i) => (
                          <tr key={i}>
                            {fields.map((f) => (
                              <td key={f} className="mono">
                                {r[f] ?? ""}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </>
          ) : (
            <div className="test-line">
              <span className="test-chip err">{t("wizard.testFail")}</span>
              <span className="test-meta">{result.error}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
