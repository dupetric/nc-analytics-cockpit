import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth";
import { listDefinitions, loadApiSourceMeta, loadSourceTable } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";

export const runtime = "nodejs";

/**
 * GET /api/data/cubes/links – which cube (if any) belongs to which saved
 * API source (admin only). For every non-bundled definition whose source
 * table carries a sourceKey: { cubeId, cubeLabel, sourceId, sourceKey,
 * sourceName, kind, asOf, rowCount, importedBy }. The sources UI uses this
 * to show the linked cube and the state of its last import per source.
 */
export async function GET() {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });

  const links: {
    cubeId: string;
    cubeLabel: string;
    sourceId: string;
    sourceKey: string;
    sourceName?: string;
    kind: "api";
    /** ISO time of the last successful import (initial load or refresh). */
    asOf: string;
    rowCount: number;
    importedBy?: string;
  }[] = [];
  for (const def of await listDefinitions()) {
    if (def.builtin) continue;
    const table = await loadSourceTable(def.source);
    if (!table || table.info.kind !== "api") continue;
    const meta = await loadApiSourceMeta(def.source);
    if (!meta?.sourceKey) continue;
    links.push({
      cubeId: def.id,
      cubeLabel: def.label,
      sourceId: def.source,
      sourceKey: meta.sourceKey,
      ...(meta.sourceName ? { sourceName: meta.sourceName } : {}),
      kind: "api",
      asOf: table.info.asOf,
      rowCount: table.info.rowCount,
      ...(table.info.uploadedBy ? { importedBy: table.info.uploadedBy } : {}),
    });
  }
  return NextResponse.json(links);
}
