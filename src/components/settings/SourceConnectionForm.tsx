"use client";

import { useTranslations } from "next-intl";
import {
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
          <button type="button" className="btn small ghost danger" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            {removeLabel}
          </button>
        </div>
      ))}
      <button type="button" className="btn small ghost" onClick={() => onChange([...rows, { name: "", value: "" }])}>
        {addLabel}
      </button>
    </div>
  );
}

/**
 * Typspezifische Verbindungs-Formular (Schritt „Verbindung“ des Assistenten
 * und Step 1 des Einstellungsdialogs). Die Struktur folgt dem eazyBI
 * REST-Quellen-Wizard: Endpunkt + Methode, Auth-Method mit konditionalen
 * Feldern, eigene Header, Query-Parameter, Body, Format/Datenpfad und
 * Pagination – für Datei-/System-Typen (CSV, Excel, Jira, MCP, TiDi)
 * eine passende, kleinere Variante.
 */
export function SourceConnectionForm({
  kind,
  value,
  onChange,
}: {
  kind: SourceKind;
  value: SourceConnection;
  onChange: (c: SourceConnection) => void;
}) {
  const t = useTranslations("settings.sources");
  const tc = useTranslations("common");
  const set = (patch: Partial<SourceConnection>) => onChange({ ...value, ...patch });
  const setAuth = (patch: Partial<SourceAuth>) => set({ auth: { type: "none", ...(value.auth ?? {}), ...patch } });
  const setPag = (patch: Partial<SourcePagination>) => set({ pagination: { mode: "none", ...(value.pagination ?? {}), ...patch } });

  const url = value.url ?? value.baseUrl ?? "";
  const method = value.method ?? "GET";
  const format = value.format ?? "json";
  const auth = value.auth ?? { type: "none" as const };
  const pag = value.pagination ?? { mode: "none" as const };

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

  /* ── CSV: Datei + Parse-Optionen ── */
  if (kind === "csv") {
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.url")}</span>
          <input className="field-input mono" value={url} placeholder="https://…/daten.csv oder demo-tickets.json" onChange={(e) => set({ url: e.target.value })} />
          <span className="hint-text">{t("conn.urlFileHint")}</span>
        </label>
        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.csvDelimiter")}</span>
            <select className="field-input" value={value.csv?.delimiter ?? ","} onChange={(e) => set({ csv: { ...(value.csv ?? {}), delimiter: e.target.value } })}>
              <option value=",">{t("conn.csvDelimiterComma")}</option>
              <option value=";">{t("conn.csvDelimiterSemi")}</option>
              <option value={"\t"}>{t("conn.csvDelimiterTab")}</option>
              <option value="|">{t("conn.csvDelimiterPipe")}</option>
            </select>
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.csvQuote")}</span>
            <input className="field-input mono" maxLength={1} value={value.csv?.quote ?? '"'} onChange={(e) => set({ csv: { ...(value.csv ?? {}), quote: e.target.value } })} />
          </label>
        </div>
        <label className="check-row">
          <input
            type="checkbox"
            checked={value.csv?.header !== false}
            onChange={(e) => set({ csv: { ...(value.csv ?? {}), header: e.target.checked } })}
          />
          {t("conn.csvHeader")}
        </label>
      </div>
    );
  }

  /* ── Excel: Datei + ehrlicher Hinweis ── */
  if (kind === "excel") {
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.url")}</span>
          <input className="field-input mono" value={url} placeholder="https://…/tabelle.xlsx" onChange={(e) => set({ url: e.target.value })} />
          <span className="hint-text">{t("conn.urlFileHint")}</span>
        </label>
        <p className="notice-text">{t("conn.excelHint")}</p>
      </div>
    );
  }

  /* ── Jira: Server-URL + E-Mail + API-Token (Basic, wie Jira-REST-Cloud) ── */
  if (kind === "jira") {
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.jiraUrl")}</span>
          <input className="field-input mono" value={url} placeholder="https://meinraum.atlassian.net" onChange={(e) => set({ url: e.target.value })} />
        </label>
        <div className="conn-grid">
          <label className="field-row">
            <span className="field-label">{t("conn.jiraEmail")}</span>
            <input className="field-input" value={auth.username ?? ""} placeholder="user@firma.de" autoComplete="off" onChange={(e) => setAuth({ type: "basic", username: e.target.value })} />
          </label>
          <label className="field-row">
            <span className="field-label">{t("conn.jiraToken")}</span>
            <input className="field-input mono" type="password" value={auth.password ?? ""} autoComplete="new-password" onChange={(e) => setAuth({ type: "basic", password: e.target.value })} />
          </label>
        </div>
        <p className="hint-text">{t("conn.jiraHint")}</p>
      </div>
    );
  }

  /* ── MCP: Server-URL + Header (typisch: API-Key) ── */
  if (kind === "mcp") {
    return (
      <div className="conn-form">
        <label className="field-row">
          <span className="field-label">{t("conn.mcpUrl")}</span>
          <input className="field-input mono" value={url} placeholder="https://…/mcp" onChange={(e) => set({ url: e.target.value })} />
        </label>
        <div className="field-row">
          <span className="field-label">{t("conn.headers")}</span>
          <KvRows rows={value.headers ?? []} onChange={(rows) => set({ headers: rows })} namePh="Authorization" valuePh="Bearer … / Key …" addLabel={t("conn.kvAdd")} removeLabel={tc("remove")} />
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

      <label className="field-row timeout-row">
        <span className="field-label">{t("conn.timeout")}</span>
        <input className="field-input mono timeout-input" type="number" min={1000} step={500} value={value.timeoutMs ?? 10000} onChange={(e) => set({ timeoutMs: Number(e.target.value) })} />
        <span className="hint-text">{t("conn.timeoutHint")}</span>
      </label>
    </div>
  );
}
