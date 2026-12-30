import { NextResponse, type NextRequest } from "next/server";
import { validateAlertReportTarget } from "@/lib/alerts/runner";
import { deleteAlertRule, getAlertRule, mergeMaskedAlertChannel, updateAlertRule } from "@/lib/alerts/store";
import { ALERT_SECRET_MASK, alertRuleInputSchema, maskAlertRule } from "@/lib/alerts/types";
import { recordAudit } from "@/lib/audit";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

function parseId(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function isMaskedUrl(url: string): boolean {
  return url === ALERT_SECRET_MASK || url.endsWith(`/${ALERT_SECRET_MASK}`);
}

export async function PUT(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  const { id: rawId } = await context.params;
  const id = parseId(rawId);
  if (!id) {
    return NextResponse.json({ error: "Ungültige Regel-ID." }, { status: 400 });
  }

  const existing = await getAlertRule(id);
  if (!existing) {
    return NextResponse.json({ error: "Regel nicht gefunden." }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Ungültiger JSON-Body." }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Ungültige Regeldaten." }, { status: 400 });
  }

  const patch = body as Record<string, unknown>;
  const candidate = {
    name: patch.name !== undefined ? patch.name : existing.name,
    kind: patch.kind !== undefined ? patch.kind : existing.kind,
    enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
    reportSlug: patch.reportSlug !== undefined ? patch.reportSlug : existing.reportSlug,
    schedule: patch.schedule !== undefined ? patch.schedule : existing.schedule,
    condition: patch.condition !== undefined ? patch.condition : existing.condition,
    channel: patch.channel !== undefined ? patch.channel : existing.channel,
  };

  const parsed = alertRuleInputSchema.safeParse(candidate);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return NextResponse.json(
      { error: first?.message ?? "Ungültige Regelkonfiguration.", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  const mergedChannel = mergeMaskedAlertChannel(parsed.data.channel, existing.channel);
  if (
    mergedChannel.type === "webhook" &&
    (!mergedChannel.url || isMaskedUrl(mergedChannel.url) || !/^https?:\/\/.+/.test(mergedChannel.url))
  ) {
    return NextResponse.json({ error: "Bitte gib eine vollständige Webhook-URL ein." }, { status: 400 });
  }

  const eligible = await validateAlertReportTarget(parsed.data.reportSlug);
  if (!eligible.ok) {
    return NextResponse.json({ error: eligible.error }, { status: 400 });
  }

  const updated = await updateAlertRule(id, { ...parsed.data, channel: mergedChannel });
  if (!updated) {
    return NextResponse.json({ error: "Regel nicht gefunden." }, { status: 404 });
  }

  await recordAudit({
    actorSub: user.sub,
    actorName: user.name,
    action: "admin.alert.update",
    targetType: "alert_rule",
    targetId: updated.id,
    meta: {
      name: updated.name,
      kind: updated.kind,
      reportSlug: updated.reportSlug,
      channelType: updated.channel.type,
      enabled: updated.enabled,
    },
  });

  return NextResponse.json({ rule: maskAlertRule(updated) });
}

export async function DELETE(_req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  const { id: rawId } = await context.params;
  const id = parseId(rawId);
  if (!id) {
    return NextResponse.json({ error: "Ungültige Regel-ID." }, { status: 400 });
  }

  const existing = await getAlertRule(id);
  if (!existing) {
    return NextResponse.json({ error: "Regel nicht gefunden." }, { status: 404 });
  }

  await deleteAlertRule(id);

  await recordAudit({
    actorSub: user.sub,
    actorName: user.name,
    action: "admin.alert.delete",
    targetType: "alert_rule",
    targetId: id,
    meta: {
      name: existing.name,
      kind: existing.kind,
      reportSlug: existing.reportSlug,
    },
  });

  return NextResponse.json({ ok: true });
}
