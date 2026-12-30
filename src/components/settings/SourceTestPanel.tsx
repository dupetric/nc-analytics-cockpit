"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import type {
  McpExtractionRecipe,
  SourceConnection,
  SourceFetchResult,
  SourceKind,
} from "@/lib/source-types";

/**
 * Verbindungstest: feuert serverseitig (POST /api/admin/sources/test) einen
 * echten Request gegen die konfigurierte Verbindung und zeigt Status,
 * Laufzeit, erkannte Felder und eine Zeilen-Vorschau – eazyBI-ähnlich als
 * „Validate“-Schritt, nur vor dem Speichern und ohne JS-Code.
 */
export function SourceTestPanel({
  kind,
  sourceId,
  connection,
  onResult,
  onRecipe,
}: {
  kind?: SourceKind;
  sourceId?: number;
  connection: SourceConnection;
  onResult?: (r: SourceFetchResult) => void;
  onRecipe?: (recipe: McpExtractionRecipe) => void;
}) {
  const t = useTranslations("settings.sources");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SourceFetchResult | null>(null);

  const isMcp = kind === "mcp" || Boolean(connection.mcp);
  const isDb = kind === "db" || Boolean(connection.db);
  const hasSavedRecipe = Boolean(connection.mcp?.recipe && connection.mcp.recipe.steps.length > 0);

  async function run(forceMode?: "llm" | "recipe") {
    setBusy(true);
    setResult(null);
    try {
      const res = await fetch("/api/admin/sources/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connection,
          ...(sourceId !== undefined ? { sourceId } : {}),
          ...(forceMode ? { forceMode } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as SourceFetchResult | null;
      const out: SourceFetchResult = data && typeof data === "object" && "ok" in data
        ? data
        : { ok: false, error: `HTTP ${res.status}` };
      setResult(out);
      onResult?.(out);
      if (out.ok && out.recipe && forceMode !== "recipe") {
        onRecipe?.(out.recipe);
      }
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
  const modeLabel =
    result?.extractionMode === "recipe"
      ? t("wizard.testModeRecipe")
      : result?.extractionMode === "llm_capture"
        ? t("wizard.testModeCapture")
        : result?.extractionMode === "llm_json"
          ? t("wizard.testModeJson")
          : null;

  return (
    <div className="test-block">
      <div className="test-actions">
        {isMcp ? (
          <>
            <button type="button" className="btn" onClick={() => void run("llm")} disabled={busy}>
              {busy ? t("wizard.testing") : t("wizard.testLlm")}
            </button>
            {hasSavedRecipe && (
              <button type="button" className="btn" onClick={() => void run("recipe")} disabled={busy}>
                {t("wizard.testRecipe")}
              </button>
            )}
          </>
        ) : (
          <button type="button" className="btn" onClick={() => void run()} disabled={busy}>
            {busy ? t("wizard.testing") : t("wizard.test")}
          </button>
        )}
        <span className="hint-text">{t("wizard.testHint")}</span>
      </div>

      {result && (
        <div className={`test-panel${result.ok ? " ok" : " err"}`} role="status">
          {result.ok ? (
            <>
              <div className="test-line">
                <span className="test-chip ok">{t("wizard.testOk")}</span>
                {modeLabel && <span className="chip">{modeLabel}</span>}
                <span className="test-meta">
                  {result.status && !isMcp && kind !== "sql" && !isDb ? `HTTP ${result.status} · ` : ""}
                  {result.ms ?? 0} ms · {t("wizard.testRows", { rows: rows.length })}
                  {(result.pages ?? 1) > 1 ? ` · ${t("wizard.testPages", { pages: result.pages ?? 1 })}` : ""}
                </span>
              </div>
              {result.recipe && result.extractionMode === "llm_capture" && (
                <p className="hint-text">{t("wizard.recipeAdopted")}</p>
              )}
              {result.toolCalls && result.toolCalls.length > 0 && (
                <details className="test-fields">
                  <summary className="test-label">
                    {t("wizard.testTrace", { count: result.toolCalls.length })}
                  </summary>
                  <div className="kv-rows">
                    {result.toolCalls.map((tc, i) => (
                      <div className="hint-text mono" key={i}>
                        {i + 1}. {tc.tool}({JSON.stringify(tc.args)}) · {tc.ms} ms
                        {tc.rowCount !== undefined ? ` · ${tc.rowCount} Zeilen` : ""}
                        {tc.error ? ` · Fehler: ${tc.error}` : ""}
                      </div>
                    ))}
                  </div>
                </details>
              )}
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
            <>
              <div className="test-line">
                <span className="test-chip err">{t("wizard.testFail")}</span>
                <span className="test-meta">{result.error}</span>
              </div>
              {result.toolCalls && result.toolCalls.length > 0 && (
                <details className="test-fields">
                  <summary className="test-label">
                    {t("wizard.testTrace", { count: result.toolCalls.length })}
                  </summary>
                  <div className="kv-rows">
                    {result.toolCalls.map((tc, i) => (
                      <div className="hint-text mono" key={i}>
                        {i + 1}. {tc.tool}({JSON.stringify(tc.args)}) · {tc.ms} ms
                        {tc.error ? ` · Fehler: ${tc.error}` : ""}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
