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

  return NextResponse.json({
    ok: !dbConfigured || dbConnected,
    db: { configured: dbConfigured, connected: dbConnected },
  });
}
