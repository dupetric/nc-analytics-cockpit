import { NextResponse } from "next/server";
import { openApiSpec } from "@/lib/api/spec";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(openApiSpec);
}
