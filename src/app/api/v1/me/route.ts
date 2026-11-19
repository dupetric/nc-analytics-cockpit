import { NextResponse, type NextRequest } from "next/server";
import { requireApi, apiErrorResponse } from "@/lib/api/route";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApi(req);
    return NextResponse.json({
      sub: ctx.user.sub,
      name: ctx.user.name,
      role: ctx.user.role,
      teams: ctx.user.teams,
      memberships: ctx.user.memberships,
      tokenScopes: ctx.scopes,
    });
  } catch (err) {
    return apiErrorResponse(err);
  }
}
