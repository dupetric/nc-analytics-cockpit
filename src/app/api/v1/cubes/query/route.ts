import { NextResponse, type NextRequest } from "next/server";
import { queryCubeForApi } from "@/lib/api/cubes";
import { apiErrorResponse, requireApi } from "@/lib/api/route";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireApi(req);
    const body = await req.json().catch(() => null);
    return NextResponse.json(await queryCubeForApi(ctx, body));
  } catch (err) {
    return apiErrorResponse(err);
  }
}
