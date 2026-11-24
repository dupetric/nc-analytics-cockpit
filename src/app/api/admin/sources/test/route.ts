import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { fetchSourceData } from "@/lib/cube/source-fetch";
import type { SourceConnection } from "@/lib/source-types";

export const dynamic = "force-dynamic";

/**
 * Verbindungstest: holt die Daten der angegebenen Verbindung (ohne etwas zu
 * speichern) und liefert Status, Zeilenanzahl, erkannte Felder und eine
 * Vorschau. Braucht keine Datenbank – der Assistent und der
 * Einstellungsdialog nutzen ihn, bevor eine Quelle angelegt wird.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  let body: { connection?: SourceConnection };
  try {
    body = (await req.json()) as { connection?: SourceConnection };
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
  }
  const conn = body?.connection;
  if (!conn || typeof conn !== "object") {
    return NextResponse.json({ error: "Keine Verbindung angegeben (connection fehlt)." }, { status: 400 });
  }

  const result = await fetchSourceData(conn);
  return NextResponse.json(result, { status: result.ok ? 200 : 422 });
}
