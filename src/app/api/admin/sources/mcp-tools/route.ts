import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { discoverMcpTools } from "@/lib/cube/mcp-fetch";
import { isAdmin } from "@/lib/roles";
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

  const result = await discoverMcpTools(conn);
  return NextResponse.json(result, { status: result.ok ? 200 : 422 });
}
