"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import {
  type DbDialect,
  type DbSourceConfig,
  type McpDiscoveredTool,
  type McpRefreshMode,
  type McpSourceConfig,
  type SourceAuth,
  type SourceConnection,
  type SourceKind,
  type SourceKvRow,
  type SourcePagination,
} from "@/lib/source-types";

const AUTH_TYPES: SourceAuth["type"][] = ["none", "apikey", "bearer", "basic", "oauth2"];

/** Key-Value-Zeilen mit Hinzufügen/Entfernen (Header, Query-Parameter). */
function KvRows({
  rows,
  onChange,
  namePh,
  valuePh,
  addLabel,
  removeLabel,
}: {
  rows: SourceKvRow[];
  onChange: (rows: SourceKvRow[]) => void;
  namePh: string;
  valuePh: string;
  addLabel: string;
  removeLabel: string;
}) {
  const update = (i: number, patch: Partial<SourceKvRow>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="kv-rows">
      {rows.map((r, i) => (
        <div className="kv-row" key={i}>
          <input className="field-input mono" placeholder={namePh} value={r.name} onChange={(e) => update(i, { name: e.target.value })} />
          <input className="field-input mono" placeholder={valuePh} value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
          <button type="button" className="btn small danger" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            {removeLabel}
          </button>
        </div>
      ))}
      <button type="button" className="btn small" onClick={() => onChange([...rows, { name: "", value: "" }])}>
        {addLabel}
      </button>
    </div>
  );
}

/**
 * Typspezifische Verbindungs-Formular (Tab „Verbindung“ der Einstellungsseite
 * einer Quelle, SourceSettings). Die Struktur folgt dem eazyBI
 * REST-Quellen-Wizard: Endpunkt + Methode, Auth-Method mit konditionalen
 * Feldern, eigene Header, Query-Parameter, Body, Format/Datenpfad und
 * Pagination – für Datei-/System-Typen (CSV, Excel, Jira, MCP, TiDi)
 * eine passende, kleinere Variante.
 */
