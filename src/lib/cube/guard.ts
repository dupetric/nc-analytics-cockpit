import { getCube } from "./cubes";
import { cubeQueryError, parseQuerySpec } from "./query";
import { knownCubeList, validateCubeQuery } from "./run";

/**
 * Publish-guard for `<QueryCube cube="…" query="…" />` blocks.
 *
 * Pure (no Next/next-mdx-remote dependency) so the editor validate.ts can use it
 * inside the server compile pass AND scripts/debugging can run it standalone.
 *
 * Security model: the guard never evaluates anything. It only (a) extracts the
 * two props the block is allowed to carry and (b) runs the same sandbox
 * pipeline as the rendering widget (`validateCubeQuery` → parseMdx + executeMdx,
 * schema-scoped, no SQL/JS). Anything that is not a literal cube id + MDX query
 * is rejected with a German message.
 */

/** Literal `name=…` attribute value (double or single quoted) from a tag body. */
function attr(body: string, name: string): string | undefined {
  const am = new RegExp(`\\b${name}\\s*=\\s*("[^"]*"|'[^']*')`).exec(body);
  if (!am) return undefined;
  return am[1].slice(1, -1);
}

/** Inline/fence-cleaned list of { cube, query } per `<QueryCube … />`. */
export function queryCubeProps(source: string): Array<{ cube?: string; query?: string; spec?: string }> {
  const cleaned = source
    // fenced code blocks
    .replace(/```[\s\S]*?```/g, " ")
    // inline code
    .replace(/`[^`]*`/g, " ");

  const props: Array<{ cube?: string; query?: string; spec?: string }> = [];
  const re = /<QueryCube\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const body = m[1] ?? "";
    props.push({ cube: attr(body, "cube"), query: attr(body, "query"), spec: attr(body, "spec") });
  }
  return props;
}

/** German error for the first invalid QueryCube query, or null when all are valid. */
export function queryCubeErrors(source: string): string | null {
  for (const p of queryCubeProps(source)) {
    if (p.cube === undefined || p.cube === "") {
      return 'Ein „QueryCube“ ohne „cube=…“ (z. B. cube="tickets") ist nicht erlaubt.';
    }
    // Report builder: structured query in `spec` (JSON), checked against the cube schema.
    // That includes the report's own calculated measures: `cubeQueryError` parses their
    // formulas with the same sandboxed parser as the cube's and returns a message
    // (it never throws), so a broken or circular formula cannot be published.
    if (p.spec !== undefined && p.spec !== "") {
      const cube = getCube(p.cube);
      if (!cube) return `Unbekannter Cube „[${p.cube}]“. Bekannte Cubes: ${knownCubeList()}.`;
      const parsed = parseQuerySpec(p.spec, { allowV2: true });
      const err = parsed.ok ? cubeQueryError(cube, parsed.query) : parsed.error;
      if (err) return `Ungültige Abfrage in „QueryCube cube=${p.cube}“: ${err}`;
      continue;
    }
    if (p.query === undefined || p.query === "") {
      return 'Ein „QueryCube“ ohne „query=…“ (die MDX-Abfrage) ist nicht erlaubt.';
    }
    const err = validateCubeQuery(p.cube, p.query);
    if (err) return `Ungültige Cube-Query in „QueryCube cube=${p.cube}“: ${err}`;
  }
  return null;
}
