/**
 * MDX-subset parser for cube queries (eazyBI-inspired).
 *
 * Supported grammar (the safe core; everything else is rejected):
 *
 *   SELECT [NON EMPTY] {Measures.a, Measures.b} ON COLUMNS
 *        , [NON EMPTY] {[Dim].Members | [Dim].[m1], [Dim].[m2]} ON ROWS
 *   FROM [cubeId]
 *   [WHERE [Dim].[member]]
 *
 * - `ON COLUMNS` / `ON ROWS` may appear in either order; `ON ROWS` is optional
 *   (then the result is a single "Gesamt" row over all facts).
 * - `NON EMPTY` is tolerated and ignored.
 * - This is a declarative parser: it never evaluates code, only turns the text
 *   into a typed query. Unknown tokens, unknown cube/dimension/measure/member
 *   names are rejected – the evaluator (`eval.ts`) is the second layer.
 */

export class MdxQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MdxQueryError";
  }
}

/** Sentinel for a query without `ON ROWS` → one "Gesamt" row over all facts. */
export const ALL_ROWS_DIM = "<alle>";

export interface MdxRowSpec {
  /** Dimension key or ALL_ROWS_DIM. */
  dim: string;
  /** `[Dim].Members` wildcard → all members. */
  all: boolean;
  /** Explicit member ids (when not `all`). */
  members?: string[];
}

export interface MdxQuery {
  cube: string;
  /** Measure keys on the COLUMNS axis. */
  measures: string[];
  rows: MdxRowSpec;
  /** Optional single-member WHERE filter (dimension attribute). */
  where?: { dim: string; member: string };
}

const MAX_LEN = 2000;
// Characters that never belong in a cube query – defense in depth so the text
// can never smuggle code past the declarative parser.
const FORBIDDEN = /[<>\x60;|$]/;
// ASCII control characters except \n and \t.
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

function stripNonEmpty(s: string): string {
  return s.replace(/\bNON\s+EMPTY\b/gi, "");
}

/** Splits a brace group or single reference on top-level commas. */
function splitRefs(raw: string): string[] {
  const s = raw.trim();
  if (s.startsWith("{")) {
    if (!s.endsWith("}")) throw new MdxQueryError("Öffnende Klammer „{“ wird nicht geschlossen.");
    return s.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean);
  }
  if (s.includes("{") || s.includes("}")) throw new MdxQueryError("Ungültige Klammerung.");
  return s ? [s] : [];
}

type Ref =
  | { kind: "measure"; key: string }
  | { kind: "dimMember"; dim: string; member: string }
  | { kind: "dimMembers"; dim: string };

function parseRef(raw: string): Ref {
  const item = raw.trim();
  let m = /^Measures\s*\.\s*(?:\[\s*([^\]]+?)\s*\]|([A-Za-z0-9_]+))$/i.exec(item);
  if (m) return { kind: "measure", key: (m[1] ?? m[2]) as string };
  m = /^\[\s*([^\]]+?)\s*\]\s*\.\s*Members$/i.exec(item);
  if (m) return { kind: "dimMembers", dim: m[1].trim() };
  m = /^\[\s*([^\]]+?)\s*\]\s*\.\s*\[\s*([^\]]+?)\s*\]$/i.exec(item);
  if (m) return { kind: "dimMember", dim: m[1].trim(), member: m[2].trim() };
  throw new MdxQueryError(`Unbekannte Referenz „${raw.trim()}“.`);
}

/** Parses the COLUMNS axis → measure keys. */
function parseColumns(raw: string): string[] {
  const refs = splitRefs(stripNonEmpty(raw).trim()).map(parseRef);
  const keys: string[] = [];
  for (const r of refs) {
    if (r.kind === "measure") keys.push(r.key);
    else throw new MdxQueryError("in ON COLUMNS sind nur „{Measures.…}“ erlaubt.");
  }
  if (!keys.length) throw new MdxQueryError("Keine Measures in ON COLUMNS angegeben.");
  return keys;
}

/** Parses the ROWS axis → row spec. */
function parseRows(raw: string): MdxRowSpec {
  const body = stripNonEmpty(raw).trim();
  if (body.startsWith("{")) {
    const inner = body.slice(1, -1);
    if (!body.endsWith("}")) throw new MdxQueryError("Öffnende Klammer „{“ wird nicht geschlossen.");
    const items = inner.split(",").map((x) => x.trim()).filter(Boolean);
    if (!items.length) throw new MdxQueryError("ON ROWS enthält keine Mitglieder.");
    const refs = items.map(parseRef);
    if (refs.some((r) => r.kind === "measure")) throw new MdxQueryError("in ON ROWS sind nur Dimensionen erlaubt (keine Measures).");
    const first = refs[0];
    if (first!.kind === "dimMembers") {
      if (refs.length > 1) throw new MdxQueryError("„.Members“ darf nicht mit anderen Mitgliedern kombiniert werden.");
      return { dim: first.dim, all: true };
    }
    const dims = new Set(refs.map((r) => (r.kind === "dimMember" ? r.dim : null)));
    if (dims.size !== 1) throw new MdxQueryError("ON ROWS müssen Mitglieder derselben Dimension sein.");
    return {
      dim: first!.kind === "dimMember" ? first.dim : "",
      all: false,
      members: refs.map((r) => (r.kind === "dimMember" ? r.member : "")),
    };
  }
  const ref = parseRef(body);
  if (ref.kind === "measure") throw new MdxQueryError("in ON ROWS sind nur Dimensionen erlaubt (keine Measures).");
  if (ref.kind === "dimMembers") return { dim: ref.dim, all: true };
  return { dim: ref.dim, all: false, members: [ref.member] };
}

