import { NextResponse, type NextRequest } from "next/server";
import { isSmtpConfigured } from "@/lib/alerts/deliver";
import { listEligibleAlertReports, validateAlertReportTarget } from "@/lib/alerts/runner";
import { createAlertRule, listAlertDeliveries, listAlertRules } from "@/lib/alerts/store";
import { ALERT_SECRET_MASK, alertRuleInputSchema, maskAlertRule } from "@/lib/alerts/types";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

function isMaskedUrl(url: string): boolean {
  return url === ALERT_SECRET_MASK || url.endsWith(`/${ALERT_SECRET_MASK}`);
}

export async function GET(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  const limitParam = Number(req.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(200, Math.trunc(limitParam))) : 50;

  const [rules, deliveries, reports] = await Promise.all([
    listAlertRules(),
    listAlertDeliveries(limit),
    listEligibleAlertReports(),
  ]);

  return NextResponse.json({
    rules: rules.map(maskAlertRule),
    deliveries,
    reports,
    smtpConfigured: isSmtpConfigured(),
  });
}

export async function POST(req: NextRequest) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
  }

  const parsed = alertRuleInputSchema.safeParse(body);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return NextResponse.json(
      { error: first?.message ?? "Ungültige Regelkonfiguration.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  if (parsed.data.channel.type === "webhook" && isMaskedUrl(parsed.data.channel.url)) {
    return NextResponse.json({ error: "Bitte gib eine vollständige Webhook-URL ein." }, { status: 400 });
  }

  const eligible = await validateAlertReportTarget(parsed.data.reportSlug);
  if (!eligible.ok) {
    return NextResponse.json({ error: eligible.error }, { status: 400 });
  }

  const created = await createAlertRule(parsed.data, {
    sub: user.sub,
    name: user.name || user.sub,
  });

  await recordAudit({
    actorSub: user.sub,
    actorName: user.name,
    action: "admin.alert.create",
    targetType: "alert_rule",
    targetId: created.id,
    meta: {
      name: created.name,
      kind: created.kind,
      reportSlug: created.reportSlug,
      channelType: created.channel.type,
      enabled: created.enabled,
    },
  });

  return NextResponse.json({ rule: maskAlertRule(created) }, { status: 201 });
}
