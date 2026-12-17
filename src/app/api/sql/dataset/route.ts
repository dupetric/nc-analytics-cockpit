import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeDefinitionSchema, suggestMapping, type SourceRow } from "@/lib/cube/definition";
import { definitionIdTaken, saveApiSource, saveDefinition } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";
import { createSource, listSources } from "@/lib/sources";
import { executeSqlForViewer } from "@/lib/sql/execute";
import { validateSqlQuery } from "@/lib/sql/guard";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";

export const runtime = "nodejs";

const bodySchema = z.object({
  label: z.string().trim().min(1, "Name fehlt.").max(80),
  sql: z.string().min(1, "SQL-Abfrage fehlt.").max(65_536),
});

function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "sql-dataset"
  );
}

function cellToString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

/**
 * POST /api/sql/dataset – Admin-only workflow that materializes a verified
 * sandboxed ClickHouse SQL query into a refreshable `kind: "sql"` DataSource
 * plus a Cube definition (so non-technical users can slice & dice the result
 * in the Visual Builder!).
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) {
    return NextResponse.json(
      { error: "Nur Admins können SQL-Abfragen als Cube-Dataset speichern." },
      { status: 403 },
    );
  }

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." },
      { status: 400 },
    );
  }

  const { label, sql } = parsed.data;
  const checked = validateSqlQuery(sql);
  if (!checked.ok) {
    return NextResponse.json({ error: checked.error }, { status: 422 });
  }

  const exec = await executeSqlForViewer(user, checked.sql, { label, skipRateLimit: true });
  if (!exec.ok) {
    return NextResponse.json({ error: exec.error }, { status: 422 });
  }
  if (exec.columns.length === 0 || exec.rows.length === 0) {
    return NextResponse.json(
      { error: "Die SQL-Abfrage lieferte keine Zeilen. Ein Cube-Dataset benötigt mindestens eine Ergebniszeile." },
      { status: 422 },
    );
  }

  // Deduplicate column names defensively
  const seenCols = new Set<string>();
  const columns: string[] = exec.columns.map((c, idx) => {
    const base = (c.name || `col_${idx + 1}`).trim().slice(0, 110) || `col_${idx + 1}`;
    let name = base;
    let n = 2;
    while (seenCols.has(name)) {
      name = `${base}_${n++}`;
    }
    seenCols.add(name);
    return name;
  });

  const rows: SourceRow[] = exec.rows.map((r) => {
    const obj: SourceRow = {};
    for (let i = 0; i < columns.length; i++) {
      obj[columns[i]!] = cellToString(r[i]);
    }
    return obj;
  });

  // Allocate unique cube ID and source key
  const baseSlug = slug(label);
  let cubeId = baseSlug;
  for (let i = 2; await definitionIdTaken(cubeId); i++) {
    cubeId = `${baseSlug}-${i}`;
  }

  const existingSources = await listSources();
  const takenKeys = new Set(existingSources.map((s) => s.key));
  const baseKey = `sql_${baseSlug.replace(/-/g, "_")}`.slice(0, 56);
  let sourceKey = baseKey;
  for (let i = 2; takenKeys.has(sourceKey); i++) {
    sourceKey = `${baseKey}_${i}`.slice(0, 64);
  }

  const mapping = suggestMapping(columns, rows);
  const def = cubeDefinitionSchema.parse({
    id: cubeId,
    label,
    description: "Erstellt aus einer ClickHouse SQL-Abfrage.",
    source: cubeId,
    columns: mapping,
    calculated: [],
  });

  const connection = { sql: checked.sql };

  try {
    await createSource({
      key: sourceKey,
      name: label,
      kind: "sql",
      config: { connection, cube: cubeId },
      enabled: true,
    });
    await saveApiSource({
      id: cubeId,
      label,
      columns,
      rows,
      fetchedBy: user.name,
      sourceKey,
      sourceName: label,
      connection,
    });
    await saveDefinition(def, user.name);
    invalidateSqlSandboxCache();
  } catch (err) {
    console.error(JSON.stringify({ event: "sql.dataset.failed", sub: user.sub, cubeId, error: String(err) }));
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Das SQL-Dataset konnte nicht gespeichert werden." },
      { status: 422 },
    );
  }

  console.info(
    JSON.stringify({
      event: "sql.dataset.created",
      sub: user.sub,
      cubeId,
      sourceKey,
      rows: rows.length,
      columns: columns.length,
    }),
  );

  return NextResponse.json(
    {
      ok: true,
      id: cubeId,
      sourceKey,
      rowCount: rows.length,
      columns,
      truncated: exec.truncated,
    },
    { status: 201 },
  );
}
