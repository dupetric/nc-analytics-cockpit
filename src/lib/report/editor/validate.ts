import { compileMDX } from "next-mdx-remote/rsc";
import { ensureCubes } from "@/lib/cube/definition-store";
import { queryCubeErrors } from "@/lib/cube/guard";
import { querySqlErrors } from "@/lib/sql/guard";
import { mdReportComponents } from "@/lib/report/mdx/allowlist";

/**
 * Issue #3 – allowlist validation for editor-authored MDX.
 *
 * `compileMDX` alone does not catch a `<GarstigeKomponente />`: the unknown
 * component is only detected at render time (which then 500s the view). So on
 * top of the server compile we scan the source for JSX tags that are not in the
 * existing widget allowlist (`src/lib/report/mdx/allowlist.tsx`).
 *
 * Why a tag scan and not a remark AST: unknown components crash for the
 * capitalized (component) names only. Lowercase tags are either plain HTML
 * (rendered harmless) or deny-listed to nothing (`script`, `iframe`, `img`,
 * `form`, …) – those are already safe and are not flagged here. This keeps the
 * check deterministic and free of extra parsing dependencies in the bundle.
 */

/** Capitalized allowlist keys = the rendered widgets (e.g. KpiBand, Chart). */
const WIDGET_NAMES: ReadonlySet<string> = new Set(
  Object.keys(mdReportComponents).filter((k) => /^[A-Z]/.test(k)),
);

/**
 * All capitalized JSX element names in `source` that are not in the widget
 * allowlist. Code fences and inline code are ignored so a report may talk about
 * `<Foo>` in a doc or example without being rejected.
 */
export function unknownJsxNames(source: string): string[] {
  const cleaned = source
    // fenced code blocks
    .replace(/```[\s\S]*?```/g, " ")
    // inline code
    .replace(/`[^`]*`/g, " ");

  const names = new Set<string>();
  const re = /<([A-Z][A-Za-z0-9$_]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) names.add(m[1]);

  return [...names].filter((n) => !WIDGET_NAMES.has(n)).sort();
}

/**
 * Full check for a report that is about to be rendered/published: server compile
 * plus the allowlist pass. Returns a German, short error message, or null when
 * the report is safe to render. Used by the publish guard AND by the view +
 * preview pages (so a report that was broken before this guard can never 500).
 */
export async function renderReportError(source: string): Promise<string | null> {
  try {
    await compileMDX({ source, components: mdReportComponents });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const first = raw.split("\n").map((s) => s.trim()).find(Boolean) ?? "Unbekannter Fehler";
    return first.length > 200 ? first.slice(0, 200) + "…" : first;
  }
  const unknown = unknownJsxNames(source);
  if (unknown.length > 0) {
    return `Nicht erlaubte Bausteine: ${unknown.join(", ")}.`;
  }
  // every cube query must fit its cube (unknown measure, dimension, filter value)
  await ensureCubes();
  const cubeErr = queryCubeErrors(source);
  if (cubeErr) return cubeErr;
  // every SQL query must pass the read-only ClickHouse SQL guard
  return querySqlErrors(source);
}
