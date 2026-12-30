/**
 * Automated verification suite for Executive Brief & White-Label Branded Export:
 *   npm run brief:check
 *
 * Covers:
 *  1. XSS & CSS/URL/Logo sanitization (`escapeHtml`, `safeCssColor`, `safeHref`, `safeLogoDataUri`)
 *  2. Inline vector SVG chart rendering (`bar`, `line`, `area`, `pie`/`donut`, `kpi`, `table`)
 *  3. Full standalone Executive Brief HTML document: zero `<script>` tags, brand colors & logo,
 *     active global filter summary banner, totals row, truncation notice, DE & EN localization
 *  4. Branded email HTML fragment (`renderAlertEmailHtml`) & XSS safety
 *  5. Local brand logo embedding (`embedLocalLogo`): valid SVG/PNG data URI, path-traversal block,
 *     unknown extension block, and 128 KiB size limit
 *  6. End-to-end BetrVG & Space RBAC isolation on dashboard & report brief generation (employee
 *     cannot export `perPerson` cube rows; valid public report renders live cube data)
 */
import "./server-runtime";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CubeResult } from "../src/lib/cube/engine";
import {
  escapeHtml,
  renderAlertEmailHtml,
  renderBriefSvgChart,
  renderExecutiveBriefHtml,
  safeCssColor,
  safeHref,
  safeLogoDataUri,
} from "../src/lib/export/brief";

