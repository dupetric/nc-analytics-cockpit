import { NextResponse, type NextRequest } from "next/server";
import { listCubesForApi } from "@/lib/api/cubes";
import { apiErrorResponse, requireApi } from "@/lib/api/route";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const ctx = await requireApi(req);
    return NextResponse.json(await listCubesForApi(ctx));
  } catch (err) {
    return apiErrorResponse(err);
  }
}
