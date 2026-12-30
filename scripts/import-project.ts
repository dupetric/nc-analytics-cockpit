/** One-shot, insert-only migration of the JSON stores. Never use DB-first readers here. */
import { z } from "zod";
import type { PoolClient } from "pg";
import { run, fail } from "./recovery/runtime";
import { advanceSequence, transaction, type Table } from "./recovery/postgres";
import { projectFiles, readJson } from "./recovery/files";
import { addSource, checkTarget, sourceSchema, type Bronze } from "./recovery/bronze";
import { isDatabaseConfigured } from "../src/lib/db/pool";
import { metricSlug } from "../src/lib/db/history";
import { cubeDefinitionSchema } from "../src/lib/cube/definition";
import { SAMPLE_SOURCE } from "../src/lib/cube/dataset";
import { dashboardSchema } from "../src/lib/dashboard/store";
import { homeSchema } from "../src/lib/dashboard/home";
import { spaceSchema } from "../src/lib/dashboard/spaces";
import { folderSchema } from "../src/lib/report/folders";
import { dbPayload, editorReportDefSchema } from "../src/lib/report/editor/store";
import { snapshotSchema } from "../src/lib/report/schema";
import { SOURCE_KINDS } from "../src/lib/source-types";
import { SOURCE_KEY_RE_FILE } from "../src/lib/sources-file";

