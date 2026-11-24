import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { cubeDefinitionSchema, suggestMapping } from "@/lib/cube/definition";
import { definitionIdTaken, parseCsv, saveCsvSource, saveDefinition } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";

export const runtime = "nodejs";

const bodySchema = z.object({
  label: z.string().trim().min(1, "Name fehlt.").max(80),
  /** CSV text of the uploaded file (first line = column names). */
  csv: z.string().min(1, "Die Datei ist leer.").max(8_000_000, "Die Datei ist zu groß (max. 8 MB)."),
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
 * POST /api/data/cubes – creates a data area from an uploaded CSV file (admin only).
 *
 * The file is stored as a source table and a first column mapping is suggested
 * from the column names and values. The admin then checks and adjusts the mapping
 * on `/data/{id}`; until it is valid there, the cube simply has no usable fields.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Nur Admins können Cubes anlegen." }, { status: 403 });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Ungültige Eingabe." }, { status: 400 });

  const table = parseCsv(parsed.data.csv);
  if ("error" in table) return NextResponse.json({ error: table.error }, { status: 400 });

  let id = slug(parsed.data.label);
  for (let i = 2; await definitionIdTaken(id); i++) id = `${slug(parsed.data.label)}-${i}`;

  const columns = suggestMapping(table.columns, table.rows);
  const hasDate = columns.some((c) => c.role === "date");
  const def = cubeDefinitionSchema.parse({
    id,
    label: parsed.data.label,
    description: "",
    source: id,
    columns,
    calculated: [],
    ...(hasDate ? {} : { rowCount: { key: "anzahl", label: "Anzahl" } }),
  });

  await saveCsvSource({ id, label: parsed.data.label, columns: table.columns, rows: table.rows, uploadedBy: user.name });
  await saveDefinition(def, user.name);
  console.log(JSON.stringify({ event: "data_area_created", sub: user.sub, id, rows: table.rows.length, columns: table.columns.length }));
  return NextResponse.json({ id }, { status: 201 });
}
