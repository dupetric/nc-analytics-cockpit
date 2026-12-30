import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeDefinitionSchema, suggestMapping } from "@/lib/cube/definition";
import {
  definitionIdTaken,
  detachApiSource,
  listDefinitions,
  loadApiSourceMeta,
  saveApiSource,
  saveDefinition,
  sourceConnectionSchema,
} from "@/lib/cube/definition-store";
import { fetchSourceData } from "@/lib/cube/source-fetch";
import { listSources, updateSource } from "@/lib/sources";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { isAdmin } from "@/lib/roles";
import type { DataSource, SourceConnection } from "@/lib/source-types";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";

export const runtime = "nodejs";

const bodySchema = z
  .object({
    label: z.string().trim().min(1, "Name fehlt.").max(80),
    /** Key einer gespeicherten Quelle (data_sources, DB oder Datei-Fallback). */
    sourceKey: z.string().trim().min(1).max(64).optional(),
    /** Direkte Verbindungs-Struktur, wenn keine gespeicherte Quelle angegeben ist. */
    connection: sourceConnectionSchema.optional(),
  })
  .refine((b) => b.sourceKey !== undefined || b.connection !== undefined, {
    message:
      "Quell- oder Verbindungs-Angabe fehlt (sourceKey oder connection).",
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
      .slice(0, 40) || "cube"
  );
}

function hasConnectionTarget(conn: SourceConnection): boolean {
  return Boolean(
    (conn.url ?? "").trim() ||
      (conn.baseUrl ?? "").trim() ||
      (conn.sql ?? "").trim() ||
      Boolean(
        (conn.db?.host ?? "").trim() &&
          (conn.db?.database ?? "").trim() &&
          (conn.db?.sql ?? "").trim(),
      ),
  );
}

/**
 * POST /api/data/cubes/from-source – creates a cube from an API source
 * (admin only). The data is loaded server-side via fetchSourceData and stored
 * as an API source table plus a first suggested column mapping (like the CSV
 * route). The admin then adjusts the mapping on `/data/{id}`.
 *
 * Errors never become a bare 500: fetcher failures are 422 with the German
 * message from the fetcher (e.g. "Zeitüberschreitung nach 10000 ms.").
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user)
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role))
    return NextResponse.json(
      { error: "Nur Admins können Cubes anlegen." },
      { status: 403 },
    );

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success)
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." },
      { status: 400 },
    );
  const { label, sourceKey, connection: bodyConnection } = parsed.data;

  // Quelle aus data_sources laden (DB oder Datei-Fallback) – mit sourceKey ist
  // die gespeicherte Verbindung maßgeblich.
  let connection: SourceConnection | undefined = bodyConnection;
  let saved: DataSource | undefined;
  if (sourceKey) {
    const found = (await listSources()).find((s) => s.key === sourceKey);
    if (!found)
      return NextResponse.json(
        { error: `Quelle "${sourceKey}" wurde nicht gefunden.` },
        { status: 400 },
      );
    connection = found.config.connection;
    saved = found;
  }
  if (!connection || !hasConnectionTarget(connection)) {
    return NextResponse.json(
      {
        error: sourceKey
          ? `Die Quelle "${sourceKey}" hat keine nutzbare Verbindung (URL, SQL oder Datenbank fehlt).`
          : "Keine nutzbare Verbindung angegeben (URL, SQL oder Datenbank fehlt).",
      },
      { status: 400 },
    );
  }

  const fetched = await fetchSourceData(connection);
  if (!fetched.ok) {
    console.log(
      JSON.stringify({
        event: "data_area_created_api_failed",
        sub: user.sub,
        label,
        error: fetched.error ?? "unbekannter Fehler",
      }),
    );
    return NextResponse.json(
      { error: fetched.error ?? "Die Quelle konnte nicht geladen werden." },
      { status: 422 },
    );
  }
  const rows = fetched.rows ?? [];
  const columns = fetched.fields ?? [];
  if (rows.length === 0) {
    return NextResponse.json(
      {
        error:
          "Der Endpunkt lieferte keine Datenzeilen (Format/Datenpfad prüfen).",
      },
      { status: 422 },
    );
  }
  if (!isClickHouseConfigured() && rows.length > 50_000) {
    return NextResponse.json(
      { error: "Mehr als 50.000 Zeilen sind nicht möglich." },
      { status: 422 },
    );
  }

  let id = slug(label);
  for (let i = 2; await definitionIdTaken(id); i++) id = `${slug(label)}-${i}`;

  // Erste vorgeschlagene Zuordnung. Der Zeilenzähler (rowCount) wird hier NICHT
  // automatisch angelegt – der Admin legt ihn bewusst auf /data/{id} an
  // („Zeilen zählen als Kennzahl“), falls der Cube eine Kennzahl braucht.
  const mapping = suggestMapping(columns, rows);
  const def = cubeDefinitionSchema.parse({
    id,
    label,
    description: "",
    source: id,
    columns: mapping,
    calculated: [],
  });

  // Persist newly discovered MCP recipe so subsequent refreshes use deterministic replay (Hybrid mode).
  let persistedConnection: SourceConnection = connection;
  if (connection.mcp && fetched.recipe) {
    persistedConnection = {
      ...connection,
      mcp: {
        ...connection.mcp,
        recipe: fetched.recipe,
      },
    };
    if (saved) {
      await updateSource(saved.id, {
        config: { ...saved.config, connection: persistedConnection },
      }).catch(() => undefined);
    }
  }

  try {
    await saveApiSource({
      id,
      label,
      columns,
      rows,
      fetchedBy: user.name,
      ...(saved ? { sourceKey: saved.key, sourceName: saved.name } : {}),
      connection: persistedConnection,
    });
    await saveDefinition(def, user.name);
    invalidateSqlSandboxCache();
    // a saved source feeds one cube: the cube it fed before keeps its rows but is detached
    if (saved) {
      for (const d of await listDefinitions()) {
        if (d.id === id || d.builtin) continue;
        if ((await loadApiSourceMeta(d.source))?.sourceKey === saved.key)
          await detachApiSource(d.source);
      }
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "data_area_created_api_failed",
        sub: user.sub,
        id,
        error: String(err),
      }),
    );
    return NextResponse.json(
      { error: "Der Cube konnte nicht gespeichert werden." },
      { status: 422 },
    );
  }
  console.log(
    JSON.stringify({
      event: "data_area_created_api",
      sub: user.sub,
      id,
      rows: rows.length,
      columns: columns.length,
      ...(saved ? { sourceKey: saved.key } : {}),
    }),
  );
  return NextResponse.json({ id }, { status: 201 });
}