const id = z.number().int().positive().safe();
const connector = z.object({
  id,
  key: z.string().regex(SOURCE_KEY_RE_FILE),
  name: z.string().min(1),
  kind: z.enum(SOURCE_KINDS),
  config: z.record(z.unknown()),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const syncColumns = {
  sync_jobs: [
    "id",
    "targetType",
    "targetId",
    "status",
    "triggerKind",
    "requestedBy",
    "options",
    "attempts",
    "maxAttempts",
    "runAfter",
    "lockedAt",
    "lockedBy",
    "startedAt",
    "finishedAt",
    "lastError",
    "createdAt",
    "updatedAt",
  ],
  sync_runs: [
    "id",
    "jobId",
    "sourceId",
    "sourceKey",
    "sourceLabel",
    "triggerKind",
    "triggeredBy",
    "status",
    "rowsLoaded",
    "columnsAdded",
    "columnsRemoved",
    "driftPolicy",
    "extractionMode",
    "durationMs",
    "errorMessage",
    "startedAt",
    "finishedAt",
  ],
};

async function migrate(db: PoolClient) {
  const files = await projectFiles();
  if (!files.length) fail("No JSON stores found");
  const targets = new Map<string, Bronze>();
  const counts: Record<string, number> = {};
  let identical = 0;
  let nextId = "1";

  // Column names and conflict keys below are constants. Pass values only as parameters.
  // PostgreSQL compares typed rows (timestamps and JSONB) rather than JSON text order.
  async function put(table: Table, keys: string[], record: Record<string, unknown>) {
    const cols = Object.keys(record).filter((k) => record[k] !== undefined);
    const fields = cols.join(",");
    const incoming =
      "WITH incoming AS (SELECT " + fields + " FROM jsonb_populate_record(NULL::" + table + ",$1::jsonb)) ";
    const data = [JSON.stringify(record)];
    const matches = cols.map((k) => "i." + k + " IS NOT DISTINCT FROM t." + k).join(" AND ");
    const { rows } = await db.query(
      incoming +
        "SELECT " +
        matches +
        " AS matches FROM " +
        table +
        " t JOIN incoming i USING (" +
        keys.join(",") +
        ")",
      data,
    );
    if (rows.length) {
      if (!rows[0].matches) fail("Conflicting " + table + " record in " + current);
      identical++;
      return;
    }
    await db.query(incoming + "INSERT INTO " + table + " (" + fields + ") SELECT * FROM incoming", data);
    counts[table] = (counts[table] ?? 0) + 1;
  }

  // nextval normally survives rollback. Transactional RESTART isolates generated IDs in previews.
  for (const name of ["reports", "snapshots", "metric_daily", "metric_hourly"] as const)
    await advanceSequence(db, name);
  let current = "";
  for (const { store, file, name, target } of files) {
    current = name;
    const raw = await readJson(target);
    function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>) {
      const result = schema.safeParse(raw);
      if (!result.success) fail("Invalid record: " + name);
      return result.data;
    }
    function checkKey(key: string) {
      if (key + ".json" !== file) fail("Filename/key mismatch: " + name);
    }
    switch (store) {
      case "connectors": {
        if (file === ".next-id.json") {
          nextId = String(parse(z.object({ nextId: id })).nextId);
          break;
        }
        const c = parse(connector);
        checkKey(c.key);
        await put("data_sources", ["key"], {
          id: c.id,
          key: c.key,
          name: c.name,
          kind: c.kind,
          config: c.config,
          enabled: c.enabled,
          created_at: c.createdAt,
          updated_at: c.updatedAt,
        });
        break;
      }
      case "sources": {
        const s = parse(sourceSchema);
        checkKey(s.id);
        addSource(targets, raw);
        await put("source_tables", ["id"], {
          id: s.id,
          kind: s.kind ?? "csv",
          payload: raw,
          updated_by: s.kind === "api" ? s.fetchedBy : s.kind === "clickhouse" ? undefined : s.uploadedBy,
          updated_at: s.kind === "api" ? s.fetchedAt : s.kind === "clickhouse" ? s.refreshedAt : s.uploadedAt,
        });
        break;
      }
      case "cubes": {
        const c = parse(cubeDefinitionSchema);
        checkKey(c.id);
        const meta = parse(z.object({ updatedAt: z.string().optional(), updatedBy: z.string().optional() }));
        await put("cube_definitions", ["id"], {
          id: c.id,
          payload: raw,
          updated_at: meta.updatedAt,
          updated_by: meta.updatedBy,
        });
        break;
      }
      case "dashboards": {
        const d = parse(dashboardSchema);
        checkKey(d.slug);
        await put("dashboards", ["slug"], {
          slug: d.slug,
          title: d.title,
          space_id: d.space ?? null,
          payload: raw,
          updated_at: d.updatedAt,
        });
        break;
      }
      case "spaces":
        for (const s of parse(z.array(spaceSchema)))
          await put("dashboard_spaces", ["id"], {
            id: s.id,
            name: s.name,
            roles: s.roles,
            created_at: s.createdAt,
          });
        break;
      case "folders":
        for (const f of parse(z.array(folderSchema)))
          await put("report_folders", ["id"], {
            id: f.id,
            cube: f.cube,
            name: f.name,
            roles: f.roles,
            created_at: f.createdAt,
          });
        break;
      case "reports": {
        const r = parse(editorReportDefSchema);
        checkKey(r.slug);
        const owner = await db.query("SELECT subject FROM users WHERE subject=$1", [r.ownerSub]);
        await put("reports", ["slug"], {
          slug: r.slug,
          title: r.title,
          description: r.description ?? null,
          team: r.team,
          status: r.status,
          owner_sub: owner.rows[0]?.subject ?? null,
          updated_by_sub: r.updatedBySub,
          published_at: r.publishedAt ?? null,
          created_at: r.createdAt,
          updated_at: r.updatedAt,
          definition: JSON.parse(dbPayload(r)),
        });
        break;
      }
      case "sync": {
        const table = file === "sync-jobs.json" ? "sync_jobs" : "sync_runs";
        for (const item of parse(z.array(z.object({ id }).catchall(z.unknown())))) {
          const values: Record<string, unknown> = {};
          for (const k of syncColumns[table]) {
            if (!(k in item)) fail("Missing sync field in " + name);
            values[k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())] = item[k];
          }
          await put(table, ["id"], values);
        }
        break;
      }
      case "alertrules":
      case "alertdeliveries": {
        const isRules = store === "alertrules";
        const table: Table = isRules ? "alert_rules" : "alert_deliveries";
        const cols = isRules
          ? [
              "id",
              "name",
              "kind",
              "enabled",
              "reportSlug",
              "schedule",
              "condition",
              "channel",
              "ownerSub",
              "ownerName",
              "lastEvaluatedAt",
              "lastTriggeredAt",
              "lastStatus",
              "lastError",
              "createdAt",
              "updatedAt",
            ]
          : [
              "id",
              "ruleId",
              "ruleName",
              "kind",
              "triggerKind",
              "status",
              "measuredValue",
              "summary",
              "errorMessage",
              "durationMs",
              "createdAt",
            ];
        for (const item of parse(z.array(z.object({ id }).catchall(z.unknown())))) {
          const values: Record<string, unknown> = {};
          for (const k of cols) {
            if (k in item) values[k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase())] = item[k];
          }
          await put(table, ["id"], values);
        }
        break;
      }
      case "settings":
        switch (file) {
          case "design.json":
            parse(z.object({ design: z.enum(["netcup", "anexia"]) }));
            await put("settings", ["key"], { key: "design", value: raw });
            break;
          case "brand.json":
            parse(z.object({ name: z.string().min(1) }).passthrough());
            await put("settings", ["key"], { key: "brand", value: raw });
            break;
          case "theme.json":
            parse(z.object({ light: z.record(z.unknown()).optional(), dark: z.record(z.unknown()).optional() }).passthrough());
            await put("settings", ["key"], { key: "theme", value: raw });
            break;
          case "ai.json":
            parse(z.object({ providers: z.array(z.unknown()), assignments: z.record(z.unknown()) }).passthrough());
            await put("settings", ["key"], { key: "ai", value: raw });
            break;
          case "audit.json": {
            const auditItem = z.object({
              id,
              createdAt: z.string(),
              actorSub: z.string().min(1),
              actorName: z.string().nullable().optional(),
              action: z.string().min(1),
              targetType: z.string().nullable().optional(),
              targetId: z.string().nullable().optional(),
              outcome: z.string().optional(),
              meta: z.record(z.unknown()).optional(),
            });
            for (const item of parse(z.array(auditItem))) {
              await put("audit_logs", ["id"], {
                id: item.id,
                created_at: item.createdAt,
                actor_sub: item.actorSub,
                actor_name: item.actorName ?? null,
                action: item.action,
                target_type: item.targetType ?? null,
                target_id: item.targetId ?? null,
                outcome: item.outcome ?? "ok",
                meta: item.meta ?? {},
              });
            }
            break;
          }
          default:
            fail("Unsupported settings file: " + name);
        }
        break;
      case "home": {
        const h = parse(homeSchema);
        const subHash = file.replace(/\.json$/, "");
        await put("user_home_layouts", ["sub_hash"], {
          sub_hash: subHash,
          payload: raw,
          updated_at: h.updatedAt,
        });
        break;
      }
      case "basic":
      case "technical": {
        const s = parse(snapshotSchema);
        if (s.team !== store) fail("Wrong snapshot team: " + name);
        await put("snapshots", ["team", "generated_at"], {
          team: s.team,
          generated_at: s.generatedAt,
          data_as_of: s.dataAsOf || s.generatedAt,
          source: s.source,
          payload: raw,
        });
        const day = new Date(s.generatedAt).toISOString().slice(0, 10);
        for (const horizon of ["day", "7d", "30d"] as const) {
          for (const k of s.kpis[horizon])
            await put("metric_daily", ["team", "metric", "horizon", "day"], {
              team: s.team,
              metric: metricSlug(k.label),
              label: k.label,
              horizon,
              day,
              value: k.value,
              unit: k.suffix ?? null,
              source: s.source,
            });
        }
        for (const q of s.openByQueue)
          await put("metric_hourly", ["team", "metric", "captured_at"], {
            team: s.team,
            metric: "open:" + metricSlug(q.name),
            label: q.name,
            captured_at: s.generatedAt,
            value: q.open,
            source: s.source,
          });
        break;
      }
    }
  }
  for (const t of targets.values()) await checkTarget(t, false);
  const missing = await db.query(
    `
    SELECT 1 FROM cube_definitions c LEFT JOIN source_tables s ON s.id = c.payload->>'source'
      WHERE c.payload->>'source' <> $1 AND s.id IS NULL
    UNION ALL SELECT 1 FROM reports r LEFT JOIN report_folders f ON f.id = r.definition->>'folder'
      WHERE r.definition->>'folder' IS NOT NULL AND f.id IS NULL
    UNION ALL SELECT 1 FROM dashboards d LEFT JOIN dashboard_spaces p ON p.id = d.space_id
      WHERE d.space_id IS NOT NULL AND p.id IS NULL LIMIT 1`,
    [SAMPLE_SOURCE.id],
  );
  if (missing.rows.length) fail("Missing source, report folder or dashboard space");
  await advanceSequence(db, "data_sources", nextId);
  for (const name of ["sync_jobs", "sync_runs", "audit_logs", "alert_rules", "alert_deliveries"] as const)
    await advanceSequence(db, name);
  return { files: files.length, inserted: counts, identical };
}

void run(async () => {
  const args = process.argv.slice(2);
  if (!isDatabaseConfigured()) fail("DATABASE_URL required");
  if (args.length > 1 || (args.length && !["--confirm", "--dry-run"].includes(args[0])))
    fail("Use --dry-run or --confirm");
  const apply = args[0] === "--confirm";
  const result = await transaction(apply ? "import" : "preview", migrate);
  console.log(JSON.stringify({ event: apply ? "migration.committed" : "migration.preview_rolled_back", ...result }));
});
