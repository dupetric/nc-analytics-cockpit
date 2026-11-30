import { listDefinitions, loadApiSourceMeta, loadSourceTable } from "./definition-store";

/** The cube fed by a saved API source and the state of its last import. */
export type SourceCubeLink = {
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
};

/**
 * Which cube (if any) belongs to which saved API source: every non-bundled
 * definition whose source table carries a sourceKey. Shared by
 * GET /api/data/cubes/links and the source settings page. Callers check admin.
 */
export async function listSourceCubeLinks(): Promise<SourceCubeLink[]> {
  const links: SourceCubeLink[] = [];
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
  return links;
}
