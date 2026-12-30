import { NextResponse } from "next/server";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { listTeams, listUsers } from "@/lib/admin";
import { getChatConnection } from "@/lib/ai-config";
import { checkClickHouseHealth } from "@/lib/cube/clickhouse-store";
import { getClickHouseRunner } from "@/lib/db/clickhouse";
import { isDatabaseConfigured, query } from "@/lib/db/pool";
import { getConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

export type OverviewStats = {
  counts: { usersActive: number; usersTotal: number; teams: number; snapshots: number; dataSources: number; reportRuns: number };
  system: { cpuLoad: number; cpuCount: number; memUsedPercent: number; memFree: number; memTotal: number; uptimeHours: number; platform: string; arch: string };
  deps: {
    db: { enabled: boolean; healthy: boolean };
    clickhouse: { enabled: boolean; healthy: boolean; database?: string };
    tidi: { enabled: boolean; healthy: boolean; mode: string };
    llm: { enabled: boolean; healthy: boolean };
  };
  versions: { app: string; next: string; react: string; node: string; postgres: string; clickhouse: string };
  /** level + i18n-key (settings.overview.messagesKeys) + optionale Params. */
  messages: { level: "ok" | "info" | "warn" | "error"; key: string; params?: Record<string, string | number> }[];
};

async function count(sql: string, params?: unknown[]): Promise<number> {
  const rows = await query<{ n: string }>(sql, params).catch(() => null);
  return rows?.[0] ? Number(rows[0].n) : 0;
}

export async function GET(): Promise<NextResponse> {
  const user = await getUser();
  if (!user || !isAdmin(user.role)) {
    return NextResponse.json({ error: "Kein Zugriff" }, { status: 403 });
  }

  const cfg = getConfig();
  const dbEnabled = isDatabaseConfigured();
  let dbHealthy = false;
  let postgresVersion = "";
  if (dbEnabled) {
    try {
      await query<{ ok: number }>(`SELECT 1`);
      dbHealthy = true;
      const v = await query<{ version: string }>(`SELECT version()`);
      postgresVersion = v[0]?.version.match(/PostgreSQL\s+([\d.]+)/)?.[1] ?? "";
    } catch {
      dbHealthy = false;
    }
  }

  const [users, teams, snapshots, dataSources, reportRuns, chHealth, chatConn] = await Promise.all([
    listUsers().catch(() => []),
    listTeams().catch(() => []),
    count(`SELECT count(*)::text AS n FROM snapshots`),
    count(`SELECT count(*)::text AS n FROM data_sources`),
    count(`SELECT count(*)::text AS n FROM report_runs`),
    checkClickHouseHealth().catch(() => ({ configured: false as const, reachable: false as const })),
    getChatConnection().catch(() => ({ baseUrl: cfg.LLM_BASE_URL, apiKey: cfg.LLM_API_KEY || "", model: cfg.LLM_MODEL_ASK })),
  ]);
  const activeUsers = users.filter((u) => u.is_active).length;

  const clickhouseEnabled = chHealth.configured;
  const clickhouseHealthy = chHealth.reachable;
  let clickhouseVersion = "";
  if (clickhouseEnabled && clickhouseHealthy) {
    try {
      const rows = await getClickHouseRunner().queryRows<{ version?: string }>(
        "SELECT version() AS version",
        {},
        { timeoutMs: 2_000 },
      );
      clickhouseVersion = String(rows[0]?.version ?? "").trim();
    } catch {
      clickhouseVersion = "";
    }
  }

  const load = (os.loadavg()[0] ?? 0) / Math.max(1, os.cpus().length);
  const memTotal = os.totalmem();
  const memFree = os.freemem();

  const tidiEnabled = cfg.TIDI_MODE !== "mock" && Boolean(cfg.TIDI_API_URL || cfg.TIDI_MCP_URL);
  const llmEnabled = Boolean(chatConn.apiKey);

  const pkg = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
  ) as { version?: string; dependencies?: Record<string, string> };
  const deps = pkg.dependencies ?? {};

  const messages: OverviewStats["messages"] = [];
  if (dbEnabled) {
    messages.push(dbHealthy ? { level: "ok", key: "dbOk" } : { level: "error", key: "dbDown" });
  } else {
    messages.push({ level: "info", key: "dbOff" });
  }
  if (clickhouseEnabled) {
    messages.push(clickhouseHealthy ? { level: "ok", key: "chOk" } : { level: "error", key: "chDown" });
  }
  messages.push(
    snapshots > 0
      ? { level: "ok", key: "snapshotsSome", params: { n: snapshots } }
      : { level: "warn", key: "snapshotsNone" },
  );
  messages.push(
    llmEnabled
      ? { level: "ok", key: "llmOk", params: { model: chatConn.model } }
      : { level: "warn", key: "llmOff" },
  );
  if (cfg.TIDI_MODE === "mock") {
    messages.push({ level: "warn", key: "tidiMock" });
  } else if (tidiEnabled) {
    messages.push({ level: "ok", key: "tidiOn", params: { mode: cfg.TIDI_MODE } });
  } else {
    messages.push({ level: "info", key: "tidiOff" });
  }

  return NextResponse.json({
    counts: {
      usersActive: activeUsers,
      usersTotal: users.length,
      teams: teams.length,
      snapshots,
      dataSources,
      reportRuns,
    },
    system: {
      cpuLoad: Math.min(100, Math.round(load * 100)),
      cpuCount: os.cpus().length,
      memUsedPercent: Math.round(((memTotal - memFree) / Math.max(1, memTotal)) * 100),
      memFree,
      memTotal,
      uptimeHours: Math.round(os.uptime() / 360) / 10,
      platform: `${os.platform()} ${os.arch()}`,
      arch: os.arch(),
    },
    deps: {
      db: { enabled: dbEnabled, healthy: dbHealthy },
      clickhouse: {
        enabled: clickhouseEnabled,
        healthy: clickhouseHealthy,
        ...("database" in chHealth ? { database: chHealth.database } : {}),
      },
      tidi: { enabled: tidiEnabled, healthy: tidiEnabled, mode: cfg.TIDI_MODE },
      llm: { enabled: llmEnabled, healthy: llmEnabled },
    },
    versions: {
      app: pkg.version ?? "–",
      next: deps.next ?? "–",
      react: deps.react ?? "–",
      node: process.version,
      postgres: postgresVersion || "–",
      clickhouse: clickhouseVersion || "–",
    },
    messages,
  } satisfies OverviewStats);
}
