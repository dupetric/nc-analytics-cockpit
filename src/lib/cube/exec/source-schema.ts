/**
 * Pure Zod validation schema for ClickHouse analytical source descriptors
 * (Spec v2.0, Phase 0 plumbing).
 *
 * Strictly allowlists SQL identifiers (`database`, `table`, `columns`) at save
 * and load time so unvalidated strings can never reach SQL rendering.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { z } from "zod";

export type SourceKind = "sample" | "csv" | "api" | "clickhouse";

export const CLICKHOUSE_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const storedClickHouseSourceSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,60}$/, "Ungültige Quellen-ID."),
  label: z.string().min(1).max(80),
  kind: z.literal("clickhouse"),
  database: z.string().regex(CLICKHOUSE_IDENTIFIER_RE, "Ungültiger ClickHouse-Datenbankname.").optional(),
  table: z.string().regex(CLICKHOUSE_IDENTIFIER_RE, "Ungültiger ClickHouse-Tabellenname."),
  mode: z.enum(["mergeTree", "replacing"]).default("mergeTree"),
  columns: z
    .array(z.string().regex(CLICKHOUSE_IDENTIFIER_RE, "Ungültiger ClickHouse-Spaltenname."))
    .min(1)
    .max(160),
  description: z.string().max(300).optional(),
  rowCount: z.number().int().nonnegative().default(0),
  refreshedAt: z.string().optional(),
});

export type StoredClickHouseSource = z.infer<typeof storedClickHouseSourceSchema>;

export function validateClickHouseSource(
  raw: unknown,
): { ok: true; data: StoredClickHouseSource } | { ok: false; error: string } {
  const parsed = storedClickHouseSourceSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Ungültige ClickHouse-Quellendefinition." };
  }
  return { ok: true, data: parsed.data };
}
