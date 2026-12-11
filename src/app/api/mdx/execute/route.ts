import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getUser } from "@/lib/auth";
import { getCube } from "@/lib/cube/cubes";
import { ensureCubes } from "@/lib/cube/definition-store";
import { cubeQueryAnySchema, cubeQueryError } from "@/lib/cube/query";
import { runCubeForViewer, runMdxForViewer } from "@/lib/cube/resolve";
import { knownCubeList, validateCubeQuery } from "@/lib/cube/run";
import { isTeam, type Team } from "@/lib/teams";

export const runtime = "nodejs";

const executeSchema = z
  .object({
    cube: z.string().min(1).max(120),
    /** Accepts legacy MDX text OR a structured v1 / v2 cube query object. */
    query: z.union([z.string().min(1).max(200_000), cubeQueryAnySchema]),
    /** Team whose snapshot an MDX string query runs against; optional for structured queries or `validateOnly`. */
    team: z.custom<Team>((v) => typeof v === "string" && isTeam(v), "Unbekanntes Team.").optional(),
    /** When true: schema-only validation (same check as the publish guard), no snapshot needed. */
    validateOnly: z.boolean().optional(),
  })
  .refine((o) => o.validateOnly === true || typeof o.query !== "string" || o.team !== undefined, {
    message: "Fehlendes Team für die Ausführung.",
  });

/**
 * POST /api/mdx/execute
 *
 * Runs either an MDX-subset string query or a structured v1 / v2 cube query
 * through the exact same sandboxed pipeline as the `QueryCube` widget and
 * publish guard. Validation, parsing and aggregation all stay inside the cube
 * sandbox and enforce viewer `cubeScope` rights.
 *
 * Body: `{ cube, query, team? }` – or `{ cube, query, validateOnly: true }`.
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
    if (typeof query === "string") {
      const error = validateCubeQuery(cube, query);
      return NextResponse.json({ validateOnly: true, ok: error === null, error });
    }
    const cubeDef = getCube(cube);
    const error = cubeDef
      ? cubeQueryError(cubeDef, query)
      : `Unbekannter Cube „[${cube}]“. Bekannte Cubes: ${knownCubeList()}.`;
    return NextResponse.json({ validateOnly: true, ok: error === null, error });
  }

  // Runs with the rights of the caller (`cubeScope`).
  const run =
    typeof query === "string"
      ? await runMdxForViewer(user, cube, query)
      : await runCubeForViewer(user, cube, query);
  if (!run.ok) {
    return NextResponse.json({ error: run.error }, { status: 400 });
  }
  return NextResponse.json({ result: run.result });
}