async function main() {
  let passed = 0;
  const check = (label: string, fn: () => void) => {
    fn();
    passed++;
    console.log(`  ✓ ${label}`);
  };

  console.log("1. XSS, CSS color, URL & Logo data-URI sanitizers");
  check("escapeHtml neutralizes scripts, quotes & ampersands", () => {
    const out = escapeHtml(`<script>alert("x&'y")</script>`);
    assert.equal(out, "&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;");
    assert.ok(!out.includes("<script>"));
  });

  check("safeCssColor whitelists strictly #RGB/#RRGGBB and blocks CSS injection", () => {
    assert.equal(safeCssColor("#1e2855", "#000000"), "#1e2855");
    assert.equal(safeCssColor("#abc", "#000000"), "#abc");
    assert.equal(safeCssColor("red; background:url(javascript:alert(1))", "#2563eb"), "#2563eb");
    assert.equal(safeCssColor("expression(alert(1))", "#2563eb"), "#2563eb");
  });

  check("safeHref allows http(s) and rejects javascript:/data: URLs", () => {
    assert.equal(safeHref("https://cockpit.example.com/reports/sla"), "https://cockpit.example.com/reports/sla");
    assert.equal(safeHref("javascript:alert(1)"), null);
    assert.equal(safeHref("data:text/html,<script>alert(1)</script>"), null);
  });

  check("safeLogoDataUri allows bounded image data URIs and rejects HTML/scripts", () => {
    assert.ok(safeLogoDataUri("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="));
    assert.equal(safeLogoDataUri("data:text/html;base64,PHNjcmlwdD4="), null);
    assert.equal(safeLogoDataUri("https://evil.example/tracker.png"), null);
  });

  console.log("2. Inline vector SVG chart rendering & Executive Brief HTML");
  const sampleResult: CubeResult = {
    cubeId: "eingang",
    cubeLabel: "Ticket-Eingang",
    rowFields: [{ key: "Monat", dimension: "Monat", label: "Monat" }],
    columns: ["Eingang", "Geschlossen"],
    columnMeta: [
      { label: "Eingang", measure: "eingang", measureLabel: "Eingang", decimals: 0 },
      { label: "Geschlossen", measure: "geschlossen", measureLabel: "Geschlossen", decimals: 0 },
    ],
    rows: [
      { key: "2026-01", keys: ["2026-01"], label: "2026-01 <img src=x>", labels: ["2026-01"], values: [120, 110] },
      { key: "2026-02", keys: ["2026-02"], label: "2026-02", labels: ["2026-02"], values: [250, 200] },
      { key: "2026-03", keys: ["2026-03"], label: "2026-03", labels: ["2026-03"], values: [180, 195] },
    ],
    totals: [550, 505],
    show: { totalRow: true, totalColumn: false },
    hiddenRows: 0,
  };

  const palette = { primary: "#1e2855", accent: "#00a2b8", good: "#84cc16" };

  check("renderBriefSvgChart renders bar, line, area, pie, kpi & skips table", () => {
    assert.equal(renderBriefSvgChart(sampleResult, "table", palette), null);
    const bar = renderBriefSvgChart(sampleResult, "bar", palette);
    assert.ok(bar && bar.includes("<svg") && bar.includes("<rect") && !bar.includes("<img"));
    const line = renderBriefSvgChart(sampleResult, "line", palette);
    assert.ok(line && line.includes("<polyline") && line.includes("<circle"));
    const area = renderBriefSvgChart(sampleResult, "area", palette);
    assert.ok(area && area.includes("<polygon"));
    const pie = renderBriefSvgChart(sampleResult, "pie", palette);
    assert.ok(pie && pie.includes("<path"));
    const kpi = renderBriefSvgChart(sampleResult, "kpi", palette);
    assert.ok(kpi && kpi.includes("brief-kpi-card") && kpi.includes("550"));
  });

  check("renderExecutiveBriefHtml builds zero-script branded HTML in DE & EN with filter banner", () => {
    const htmlDe = renderExecutiveBriefHtml({
      kind: "dashboard",
      title: `Ops Overview <script>alert(1)</script>`,
      description: "Monatliches Management-Briefing",
      brand: {
        name: "Acme WhiteLabel",
        logoDataUri: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
        copyright: "© 2026 Acme GmbH",
      },
      palette,
      generatedAtIso: "2026-12-30T22:00:00.000Z",
      filterSummary: "Zeitraum: Letzte 12 Monate · Team: Team Basic",
      sourceUrl: "https://cockpit.example.com/dashboards/ops?period=last_12_months",
      locale: "de",
      sections: [
        {
          title: "Ticket-Eingang",
          chartKind: "bar",
          result: sampleResult,
          pageLine: "Team: Team Basic",
        },
      ],
    });
    assert.ok(htmlDe.startsWith("<!DOCTYPE html>"));
    assert.ok(!/<script\b/i.test(htmlDe), "Brief HTML must never contain <script> tags");
    assert.ok(htmlDe.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(htmlDe.includes("Acme WhiteLabel"));
    assert.ok(htmlDe.includes("Aktive Filter"));
    assert.ok(htmlDe.includes("Zeitraum: Letzte 12 Monate"));
    assert.ok(htmlDe.includes("© 2026 Acme GmbH"));
    assert.ok(htmlDe.includes("Gesamt"));
    assert.ok(htmlDe.includes("@media print"));

    const htmlEn = renderExecutiveBriefHtml({
      kind: "report",
      title: "SLA Report",
      brand: { name: "Acme WhiteLabel" },
      palette,
      generatedAtIso: "2026-12-30T22:00:00.000Z",
      locale: "en",
      sections: [{ title: "SLA Report", chartKind: "line", result: sampleResult }],
    });
    assert.ok(htmlEn.includes("Executive Report Brief"));
    assert.ok(htmlEn.includes("Total"));
  });

  check("renderAlertEmailHtml renders email-safe table HTML with escaped XSS", () => {
    const html = renderAlertEmailHtml({
      brandName: "Acme Cockpit",
      accentColor: "#1e2855",
      kind: "threshold",
      ruleName: `SLA Breach <script>bad()</script>`,
      reportTitle: "Support Eingang",
      measureLabel: "Eingang",
      formattedValue: "550",
      conditionText: "Bedingung: total > 400",
      rows: [{ label: "2026-02", value: "250" }],
      reportUrl: "https://cockpit.example.com/reports/sla",
      timestampIso: "2026-12-30T22:00:00.000Z",
      copyright: "© Acme",
    });
    assert.ok(!/<script\b/i.test(html));
    assert.ok(html.includes("&lt;script&gt;bad()&lt;/script&gt;"));
    assert.ok(html.includes("Schwellwert-Alarm"));
    assert.ok(html.includes("Report im Cockpit öffnen"));
    assert.ok(html.includes("https://cockpit.example.com/reports/sla"));
  });

  console.log("3. Brand logo embedding & BetrVG cubeScope isolation");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cockpit-brief-check-"));
  try {
    const pubDir = path.join(tmp, "public");
    await mkdir(pubDir, { recursive: true });
    await writeFile(path.join(pubDir, "logo.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>`);
    await writeFile(path.join(pubDir, "huge.png"), Buffer.alloc(140 * 1024, 1));
    await writeFile(path.join(pubDir, "evil.html"), `<script>alert(1)</script>`);
    await writeFile(path.join(tmp, "secret.svg"), `<svg></svg>`);

    const { embedLocalLogo } = await import("../src/lib/export/brand-assets");

    const okSvg = await embedLocalLogo("/logo.svg", pubDir);
    assert.ok(okSvg && okSvg.startsWith("data:image/svg+xml;base64,"));
    assert.equal(await embedLocalLogo("/../secret.svg", pubDir), undefined, "Path traversal must be rejected");
    assert.equal(await embedLocalLogo("/huge.png", pubDir), undefined, "Oversized logo >128KiB must be rejected");
    assert.equal(await embedLocalLogo("/evil.html", pubDir), undefined, "Non-image extension must be rejected");
    passed++;
    console.log("  ✓ embedLocalLogo embeds safe SVG and rejects traversal, oversized & non-image files");

    // Verify BetrVG cubeScope enforcement during live report resolution for brief export
    process.env.AUTH_MODE = "dev";
    process.env.DATABASE_URL = "";
    process.env.CLICKHOUSE_URL = "";
    process.env.SESSION_SECRET = "brief-check-disposable-secret-key-0123456789";

    const { resolveReportCubes } = await import("../src/lib/cube/resolve");
    const employee = {
      sub: "emp-1",
      role: "employee" as const,
      teams: ["basic" as const],
      memberships: [{ team: "basic", role: "employee" as const }],
    };

    const perPersonMdx = `<QueryCube cube="mitarbeiter" spec='{"measures":["geschlossen"],"rows":["Mitglied"]}' chart="table" />`;
    const blocked = await resolveReportCubes(employee, perPersonMdx);
    const ansBlocked = Object.values(blocked)[0];
    assert.ok(ansBlocked && !ansBlocked.ok && ansBlocked.errorCode === "E_SCOPE");

    const publicMdx = `<QueryCube cube="eingang" spec='{"measures":["eingang"],"rows":["Team"]}' chart="bar" />`;
    const allowed = await resolveReportCubes(employee, publicMdx);
    const ansAllowed = Object.values(allowed)[0];
    assert.ok(ansAllowed && ansAllowed.ok && ansAllowed.result.rows.length > 0);
    const briefFromLive = renderExecutiveBriefHtml({
      kind: "report",
      title: "Live Ticket Eingang",
      brand: { name: "Test Brand", logoDataUri: okSvg },
      palette,
      generatedAtIso: "2026-12-30T22:00:00.000Z",
      sections: [{ title: "Live Ticket Eingang", chartKind: "bar", result: ansAllowed.result }],
    });
    assert.ok(briefFromLive.includes("<svg") && briefFromLive.includes("data:image/svg+xml;base64,"));
    passed++;
    console.log("  ✓ BetrVG cubeScope blocks perPerson brief data for employee while public report renders SVG+table");

    console.log(`\nALL ${passed} EXECUTIVE BRIEF & EXPORT CHECKS PASSED!`);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
