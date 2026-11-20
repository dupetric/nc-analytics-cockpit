import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { isTeam, type Team } from "@/lib/teams";
import { loadSnapshot } from "@/lib/report/store";
import { runCubeQuery, validateCubeQuery } from "@/lib/cube/run";
import { loadSourceFactsForCube } from "@/lib/cube/source-facts";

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

  const parsed = executeSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Ungültige Eingabe: " + (parsed.error.issues[0]?.message ?? "") }, { status: 400 });
  }
  const { cube, query, validateOnly } = parsed.data;

  if (validateOnly) {
    const error = validateCubeQuery(cube, query);
    return NextResponse.json({ validateOnly: true, ok: error === null, error });
  }

  // After the refine above `team` is guaranteed present when we reach this point.
  const team = parsed.data.team as Team;
  if (user.role !== "admin" && !user.teams.includes(team)) {
    return NextResponse.json({ error: "Keine Berechtigung für dieses Team." }, { status: 403 });
  }

  const snapshot = await loadSnapshot(team);
  if (!snapshot) {
    return NextResponse.json({ error: "Kein Datenstand für dieses Team vorhanden." }, { status: 404 });
  }

  const sourceFacts = await loadSourceFactsForCube(cube);
  const run = runCubeQuery(cube, query, snapshot, sourceFacts);
  if (!run.ok) {
    return NextResponse.json({ error: run.error }, { status: 400 });
  }
  return NextResponse.json({ result: run.result });
}
