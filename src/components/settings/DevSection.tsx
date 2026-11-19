"use client";

export function DevSection() {
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">API (OpenAPI-Standard)</div>
        <p className="hint-text">
          Das Cockpit bietet eine öffentliche, dokumentierte Lese-API unter{" "}
          <code className="mono">/api/v1/*</code> – dieselben Funktionen wie die UI, per
          persönlichem Access-Token (Bearer). Die interaktive Dokumentation basiert auf
          Swagger UI und ist self-hosted (keine externen CDNs).
        </p>
        <div className="field-actions">
          <a className="btn primary" href="/api/v1/docs" target="_blank" rel="noreferrer">
            Swagger-UI öffnen
          </a>
          <a className="btn" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
            OpenAPI-Spec (JSON)
          </a>
        </div>
      </div>

      <div className="admin-card">
        <div className="card-title">MCP-Server</div>
        <p className="hint-text">
          Der MCP-Server läuft unter <code className="mono">/mcp</code> (streamable HTTP,
          read-only) und bietet die gleichen Funktionen als Tools:{" "}
          <code className="mono">get_situation</code>, <code className="mono">get_actions</code>,{" "}
          <code className="mono">get_team_stats</code>, <code className="mono">get_report</code>,{" "}
          <code className="mono">get_forecast</code>. Authentifizierung ebenfalls mit einem
          persönlichen Token (Authorization: Bearer).
        </p>
      </div>
    </section>
  );
}
