import { NextResponse } from "next/server";
import { buildOpenApiSpec } from "@/lib/api/spec";
import { loadBrand } from "@/lib/brand";

export const dynamic = "force-dynamic";

export async function GET() {
  const brand = await loadBrand();
  return NextResponse.json(buildOpenApiSpec(brand.name));
}
