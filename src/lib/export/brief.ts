/**
 * Pure White-Label Executive Brief HTML & Inline Vector SVG Chart Renderer.
 *
 * Produces self-contained, zero-script, print-clean Executive Brief HTML documents
 * (suitable for offline sharing, browser Print-to-PDF, and archival) as well as
 * email-client-safe HTML fragments for scheduled digests & threshold alerts.
 *
 * Security invariants:
 *  - ZERO `<script>` tags or inline event handlers (compatible with `CSP: default-src 'none'`).
 *  - Every dynamic text string passes through `escapeHtml`.
 *  - Brand colors are strictly whitelisted to `#RRGGBB` / `#RGB` (`safeCssColor`).
 *  - Links are strictly whitelisted to `http:` / `https:` (`safeHref`).
 *  - Embedded logos accept strictly `data:image/(svg+xml|png|jpeg|webp);base64,...`.
 *
 * PURE module: no `fs`, no `next/*`, importable from server, client, and scripts.
 */

import type { CubeResult } from "@/lib/cube/engine";

export type BriefLocale = "de" | "en";

export interface BriefPalette {
  /** Primary brand / link color (`#RRGGBB`). */
  primary: string;
  /** Secondary highlight / accent color (`#RRGGBB`). */
  accent: string;
  /** Positive / ok highlight color (`#RRGGBB`). */
  good: string;
}

export interface BriefBrand {
  name: string;
  sub?: string;
  logoDataUri?: string;
  copyright?: string;
  supportEmail?: string;
}

export interface BriefSection {
  title: string;
  description?: string;
  chartKind?: string;
  result: CubeResult | null;
  error?: string;
  pageLine?: string;
  /** Optional click-through URL for this section's underlying report. */
  reportUrl?: string;
}

export interface ExecutiveBriefOptions {
  kind: "dashboard" | "report";
  title: string;
  description?: string;
  brand: BriefBrand;
  palette: BriefPalette;
  generatedAtIso: string;
  filterSummary?: string;
  sourceUrl?: string;
  locale?: BriefLocale;
  sections: readonly BriefSection[];
}

