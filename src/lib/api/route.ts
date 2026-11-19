import { NextResponse } from "next/server";
import { resolveApiUser } from "./tokens";
import { ApiError, type ApiContext } from "./data";

/** Resolves the Bearer PAT to a user context, or throws 401. */
export async function requireApi(req: Request): Promise<ApiContext> {
  const resolved = await resolveApiUser(req.headers.get("authorization"));
  if (!resolved) throw new ApiError(401, "Nicht autorisiert – gültiger Bearer-Token erforderlich.");
  return resolved;
}

export function apiErrorResponse(err: unknown): NextResponse {
  if (err instanceof ApiError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  console.error(JSON.stringify({ event: "api_error", error: err instanceof Error ? err.message : String(err) }));
  return NextResponse.json({ error: "Interner Fehler" }, { status: 500 });
}
