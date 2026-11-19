/**
 * OpenAPI 3.1 specification of the public API (served at /api/v1/openapi.json).
 * Swagger UI (self-hosted) is at /api/v1/docs.
 */
export const openApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "netcup Analytics Cockpit API",
    version: "0.1.0",
    description:
      "Öffentliche, dokumentierte API des Cockpits. Alle Endpunkte sind read-only und erfordern einen persönlichen Access-Token (Bearer, `pcp_…`) – Token lassen sich per CLI (`npm run tokens`) oder in den Einstellungen verwalten.",
  },
  servers: [{ url: "/api/v1" }],
  tags: [
    { name: "Lage", description: "Überblick, Handlungsbedarf, Teamstatistik, Forecast" },
    { name: "Reports", description: "Gespeicherte Reports" },
    { name: "Meta", description: "Token-Info und API-Selbstauskunft" },
  ],
  components: {
    securitySchemes: {
      BearerToken: {
        type: "http",
        scheme: "bearer",
        description: "Persönlicher Access-Token (erzeugt über Einstellungen oder `npm run tokens`)",
      },
    },
    parameters: {
      ScopeParam: {
        in: "query",
        name: "scope",
        required: false,
        schema: { type: "string", enum: ["technical", "basic", "both", "all"] },
        description: "Scope; Standard ist der erste erlaubte Scope des Benutzers.",
      },
      TeamParam: {
        in: "query",
        name: "team",
        required: false,
        schema: { type: "string", enum: ["basic", "technical"] },
        description: "Team; Standard ist das erste erlaubte Team.",
      },
    },
    responses: {
      Unauthorized: {
        description: "Zugriff verweigert – kein oder ungültiger Bearer-Token.",
        content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" } } } } },
      },
      Forbidden: {
        description: "Scope/Team nicht erlaubt oder Token-Scope deckt diesen Bereich nicht ab.",
        content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" } } } } },
      },
    },
  },
  security: [{ BearerToken: [] }],
  paths: {
    "/me": {
      get: {
        tags: ["Meta"],
        summary: "Eigene Informationen des Tokens",
        security: [{ BearerToken: [] }],
        responses: {
          "200": {
            description: "Benutzer + Rollen/Teams + Token-Scopes",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    sub: { type: "string" },
                    name: { type: "string" },
                    role: { type: "string" },
                    teams: { type: "array", items: { type: "string" } },
                    memberships: { type: "array", items: { type: "object" } },
                    tokenScopes: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/situation": {
      get: {
        tags: ["Lage"],
        summary: "Überblick/Lage für einen Scope (KPIs, KI-Antworten, Wochenfluss)",
        parameters: [{ $ref: "#/components/parameters/ScopeParam" }],
        responses: {
          "200": { description: "Lage-Daten; teamStats ohne Personen, wenn der Token-Geber keine Rechte darauf hat." },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/actions": {
      get: {
        tags: ["Lage"],
        summary: "Handlungsbedarf-Findings (mit Schwellenwert), dringlichste zuerst",
        parameters: [{ $ref: "#/components/parameters/ScopeParam" }],
        responses: { "200": { description: "Liste der Findings" }, "401": { $ref: "#/components/responses/Unauthorized" }, "403": { $ref: "#/components/responses/Forbidden" } },
      },
    },
    "/team-stats": {
      get: {
        tags: ["Lage"],
        summary: "Teamstatistik pro Mitglied (nur mit Berechtigung) bzw. pro TiDi-Team",
        parameters: [{ $ref: "#/components/parameters/ScopeParam" }],
        responses: { "200": { description: "TeamStats" }, "401": { $ref: "#/components/responses/Unauthorized" }, "403": { $ref: "#/components/responses/Forbidden" } },
      },
    },
    "/forecast": {
      get: {
        tags: ["Lage"],
        summary: "Prognose über geschlossene Tickets (6 Wochen, 80 %-Band)",
        parameters: [{ $ref: "#/components/parameters/ScopeParam" }],
        responses: { "200": { description: "Historie + Prognose" }, "401": { $ref: "#/components/responses/Unauthorized" }, "403": { $ref: "#/components/responses/Forbidden" } },
      },
    },
    "/reports": {
      get: {
        tags: ["Reports"],
        summary: "Neuester gespeicherter Report eines Teams",
        parameters: [{ $ref: "#/components/parameters/TeamParam" }],
        responses: {
          "200": { description: "{ team, snapshot|null }" },
          "401": { $ref: "#/components/responses/Unauthorized" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
  },
} as const;