export function SourceConnectionForm({
  kind,
  sourceId,
  value,
  onChange,
}: {
  kind: SourceKind;
  sourceId?: number;
  value: SourceConnection;
  onChange: (c: SourceConnection) => void;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const sslSwitchId = useId();
  const [discoverBusy, setDiscoverBusy] = useState(false);
  const [discoverErr, setDiscoverErr] = useState<string | null>(null);
  const [discoveredTools, setDiscoveredTools] = useState<McpDiscoveredTool[] | null>(null);

  const tt = (k: string, fallback: string) => (t.has(k) ? t(k) : fallback);
  const set = (patch: Partial<SourceConnection>) => onChange({ ...value, ...patch });
  const setAuth = (patch: Partial<SourceAuth>) => set({ auth: { type: "none", ...(value.auth ?? {}), ...patch } });
  const setPag = (patch: Partial<SourcePagination>) => set({ pagination: { mode: "none", ...(value.pagination ?? {}), ...patch } });
  const setMcp = (patch: Partial<McpSourceConfig>) =>
    set({ mcp: { prompt: "", refreshMode: "recipe", ...(value.mcp ?? {}), ...patch } });
  const setDb = (patch: Partial<DbSourceConfig>) =>
    set({
      db: {
        dialect: "postgres",
        host: "",
        database: "",
        ssl: false,
        sql: "",
        ...(value.db ?? {}),
        ...patch,
      },
    });

  const url = value.url ?? value.baseUrl ?? "";
  const method = value.method ?? "GET";
  const format = value.format ?? "json";
  const auth = value.auth ?? { type: "none" as const };
  const pag = value.pagination ?? { mode: "none" as const };

  /* ── ClickHouse SQL-Dataset: schreibgeschützte SELECT-Abfrage ── */
  if (kind === "sql") {
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.sqlQuery")}</span>
          <textarea
            className="field-input mono"
            rows={9}
            spellCheck={false}
            value={value.sql ?? ""}
            placeholder={t("conn.sqlPlaceholder")}
            onChange={(e) => set({ sql: e.target.value })}
          />
          <span className="hint-text">{t("conn.sqlHint")}</span>
        </label>
      </div>
    );
  }

  /* ── Direkte externe SQL-Datenbank (PostgreSQL oder ClickHouse) ── */
  if (kind === "db") {
    const db: DbSourceConfig = {
      dialect: "postgres",
      host: "",
      database: "",
      ssl: false,
      sql: "",
      ...(value.db ?? {}),
    };
    const defaultPort = db.dialect === "clickhouse" ? (db.ssl ? "8443" : "8123") : "5432";

    return (
      <div className="conn-form">
        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{tt("conn.dbDialect", "Datenbank-Typ")}</span>
            <select
              className="field-input"
              value={db.dialect}
              onChange={(e) => setDb({ dialect: e.target.value as DbDialect })}
            >
              <option value="postgres">{tt("conn.dbDialectPostgres", "PostgreSQL")}</option>
              <option value="clickhouse">{tt("conn.dbDialectClickhouse", "ClickHouse")}</option>
            </select>
          </label>
          <label className="field-row">
            <span className="field-label">{tt("conn.dbDatabase", "Datenbank")}</span>
            <input
              className="field-input mono"
              value={db.database}
              placeholder={db.dialect === "clickhouse" ? "analytics" : "app_db"}
              onChange={(e) => setDb({ database: e.target.value })}
            />
          </label>
        </div>

        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{tt("conn.dbHost", "Host")}</span>
            <input
              className="field-input mono"
              value={db.host}
              placeholder="db.example.com"
              onChange={(e) => setDb({ host: e.target.value })}
            />
          </label>
          <label className="field-row">
            <span className="field-label">{tt("conn.dbPort", "Port")}</span>
            <input
              className="field-input mono"
              type="number"
              min={1}
              max={65535}
              value={db.port ?? ""}
              placeholder={defaultPort}
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  setDb({ port: undefined });
                  return;
                }
                const n = Number(raw);
                if (Number.isFinite(n)) setDb({ port: Math.floor(n) });
              }}
            />
          </label>
        </div>

        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.username")}</span>
            <input
              className="field-input"
              value={db.username ?? ""}
              autoComplete="off"
              placeholder={db.dialect === "clickhouse" ? "readonly_user" : "cockpit_ro"}
              onChange={(e) => setDb({ username: e.target.value })}
            />
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.password")}</span>
            <input
              className="field-input"
              type="password"
              value={db.password ?? ""}
              autoComplete="new-password"
              onChange={(e) => setDb({ password: e.target.value })}
            />
          </label>
        </div>

        <div className="settings-form-row">
          <div className="settings-pref-text">
            <label className="settings-pref-label" htmlFor={sslSwitchId}>
              {tt("conn.dbSsl", "TLS / SSL erzwingen")}
            </label>
            <p className="hint-text">
              {tt("conn.dbSslHint", "Verschlüsselte Verbindung mit Server-Zertifikatsprüfung (SNI).")}
            </p>
          </div>
          <label className="switch">
            <input
              id={sslSwitchId}
              type="checkbox"
              role="switch"
              checked={Boolean(db.ssl)}
              onChange={(e) => setDb({ ssl: e.target.checked })}
            />
            <span className="track" />
          </label>
        </div>

        <label className="field-row">
          <span className="field-label">{tt("conn.dbSql", "Schreibgeschützte SELECT-Abfrage")}</span>
          <textarea
            className="field-input mono"
            rows={9}
            spellCheck={false}
            value={db.sql}
            placeholder={
              db.dialect === "clickhouse"
                ? "SELECT event_date, team, count() AS total\nFROM events\nGROUP BY event_date, team\nORDER BY event_date ASC"
                : "SELECT id, created_at, team, status\nFROM tickets\nWHERE created_at >= now() - interval '90 days'\nORDER BY created_at DESC"
            }
            onChange={(e) => setDb({ sql: e.target.value })}
          />
          <span className="hint-text">
            {tt(
              "conn.dbSqlHint",
              "Nur einzelne SELECT- oder WITH-Abfragen erlaubt. Läuft schreibgeschützt (READ ONLY / readonly=1) und per SSRF-/DNS-Pinning abgesichert.",
            )}
          </span>
        </label>

        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{tt("conn.dbMaxRows", "Max. Zeilen (optional)")}</span>
            <input
              className="field-input mono"
              type="number"
              min={1}
              max={500000}
              value={db.maxRows ?? ""}
              placeholder="100000"
              onChange={(e) => {
                const raw = e.target.value.trim();
                if (!raw) {
                  setDb({ maxRows: undefined });
                  return;
                }
                const n = Number(raw);
                if (Number.isFinite(n) && n >= 1) setDb({ maxRows: Math.min(500000, Math.floor(n)) });
              }}
            />
            <span className="hint-text">
              {tt("conn.dbMaxRowsHint", "Im Verbindungstest immer auf max. 500 Zeilen begrenzt.")}
            </span>
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.timeout")}</span>
            <input
              className="field-input mono timeout-input"
              type="number"
              min={1000}
              step={500}
              value={value.timeoutMs ?? 15000}
              onChange={(e) => set({ timeoutMs: Number(e.target.value) })}
            />
            <span className="hint-text">{tt("conn.dbTimeoutHint", "Verbindungs- & Abfrage-Timeout in ms (Standard 15000).")}</span>
          </label>
        </div>
      </div>
    );
  }

  /* ── TiDi (eigenes System): die klassischen Felder ── */
  if (kind === "tidi") {
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.baseUrl")}</span>
          <input className="field-input mono" value={url} placeholder="https://…" onChange={(e) => set({ url: e.target.value })} />
        </label>
        <label className="field-row">
          <span className="field-label">{t("conn.token")}</span>
          <input className="field-input mono" value={value.token ?? ""} onChange={(e) => set({ token: e.target.value })} />
        </label>
        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.username")}</span>
            <input className="field-input" value={value.username ?? ""} autoComplete="off" onChange={(e) => set({ username: e.target.value })} />
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.password")}</span>
            <input className="field-input" type="password" value={value.password ?? ""} autoComplete="new-password" onChange={(e) => set({ password: e.target.value })} />
          </label>
        </div>
      </div>
    );
  }

  /* ── CSV: Datei + Parse-Optionen (setzt immer format="csv") ── */
  if (kind === "csv") {
    const setCsvConn = (patch: Partial<SourceConnection>) => set({ format: "csv", ...patch });
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.url")}</span>
          <input
            className="field-input mono"
            value={url}
            placeholder="https://…/daten.csv oder demo.csv"
            onChange={(e) => setCsvConn({ url: e.target.value })}
          />
          <span className="hint-text">{t("conn.urlFileHint")}</span>
        </label>
        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.csvDelimiter")}</span>
            <select
              className="field-input"
              value={value.csv?.delimiter ?? ","}
              onChange={(e) => setCsvConn({ csv: { ...(value.csv ?? {}), delimiter: e.target.value } })}
            >
              <option value=",">{t("conn.csvDelimiterComma")}</option>
              <option value=";">{t("conn.csvDelimiterSemi")}</option>
              <option value={"\t"}>{t("conn.csvDelimiterTab")}</option>
              <option value="|">{t("conn.csvDelimiterPipe")}</option>
            </select>
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.csvQuote")}</span>
            <input
              className="field-input mono"
              maxLength={1}
              value={value.csv?.quote ?? '"'}
              onChange={(e) => setCsvConn({ csv: { ...(value.csv ?? {}), quote: e.target.value } })}
            />
          </label>
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={value.csv?.header !== false}
            onChange={(e) => setCsvConn({ csv: { ...(value.csv ?? {}), header: e.target.checked } })}
          />
          {t("conn.csvHeader")}
        </label>
      </div>
    );
  }

  /* ── Excel (.xlsx): URL/Datei + Tabellenblatt + Kopfzeile ── */
  if (kind === "excel") {
    const setExcel = (patch: Partial<NonNullable<SourceConnection["excel"]>>) =>
      set({ excel: { header: true, ...(value.excel ?? {}), ...patch } });
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.url")}</span>
          <input
            className="field-input mono"
            value={url}
            placeholder="https://…/report.xlsx oder report.xlsx"
            onChange={(e) => set({ url: e.target.value, excel: { header: true, ...(value.excel ?? {}) } })}
          />
          <span className="hint-text">{t("conn.urlFileHint")}</span>
        </label>
        <label className="field-row">
          <span className="field-label">{t("conn.excelSheet")}</span>
          <input
            className="field-input"
            value={value.excel?.sheet ?? ""}
            placeholder={t("conn.excelSheetPlaceholder")}
            onChange={(e) => setExcel({ sheet: e.target.value || undefined })}
          />
        </label>
        <label className="check-row">
          <input
            type="checkbox"
            checked={value.excel?.header !== false}
            onChange={(e) => setExcel({ header: e.target.checked })}
          />
          {t("conn.csvHeader")}
        </label>
        <p className="hint-text">{t("conn.excelHint")}</p>
      </div>
    );
  }

  /* ── Jira: Cloud (API v3) oder Server/DC (API v2) + Auth + JQL + Felder ── */
  if (kind === "jira") {
    const jira = value.jira ?? { apiVersion: "3" as const };
    const setJira = (patch: Partial<NonNullable<SourceConnection["jira"]>>) =>
      set({ jira: { apiVersion: "3", ...(value.jira ?? {}), ...patch } });
    const jiraAuthType = auth.type === "bearer" ? "bearer" : "basic";

    return (
      <div className="conn-form">
        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.jiraUrl")}</span>
            <input
              className="field-input mono"
              value={url}
              placeholder="https://meinraum.atlassian.net"
              onChange={(e) => set({ url: e.target.value, jira })}
            />
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.jiraApiVersion")}</span>
            <select
              className="field-input"
              value={jira.apiVersion ?? "3"}
              onChange={(e) => setJira({ apiVersion: e.target.value as "3" | "2" })}
            >
              <option value="3">{t("conn.jiraCloud")}</option>
              <option value="2">{t("conn.jiraServer")}</option>
            </select>
          </label>
        </div>

        <div className="field-row">
          <span className="field-label">{t("conn.jiraAuthMode")}</span>
          <div className="conn-auth" role="radiogroup" aria-label={t("conn.jiraAuthMode")}>
            <button
              type="button"
              role="radio"
              aria-checked={jiraAuthType === "basic"}
              className={`auth-option${jiraAuthType === "basic" ? " on" : ""}`}
              onClick={() => setAuth({ type: "basic" })}
            >
              {t("conn.jiraAuthBasic")}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={jiraAuthType === "bearer"}
              className={`auth-option${jiraAuthType === "bearer" ? " on" : ""}`}
              onClick={() => setAuth({ type: "bearer" })}
            >
              {t("conn.jiraAuthBearer")}
            </button>
          </div>
        </div>

        {jiraAuthType === "basic" ? (
          <div className="conn-grid">
            <label className="field-row">
              <span className="field-label">{t("conn.jiraEmail")}</span>
              <input
                className="field-input"
                value={auth.username ?? ""}
                placeholder="user@firma.de"
                autoComplete="off"
                onChange={(e) => setAuth({ type: "basic", username: e.target.value })}
              />
            </label>
            <label className="field-row">
              <span className="field-label">{t("conn.jiraToken")}</span>
              <input
                className="field-input mono"
                type="password"
                value={auth.password ?? ""}
                autoComplete="new-password"
                onChange={(e) => setAuth({ type: "basic", password: e.target.value })}
              />
            </label>
          </div>
        ) : (
          <label className="field-row">
            <span className="field-label">{t("conn.jiraToken")}</span>
            <input
              className="field-input mono"
              type="password"
              value={auth.apiKey ?? ""}
              autoComplete="new-password"
              onChange={(e) => setAuth({ type: "bearer", apiKey: e.target.value })}
            />
          </label>
        )}

        <label className="field-row">
          <span className="field-label">{t("conn.jiraJql")}</span>
          <input
            className="field-input mono"
            value={jira.jql ?? ""}
            placeholder={t("conn.jiraJqlPlaceholder")}
            onChange={(e) => setJira({ jql: e.target.value })}
          />
        </label>

        <label className="field-row">
          <span className="field-label">{t("conn.jiraFields")}</span>
          <input
            className="field-input mono"
            value={jira.fields ?? ""}
            placeholder={t("conn.jiraFieldsPlaceholder")}
            onChange={(e) => setJira({ fields: e.target.value })}
          />
        </label>

        <p className="hint-text">{t("conn.jiraHint")}</p>
      </div>
    );
  }

  /* ── MCP: Server-URL + Auth/Header + Prompt + Tool-Allowlist + Hybrid-Rezept ── */
  if (kind === "mcp") {
    const mcp: McpSourceConfig = { prompt: "", refreshMode: "recipe", ...(value.mcp ?? {}) };
    const allowedSet = new Set(mcp.allowedTools ?? []);

    async function discoverTools() {
      setDiscoverBusy(true);
      setDiscoverErr(null);
      try {
        const res = await fetch("/api/admin/sources/mcp-tools", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            connection: value,
            ...(sourceId !== undefined ? { sourceId } : {}),
          }),
        });
        const data = (await res.json().catch(() => null)) as
          | { ok?: boolean; tools?: McpDiscoveredTool[]; error?: string }
          | null;
        if (!res.ok || !data?.ok) {
          setDiscoverErr(data?.error ?? `HTTP ${res.status}`);
          setDiscoveredTools(null);
        } else {
          setDiscoveredTools(data.tools ?? []);
        }
      } catch (err) {
        setDiscoverErr(err instanceof Error ? err.message : String(err));
        setDiscoveredTools(null);
      } finally {
        setDiscoverBusy(false);
      }
    }

    function toggleAllowedTool(toolName: string) {
      const next = new Set(mcp.allowedTools ?? []);
      if (next.has(toolName)) next.delete(toolName);
      else next.add(toolName);
      const list = [...next];
      setMcp({ allowedTools: list.length > 0 ? list : undefined });
    }

    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.mcpUrl")}</span>
          <input
            className="field-input mono"
            value={url}
            placeholder="https://…/mcp"
            onChange={(e) => set({ url: e.target.value })}
          />
          <span className="hint-text">{t("conn.mcpUrlHint")}</span>
        </label>

        <div className="field-row">
          <span className="field-label">{t("conn.auth")}</span>
          <div className="conn-auth" role="radiogroup" aria-label={t("conn.auth")}>
            {AUTH_TYPES.map((a) => (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={auth.type === a}
                className={`auth-option${auth.type === a ? " on" : ""}`}
                onClick={() => setAuth({ type: a })}
              >
                {t(`conn.auth${a.charAt(0).toUpperCase()}${a.slice(1)}`)}
              </button>
            ))}
          </div>
          {auth.type === "apikey" && (
            <div className="auth-fields">
              <div className="conn-grid">
                <label className="field-row">
                  <span className="field-label">{t("conn.authHeaderName")}</span>
                  <input
                    className="field-input mono"
                    value={auth.headerName ?? "X-API-Key"}
                    onChange={(e) => setAuth({ headerName: e.target.value, paramName: undefined })}
                  />
                </label>
                <label className="field-row">
                  <span className="field-label">{t("conn.authKeyValue")}</span>
                  <input
                    className="field-input mono"
                    type="password"
                    value={auth.apiKey ?? ""}
                    autoComplete="new-password"
                    onChange={(e) => setAuth({ apiKey: e.target.value })}
                  />
                </label>
              </div>
            </div>
          )}
          {auth.type === "bearer" && (
            <label className="field-row">
              <span className="field-label">{t("conn.authKeyValue")}</span>
              <input
                className="field-input mono"
                type="password"
                value={auth.apiKey ?? ""}
                autoComplete="new-password"
                onChange={(e) => setAuth({ apiKey: e.target.value })}
              />
            </label>
          )}
          {auth.type === "basic" && (
            <div className="conn-grid auth-fields">
              <label className="field-row">
                <span className="field-label">{t("conn.authUsername")}</span>
                <input
                  className="field-input"
                  value={auth.username ?? ""}
                  autoComplete="off"
                  onChange={(e) => setAuth({ username: e.target.value })}
                />
              </label>
              <label className="field-row">
                <span className="field-label">{t("conn.authPassword")}</span>
                <input
                  className="field-input"
                  type="password"
                  value={auth.password ?? ""}
                  autoComplete="new-password"
                  onChange={(e) => setAuth({ password: e.target.value })}
                />
              </label>
            </div>
          )}
          {auth.type === "oauth2" && (
            <div className="auth-fields">
              <div className="conn-grid">
                <label className="field-row">
                  <span className="field-label">{t("conn.authClientId")}</span>
                  <input
                    className="field-input mono"
                    value={auth.clientId ?? ""}
                    onChange={(e) => setAuth({ clientId: e.target.value })}
                  />
                </label>
                <label className="field-row">
                  <span className="field-label">{t("conn.authClientSecret")}</span>
                  <input
                    className="field-input mono"
                    type="password"
                    value={auth.clientSecret ?? ""}
                    autoComplete="new-password"
                    onChange={(e) => setAuth({ clientSecret: e.target.value })}
                  />
                </label>
              </div>
              <label className="field-row">
                <span className="field-label">{t("conn.authTokenUrl")}</span>
                <input
                  className="field-input mono"
                  value={auth.tokenUrl ?? ""}
                  placeholder="https://auth.example.com/oauth/token"
                  onChange={(e) => setAuth({ tokenUrl: e.target.value })}
                />
              </label>
            </div>
          )}
        </div>

        <div className="field-row">
          <span className="field-label">{t("conn.headers")}</span>
          <KvRows
            rows={value.headers ?? []}
            onChange={(rows) => set({ headers: rows })}
            namePh="Authorization"
            valuePh="Bearer … / Key …"
            addLabel={t("conn.kvAdd")}
            removeLabel={tc("remove")}
          />
        </div>

        <label className="field-row">
          <span className="field-label">{t("conn.mcpPrompt")}</span>
          <textarea
            className="field-input"
            rows={4}
            value={mcp.prompt}
            placeholder={t("conn.mcpPromptPlaceholder")}
            onChange={(e) => setMcp({ prompt: e.target.value })}
          />
          <span className="hint-text">{t("conn.mcpPromptHint")}</span>
        </label>

        <div className="field-row">
          <div className="test-actions">
            <span className="field-label">{t("conn.mcpToolsLabel")}</span>
            <button
              type="button"
              className="btn small"
              disabled={discoverBusy || !url.trim()}
              onClick={() => void discoverTools()}
            >
              {discoverBusy ? t("conn.mcpDiscovering") : t("conn.mcpDiscoverTools")}
            </button>
          </div>
          <span className="hint-text">{t("conn.mcpToolsHint")}</span>
          {discoverErr && (
            <p className="error-text" role="alert">
              {discoverErr}
            </p>
          )}
          {discoveredTools && (
            <div className="test-panel ok">
              {discoveredTools.length === 0 ? (
                <p className="hint-text">{t("conn.mcpToolsEmpty")}</p>
              ) : (
                <div className="kv-rows">
                  {discoveredTools.map((tool) => {
                    const isDestructive = tool.blockedReason?.includes("destructiveHint");
                    const checked = allowedSet.has(tool.name);
                    return (
                      <label className="check-row" key={tool.name}>
                        <input
                          type="checkbox"
                          disabled={isDestructive}
                          checked={checked}
                          onChange={() => toggleAllowedTool(tool.name)}
                        />
                        <span className="mono">{tool.name}</span>
                        <span className={`chip${tool.readOnly ? "" : " err"}`}>
                          {tool.readOnly ? "read-only" : (tool.blockedReason ?? "gesperrt")}
                        </span>
                        {tool.description ? <span className="hint-text">{tool.description}</span> : null}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {!discoveredTools && mcp.allowedTools && mcp.allowedTools.length > 0 && (
            <div className="test-fields">
              {mcp.allowedTools.map((name) => (
                <span className="chip mono" key={name}>
                  {name}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.mcpRefreshMode")}</span>
            <select
              className="field-input"
              value={mcp.refreshMode ?? "recipe"}
              onChange={(e) => setMcp({ refreshMode: e.target.value as McpRefreshMode })}
            >
              <option value="recipe">{t("conn.mcpRefreshRecipe")}</option>
              <option value="llm">{t("conn.mcpRefreshLlm")}</option>
            </select>
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.mcpMaxSteps")}</span>
            <input
              className="field-input mono"
              type="number"
              min={1}
              max={15}
              value={mcp.maxSteps ?? 8}
              onChange={(e) => {
                const n = Number(e.target.value);
                setMcp({ maxSteps: Number.isFinite(n) && n >= 1 ? Math.min(15, Math.floor(n)) : 8 });
              }}
            />
          </label>
        </div>

        <div className="field-row">
          <span className="field-label">{t("conn.mcpRecipeTitle")}</span>
          {mcp.recipe && mcp.recipe.steps.length > 0 ? (
            <div className="test-panel ok">
              <div className="test-line">
                <span className="test-chip ok">{mcp.recipe.steps.length} Schritt(e)</span>
                <span className="test-meta">
                  {mcp.recipe.steps.map((s) => s.tool).join(" → ")} · {new Date(mcp.recipe.generatedAt).toLocaleString("de-DE")}
                </span>
                <button
                  type="button"
                  className="btn small danger"
                  onClick={() => setMcp({ recipe: undefined })}
                >
                  {t("conn.mcpRecipeClear")}
                </button>
              </div>
              <div className="kv-rows">
                {mcp.recipe.steps.map((s, idx) => (
                  <div className="hint-text mono" key={idx}>
                    {idx + 1}. {s.tool}({JSON.stringify(s.args)})
                    {s.dataPath ? ` → ${s.dataPath}` : ""}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <span className="hint-text">{t("conn.mcpRecipeEmpty")}</span>
          )}
        </div>
      </div>
    );
  }

  /* ── API (REST): der vollständige, eazyBI-artige Block ── */
  return (
    <div className="conn-form">
      <label className="field-row">
        <span className="field-label">{t("conn.url")}</span>
        <input className="field-input mono" value={url} placeholder="https://api.example.com/tickets" onChange={(e) => set({ url: e.target.value })} />
        <span className="hint-text">{t("conn.urlApiHint")}</span>
      </label>

      <div className="conn-grid">
        <label className="field-row">
          <span className="field-label">{t("conn.method")}</span>
          <select className="field-input" value={method} onChange={(e) => set({ method: e.target.value as "GET" | "POST" })}>
            <option value="GET">GET</option>
            <option value="POST">POST</option>
          </select>
        </label>
        <label className="field-row">
          <span className="field-label">{t("conn.format")}</span>
          <select className="field-input" value={format} onChange={(e) => set({ format: e.target.value as "json" | "csv" })}>
            <option value="json">{t("conn.formatJson")}</option>
            <option value="csv">{t("conn.formatCsv")}</option>
          </select>
        </label>
      </div>

      {format === "json" && (
        <label className="field-row">
          <span className="field-label">{t("conn.dataPath")}</span>
          <input className="field-input mono" value={value.dataPath ?? ""} placeholder="data.issues" onChange={(e) => set({ dataPath: e.target.value })} />
          <span className="hint-text">{t("conn.dataPathHint")}</span>
        </label>
      )}

      <div className="field-row">
        <span className="field-label">{t("conn.auth")}</span>
        <div className="conn-auth" role="radiogroup" aria-label={t("conn.auth")}>
          {AUTH_TYPES.map((a) => (
            <button
              key={a}
              type="button"
              role="radio"
              aria-checked={auth.type === a}
              className={`auth-option${auth.type === a ? " on" : ""}`}
              onClick={() => setAuth({ type: a })}
            >
              {t(`conn.auth${a.charAt(0).toUpperCase()}${a.slice(1)}`)}
            </button>
          ))}
        </div>
        {auth.type === "apikey" && (
          <div className="auth-fields">
            <label className="field-row">
              <span className="field-label">{t("conn.apikeyTransfer")}</span>
              <select
                className="field-input"
                value={auth.paramName ? "param" : "header"}
                onChange={(e) => setAuth(e.target.value === "param" ? { paramName: "key" } : { paramName: undefined })}
              >
                <option value="header">{t("conn.apikeyHeader")}</option>
                <option value="param">{t("conn.apikeyParam")}</option>
              </select>
            </label>
            <div className="conn-grid">
              {auth.paramName ? (
                <label className="field-row">
                  <span className="field-label">{t("conn.authParamName")}</span>
                  <input className="field-input mono" value={auth.paramName} onChange={(e) => setAuth({ paramName: e.target.value })} />
                </label>
              ) : (
                <label className="field-row">
                  <span className="field-label">{t("conn.authHeaderName")}</span>
                  <input className="field-input mono" value={auth.headerName ?? "X-API-Key"} onChange={(e) => setAuth({ headerName: e.target.value })} />
                </label>
              )}
              <label className="field-row">
                <span className="field-label">{t("conn.authKeyValue")}</span>
                <input className="field-input mono" value={auth.apiKey ?? ""} onChange={(e) => setAuth({ apiKey: e.target.value })} />
              </label>
            </div>
          </div>
        )}
        {auth.type === "bearer" && (
          <label className="field-row">
            <span className="field-label">{t("conn.authKeyValue")}</span>
            <input className="field-input mono" value={auth.apiKey ?? ""} onChange={(e) => setAuth({ apiKey: e.target.value })} />
          </label>
        )}
        {auth.type === "basic" && (
          <div className="conn-grid auth-fields">
            <label className="field-row">
              <span className="field-label">{t("conn.authUsername")}</span>
              <input className="field-input" value={auth.username ?? ""} autoComplete="off" onChange={(e) => setAuth({ username: e.target.value })} />
            </label>
            <label className="field-row">
              <span className="field-label">{t("conn.authPassword")}</span>
              <input className="field-input" type="password" value={auth.password ?? ""} autoComplete="new-password" onChange={(e) => setAuth({ password: e.target.value })} />
            </label>
          </div>
        )}
        {auth.type === "oauth2" && (
          <div className="auth-fields">
            <div className="conn-grid">
              <label className="field-row">
                <span className="field-label">{t("conn.authClientId")}</span>
                <input className="field-input mono" value={auth.clientId ?? ""} onChange={(e) => setAuth({ clientId: e.target.value })} />
              </label>
              <label className="field-row">
                <span className="field-label">{t("conn.authClientSecret")}</span>
                <input className="field-input mono" type="password" value={auth.clientSecret ?? ""} autoComplete="new-password" onChange={(e) => setAuth({ clientSecret: e.target.value })} />
              </label>
            </div>
            <label className="field-row">
              <span className="field-label">{t("conn.authTokenUrl")}</span>
              <input className="field-input mono" value={auth.tokenUrl ?? ""} placeholder="https://auth.example.com/oauth/token" onChange={(e) => setAuth({ tokenUrl: e.target.value })} />
            </label>
            <p className="hint-text">{t("conn.oauth2Hint")}</p>
          </div>
        )}
      </div>

      <div className="field-row">
        <span className="field-label">{t("conn.params")}</span>
        <span className="hint-text">{t("conn.paramsHint")}</span>
        <KvRows rows={value.params ?? []} onChange={(rows) => set({ params: rows })} namePh="per_page" valuePh="100" addLabel={t("conn.kvAdd")} removeLabel={tc("remove")} />
      </div>

      <div className="field-row">
        <span className="field-label">{t("conn.headers")}</span>
        <span className="hint-text">{t("conn.headersHint")}</span>
        <KvRows rows={value.headers ?? []} onChange={(rows) => set({ headers: rows })} namePh="X-Version" valuePh="2024-01" addLabel={t("conn.kvAdd")} removeLabel={tc("remove")} />
      </div>

      {method === "POST" && (
        <label className="field-row">
          <span className="field-label">{t("conn.body")}</span>
          <textarea className="field-input mono" rows={4} value={value.body ?? ""} placeholder='{"state": "open"}' onChange={(e) => set({ body: e.target.value })} />
          <span className="hint-text">{t("conn.bodyHint")}</span>
        </label>
      )}

      <div className="field-row">
        <span className="field-label">{t("conn.pagination")}</span>
        <span className="hint-text">{t("conn.paginationHint")}</span>
        <select className="field-input" value={pag.mode} onChange={(e) => setPag({ mode: e.target.value as SourcePagination["mode"] })}>
          <option value="none">{t("conn.pagNone")}</option>
          <option value="page">{t("conn.pagPage")}</option>
          <option value="offset">{t("conn.pagOffset")}</option>
          <option value="nexturl">{t("conn.pagNextUrl")}</option>
          <option value="cursor">{t("conn.pagCursor")}</option>
        </select>
        {pag.mode === "page" && (
          <div className="conn-grid auth-fields">
            <label className="field-row">
              <span className="field-label">{t("conn.pagParam")}</span>
              <input className="field-input mono" value={pag.param ?? "page"} onChange={(e) => setPag({ param: e.target.value })} />
            </label>
            <label className="field-row">
              <span className="field-label">{t("conn.pagSize")}</span>
              <input className="field-input mono" type="number" min={1} value={pag.limit ?? 100} onChange={(e) => setPag({ limit: Number(e.target.value) })} />
            </label>
          </div>
        )}
        {pag.mode === "offset" && (
          <div className="conn-grid-3 auth-fields">
            <label className="field-row">
              <span className="field-label">{t("conn.pagOffsetParam")}</span>
              <input className="field-input mono" value={pag.offsetParam ?? "offset"} onChange={(e) => setPag({ offsetParam: e.target.value })} />
            </label>
            <label className="field-row">
              <span className="field-label">{t("conn.pagLimitParam")}</span>
              <input className="field-input mono" value={pag.limitParam ?? "limit"} onChange={(e) => setPag({ limitParam: e.target.value })} />
            </label>
            <label className="field-row">
              <span className="field-label">{t("conn.pagSize")}</span>
              <input className="field-input mono" type="number" min={1} value={pag.limit ?? 100} onChange={(e) => setPag({ limit: Number(e.target.value) })} />
            </label>
          </div>
        )}
        {pag.mode === "nexturl" && (
          <label className="field-row auth-fields">
            <span className="field-label">{t("conn.pagPath")}</span>
            <input className="field-input mono" value={pag.path ?? ""} placeholder="_links.next.href" onChange={(e) => setPag({ path: e.target.value })} />
            <span className="hint-text">{t("conn.pagNextUrlHint")}</span>
          </label>
        )}
        {pag.mode === "cursor" && (
          <div className="conn-grid auth-fields">
            <label className="field-row">
              <span className="field-label">{t("conn.pagParam")}</span>
              <input className="field-input mono" value={pag.param ?? "cursor"} onChange={(e) => setPag({ param: e.target.value })} />
            </label>
            <label className="field-row">
              <span className="field-label">{t("conn.pagPath")}</span>
              <input className="field-input mono" value={pag.path ?? ""} placeholder="next_cursor" onChange={(e) => setPag({ path: e.target.value })} />
            </label>
          </div>
        )}
      </div>

      <label className="field-row">
        <span className="field-label">{t("conn.timeout")}</span>
        <input className="field-input mono timeout-input" type="number" min={1000} step={500} value={value.timeoutMs ?? 10000} onChange={(e) => set({ timeoutMs: Number(e.target.value) })} />
        <span className="hint-text">{t("conn.timeoutHint")}</span>
      </label>
    </div>
  );
}
