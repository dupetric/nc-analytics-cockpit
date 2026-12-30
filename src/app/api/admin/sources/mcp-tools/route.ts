import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { discoverMcpTools } from "@/lib/cube/mcp-fetch";
import { isAdmin } from "@/lib/roles";
import { mergeMaskedSourceConfig } from "@/lib/source-secrets";
import { listSources } from "@/lib/sources";
import type { SourceConnection } from "@/lib/source-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/admin/sources/mcp-tools – connects to the given MCP server URL
 * (admin only) and lists all available tools with their read-only status so
 * admins can inspect and optionally restrict the tool allowlist.
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  let body: { connection?: SourceConnection; sourceId?: number };
  try {
    body = (await req.json()) as { connection?: SourceConnection; sourceId?: number };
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

  const result = await discoverMcpTools(resolvedConn);
  return NextResponse.json(result, { status: result.ok ? 200 : 422 });
}
