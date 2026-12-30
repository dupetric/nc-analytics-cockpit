import { NextResponse, type NextRequest } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.get("probe") === "live") {
    return NextResponse.json({ ok: true, probe: "live" }, { status: 200 });
  }

  const { databaseEnabled } = await import("@/lib/db/history").catch(() => ({
    databaseEnabled: () => false as boolean,
  }));
  const dbConfigured = databaseEnabled();

  let dbConnected = false;
  if (dbConfigured) {
    const { query } = await import("@/lib/db/pool");
    try {
      await query<{ ok: number }>(`SELECT 1 AS ok`);
      dbConnected = true;
    } catch {
      dbConnected = false;
    }
  }

  const { checkClickHouseHealth } = await import("@/lib/cube/clickhouse-store").catch(() => ({
    checkClickHouseHealth: async () => ({ configured: false as const, reachable: false as const }),
  }));
  const ch = await checkClickHouseHealth();

  const ok = (!dbConfigured || dbConnected) && (!ch.configured || ch.reachable);

  return NextResponse.json(
    {
      ok,
      db: { configured: dbConfigured, connected: dbConnected },
      clickhouse: {
        configured: ch.configured,
        connected: ch.reachable,
        ...("database" in ch ? { database: ch.database } : {}),
      },
    },
    { status: ok ? 200 : 503 },
  );
}
