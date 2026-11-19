import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getConfig } from "@/lib/config";
import { generateSnapshot } from "@/lib/report/generate";
import { saveSnapshot } from "@/lib/report/store";
import { isTeam, TEAMS, type Team } from "@/lib/teams";

export const runtime = "nodejs";
export const maxDuration = 900;

function authorized(req: NextRequest): boolean {
  const expected = getConfig().REPORTS_TOKEN;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  if (!expected || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/** Called by a scheduler (cron, systemd timer, k8s CronJob): POST /api/reports/generate[?team=basic] */
export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const only = req.nextUrl.searchParams.get("team");
  const teams: Team[] = isTeam(only) ? [only] : [...TEAMS];
  const results: Record<string, string> = {};

  for (const team of teams) {
    try {
      results[team] = await saveSnapshot(await generateSnapshot(team));
    } catch (err) {
      console.error(JSON.stringify({ event: "report_failed", team, error: String(err) }));
      results[team] = `failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const ok = Object.values(results).every((r) => !r.startsWith("failed"));
  return NextResponse.json({ ok, results }, { status: ok ? 200 : 500 });
}
