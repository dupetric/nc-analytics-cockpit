import { NextResponse, type NextRequest } from "next/server";
import { requireApi, apiErrorResponse } from "@/lib/api/route";
import { getReportForUser } from "@/lib/api/data";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApi(req);
    return NextResponse.json(await getReportForUser(ctx, req.nextUrl.searchParams.get("team")));
  } catch (err) {
    return apiErrorResponse(err);
  }
}
