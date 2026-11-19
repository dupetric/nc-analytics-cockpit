import {
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { resolveApiUser } from "@/lib/api/tokens";
import { buildMcpServer } from "@/lib/mcp";

export const dynamic = "force-dynamic";

/**
 * MCP server (streamable HTTP, stateless, JSON responses) – Issue #10.
 * Authentication: `Authorization: Bearer <personal access token>`. The resolved
 * user (fresh role/teams/memberships from the DB) and the token scopes are bound
 * to the tools of this request – strict role linking, no client-supplied scopes.
 */
export async function POST(req: Request) {
  const resolved = await resolveApiUser(req.headers.get("authorization"));
  if (!resolved) {
    return new Response(JSON.stringify({ error: "Nicht autorisiert – gültiger Bearer-Token erforderlich." }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  const server = buildMcpServer(resolved);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}

export async function GET() {
  // Stateless mode: no SSE sessions – clients fall back to POST (JSON responses).
  return new Response("Method Not Allowed – nutze POST (MCP streamable HTTP).", { status: 405 });
}

export async function DELETE() {
  return new Response("Method Not Allowed", { status: 405 });
}
