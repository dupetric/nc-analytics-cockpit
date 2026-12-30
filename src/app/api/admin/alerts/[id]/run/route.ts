import { NextResponse, type NextRequest } from "next/server";
import { executeAlertRule } from "@/lib/alerts/runner";
import { getAlertRule } from "@/lib/alerts/store";
import { maskAlertRule, type AlertTriggerKind } from "@/lib/alerts/types";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

function parseId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function POST(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  const { id: rawId } = await context.params;
  const id = parseId(rawId);
  if (!id) {
    return NextResponse.json({ error: "Ungültige Regel-ID." }, { status: 400 });
  }

  const rule = await getAlertRule(id);
  if (!rule) {
    return NextResponse.json({ error: "Regel nicht gefunden." }, { status: 404 });
  }

  let mode: AlertTriggerKind = "manual";
  try {
    const body = (await req.json()) as { mode?: unknown };
    if (body && body.mode === "test") mode = "test";
  } catch {
    // Empty body defaults to "manual"
  }

  const outcome = await executeAlertRule(rule, mode);
  const refreshed = (await getAlertRule(id)) ?? rule;

  await recordAudit({
    actorSub: user.sub,
    actorName: user.name,
    action: "admin.alert.run",
    targetType: "alert_rule",
    targetId: rule.id,
    outcome: outcome.delivery.status === "failed" ? "error" : "ok",
    meta: {
      name: rule.name,
      mode,
      status: outcome.delivery.status,
      measuredValue: outcome.measuredValue,
      durationMs: outcome.delivery.durationMs,
    },
  });

  return NextResponse.json({
    outcome,
    rule: maskAlertRule(refreshed),
  });
}
