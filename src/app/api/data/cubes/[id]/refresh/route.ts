import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth";
import { isBuiltinCube } from "@/lib/cube/builtin";
import { loadDefinition, loadSourceTable } from "@/lib/cube/definition-store";
import { isAdmin } from "@/lib/roles";
import { enqueueSyncJob } from "@/lib/sync/queue";
import { runCubeSourceSync } from "@/lib/sync/runner";

export const runtime = "nodejs";

/**
 * POST /api/data/cubes/{id}/refresh – reloads the rows of a cube from its
 * API/MCP/Jira/Excel source (admin only).
 *
 * - Default (synchronous): runs `runCubeSourceSync` with Schema-Drift Guard,
 *   streaming ClickHouse Bronze ingestion, Silver pre-materialization, and
 *   `sync_runs` audit logging. Live tables stay untouched on error or drift block.
 * - With `{ async: true }`: enqueues a durable job in `sync_jobs` for the
 *   dedicated background worker (`npm run worker`) and returns HTTP 202.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isAdmin(user.role)) return NextResponse.json({ error: "Nur Admins können das Datenmodell ändern." }, { status: 403 });

  const { id } = await ctx.params;
  if (isBuiltinCube(id)) return NextResponse.json({ error: "Mitgelieferte Cubes können nicht neu geladen werden." }, { status: 400 });
  const def = await loadDefinition(id);
  if (!def) return NextResponse.json({ error: "Cube nicht gefunden." }, { status: 404 });
  const table = await loadSourceTable(def.source);
  if (!table) return NextResponse.json({ error: "Die Quelle dieses Cubes fehlt." }, { status: 400 });
  if (table.info.kind !== "api") {
    return NextResponse.json({ error: "Nur Cubes mit API- oder MCP-Quelle können neu geladen werden (nicht für CSV- oder Beispieldaten)." }, { status: 400 });
  }

  const body = (await req.json().catch(() => null)) as { mode?: unknown; async?: unknown } | null;
  const forceMcpMode = body?.mode === "llm" || body?.mode === "recipe" ? body.mode : undefined;

  if (body?.async === true) {
    const { job, deduplicated } = await enqueueSyncJob({
      targetType: "cube_source",
      targetId: def.source,
      triggerKind: "manual",
      requestedBy: user.name,
      options: forceMcpMode ? { forceMcpMode } : {},
    });
    return NextResponse.json(
      { ok: true, queued: true, jobId: job.id, deduplicated },
      { status: 202 },
    );
  }

  const { result, run } = await runCubeSourceSync({
    sourceId: def.source,
    triggerKind: "manual",
    triggeredBy: user.name,
    ...(forceMcpMode ? { forceMcpMode } : {}),
  });

  if (!result.ok) {
    console.log(
      JSON.stringify({
        event: result.driftBlocked ? "data_area_refresh_drift_blocked" : "data_area_refresh_failed",
        sub: user.sub,
        id,
        runId: run.id,
        error: result.error,
      }),
    );
    return NextResponse.json(
      {
        error: result.error,
        ...(result.driftBlocked ? { driftBlocked: true, added: result.added, removed: result.removed } : {}),
        runId: run.id,
      },
      { status: result.driftBlocked ? 409 : 422 },
    );
  }

  console.log(
    JSON.stringify({
      event: "data_area_refreshed",
      sub: user.sub,
      id,
      runId: run.id,
      rows: result.rowCount,
      asOf: result.asOf,
      ...(result.extractionMode ? { extractionMode: result.extractionMode } : {}),
    }),
  );
  return NextResponse.json({
    ok: true,
    runId: run.id,
    rowCount: result.rowCount,
    columns: result.columns,
    asOf: result.asOf,
    added: result.added,
    removed: result.removed,
    driftPolicy: result.driftPolicy,
    ...(result.driftWarning ? { driftWarning: result.driftWarning } : {}),
    preview: result.sample.slice(0, 8),
    ...(result.extractionMode ? { extractionMode: result.extractionMode } : {}),
    ...(result.toolCalls ? { toolCalls: result.toolCalls } : {}),
  });
}
