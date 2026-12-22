import path from "node:path";
import { z } from "zod";
import { getConfig } from "../../src/lib/config";
import { getClickHouseClient, isClickHouseConfigured } from "../../src/lib/db/clickhouse";
import {
  clickHouseTableForSource,
  clickHouseTableRowCount,
  createClickHouseStreamWriter,
} from "../../src/lib/cube/clickhouse-store";
import { quoteIdent } from "../../src/lib/cube/exec/clickhouse/compile";
import {
  storedApiSourceSchema,
  storedClickHouseSourceSchema,
  storedSourceSchema,
} from "../../src/lib/cube/definition-store";
import { fail } from "./runtime";
import { checkRows, readRows, writeRows } from "./streams";

export const sourceSchema = z.union([
  storedClickHouseSourceSchema,
  storedApiSourceSchema,
  storedSourceSchema.extend({
    kind: z.literal("csv").optional(),
  }),
]);
type Source = z.infer<typeof sourceSchema>;
export type Bronze = { id: string; database: string; table: string; columns: string[]; count: number };
export const bronzeFile = (s: Bronze) => s.table + ".jsonl.gz";

export function addSource(targets: Map<string, Bronze>, raw: unknown) {
  const parsed = sourceSchema.safeParse(raw);
  if (!parsed.success) fail("Invalid stored source");
  const s: Source = parsed.data;
  if (s.kind === "clickhouse") return; // customer-managed table
  if (!s.clickhouse) {
    if ((s.rowCount ?? s.rows.length) !== s.rows.length) fail("Missing source rows: " + s.id);
    return;
  }
  const table = clickHouseTableForSource(s.id);
  if (s.clickhouse.table !== table || targets.has(table) || s.rowCount == null)
    fail("Ambiguous Bronze descriptor: " + s.id);
  targets.set(table, {
    id: s.id,
    database: s.clickhouse.database ?? getConfig().CLICKHOUSE_DATABASE,
    table,
    columns: s.columns,
    count: s.rowCount,
  });
}

export async function checkTarget(s: Bronze, empty: boolean) {
  if (!isClickHouseConfigured() || getConfig().CLICKHOUSE_DATABASE !== s.database)
    fail("Matching ClickHouse configuration required");
  const count = await clickHouseTableRowCount(s.database, s.table);
  if (empty ? count !== null : count !== s.count) fail("Unexpected ClickHouse table state: " + s.table);
}

async function* query(s: Bronze) {
  const result = await getClickHouseClient().query({
    query: "SELECT * FROM " + quoteIdent(s.database) + "." + quoteIdent(s.table) + " ORDER BY _row_ord",
    format: "JSONEachRow",
  });
  let n = 0;
  for await (const batch of result.stream()) {
    for (const row of batch) {
      const value = row.json<Record<string, unknown>>();
      if (
        Number(value._row_ord) !== n++ ||
        Object.keys(value).length !== s.columns.length + 1 ||
        !s.columns.every((c) => typeof value[c] === "string")
      )
        fail("Invalid Bronze schema or ordinal");
      yield JSON.stringify(value);
    }
  }
  if (n !== s.count) fail("Incomplete Bronze export");
}

export async function exportBronze(dir: string, s: Bronze) {
  await checkTarget(s, false);
  return writeRows(query(s), path.join(dir, bronzeFile(s)));
}

export async function restoreBronze(dir: string, s: Bronze, expected: { rows: number; content: string }) {
  const writer = await createClickHouseStreamWriter(s.id, s.columns, { createOnly: true });
  try {
    let batch: Record<string, unknown>[] = [];
    for await (const line of readRows(path.join(dir, bronzeFile(s)))) {
      const row = JSON.parse(line);
      delete row._row_ord;
      batch.push(row);
      if (batch.length === 25000) {
        await writer.writeBatch(batch);
        batch = [];
      }
    }
    if (batch.length) await writer.writeBatch(batch);
    await writer.commit();
    checkRows(expected, await writeRows(query(s)));
  } catch (error) {
    await writer.abort();
    throw error;
  }
}
