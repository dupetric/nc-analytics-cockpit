import { NextResponse, type NextRequest } from "next/server";
import { requireApi, apiErrorResponse } from "@/lib/api/route";
import { getForecastForUser } from "@/lib/api/data";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApi(req);
    return NextResponse.json(await getForecastForUser(ctx, req.nextUrl.searchParams.get("scope")));
  } catch (err) {
    return apiErrorResponse(err);
  }
}
