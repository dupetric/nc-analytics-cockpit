import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET() {
  const { databaseEnabled } = await import("@/lib/db/history").catch(() => ({
    databaseEnabled: () => false as boolean,
  }));
  const dbConfigured = databaseEnabled();

  let dbConnected = false;
  if (dbConfigured) {
    const { query, closePool } = await import("@/lib/db/pool");
    try {
      await query<{ ok: number }>(`SELECT 1 AS ok`);
      dbConnected = true;
    } catch {
      dbConnected = false;
    } finally {
      await closePool().catch(() => undefined);
    }
  }

  const { checkClickHouseHealth } = await import("@/lib/cube/clickhouse-store").catch(() => ({
    checkClickHouseHealth: async () => ({ configured: false as const, reachable: false as const }),
  }));
  const ch = await checkClickHouseHealth();

  return NextResponse.json({
    ok: (!dbConfigured || dbConnected) && (!ch.configured || ch.reachable),
    db: { configured: dbConfigured, connected: dbConnected },
    clickhouse: {
      configured: ch.configured,
      connected: ch.reachable,
      ...("database" in ch ? { database: ch.database } : {}),
    },
  });
}
