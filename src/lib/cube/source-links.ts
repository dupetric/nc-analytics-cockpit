import {
  listDefinitions,
  loadApiSourceMeta,
  loadSourceTable,
} from "./definition-store";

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

/**
 * The cubes the cube picker of a source's Data Mapping tab offers: every own
 * (non-bundled) cube by name; one fed by another source carries a `note` and
 * cannot be picked. Callers check admin.
 */
export async function cubePickerOptions(
  sourceKey?: string,
  links?: SourceCubeLink[],
): Promise<{ id: string; label: string; note?: string }[]> {
  const fedBy = new Map(
    (links ?? (await listSourceCubeLinks())).map((l) => [l.cubeId, l]),
  );
  return (await listDefinitions())
    .filter((d) => !d.builtin)
    .map((d) => {
      const other = fedBy.get(d.id);
      return {
        id: d.id,
        label: d.label,
        ...(other && other.sourceKey !== sourceKey
          ? { note: `fed by ${other.sourceName ?? other.sourceKey}` }
          : {}),
      };
    })
    .sort((a, b) => a.label.localeCompare(b.label, "de"));
}
