/**
 * Pure SQL safety validator & `<QuerySql … />` MDX serialization/guard.
 *
 * Defense-in-depth layer sitting IN FRONT OF ClickHouse 24.8's own engine-level
 * sandbox (`readonly = 1 CONST`, deny-by-default RBAC, `SQL SECURITY DEFINER`
 * views, and immutable per-team Row Policies). Never rely on this module alone;
 * ClickHouse enforces the hard security boundary.
 *
 * PURE module: no `fs`, no `server-only`, importable in client, server & scripts.
 */

import { axisOptionsFrom, chartKindOf, seriesStylesFrom, type AxisOptions, type ChartKind, type SeriesStyles } from "@/lib/report/editor/builder/spec";

export const MAX_SQL_LENGTH = 65_536;

type Token =
  | { kind: "word"; value: string; upper: string }
  | { kind: "quoted"; value: string }
  | { kind: "string"; value: string }
  | { kind: "punct"; value: string; pos: number };

function isIdentChar(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
}

function unquoteIdentifier(quoted: string): string {
  if (quoted.length < 2) return "";
  const quote = quoted[0]!;
  const inner = quoted.slice(1, -1);
  if (quote === '"') return inner.replace(/""/g, '"').replace(/\\"/g, '"');
  if (quote === "`") return inner.replace(/``/g, "`").replace(/\\`/g, "`");
  return inner;
}

/**
 * Dangerous ClickHouse table / external / introspection functions blocked at the
 * lexical layer in addition to ClickHouse RBAC and `<remote_url_allow_hosts/>`.
 */
const BLOCKED_FUNCTIONS = new Set([
  "url",
  "urlcluster",
  "file",
  "filecluster",
  "s3",
  "s3cluster",
  "remote",
  "remotesecure",
  "cluster",
  "clusterallreplicas",
  "hdfs",
  "hdfscluster",
  "jdbc",
  "odbc",
  "mysql",
  "postgresql",
  "mongodb",
  "redis",
  "sqlite",
  "executable",
  "executablepool",
  "input",
  "fuzzquery",
  "azureblobstorage",
  "azureblobstoragecluster",
  "iceberg",
  "icebergs3",
  "icebergs3cluster",
  "deltalake",
  "hudi",
  "gcs",
  "cosn",
  "oss",
  "dictionary",
  "generaterandom",
  "addressToLine".toLowerCase(),
  "addressToLineWithInlines".toLowerCase(),
  "addressToSymbol".toLowerCase(),
  "demangle",
  "sleep",
  "sleepeachrow",
]);

/** Tokenizes SQL cleanly while handling strings, quoted identifiers, and nested comments. */
function tokenizeSql(
  src: string,
  dialect: "clickhouse" | "postgres" = "clickhouse",
): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const tokens: Token[] = [];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const ch = src[i]!;

    // Whitespace
    if (ch <= " ") {
      i += 1;
      continue;
    }

    // Line comments: `-- ...` or `# ...` (ClickHouse supports `#` and `#!` line comments)
    if ((ch === "-" && src[i + 1] === "-") || (dialect === "clickhouse" && ch === "#")) {
      i += ch === "-" ? 2 : 1;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }

    // Block comments `/* ... */` (ClickHouse and PostgreSQL support nested block comments)
    if (ch === "/" && src[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) return { ok: false, error: "Nicht geschlossener SQL-Kommentar (/* … */)." };
      continue;
    }

    // Single-quoted string literal
    // PostgreSQL (standard_conforming_strings=on) treats `\'` as literal unless prefixed with E'...'
    if (ch === "'") {
      const start = i;
      const isPgEscaped =
        dialect === "postgres" &&
        i > 0 &&
        (src[i - 1] === "e" || src[i - 1] === "E") &&
        (i === 1 || !isIdentChar(src[i - 2]!));
      const allowBackslash = dialect === "clickhouse" || isPgEscaped;
      i += 1;
      let closed = false;
      while (i < n) {
        if (allowBackslash && src[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          if (src[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, error: "Nicht geschlossenes String-Literal in SQL." };
      tokens.push({ kind: "string", value: src.slice(start, i) });
      continue;
    }

    // PostgreSQL dollar-quoted strings (`$$...$$` or `$tag$...$tag$`)
    if (dialect === "postgres" && ch === "$") {
      const tagMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = src.indexOf(tag, i + tag.length);
        if (endIdx === -1) {
          return { ok: false, error: `Nicht geschlossenes Dollar-String-Literal (${tag}) in SQL.` };
        }
        const closePos = endIdx + tag.length;
        tokens.push({ kind: "string", value: src.slice(i, closePos) });
        i = closePos;
        continue;
      }
    }

    // Quoted identifiers (`...` or "...")
    if (ch === "`" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      let closed = false;
      while (i < n) {
        if (dialect === "clickhouse" && src[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          if (src[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return { ok: false, error: `Nicht geschlossener Bezeichner (${quote}…${quote}) in SQL.` };
      tokens.push({ kind: "quoted", value: src.slice(start, i) });
      continue;
    }

    // Unquoted identifier / keyword
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      const start = i;
      i += 1;
      while (i < n) {
        const c = src[i]!;
        if ((c >= "A" && c <= "Z") || (c >= "a" && c <= "z") || (c >= "0" && c <= "9") || c === "_") {
          i += 1;
        } else {
          break;
        }
      }
      const value = src.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      continue;
    }

    // Punctuation of interest
    if (ch === "(" || ch === ")" || ch === ";" || ch === "." || ch === ",") {
      tokens.push({ kind: "punct", value: ch, pos: i });
      i += 1;
      continue;
    }

    // Any other char (digits, operators, etc.)
    i += 1;
  }

  return { ok: true, tokens };
}

export type SqlValidationResult =
  | { ok: true; sql: string }
  | { ok: false; error: string };

/**
 * Strips one harmless trailing semicolon (after optional trailing whitespace/comments)
 * and enforces single-statement read-only ClickHouse `SELECT`/`WITH` rules.
 */
export function validateSqlQuery(
  rawSql: string,
  opts?: { dialect?: "clickhouse" | "postgres" },
): SqlValidationResult {
  if (typeof rawSql !== "string") {
    return { ok: false, error: "SQL-Abfrage fehlt." };
  }
  const trimmed = rawSql.trim();
  if (!trimmed) {
    return { ok: false, error: "Bitte gib eine SELECT-Abfrage ein." };
  }
  if (trimmed.length > MAX_SQL_LENGTH) {
    return { ok: false, error: `SQL-Abfrage überschreitet das Limit von ${MAX_SQL_LENGTH.toLocaleString("de-DE")} Zeichen.` };
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)) {
    return { ok: false, error: "Ungültige Steuerzeichen in der SQL-Abfrage." };
  }

  const dialect = opts?.dialect ?? "clickhouse";
  const lexed = tokenizeSql(trimmed, dialect);
  if (!lexed.ok) return lexed;
  const { tokens } = lexed;
  if (tokens.length === 0) {
    return { ok: false, error: "Bitte gib eine SELECT-Abfrage ein." };
  }

  // Leading keyword MUST be SELECT or WITH
  const first = tokens[0]!;
  if (first.kind !== "word" || (first.upper !== "SELECT" && first.upper !== "WITH")) {
    return {
      ok: false,
      error: "Nur lesende SELECT- oder WITH-Abfragen sind erlaubt (kein DDL, DML, SHOW, EXPLAIN oder SET).",
    };
  }

  // Check single-statement rule, top-level FORMAT / SETTINGS / INTO OUTFILE, system.*, and blocked functions
  let parenDepth = 0;
  let trailingSemiPos: number | null = null;

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx]!;
    const next = tokens[idx + 1];

    if (trailingSemiPos !== null) {
      return { ok: false, error: "Es ist immer nur eine einzelne SQL-Anweisung erlaubt (kein Semikolon zwischen Abfragen)." };
    }

    if (tok.kind === "punct") {
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") {
        parenDepth -= 1;
        if (parenDepth < 0) return { ok: false, error: "Unerwartete schließende Klammer „)“ in SQL." };
      } else if (tok.value === ";") {
        if (parenDepth > 0) return { ok: false, error: "Ungültiges Semikolon innerhalb von Klammern." };
        trailingSemiPos = tok.pos;
      }
      continue;
    }

    if (tok.kind === "word" || tok.kind === "quoted") {
      const ident = tok.kind === "word" ? tok.value : unquoteIdentifier(tok.value);
      const lower = ident.toLowerCase();

      // Block dangerous external/system/sleep functions anywhere (including quoted identifiers)
      if (next?.kind === "punct" && next.value === "(" && BLOCKED_FUNCTIONS.has(lower)) {
        return {
          ok: false,
          error: `Die Funktion „${ident}()“ ist in der SQL-Sandbox aus Sicherheitsgründen gesperrt.`,
        };
      }

      // Block `system.*` & `information_schema.*` references (including quoted identifiers)
      if ((lower === "system" || lower === "information_schema") && next?.kind === "punct" && next.value === ".") {
        return {
          ok: false,
          error: `Zugriff auf „${lower}.*“-Tabellen ist in der SQL-Sandbox nicht erlaubt.`,
        };
      }

      // Top-level clauses remain keyword-only (`word`) so quoted column names like `"format"` stay allowed
      if (tok.kind === "word" && parenDepth === 0) {
        if (tok.upper === "SETTINGS") {
          return { ok: false, error: "Inline-SETTINGS-Klauseln sind im SQL-Editor nicht erlaubt." };
        }
        if (tok.upper === "FORMAT") {
          return { ok: false, error: "Eigene FORMAT-Klauseln sind nicht erlaubt – das Ausgabeformat wird sicher vom Server vorgegeben." };
        }
        if (tok.upper === "INTO" && next?.kind === "word" && next.upper === "OUTFILE") {
          return { ok: false, error: "INTO OUTFILE ist im SQL-Editor nicht erlaubt." };
        }
      }
    }
  }

  if (parenDepth !== 0) {
    return { ok: false, error: "Nicht geschlossene Klammer „(“ in SQL." };
  }

  // Strip a single trailing semicolon cleanly (even when followed by trailing whitespace/comments)
  const cleaned = (trailingSemiPos !== null ? trimmed.slice(0, trailingSemiPos) : trimmed).trim();
  return { ok: true, sql: cleaned };
}

// ── UTF-8 Base64 helpers (pure: works in Node and Browser) ──────────────────

export function encodeSqlBase64(sql: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(sql, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(sql);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

export function decodeSqlBase64(b64: string): string | null {
  try {
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return null;
    if (typeof Buffer !== "undefined") {
      return Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf8");
    }
    const bin = atob(b64.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** Deterministic key for `<QuerySql />` result lookups in `ReportDataContext.cubeResults`. */
export function sqlResultKey(sqlB64: string): string {
  return `sql\u0000${sqlB64.trim()}`;
}

export type SqlReportSpec = {
  sql: string;
  chart: ChartKind;
  title?: string;
  description?: string;
  labels?: boolean;
  axis?: AxisOptions;
  series?: SeriesStyles;
};

function attr(body: string, name: string): string | undefined {
  const am = new RegExp(`\\b${name}\\s*=\\s*("[^"]*"|'[^']*')`).exec(body);
  if (!am) return undefined;
  return am[1]!.slice(1, -1);
}

function escapeAttr(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, "&quot;").replace(/[\r\n]+/g, " ").trim();
}

function unescapeAttr(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  return v.replace(/&quot;/g, '"').replace(/\\\\/g, "\\");
}

export type RawQuerySqlProps = {
  sqlB64?: string;
  chart?: string;
  title?: string;
  description?: string;
  labels?: string;
  axisTitle?: string;
  axisMin?: string;
  axisMax?: string;
  axisStep?: string;
  series?: string;
};

/** Extracts all `<QuerySql … />` tags from MDX (ignoring fenced/inline code). */
export function querySqlProps(source: string): RawQuerySqlProps[] {
  const cleaned = source
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ");

  const out: RawQuerySqlProps[] = [];
  const re = /<QuerySql\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const body = m[1] ?? "";
    out.push({
      sqlB64: attr(body, "sqlB64"),
      chart: attr(body, "chart"),
      title: unescapeAttr(attr(body, "title")),
      description: unescapeAttr(attr(body, "description")),
      labels: attr(body, "labels"),
      axisTitle: unescapeAttr(attr(body, "axisTitle")),
      axisMin: attr(body, "axisMin"),
      axisMax: attr(body, "axisMax"),
      axisStep: attr(body, "axisStep"),
      series: attr(body, "series"),
    });
  }
  return out;
}

/** Publish-guard validation for every `<QuerySql … />` in an MDX report. */
export function querySqlErrors(source: string): string | null {
  for (const p of querySqlProps(source)) {
    if (!p.sqlB64) {
      return 'Ein „QuerySql“-Block ohne gültige SQL-Abfrage (sqlB64) ist nicht erlaubt.';
    }
    const sql = decodeSqlBase64(p.sqlB64);
    if (sql === null) {
      return 'Ungültige Base64-Kodierung in „QuerySql“.';
    }
    const check = validateSqlQuery(sql);
    if (!check.ok) {
      return `Ungültige SQL-Abfrage in „QuerySql“: ${check.error}`;
    }
  }
  return null;
}

/** Reads a single standalone `<QuerySql … />` MDX body back into `SqlReportSpec`, or null. */
export function sqlReportFromMdx(source: string): SqlReportSpec | null {
  const trimmed = source.trim();
  if (!/^<QuerySql\b[\s\S]*?\/>$/.test(trimmed)) return null;
  const list = querySqlProps(trimmed);
  if (list.length !== 1) return null;
  const p = list[0]!;
  if (!p.sqlB64) return null;
  const sql = decodeSqlBase64(p.sqlB64);
  if (sql === null) return null;
  const axis = axisOptionsFrom(p.axisTitle, p.axisMin, p.axisMax, p.axisStep);
  const series = seriesStylesFrom(p.series);
  return {
    sql,
    chart: chartKindOf(p.chart),
    ...(p.title ? { title: p.title } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...(p.labels === "on" ? { labels: true } : {}),
    ...(axis ? { axis } : {}),
    ...(series ? { series } : {}),
  };
}

/** Serializes a `SqlReportSpec` into a safe, self-contained `<QuerySql … />` MDX tag. */
export function sqlReportToMdx(spec: SqlReportSpec): string {
  const parts: string[] = [
    `sqlB64="${encodeSqlBase64(spec.sql)}"`,
    `chart="${spec.chart}"`,
  ];
  if (spec.title) parts.push(`title="${escapeAttr(spec.title)}"`);
  if (spec.description) parts.push(`description="${escapeAttr(spec.description)}"`);
  if (spec.labels) parts.push(`labels="on"`);
  if (spec.axis?.title) parts.push(`axisTitle="${escapeAttr(spec.axis.title)}"`);
  if (spec.axis?.min !== undefined) parts.push(`axisMin="${spec.axis.min}"`);
  if (spec.axis?.max !== undefined) parts.push(`axisMax="${spec.axis.max}"`);
  if (spec.axis?.step !== undefined) parts.push(`axisStep="${spec.axis.step}"`);
  if (spec.series && Object.keys(spec.series).length > 0) {
    parts.push(`series='${JSON.stringify(spec.series)}'`);
  }
  return `<QuerySql ${parts.join(" ")} />`;
}
