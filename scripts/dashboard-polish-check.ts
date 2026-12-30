/**
 * Verification suite for Milestone 6 — Interactive Dashboard Polish, i18n Parity, Config/Scripts Registration:
 *   npm run dashboard-polish:check
 *
 * Covers:
 *  1. Deep key parity between `messages/de.json` and `messages/en.json` (0 missing keys in either locale)
 *  2. All M1–M6 translation keys present in both locales (Overview, Design/Brand, About, Login/Denied, DB Source, Audit, DashboardBoard, TileGrid)
 *  3. White-label neutrality in `settings.about.text` (no "Internes " / "Internal ")
 *  4. Per-tile CSV export guards (`canExportTileCsv`, `tileCsvContent`): `@widget` / empty / linkOnly / error excluded; valid `tile.result` exported with Excel formula-injection protection
 *  5. `formatBoardTime` (`de-DE` / `Europe/Berlin`) & `DashboardBoard.tsx` refresh/lastUpdated wiring
 *  6. `package.json` script registrations and `.env.example` `BRAND_*` documentation
 */
import "./server-runtime";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import React from "react";
import type { CubeResult } from "../src/lib/cube/engine";

// Allow tsx to import TSX components whose sibling modules omit `import React`.
(globalThis as Record<string, unknown>).React = React;

const root = path.resolve(__dirname, "..");

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) process.exitCode = 1;
}

function collectLeafEntries(obj: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const keyPath = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [subK, subV] of collectLeafEntries(v, keyPath)) {
        out.set(subK, subV);
      }
    } else {
      out.set(keyPath, v);
    }
  }
  return out;
}

