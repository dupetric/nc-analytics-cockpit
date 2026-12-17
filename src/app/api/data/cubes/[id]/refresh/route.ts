import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isBuiltinCube } from "@/lib/cube/builtin";
import { loadDefinition, loadSourceTable, refreshApiSource } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";
import { invalidateSqlSandboxCache } from "@/lib/sql/sandbox";

export const runtime = "nodejs";

/**
 * POST /api/data/cubes/{id}/refresh – reloads the rows of a cube from its
 * API source (admin only). Only cubes whose source table is kind "api"
 * can be refreshed; CSV areas are never "refreshed".
 *
 * The cube definition is not touched. The stored rows stay intact until the
 * reload succeeds (a failed fetch is 422 with the German fetcher message –
 * no 500, no partial update).
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Nur Admins können das Datenmodell ändern." }, { status: 403 });

  const { id } = await ctx.params;
  if (isBuiltinCube(id)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht neu geladen werden." }, { status: 400 });
  const def = await loadDefinition(id);
  if (!def) return NextResponse.json({ error: "Cube nicht gefunden." }, { status: 404 });
  const table = await loadSourceTable(def.source);
  if (!table) return NextResponse.json({ error: "Die Quelle dieses Cubes fehlt." }, { status: 400 });
  if (table.info.kind !== "api") {
    return NextResponse.json({ error: "Nur Cubes mit API- oder MCP-Quelle können neu geladen werden (nicht für CSV- oder Beispieldaten)." }, { status: 400 });
  }

  const body = (await req.json().catch(() => null)) as { mode?: unknown } | null;
  const forceMcpMode = body?.mode === "llm" || body?.mode === "recipe" ? body.mode : undefined;

  const result = await refreshApiSource(def.source, user.name, forceMcpMode ? { forceMcpMode } : undefined);
  if (!result.ok) {
    console.log(JSON.stringify({ event: "data_area_refresh_failed", sub: user.sub, id, error: result.error }));
    return NextResponse.json({ error: result.error }, { status: 422 });
  }
  invalidateSqlSandboxCache();
  console.log(
    JSON.stringify({
      event: "data_area_refreshed",
      sub: user.sub,
      id,
      rows: result.rows.length,
      asOf: result.asOf,
      ...(result.extractionMode ? { extractionMode: result.extractionMode } : {}),
    }),
  );
  return NextResponse.json({
    ok: true,
    rowCount: result.rows.length,
    columns: result.columns,
    asOf: result.asOf,
    added: result.added,
    removed: result.removed,
    preview: result.rows.slice(0, 8),
    ...(result.extractionMode ? { extractionMode: result.extractionMode } : {}),
    ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
  });
}
