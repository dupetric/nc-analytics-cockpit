import { NextResponse, type NextRequest } from "next/server";
import { getCubeMetadataForApi } from "@/lib/api/cubes";
import { apiErrorResponse, requireApi } from "@/lib/api/route";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, context: { params: Promise<{ cubeId: string }> }) {
  try {
    const ctx = await requireApi(req);
    const { cubeId } = await context.params;
    return NextResponse.json(await getCubeMetadataForApi(ctx, cubeId));
  } catch (err) {
    return apiErrorResponse(err);
  }
}