export interface AlertEmailHtmlOptions {
  brandName: string;
  accentColor: string;
  kind: "digest" | "threshold";
  ruleName: string;
  reportTitle: string;
  measureLabel: string;
  formattedValue: string;
  rowLabel?: string;
  conditionText?: string;
  rows: readonly { label: string; value: string }[];
  reportUrl: string;
  timestampIso: string;
  copyright?: string;
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const DATA_IMAGE_RE = /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_TABLE_ROWS = 100;
const MAX_CHART_ROWS = 12;

/** Escapes HTML special characters to prevent XSS in text nodes and attributes. */
export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Strict `#RGB`/`#RRGGBB` CSS color sanitizer preventing style injection. */
export function safeCssColor(value: string | undefined, fallback: string): string {
  const trimmed = (value ?? "").trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

/** Strict `http:` / `https:` URL sanitizer preventing `javascript:`/`data:` injection in links. */
export function safeHref(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Strict `data:image/*;base64,...` sanitizer for embedded brand logos. */
export function safeLogoDataUri(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return DATA_IMAGE_RE.test(trimmed) ? trimmed : null;
}

function formatNum(value: number | null | undefined, decimals: number | undefined, unit: string | undefined, locale: BriefLocale): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "–";
  const d = decimals ?? (Number.isInteger(value) ? 0 : 1);
  const formatted = value.toLocaleString(locale === "en" ? "en-US" : "de-DE", {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
  return unit ? `${formatted} ${unit}` : formatted;
}

function formatTimestampBerlin(iso: string, locale: BriefLocale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale === "en" ? "en-GB" : "de-DE", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Europe/Berlin",
    }).format(d);
  } catch {
    return iso;
  }
}

function truncateLabel(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Generates an inline, resolution-independent vector SVG chart for a `CubeResult`.
 * Returns `null` when the chart kind is `"table"` or there are no numeric points to plot.
 */
export function renderBriefSvgChart(
  result: CubeResult,
  chartKind: string | undefined,
  palette: BriefPalette,
  locale: BriefLocale = "de",
): string | null {
  const kind = (chartKind ?? "table").toLowerCase();
  if (kind === "table" || result.columnMeta.length === 0) return null;

  const primary = safeCssColor(palette.primary, "#2563eb");
  const accent = safeCssColor(palette.accent, "#0ea5e9");
  const good = safeCssColor(palette.good, "#16a34a");
  const seriesColors = [primary, accent, good, "#d97706", "#7c3aed", "#dc2626"];

  // KPI card strip (non-SVG semantic HTML rendered directly for crisp typography)
  if (kind === "kpi") {
    const kpis = result.columnMeta.slice(0, 4).map((col, idx) => {
      const val = result.totals[idx] ?? result.rows[0]?.values[idx] ?? null;
      return `<div class="brief-kpi-card"><div class="brief-kpi-label">${escapeHtml(col.label)}</div><div class="brief-kpi-val">${escapeHtml(formatNum(val, col.decimals, col.unit, locale))}</div></div>`;
    });
    return kpis.length > 0 ? `<div class="brief-kpi-strip">${kpis.join("")}</div>` : null;
  }

  const slice = result.rows.slice(0, MAX_CHART_ROWS);
  if (slice.length === 0) return null;

  // Pie / Donut chart (uses first measure column, positive values)
  if (kind === "pie" || kind === "donut") {
    const col = result.columnMeta[0]!;
    const pts = slice
      .map((r) => ({ label: r.label, val: typeof r.values[0] === "number" && r.values[0] > 0 ? r.values[0] : 0 }))
      .filter((p) => p.val > 0);
    const total = pts.reduce((a, b) => a + b.val, 0);
    if (total <= 0) return null;

    const cx = 110;
    const cy = 100;
    const rOuter = 78;
    const rInner = 46;
    let angle = -Math.PI / 2;
    const paths: string[] = [];
    const legend: string[] = [];

    pts.slice(0, 8).forEach((pt, idx) => {
      const frac = pt.val / total;
      const sweep = frac * Math.PI * 2;
      const color = seriesColors[idx % seriesColors.length]!;
      const x1 = cx + rOuter * Math.cos(angle);
      const y1 = cy + rOuter * Math.sin(angle);
      const x2 = cx + rOuter * Math.cos(angle + sweep);
      const y2 = cy + rOuter * Math.sin(angle + sweep);
      const ix1 = cx + rInner * Math.cos(angle + sweep);
      const iy1 = cy + rInner * Math.sin(angle + sweep);
      const ix2 = cx + rInner * Math.cos(angle);
      const iy2 = cy + rInner * Math.sin(angle);
      const largeArc = sweep > Math.PI ? 1 : 0;

      if (pts.length === 1) {
        paths.push(
          `<circle cx="${cx}" cy="${cy}" r="${(rOuter + rInner) / 2}" fill="none" stroke="${color}" stroke-width="${rOuter - rInner}" />`,
        );
      } else {
        paths.push(
          `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rOuter} ${rOuter} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${ix1.toFixed(1)} ${iy1.toFixed(1)} A ${rInner} ${rInner} 0 ${largeArc} 0 ${ix2.toFixed(1)} ${iy2.toFixed(1)} Z" fill="${color}" stroke="#ffffff" stroke-width="1.5" />`,
        );
      }

      const pct = (frac * 100).toFixed(1);
      const ly = 26 + idx * 21;
      legend.push(
        `<rect x="225" y="${ly - 10}" width="10" height="10" rx="2" fill="${color}" />` +
          `<text x="242" y="${ly}" font-size="11" fill="#1f2937">${escapeHtml(truncateLabel(pt.label, 28))} (${pct}% · ${escapeHtml(formatNum(pt.val, col.decimals, col.unit, locale))})</text>`,
      );
      angle += sweep;
    });

    return `<svg class="brief-chart-svg" viewBox="0 0 560 205" role="img" aria-label="${escapeHtml(col.label)}">${paths.join("")}<text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="13" font-weight="700" fill="#111827">${escapeHtml(formatNum(total, col.decimals, col.unit, locale))}</text>${legend.join("")}</svg>`;
  }

  const col = result.columnMeta[0]!;
  const values = slice.map((r) => (typeof r.values[0] === "number" && Number.isFinite(r.values[0]) ? r.values[0] : 0));
  const maxVal = Math.max(...values, 0);
  const minVal = Math.min(...values, 0);
  const span = maxVal - minVal || 1;

  // Line / Area chart
  if (kind === "line" || kind === "area") {
    const w = 640;
    const h = 210;
    const padL = 56;
    const padR = 20;
    const padT = 22;
    const padB = 46;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const step = slice.length > 1 ? plotW / (slice.length - 1) : 0;

    const coords = slice.map((r, i) => {
      const v = values[i]!;
      const x = slice.length === 1 ? padL + plotW / 2 : padL + i * step;
      const y = padT + plotH - ((v - minVal) / span) * plotH;
      return { x, y, v, label: r.label };
    });

    const linePts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const baseY = padT + plotH;
    const areaPts =
      kind === "area" && coords.length > 1
        ? `<polygon points="${padL},${baseY} ${linePts} ${coords[coords.length - 1]!.x.toFixed(1)},${baseY}" fill="${primary}" fill-opacity="0.12" />`
        : "";

    const grid = [0, 0.5, 1]
      .map((f) => {
        const gy = padT + plotH * (1 - f);
        const gv = minVal + span * f;
        return (
          `<line x1="${padL}" y1="${gy.toFixed(1)}" x2="${w - padR}" y2="${gy.toFixed(1)}" stroke="#e5e7eb" stroke-width="1" />` +
          `<text x="${padL - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="#6b7280">${escapeHtml(formatNum(gv, col.decimals, undefined, locale))}</text>`
        );
      })
      .join("");

    const dots = coords
      .map(
        (c) =>
          `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.5" fill="${primary}" stroke="#ffffff" stroke-width="1.5" />` +
          `<text x="${c.x.toFixed(1)}" y="${(c.y - 8).toFixed(1)}" text-anchor="middle" font-size="9.5" fill="#374151">${escapeHtml(formatNum(c.v, col.decimals, undefined, locale))}</text>`,
      )
      .join("");

    const labelEvery = slice.length > 7 ? 2 : 1;
    const xLabels = coords
      .map((c, i) =>
        i % labelEvery === 0 || i === coords.length - 1
          ? `<text x="${c.x.toFixed(1)}" y="${h - 14}" text-anchor="middle" font-size="10" fill="#4b5563">${escapeHtml(truncateLabel(c.label, 12))}</text>`
          : "",
      )
      .join("");

    return `<svg class="brief-chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeHtml(col.label)}">${grid}${areaPts}<polyline fill="none" stroke="${primary}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${linePts}" />${dots}${xLabels}</svg>`;
  }

  // Default: Horizontal Bar Chart (works reliably for long German labels & print widths!)
  const w = 640;
  const rowH = 24;
  const padT = 12;
  const padB = 12;
  const labelW = 190;
  const valW = 86;
  const barMaxW = w - labelW - valW - 16;
  const h = padT + padB + slice.length * rowH;
  const maxAbs = Math.max(...values.map((v) => Math.abs(v)), 1);

  const bars = slice
    .map((r, i) => {
      const v = values[i]!;
      const y = padT + i * rowH;
      const bw = Math.max(2, (Math.abs(v) / maxAbs) * barMaxW);
      const fill = v < 0 ? "#dc2626" : primary;
      return (
        `<text x="${labelW - 10}" y="${y + 15}" text-anchor="end" font-size="11" fill="#1f2937">${escapeHtml(truncateLabel(r.label, 28))}</text>` +
        `<rect x="${labelW}" y="${y + 4}" width="${bw.toFixed(1)}" height="14" rx="3" fill="${fill}" />` +
        `<text x="${(labelW + bw + 8).toFixed(1)}" y="${y + 15}" font-size="10.5" font-weight="600" fill="#111827">${escapeHtml(formatNum(v, col.decimals, col.unit, locale))}</text>`
      );
    })
    .join("");

  return `<svg class="brief-chart-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeHtml(col.label)}">${bars}</svg>`;
}

function renderDataTableHtml(result: CubeResult, locale: BriefLocale): string {
  const rowHeader =
    result.rowFields.map((f) => f.label).join(" / ") || (locale === "en" ? "Category" : "Kategorie");
  const totalLabel = locale === "en" ? "Total" : "Gesamt";
  const shownRows = result.rows.slice(0, MAX_TABLE_ROWS);
  const truncatedCount = Math.max(0, result.rows.length - shownRows.length);

  const headCells = [
    `<th class="col-label">${escapeHtml(rowHeader)}</th>`,
    ...result.columnMeta.map((c) => `<th class="col-num">${escapeHtml(c.label)}</th>`),
  ].join("");

  const bodyRows = shownRows
    .map((r) => {
      const indent = r.depths && r.depths.length > 0 ? Math.min(4, Math.max(0, r.depths[r.depths.length - 1] ?? 0)) : 0;
      const cells = r.values
        .map((val, idx) => {
          const meta = result.columnMeta[idx];
          return `<td class="col-num">${escapeHtml(formatNum(val, r.decimals ?? meta?.decimals, r.unit ?? meta?.unit, locale))}</td>`;
        })
        .join("");
      const cls = r.calculated ? ' class="row-calc"' : "";
      const pad = indent > 0 ? ` style="padding-left:${12 + indent * 14}px"` : "";
      return `<tr${cls}><td class="col-label"${pad}>${escapeHtml(r.label)}</td>${cells}</tr>`;
    })
    .join("");

  const hasTotals = result.show?.totalRow !== false && result.totals.some((v) => v !== null && v !== undefined);
  const foot = hasTotals
    ? `<tfoot><tr><td class="col-label">${escapeHtml(totalLabel)}</td>${result.totals
        .map((val, idx) => {
          const meta = result.columnMeta[idx];
          return `<td class="col-num">${escapeHtml(formatNum(val, meta?.decimals, meta?.unit, locale))}</td>`;
        })
        .join("")}</tr></tfoot>`
    : "";

  const truncNote =
    truncatedCount > 0
      ? `<p class="brief-note">${escapeHtml(
          locale === "en"
            ? `${truncatedCount} additional rows omitted in print summary.`
            : `${truncatedCount} weitere Zeilen in der Druckansicht gekürzt.`,
        )}</p>`
      : "";

  return `<div class="brief-table-wrap"><table class="brief-table"><thead><tr>${headCells}</tr></thead><tbody>${bodyRows}</tbody>${foot}</table></div>${truncNote}`;
}

/**
 * Renders a complete, self-contained, white-label branded Executive Brief HTML document.
 * Contains zero `<script>` tags and works cleanly offline or via Browser Print → Save as PDF.
 */
export function renderExecutiveBriefHtml(opts: ExecutiveBriefOptions): string {
  const locale: BriefLocale = opts.locale === "en" ? "en" : "de";
  const primary = safeCssColor(opts.palette.primary, "#2563eb");
  const accent = safeCssColor(opts.palette.accent, "#0ea5e9");
  const good = safeCssColor(opts.palette.good, "#16a34a");
  const logoUri = safeLogoDataUri(opts.brand.logoDataUri);
  const safeSource = safeHref(opts.sourceUrl);
  const generatedLabel = formatTimestampBerlin(opts.generatedAtIso, locale);

  const labels =
    locale === "en"
      ? {
          badge: opts.kind === "dashboard" ? "Executive Dashboard Brief" : "Executive Report Brief",
          generated: "Generated",
          filters: "Active filters",
          openLive: "Open live view",
          noData: "No data rows available.",
          unavailable: "Section unavailable",
          sectionsCount: `${opts.sections.length} section${opts.sections.length === 1 ? "" : "s"}`,
          printTip: "Tip: Use File → Print (Ctrl/Cmd+P) to save as PDF.",
        }
      : {
          badge: opts.kind === "dashboard" ? "Executive Dashboard-Briefing" : "Executive Report-Briefing",
          generated: "Erstellt am",
          filters: "Aktive Filter",
          openLive: "Live-Ansicht öffnen",
          noData: "Keine Datenzeilen vorhanden.",
          unavailable: "Abschnitt nicht verfügbar",
          sectionsCount: `${opts.sections.length} ${opts.sections.length === 1 ? "Abschnitt" : "Abschnitte"}`,
          printTip: "Tipp: Über Drucken (Strg/Cmd+P) direkt als PDF speichern.",
        };

  const renderedSections = opts.sections
    .map((sec) => {
      const secHref = safeHref(sec.reportUrl);
      const heading = secHref
        ? `<a href="${escapeHtml(secHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(sec.title)}</a>`
        : escapeHtml(sec.title);
      const desc = sec.description ? `<p class="brief-sec-desc">${escapeHtml(sec.description)}</p>` : "";
      const pageLine = sec.pageLine ? `<p class="brief-sec-meta">${escapeHtml(sec.pageLine)}</p>` : "";

      let body = "";
      if (sec.error) {
        body = `<p class="brief-err">${escapeHtml(sec.error)}</p>`;
      } else if (!sec.result) {
        body = `<p class="brief-note">${escapeHtml(labels.unavailable)}</p>`;
      } else if (sec.result.rows.length === 0 && sec.result.totals.every((t) => t === null)) {
        body = `<p class="brief-note">${escapeHtml(labels.noData)}</p>`;
      } else {
        const chartHtml = renderBriefSvgChart(sec.result, sec.chartKind, { primary, accent, good }, locale);
        const tableHtml = renderDataTableHtml(sec.result, locale);
        body = `${chartHtml ? `<div class="brief-chart-box">${chartHtml}</div>` : ""}${tableHtml}`;
      }

      return `<section class="brief-section"><div class="brief-sec-head"><h2>${heading}</h2>${desc}${pageLine}</div>${body}</section>`;
    })
    .join("\n");

  const filterBanner = opts.filterSummary
    ? `<div class="brief-filter-banner"><strong>${escapeHtml(labels.filters)}:</strong> ${escapeHtml(opts.filterSummary)}</div>`
    : "";

  const footerBits = [
    opts.brand.copyright || opts.brand.name,
    opts.brand.supportEmail ? opts.brand.supportEmail : "",
    `${labels.generated}: ${generatedLabel} (Europe/Berlin)`,
  ].filter(Boolean);

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${escapeHtml(opts.title)} · ${escapeHtml(opts.brand.name)}</title>
<style>
  :root {
    --b-primary: ${primary};
    --b-accent: ${accent};
    --b-good: ${good};
    --b-ink: #111827;
    --b-ink-2: #4b5563;
    --b-line: #e5e7eb;
    --b-surface: #f9fafb;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #f3f4f6;
    color: var(--b-ink);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    font-size: 13.5px;
    line-height: 1.5;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .brief-page {
    max-width: 960px;
    margin: 24px auto;
    background: #ffffff;
    border: 1px solid var(--b-line);
    border-radius: 12px;
    box-shadow: 0 4px 24px rgba(17, 24, 39, 0.06);
    overflow: hidden;
  }
  .brief-topbar {
    height: 6px;
    background: linear-gradient(90deg, var(--b-primary), var(--b-accent));
  }
  .brief-header {
    padding: 28px 32px 20px;
    border-bottom: 1px solid var(--b-line);
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 20px;
    flex-wrap: wrap;
  }
  .brief-brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 10px;
  }
  .brief-logo {
    width: 28px;
    height: 28px;
    object-fit: contain;
    border-radius: 6px;
  }
  .brief-brand-name {
    font-size: 13px;
    font-weight: 700;
    color: var(--b-ink);
    letter-spacing: -0.01em;
  }
  .brief-badge {
    display: inline-block;
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: #eff6ff;
    color: var(--b-primary);
    border: 1px solid #dbeafe;
  }
  .brief-header h1 {
    margin: 0;
    font-size: 24px;
    line-height: 1.25;
    letter-spacing: -0.02em;
    color: var(--b-ink);
  }
  .brief-lede {
    margin: 6px 0 0;
    color: var(--b-ink-2);
    max-width: 68ch;
  }
  .brief-meta {
    text-align: right;
    font-size: 12px;
    color: var(--b-ink-2);
    white-space: nowrap;
  }
  .brief-meta a {
    color: var(--b-primary);
    text-decoration: none;
    font-weight: 600;
  }
  .brief-meta a:hover { text-decoration: underline; }
  .brief-tip {
    margin-top: 8px;
    font-size: 11.5px;
    color: #6b7280;
  }
  .brief-filter-banner {
    margin: 16px 32px 0;
    padding: 10px 14px;
    background: var(--b-surface);
    border: 1px solid var(--b-line);
    border-left: 3px solid var(--b-primary);
    border-radius: 8px;
    font-size: 12.5px;
    color: var(--b-ink);
  }
  .brief-body {
    padding: 20px 32px 28px;
    display: flex;
    flex-direction: column;
    gap: 24px;
  }
  .brief-section {
    border: 1px solid var(--b-line);
    border-radius: 10px;
    padding: 18px 20px;
    background: #ffffff;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .brief-sec-head h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    color: var(--b-ink);
  }
  .brief-sec-head h2 a { color: inherit; text-decoration: none; }
  .brief-sec-head h2 a:hover { color: var(--b-primary); text-decoration: underline; }
  .brief-sec-desc { margin: 4px 0 0; font-size: 12.5px; color: var(--b-ink-2); }
  .brief-sec-meta { margin: 4px 0 0; font-size: 11.5px; color: #6b7280; }
  .brief-chart-box {
    margin: 14px 0 12px;
    padding: 10px;
    background: var(--b-surface);
    border: 1px solid var(--b-line);
    border-radius: 8px;
  }
  .brief-chart-svg {
    display: block;
    width: 100%;
    height: auto;
    max-height: 280px;
  }
  .brief-kpi-strip {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 10px;
  }
  .brief-kpi-card {
    background: #ffffff;
    border: 1px solid var(--b-line);
    border-top: 3px solid var(--b-primary);
    border-radius: 8px;
    padding: 12px 14px;
  }
  .brief-kpi-label { font-size: 11.5px; color: var(--b-ink-2); font-weight: 600; }
  .brief-kpi-val { font-size: 22px; font-weight: 700; color: var(--b-ink); margin-top: 4px; font-variant-numeric: tabular-nums; }
  .brief-table-wrap { margin-top: 12px; overflow-x: auto; }
  .brief-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
    font-variant-numeric: tabular-nums;
  }
  .brief-table th, .brief-table td {
    padding: 7px 10px;
    border-bottom: 1px solid var(--b-line);
    text-align: left;
  }
  .brief-table thead th {
    background: var(--b-surface);
    color: var(--b-ink-2);
    font-size: 11.5px;
    font-weight: 700;
    border-bottom: 2px solid var(--b-line);
  }
  .brief-table .col-num { text-align: right; white-space: nowrap; }
  .brief-table tfoot td {
    font-weight: 700;
    border-top: 2px solid #d1d5db;
    border-bottom: 0;
    background: var(--b-surface);
  }
  .brief-table .row-calc td { font-style: italic; color: var(--b-ink-2); }
  .brief-note { margin: 10px 0 0; font-size: 12px; color: #6b7280; }
  .brief-err { margin: 10px 0 0; font-size: 12.5px; color: #b91c1c; }
  .brief-footer {
    padding: 14px 32px;
    border-top: 1px solid var(--b-line);
    background: var(--b-surface);
    font-size: 11.5px;
    color: #6b7280;
    display: flex;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  @media print {
    html, body { background: #ffffff; }
    .brief-page {
      margin: 0;
      max-width: none;
      border: 0;
      border-radius: 0;
      box-shadow: none;
    }
    .brief-tip { display: none; }
    .brief-header { padding: 14px 0 12px; }
    .brief-filter-banner { margin: 10px 0 0; }
    .brief-body { padding: 14px 0; gap: 16px; }
    .brief-footer { padding: 10px 0 0; background: #ffffff; }
  }
</style>
</head>
<body>
  <article class="brief-page">
    <div class="brief-topbar"></div>
    <header class="brief-header">
      <div>
        <div class="brief-brand">
          ${logoUri ? `<img class="brief-logo" src="${logoUri}" alt="" />` : ""}
          <span class="brief-brand-name">${escapeHtml(opts.brand.name)}</span>
          <span class="brief-badge">${escapeHtml(labels.badge)}</span>
        </div>
        <h1>${escapeHtml(opts.title)}</h1>
        ${opts.description ? `<p class="brief-lede">${escapeHtml(opts.description)}</p>` : ""}
      </div>
      <div class="brief-meta">
        <div>${escapeHtml(labels.generated)}: <strong>${escapeHtml(generatedLabel)}</strong></div>
        <div>${escapeHtml(labels.sectionsCount)}</div>
        ${safeSource ? `<div style="margin-top:4px"><a href="${escapeHtml(safeSource)}">${escapeHtml(labels.openLive)} →</a></div>` : ""}
        <div class="brief-tip">${escapeHtml(labels.printTip)}</div>
      </div>
    </header>
    ${filterBanner}
    <main class="brief-body">
      ${renderedSections}
    </main>
    <footer class="brief-footer">
      <span>${escapeHtml(footerBits.join(" · "))}</span>
    </footer>
  </article>
</body>
</html>`;
}

/**
 * Renders an email-client-safe (table layout + inline styles, zero `<script>`) HTML body
 * for scheduled report digests & threshold alerts (`multipart/alternative`).
 */
export function renderAlertEmailHtml(opts: AlertEmailHtmlOptions): string {
  const accent = safeCssColor(opts.accentColor, opts.kind === "threshold" ? "#d93025" : "#2563eb");
  const safeUrl = safeHref(opts.reportUrl);
  const badgeText = opts.kind === "threshold" ? "Schwellwert-Alarm" : "Report-Digest";
  const badgeBg = opts.kind === "threshold" ? "#fef2f2" : "#eff6ff";
  const badgeFg = opts.kind === "threshold" ? "#b91c1c" : accent;

  const rowTrs = opts.rows
    .slice(0, 6)
    .map(
      (r) =>
        `<tr>` +
        `<td style="padding:7px 10px;border-bottom:1px solid #e5e7eb;font-size:13px;color:#1f2937;">${escapeHtml(r.label)}</td>` +
        `<td style="padding:7px 10px;border-bottom:1px solid #e5e7eb;font-size:13px;font-weight:600;color:#111827;text-align:right;white-space:nowrap;">${escapeHtml(r.value)}</td>` +
        `</tr>`,
    )
    .join("");

  const tableBlock =
    rowTrs.length > 0
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:16px 0 18px;border:1px solid #e5e7eb;border-radius:6px;">` +
        `<thead><tr style="background:#f9fafb;"><th style="padding:7px 10px;text-align:left;font-size:11.5px;color:#4b5563;border-bottom:1px solid #e5e7eb;">Auszug</th><th style="padding:7px 10px;text-align:right;font-size:11.5px;color:#4b5563;border-bottom:1px solid #e5e7eb;">Wert</th></tr></thead>` +
        `<tbody>${rowTrs}</tbody></table>`
      : "";

  const ctaBlock = safeUrl
    ? `<div style="margin:20px 0 8px;"><a href="${escapeHtml(safeUrl)}" style="display:inline-block;padding:10px 18px;background:${accent};color:#ffffff;text-decoration:none;border-radius:6px;font-size:13.5px;font-weight:600;">Report im Cockpit öffnen →</a></div>`
    : "";

  return `<!DOCTYPE html>
<html lang="de">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#111827;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:620px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;">
    <tr><td style="height:5px;background:${accent};font-size:0;line-height:0;">&nbsp;</td></tr>
    <tr>
      <td style="padding:22px 26px;">
        <div style="margin-bottom:10px;">
          <span style="font-size:12.5px;font-weight:700;color:#111827;">${escapeHtml(opts.brandName)}</span>
          <span style="display:inline-block;margin-left:8px;padding:2px 8px;border-radius:999px;background:${badgeBg};color:${badgeFg};font-size:11px;font-weight:600;">${escapeHtml(badgeText)}</span>
        </div>
        <h1 style="margin:0 0 6px;font-size:20px;line-height:1.3;color:#111827;">${escapeHtml(opts.ruleName)}</h1>
        <p style="margin:0 0 16px;font-size:13px;color:#4b5563;">Report: <strong>${escapeHtml(opts.reportTitle)}</strong></p>

        <div style="padding:14px 16px;background:#f9fafb;border:1px solid #e5e7eb;border-left:4px solid ${accent};border-radius:6px;">
          <div style="font-size:11.5px;font-weight:600;color:#4b5563;">${escapeHtml(opts.measureLabel)}${opts.rowLabel ? ` · ${escapeHtml(opts.rowLabel)}` : ""}</div>
          <div style="font-size:26px;font-weight:700;color:#111827;margin-top:2px;">${escapeHtml(opts.formattedValue)}</div>
          ${opts.conditionText ? `<div style="font-size:12px;color:#6b7280;margin-top:4px;">${escapeHtml(opts.conditionText)}</div>` : ""}
        </div>

        ${tableBlock}
        ${ctaBlock}
      </td>
    </tr>
    <tr>
      <td style="padding:12px 26px;background:#f9fafb;border-top:1px solid #e5e7eb;font-size:11.5px;color:#6b7280;">
        ${escapeHtml(opts.copyright || opts.brandName)} · ${escapeHtml(opts.timestampIso)}
      </td>
    </tr>
  </table>
</body>
</html>`;
}
