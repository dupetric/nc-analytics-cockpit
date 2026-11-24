import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { isTeam, type Team } from "@/lib/teams";
import { runMdxForViewer } from "@/lib/cube/resolve";
import { validateCubeQuery } from "@/lib/cube/run";

import { ensureCubes } from "@/lib/cube/definition-store";

export const runtime = "nodejs";

const executeSchema = z
  .object({
    cube: z.string().min(1).max(120),
    query: z.string().min(1).max(200_000),
    /** Team whose snapshot the query runs against; required unless `validateOnly` is set. */
    team: z.custom<Team>((v) => typeof v === "string" && isTeam(v), "Unbekanntes Team.").optional(),
    /** When true: schema-only validation (same check as the publish guard), no snapshot needed. */
    validateOnly: z.boolean().optional(),
  })
  .refine((o) => o.validateOnly === true || o.team !== undefined, {
    message: "Fehlendes Team für die Ausführung.",
  });

/**
 * POST /api/mdx/execute
 *
 * Runs an MDX-subset query against a team's snapshot through the exact same
 * pipeline as the `QueryCube` widget and the publish guard (`runCubeQuery`),
 * so whatever is executed here behaves identically to a rendered report.
 * Validation, parsing and aggregation all stay inside the cube sandbox.
 *
 * Body: `{ cube, query, team }` – or `{ cube, query, validateOnly: true }`.
 * Team access mirrors the report view rule (any member of the team; admin any).
 */
export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  await ensureCubes();

  const parsed = executeSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Eingabe: " + (parsed.error.issues[0]?.message ?? "") }, { status: 400 });
  }
  const { cube, query, validateOnly } = parsed.data;

  if (validateOnly) {
    const error = validateCubeQuery(cube, query);
    return NextResponse.json({ validateOnly: true, ok: error === null, error });
  }

  // Runs with the rights of the caller. The `team` of older clients is ignored:
  // which teams a query shows is a filter on the "Team" dimension.
  const run = await runMdxForViewer(user, cube, query);
  if (!run.ok) {
    return NextResponse.json({ error: run.error }, { status: 400 });
  }
  return NextResponse.json({ result: run.result });
}
