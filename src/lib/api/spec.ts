/**
 * OpenAPI 3.1 specification of the public API (served at /api/v1/openapi.json).
 * Swagger UI (self-hosted) is at /api/v1/docs.
 */
export function buildOpenApiSpec(brandName = "netcup Analytics Cockpit") {
  const safeName = brandName.trim() || "Analytics Cockpit";
  return {
    openapi: "3.1.0",
    info: {
      title: `${safeName} API`,
      version: "0.1.0",
      description:
        "Öffentliche, dokumentierte API des Cockpits. Alle Endpunkte sind read-only (bzw. read-only Cube-Abfragen) und erfordern einen persönlichen Access-Token (Bearer, `pcp_…`) – Token lassen sich per CLI (`npm run tokens`) oder in den Einstellungen verwalten. Unterstützte Scopes: `read`/`*` oder Gruppen (`situation`, `actions`, `teamstats`, `reports`, `forecast`, `cubes`).",
    },
    servers: [{ url: "/api/v1" }],
    tags: [
      { name: "Lage", description: "Überblick, Handlungsbedarf, Teamstatistik, Forecast" },
      { name: "Reports", description: "Gespeicherte Reports" },
      { name: "Cubes", description: "OLAP-Cubes: Katalog, Schema-Metadaten und aggregierte Abfragen (Scope: `cubes`)" },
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
      "/cubes": {
        get: {
          tags: ["Cubes"],
          summary: "Alle verfügbaren OLAP-Cubes auflisten (Scope: cubes)",
          responses: {
            "200": {
              description: "Liste der Cubes inkl. Dimensionen, Kennzahlen und optionalem perPerson-Flag",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      cubes: {
                        type: "array",
                        items: {
                          type: "object",
                          properties: {
                            id: { type: "string" },
                            label: { type: "string" },
                            description: { type: "string" },
                            dimensions: { type: "array", items: { type: "string" } },
                            measures: { type: "array", items: { type: "string" } },
                            perPerson: { type: "boolean" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/Forbidden" },
          },
        },
      },
      "/cubes/{cubeId}/metadata": {
        get: {
          tags: ["Cubes"],
          summary: "Schema-Metadaten eines Cubes (Dimensionen, Hierarchien, Kennzahlen) (Scope: cubes)",
          parameters: [
            {
              in: "path",
              name: "cubeId",
              required: true,
              schema: { type: "string" },
              description: "Cube-ID (z. B. eingang, queues, mitarbeiter)",
            },
          ],
          responses: {
            "200": { description: "Vollständige CubeMetadataResponse" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/Forbidden" },
            "404": { description: "Unbekannter Cube" },
          },
        },
      },
      "/cubes/query": {
        post: {
          tags: ["Cubes"],
          summary: "Aggregierte v1/v2-Cube-Abfrage ausführen (Scope: cubes, team-/perPerson-gefiltert)",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["cube", "query"],
                  properties: {
                    cube: { type: "string", description: "Cube-ID" },
                    query: { type: "object", description: "Strukturierte Cube-Query (v1 oder v2)" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Aggregiertes CubeResult mit Quellen-Metadaten" },
            "400": { description: "Ungültige Eingabe oder Abfragefehler" },
            "401": { $ref: "#/components/responses/Unauthorized" },
            "403": { $ref: "#/components/responses/Forbidden" },
            "404": { description: "Unbekannter Cube" },
          },
        },
      },
    },
  } as const;
}

export const openApiSpec = buildOpenApiSpec();
