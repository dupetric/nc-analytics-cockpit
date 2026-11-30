import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { MappingEditor } from "@/components/data/MappingEditor";
import { getUser } from "@/lib/auth";
import { loadDefinition, loadSourceTable } from "@/lib/cube/definition-store";
import { canSeePerPersonIn, isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

const PREVIEW_ROWS = 8;

/**
 * The column mapping of one cube. Everyone who is logged in may read the
 * mapping; only admins change it. Raw rows of the source are shown to admins
 * only – and to people with the per-person right when the source holds names.
 */
export default async function DataAreaPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { id } = await params;
  const def = await loadDefinition(id);
  if (!def) notFound();
  const table = await loadSourceTable(def.source);
  if (!table) notFound();

  const admin = isAdmin(user.role);
  const personal = def.columns.some((c) => c.personal);
  const mayPreview = admin || (!personal && user.teams.length > 0) || canSeePerPersonIn(user, user.teams);
  // the stored definition carries bookkeeping fields the editor must not send back
  const { builtin, updatedAt: _a, updatedBy: _b, ...definition } = def;
  void _a;
  void _b;

  return (
    <>
      <header className="top reports-head">
        <h1>
          {def.label}
        </h1>
        <div className="filters">
          <Link className="btn small" href="/data">
            ← Source Data
          </Link>
        </div>
      </header>
      <MappingEditor
        initial={definition}
        source={{
          label: table.info.label,
          kind: table.info.kind,
          rowCount: table.info.rowCount,
          asOf: table.info.asOf,
          columns: table.info.columns,
          url: table.info.url,
          fetchedBy: table.info.uploadedBy,
        }}
        preview={mayPreview ? table.rows.slice(0, PREVIEW_ROWS) : []}
        readOnly={builtin || !admin}
        builtin={builtin}
      />
    </>
  );
}