async function main(): Promise<void> {
  // 1. Deep key parity between messages/de.json and messages/en.json
  const deRaw = JSON.parse(await readFile(path.join(root, "messages/de.json"), "utf8")) as Record<string, unknown>;
  const enRaw = JSON.parse(await readFile(path.join(root, "messages/en.json"), "utf8")) as Record<string, unknown>;
  const deKeys = collectLeafEntries(deRaw);
  const enKeys = collectLeafEntries(enRaw);

  const missingInEn = [...deKeys.keys()].filter((k) => !enKeys.has(k));
  const missingInDe = [...enKeys.keys()].filter((k) => !deKeys.has(k));
  assert.deepEqual(missingInEn, [], `Keys missing in en.json: ${missingInEn.join(", ")}`);
  assert.deepEqual(missingInDe, [], `Keys missing in de.json: ${missingInDe.join(", ")}`);

  for (const [k, v] of deKeys) {
    assert.equal(typeof v, "string", `de.json key ${k} must be a string`);
    assert.ok((v as string).trim().length > 0, `de.json key ${k} must not be empty`);
  }
  for (const [k, v] of enKeys) {
    assert.equal(typeof v, "string", `en.json key ${k} must be a string`);
    assert.ok((v as string).trim().length > 0, `en.json key ${k} must not be empty`);
  }
  check(`messages/de.json & en.json deep key parity (${deKeys.size} keys)`, true);

  // 2. Verify all M1–M6 keys are explicitly present in both locales
  const requiredM1ToM6Keys = [
    "settings.overview.depLabels.clickhouse",
    "settings.overview.versionRows.clickhouse",
    "settings.overview.messagesKeys.chOk",
    "settings.overview.messagesKeys.chDown",
    "settings.basics.field.favicon",
    "settings.basics.field.faviconHint",
    "settings.basics.field.supportEmail",
    "settings.basics.field.supportEmailHint",
    "settings.basics.field.supportUrl",
    "settings.basics.field.supportUrlHint",
    "settings.basics.field.imprintUrl",
    "settings.basics.field.imprintUrlHint",
    "settings.basics.field.privacyUrl",
    "settings.basics.field.privacyUrlHint",
    "settings.basics.field.copyright",
    "settings.basics.field.copyrightHint",
    "settings.about.supportEmail",
    "settings.about.supportUrl",
    "settings.about.imprint",
    "settings.about.privacy",
    "auth.support",
    "auth.imprint",
    "auth.privacy",
    "auth.login.support",
    "auth.login.imprint",
    "auth.login.privacy",
    "settings.sources.types.db",
    "settings.sources.conn.dbDialect",
    "settings.sources.conn.dbDialectPostgres",
    "settings.sources.conn.dbDialectClickhouse",
    "settings.sources.conn.dbDatabase",
    "settings.sources.conn.dbHost",
    "settings.sources.conn.dbPort",
    "settings.sources.conn.dbSsl",
    "settings.sources.conn.dbSslHint",
    "settings.sources.conn.dbSql",
    "settings.sources.conn.dbSqlHint",
    "settings.sources.conn.dbMaxRows",
    "settings.sources.conn.dbMaxRowsHint",
    "settings.sources.conn.dbTimeoutHint",
    "settings.sections.audit",
    "settings.descriptions.audit",
    "settings.audit.filterTitle",
    "settings.audit.hint",
    "settings.audit.refresh",
    "settings.audit.exportCsv",
    "settings.audit.actionFilter",
    "settings.audit.actionPlaceholder",
    "settings.audit.limit",
    "settings.audit.apply",
    "settings.audit.reset",
    "settings.audit.empty",
    "settings.audit.col.time",
    "settings.audit.col.actor",
    "settings.audit.col.action",
    "settings.audit.col.target",
    "settings.audit.col.outcome",
    "settings.audit.col.details",
    "dashboard.board.allDashboards",
    "dashboard.board.refresh",
    "dashboard.board.refreshing",
    "dashboard.board.lastUpdated",
    "dashboard.tileGrid.exportCsv",
    "dashboard.tileGrid.exportCsvAria",
    "dashboard.tileGrid.openReport",
    "dashboard.tileGrid.openReportAria",
    "dashboard.tileGrid.fullscreen",
    "dashboard.tileGrid.fullscreenAria",
  ];
  for (const key of requiredM1ToM6Keys) {
    assert.ok(deKeys.has(key), `Missing M1–M6 key in de.json: ${key}`);
    assert.ok(enKeys.has(key), `Missing M1–M6 key in en.json: ${key}`);
  }
  check(`All ${requiredM1ToM6Keys.length} M1–M6 translation keys present in DE & EN`, true);

  // 3. White-label neutrality in settings.about.text
  const aboutDe = String(deKeys.get("settings.about.text") ?? "");
  const aboutEn = String(enKeys.get("settings.about.text") ?? "");
  assert.equal(aboutDe.includes("Internes "), false, "de.json settings.about.text must not start with 'Internes '");
  assert.equal(aboutEn.includes("Internal "), false, "en.json settings.about.text must not start with 'Internal '");
  assert.equal(aboutDe.toLowerCase().includes("netcup"), false);
  assert.equal(aboutEn.toLowerCase().includes("netcup"), false);
  check("settings.about.text is white-label neutral in DE & EN", true);

  // 4. Tile CSV export guards & formula-injection protection
  const { canExportTileCsv, tileCsvContent } = await import("../src/components/dashboard/TileGrid");
  const sampleResult: CubeResult = {
    cubeId: "eingang",
    cubeLabel: "Eingang",
    columns: ["eingang"],
    rowFields: [{ key: "Team", label: "Team", dimension: "Team" }],
    columnMeta: [
      { measure: "eingang", measureLabel: "Eingang", label: "Eingang", decimals: 1 },
    ],
    rows: [
      { key: "basic", keys: ["basic"], label: "=SUM(A1:A2)", labels: ["=SUM(A1:A2)"], values: [12.5] },
      { key: "tech", keys: ["tech"], label: "+cmd|calc", labels: ["+cmd|calc"], values: [7] },
      { key: "vip", keys: ["vip"], label: "@mention", labels: ["@mention"], values: [3] },
      { key: "safe", keys: ["safe"], label: "Team Basic", labels: ["Team Basic"], values: [1234.5] },
    ],
    totals: [1257],
    show: { totalRow: true, totalColumn: false },
    hiddenRows: 0,
  };

  assert.equal(canExportTileCsv(undefined), false);
  assert.equal(tileCsvContent(undefined), null);
  assert.equal(canExportTileCsv({ report: "@lage", result: sampleResult }), false, "@widget tile must never export CSV");
  assert.equal(tileCsvContent({ report: "@lage", result: sampleResult }), null);
  assert.equal(canExportTileCsv({ report: "@team", result: sampleResult }), false);
  assert.equal(canExportTileCsv({ report: "my-report" }), false, "empty tile without result must not export");
  assert.equal(canExportTileCsv({ report: "my-report", result: sampleResult, error: "Boom" }), false, "error tile must not export");
  assert.equal(canExportTileCsv({ report: "my-report", result: sampleResult, linkOnly: true }), false, "linkOnly tile must not export");
  assert.equal(canExportTileCsv({ report: "my-report", result: sampleResult }), true);

  const csv = tileCsvContent({ report: "my-report", result: sampleResult });
  assert.ok(csv !== null);
  assert.ok(csv.includes("'=SUM(A1:A2)"), "CSV must escape leading = against Excel formula injection");
  assert.ok(csv.includes("'+cmd|calc"), "CSV must escape leading + against Excel formula injection");
  assert.ok(csv.includes("'@mention"), "CSV must escape leading @ against Excel formula injection");
  assert.ok(csv.includes("Team Basic;1234,5"), "CSV must format German decimal comma with semicolon separator");
  check("Tile CSV export guards (@widget/empty/error excluded) & Excel formula-injection protection", true);

  // 5. DashboardBoard timestamp formatting & source checks
  const { formatBoardTime } = await import("../src/components/dashboard/DashboardBoard");
  const formatted = formatBoardTime(new Date("2026-12-30T09:15:30.000Z"));
  assert.match(formatted, /^\d{2}:\d{2}:\d{2}$/, `Expected HH:MM:SS in Europe/Berlin, got ${formatted}`);
  assert.equal(formatted, "10:15:30", "UTC 09:15:30 in winter CET (Europe/Berlin) must be 10:15:30");

  const boardSrc = await readFile(path.join(root, "src/components/dashboard/DashboardBoard.tsx"), "utf8");
  assert.ok(boardSrc.includes("router.refresh()"), "DashboardBoard must call router.refresh()");
  assert.ok(boardSrc.includes("lastUpdated"), "DashboardBoard must track lastUpdated");
  const gridSrc = await readFile(path.join(root, "src/components/dashboard/TileGrid.tsx"), "utf8");
  assert.ok(gridSrc.includes("downloadCsv"), "TileGrid must reuse downloadCsv");
  assert.ok(gridSrc.includes("encodeURIComponent(place.report)"), "TileGrid must link to /reports/<encoded>");
  check("DashboardBoard refresh/lastUpdated & TileGrid open-report/CSV wiring", true);

  // 6. package.json scripts & .env.example BRAND_* registration
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  for (const scriptName of [
    "preflight",
    "audit-fixes:check",
    "whitelabel:check",
    "preflight:check",
    "db-sources:check",
    "api-cubes:check",
    "dashboard-polish:check",
  ]) {
    assert.ok(pkg.scripts?.[scriptName], `package.json missing script: ${scriptName}`);
  }

  const envExample = await readFile(path.join(root, ".env.example"), "utf8");
  for (const envVar of [
    "BRAND_FAVICON",
    "BRAND_SUPPORT_EMAIL",
    "BRAND_SUPPORT_URL",
    "BRAND_IMPRINT_URL",
    "BRAND_PRIVACY_URL",
    "BRAND_COPYRIGHT",
  ]) {
    assert.ok(envExample.includes(envVar), `.env.example must document ${envVar}`);
  }
  check("package.json scripts & .env.example BRAND_* variables registered", true);

  // 7. Cube API HTTP status mapping, Dashboard Space RBAC & stateless Postgres home hash
  const { cubeErrorHttpStatus } = await import("../src/lib/cube/exec");
  assert.equal(cubeErrorHttpStatus("E_SOURCE_UNAVAILABLE"), 503);
  assert.equal(cubeErrorHttpStatus("E_SCOPE"), 403);
  assert.equal(cubeErrorHttpStatus("E_SQL_TIMEOUT"), 504);
  assert.equal(cubeErrorHttpStatus("E_QUERY_LIMIT"), 400);
  assert.equal(cubeErrorHttpStatus(undefined), 400);

  const { spaceOpenFor } = await import("../src/lib/dashboard/spaces");
  const restrictedSpace = { id: "sp0001", name: "Exec", roles: ["head_of" as const], createdAt: "2026-12-30T00:00:00.000Z" };
  const openSpace = { id: "sp0002", name: "Public", roles: [], createdAt: "2026-12-30T00:00:00.000Z" };
  assert.equal(spaceOpenFor({ role: "employee", memberships: [] }, openSpace), true);
  assert.equal(spaceOpenFor({ role: "employee", memberships: [] }, restrictedSpace), false);
  assert.equal(spaceOpenFor({ role: "employee", memberships: [{ team: "basic", role: "head_of" }] }, restrictedSpace), true);
  assert.equal(spaceOpenFor({ role: "admin", memberships: [] }, restrictedSpace), true);

  const { homeHash } = await import("../src/lib/dashboard/home");
  assert.match(homeHash("user-1"), /^[a-f0-9]{32}$/);
  assert.equal(homeHash("user-1"), homeHash("user-1"));
  assert.notEqual(homeHash("user-1"), homeHash("user-2"));
  check("Cube HTTP error status codes (503/403/504), Dashboard Space RBAC & homeHash", true);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
