import "server-only";
import type { User } from "@/lib/session";
import { ensureClickHouseSource, previewClickHouseRows } from "@/lib/cube/clickhouse-store";
import { loadDefinition, loadSourceTable, type SourceKind } from "@/lib/cube/definition-store";
import type { CubeDefinition, SourceRow } from "@/lib/cube/definition";
import { isClickHouseConfigured } from "@/lib/db/clickhouse";
import { canSeePerPersonIn, isAdmin } from "@/lib/roles";

const PREVIEW_ROWS = 8;

/** What the column mapping editor (`MappingEditor`) needs for one cube. */
export type MappingData = {
  definition: CubeDefinition;
  source: { label: string; kind: SourceKind; rowCount: number; asOf: string; columns: string[]; url?: string; fetchedBy?: string };
  /** First rows of the source; empty for viewers who may not see raw rows. */
  preview: SourceRow[];
  readOnly: boolean;
  builtin: boolean;
};

/**
 * Loads the mapping of one cube for `user`, or null when the cube or its source
 * is gone. Everyone logged in may read a mapping; only admins change it. Raw
 * rows of the source are shown to admins only – and to people with the
 * per-person right when the source holds names. Shared by the cube page
 * (`/data/[id]`) and the Data Mapping tab of a source (`/data/sources/[id]`).
 */
export async function loadMappingData(user: User, cubeId: string): Promise<MappingData | null> {
  const def = await loadDefinition(cubeId);
  if (!def) return null;
  const table = await loadSourceTable(def.source);
  if (!table) return null;

  const admin = isAdmin(user.role);
  const personal = def.columns.some((c) => c.personal);
  const mayPreview = admin || (!personal && user.teams.length > 0) || canSeePerPersonIn(user, user.teams);
  // the stored definition carries bookkeeping fields the editor must not send back
  const { builtin, updatedAt: _a, updatedBy: _b, ...definition } = def;
  void _a;
  void _b;

  let preview: SourceRow[] = [];
  if (mayPreview) {
    if (isClickHouseConfigured()) {
      const stamp = `${table.info.asOf}|${table.info.rowCount}`;
      const target = await ensureClickHouseSource({
        sourceId: table.info.id,
        columns: table.info.columns,
        rowCount: table.info.rowCount,
        stamp,
        explicitTarget: table.info.clickhouse,
        loadRows: () => table.rows,
      });
      preview = await previewClickHouseRows(target, table.info.columns, PREVIEW_ROWS);
    } else {
      preview = table.rows.slice(0, PREVIEW_ROWS);
    }
  }

  return {
    definition,
    source: {
      label: table.info.label,
      kind: table.info.kind,
      rowCount: table.info.rowCount,
      asOf: table.info.asOf,
      columns: table.info.columns,
      url: table.info.url,
      fetchedBy: table.info.uploadedBy,
    },
    preview,
    readOnly: !!builtin || !admin,
    builtin: !!builtin,
  };
}
