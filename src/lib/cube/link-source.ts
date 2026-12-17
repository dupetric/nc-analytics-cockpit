import "server-only";
import { cubeDefinitionSchema } from "./definition";
import {
  detachApiSource,
  listDefinitions,
  loadApiSourceMeta,
  loadDefinition,
  loadSourceTable,
  saveApiSource,
  saveDefinition,
} from "./definition-store";
import { fetchSourceData } from "./source-fetch";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { isCubeFeedableSourceKind, type SourceConnection } from "@/lib/source-types";
import { listSources, updateSource } from "@/lib/sources";

export type LinkResult =
  | { ok: true; tableId: string; removed: string[] }
  | { ok: false; status: number; error: string };

/** Lowercase table id like the API tables of `from-source` (`^[a-z0-9-]{1,60}$`). */
function tableBase(id: string): string {
  return (
    id
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 50) || "cube"
  );
}

/**
 * Makes an existing cube the cube of a saved API source (the cube picker of the
 * Data Mapping tab): the source is loaded once, its rows become the cube's
 * source table, and the cube keeps every mapping whose column the new source
 * also has (the others are dropped and returned as `removed`). A source feeds
 * one cube: a cube it fed before keeps its last rows but is detached. A cube
 * fed by another source is refused. Callers check admin.
 */
export async function linkCubeToSource(
  cubeId: string,
  sourceKey: string,
  by: string,
): Promise<LinkResult> {
  const def = await loadDefinition(cubeId);
  if (!def) return { ok: false, status: 404, error: "Cube nicht gefunden." };
  if (def.builtin)
    return {
      ok: false,
      status: 400,
      error: "Mitgelieferte Cubes können keine Quelle bekommen.",
    };
  const source = (await listSources()).find((s) => s.key === sourceKey);
  if (!source)
    return {
      ok: false,
      status: 400,
      error: `Quelle "${sourceKey}" wurde nicht gefunden.`,
    };
  if (!isCubeFeedableSourceKind(source.kind))
    return {
      ok: false,
      status: 400,
      error: "Dieser Quellentyp kann keinen Cube beliefern.",
    };

  const currentMeta = await loadApiSourceMeta(def.source);
  if (currentMeta?.sourceKey === sourceKey)
    return { ok: true, tableId: def.source, removed: [] };
  if (currentMeta?.sourceKey) {
    return {
      ok: false,
      status: 409,
      error: `Der Cube „${def.label}“ wird schon von der Quelle „${currentMeta.sourceName ?? currentMeta.sourceKey}“ beliefert.`,
    };
  }

  const fetched = await fetchSourceData(source.config.connection);
  if (!fetched.ok)
    return {
      ok: false,
      status: 422,
      error: fetched.error ?? "Die Quelle konnte nicht geladen werden.",
    };
  const rows = fetched.rows ?? [];
  const columns = fetched.fields ?? [];
  if (rows.length === 0)
    return {
      ok: false,
      status: 422,
      error:
        "Der Endpunkt lieferte keine Datenzeilen (Format/Datenpfad prüfen).",
    };
  if (!isClickHouseConfigured() && rows.length > 50_000)
    return {
      ok: false,
      status: 422,
      error: "Mehr als 50.000 Zeilen sind nicht möglich.",
    };

  // reuse the cube's own API table (no other cube reads it), else a fresh table id
  const defs = await listDefinitions();
  const shared = defs.some((d) => d.id !== def.id && d.source === def.source);
  let tableId = currentMeta && !shared ? def.source : "";
  if (!tableId) {
    const base = tableBase(def.id);
    tableId = base;
    for (let i = 2; await loadSourceTable(tableId); i++)
      tableId = `${base}-${i}`;
  }

  const has = new Set(columns);
  const kept = def.columns.filter((c) => has.has(c.column));
  const removed = [
    ...new Set(
      def.columns.filter((c) => !has.has(c.column)).map((c) => c.column),
    ),
  ];
  // a measure booked by a date column that is gone loses that date (the editor then asks for one)
  const keptDates = new Set(
    kept.filter((c) => c.role === "date").map((c) => c.column),
  );
  const nextColumns = kept.map((c) =>
    c.bookedBy && !keptDates.has(c.bookedBy)
      ? { ...c, bookedBy: undefined }
      : c,
  );
  const { builtin: _b, updatedAt: _a, updatedBy: _u, ...stored } = def;
  void _b;
  void _a;
  void _u;
  const next = cubeDefinitionSchema.parse({
    ...stored,
    source: tableId,
    columns: nextColumns,
  });

  let nextConn: SourceConnection = source.config.connection ?? {};
  if (nextConn.mcp && fetched.recipe) {
    nextConn = { ...nextConn, mcp: { ...nextConn.mcp, recipe: fetched.recipe } };
    await updateSource(source.id, {
      config: { ...source.config, connection: nextConn },
    }).catch(() => undefined);
  }

  await saveApiSource({
    id: tableId,
    label: def.label,
    columns,
    rows,
    fetchedBy: by,
    sourceKey: source.key,
    sourceName: source.name,
    connection: nextConn,
  });
  await saveDefinition(next, by);

  // a source feeds one cube: detach the cube it fed before
  for (const d of defs) {
    if (d.id === def.id || d.builtin) continue;
    if ((await loadApiSourceMeta(d.source))?.sourceKey === sourceKey)
      await detachApiSource(d.source);
  }
  return { ok: true, tableId, removed };
}
