import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { fetchSourceData } from "@/lib/cube/source-fetch";
import { mergeMaskedSourceConfig } from "@/lib/source-secrets";
import { listSources } from "@/lib/sources";
import type { SourceConnection } from "@/lib/source-types";

export const dynamic = "force-dynamic";

/**
 * Verbindungstest: holt die Daten der angegebenen Verbindung (ohne etwas zu
 * speichern) und liefert Status, Zeilenanzahl, erkannte Felder und eine
 * Vorschau. Braucht keine Datenbank – die Einstellungsseite einer Quelle
 * nutzt ihn, auch bevor eine Quelle angelegt wird.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  let body: { connection?: SourceConnection; sourceId?: number; forceMode?: "llm" | "recipe" };
  try {
    body = (await req.json()) as { connection?: SourceConnection; sourceId?: number; forceMode?: "llm" | "recipe" };
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
  }
  const conn = body?.connection;
  if (!conn || typeof conn !== "object") {
    return NextResponse.json({ error: "Keine Verbindung angegeben (connection fehlt)." }, { status: 400 });
  }

  let resolvedConn = conn;
  if (typeof body.sourceId === "number" && Number.isInteger(body.sourceId)) {
    const existing = (await listSources()).find((s) => s.id === body.sourceId);
    resolvedConn = mergeMaskedSourceConfig({ connection: conn }, existing?.config).connection ?? conn;
  }

  const forceMcpMode = body.forceMode === "llm" || body.forceMode === "recipe" ? body.forceMode : undefined;
  const result = await fetchSourceData(resolvedConn, forceMcpMode ? { forceMcpMode } : undefined);
  return NextResponse.json(result, { status: result.ok ? 200 : 422 });
}
