import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeDefinitionSchema, suggestMapping } from "@/lib/cube/definition";
import { definitionIdTaken, saveCsvSourceStream, saveDefinition } from "@/lib/cube/definition-store";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { isAdmin } from "@/lib/roles";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";

export const runtime = "nodejs";

const bodySchema = z.object({
  label: z.string().trim().min(1, "Name fehlt.").max(80),
  /** CSV text of the uploaded file (first line = column names). */
  csv: z.string().min(1, "Die Datei ist leer.").max(100_000_000, "Die Datei ist zu groß (max. 100 MB)."),
});

function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "cube"
  );
}

/**
 * POST /api/data/cubes – creates a cube from an uploaded CSV file (admin only).
 *
 * When ClickHouse is configured, streams CSV batches directly into ClickHouse Bronze
 * (`saveCsvSourceStream`) with constant Node.js memory and suggests mappings from a
 * bounded 200-row sample.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Nur Admins können Cubes anlegen." }, { status: 403 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });
  if (!isClickHouseConfigured() && parsed.data.csv.length > 8_000_000) {
    return NextResponse.json({ error: "Die Datei ist zu groß (max. 8 MB)." }, { status: 400 });
  }

  let id = slug(parsed.data.label);
  for (let i = 2; await definitionIdTaken(id); i++) id = `${slug(parsed.data.label)}-${i}`;

  const streamed = await saveCsvSourceStream({
    id,
    label: parsed.data.label,
    csv: parsed.data.csv,
    uploadedBy: user.name,
  });
  if (!streamed.ok) return NextResponse.json({ error: streamed.error }, { status: 400 });

  const columns = suggestMapping(streamed.columns, streamed.sampleRows);
  const def = cubeDefinitionSchema.parse({
    id,
    label: parsed.data.label,
    description: "",
    source: id,
    columns,
    calculated: [],
  });

  await saveDefinition(def, user.name);
  invalidateSqlSandboxCache();
  console.log(
    JSON.stringify({
      event: "data_area_created",
      sub: user.sub,
      id,
      rows: streamed.rowCount,
      columns: streamed.columns.length,
    }),
  );
  return NextResponse.json({ id }, { status: 201 });
}