function requireBalanced(src: string, openChar: string, closeChar: string, what: string): void {
  let depth = 0;
  for (const ch of src) {
    if (ch === openChar) depth++;
    else if (ch === closeChar) depth--;
    if (depth < 0) throw new MdxQueryError(`Unerwartetes „${closeChar}“.`);
  }
  if (depth !== 0) throw new MdxQueryError(`Nicht ausgeglichene ${what}.`);
}

/**
 * Parses cube-query text into a typed, schema-independent query object.
 *
 * The grammar is CLOSED: after the mandatory leading `SELECT`, zero or two
 * axes (`ON COLUMNS` then optional `ON ROWS`, either order), exactly one
 * `FROM [cubeId]` and an optional trailing `WHERE [dim].[member]` – and
 * NOTHING else. Everything from the start of the string to the end is
 * consumed by the parse: leading junk, stray tokens between an axis and
 * `FROM`, duplicate axes, misplaced/before-`FROM` `WHERE`, extra `FROM`s and
 * trailing text are all rejected (German `MdxQueryError`).
 */
export function parseMdx(source: string): MdxQuery {
  if (typeof source !== "string" || source.length === 0) throw new MdxQueryError("Leere Cube-Query.");
  if (source.length > MAX_LEN) throw new MdxQueryError(`Cube-Query zu lang (max. ${MAX_LEN} Zeichen).`);
  if (FORBIDDEN.test(source)) throw new MdxQueryError("Die Cube-Query enthält nicht erlaubte Zeichen.");
  if (CONTROL.test(source)) throw new MdxQueryError("Die Cube-Query enthält ungültige Steuerzeichen.");
  requireBalanced(source, "[", "]", "eckige Klammern");
  requireBalanced(source, "{", "}", "geschweifte Klammern");
  requireBalanced(source, "(", ")", "runde Klammern");

  // Anchored at the START: only leading whitespace, then SELECT. This rejects
  // any leading junk ("garbage SELECT …", "WHERE … FROM …" etc.).
  const sel = /^\s*SELECT\b/i.exec(source);
  if (!sel) throw new MdxQueryError("Eine Cube-Query beginnt mit „SELECT“. („FROM [cube]“ direkt ist nicht möglich.)");

  const up = source.toUpperCase();
  const col = up.indexOf("ON COLUMNS");
  const row = up.indexOf("ON ROWS");

  let measures: string[] | null = null;
  let rows: MdxRowSpec | null = null;

  const blockStart = sel.index + sel[0].length;
  const axes: Array<{ kw: string; idx: number }> = [];
  if (col >= 0) axes.push({ kw: "ON COLUMNS", idx: col });
  if (row >= 0) axes.push({ kw: "ON ROWS", idx: row });
  axes.sort((a, b) => a.idx - b.idx);

  let prev = blockStart;
  for (const a of axes) {
    if (a.idx < blockStart) throw new MdxQueryError("„SELECT“ muss vor den Achsen stehen.");
    const spec = source
      .slice(prev, a.idx)
      .trim()
      .replace(/^,+/, "")
      .replace(/,\s*$/, "")
      .trim();
    if (a.kw === "ON COLUMNS") measures = parseColumns(spec);
    else rows = parseRows(spec);
    prev = a.idx + a.kw.length;
  }

  if (!measures) throw new MdxQueryError("„ON COLUMNS“ mit mindestens einem Measure fehlt.");

  // Closed grammar at the END: after the last axis only exactly
  // `FROM [cubeId]` followed by an optional `WHERE [dim].[member]`
  // may remain – nothing else. Anchored `$` rejects trailing junk, extra
  // axes/keywords, a before-FROM `WHERE`, and any stray tokens. This is the
  // same error the old code produced when FROM was missing entirely.
  const tail = source.slice(prev).trim();
  const tailRe =
    /^(FROM\s*\[\s*([A-Za-z0-9_-]+)\s*\](?:\s+WHERE\s*\[\s*([^\]]+?)\s*\]\s*\.\s*\[\s*([^\]]+?)\s*\])?)\s*$/i;
  const tailM = tailRe.exec(tail);
  if (!tailM) {
    if (/\bFROM\s*\[/i.test(tail)) {
      throw new MdxQueryError("Nach den Achsen ist nur „FROM [cubeId]“ (optional mit „WHERE [dim].[member]“) erlaubt.");
    }
    throw new MdxQueryError("„FROM [cubeId]“ fehlt – z. B. FROM [tickets].");
  }
  const cube = tailM[2];
  const where = tailM[3] !== undefined ? { dim: tailM[3].trim(), member: tailM[4].trim() } : undefined;

  return { cube, measures, rows: rows ?? { dim: ALL_ROWS_DIM, all: true }, where };
}
