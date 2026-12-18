/**
 * Production Backup, Verify & Restore CLI (`npm run backup`).
 *
 * Usage:
 *   npm run backup -- create [--out ./backups/manual]
 *   npm run backup -- verify <backup-dir>
 *   npm run backup -- restore <backup-dir> --confirm
 *
 * Backs up:
 *   1. All operational metadata (cube definitions, source descriptors, dashboards,
 *      dashboard spaces, report folders, recent sync runs) into `metadata.json`.
 *   2. Every managed ClickHouse Bronze table (`src_*`) as gzipped `JSONEachRow`
 *      streams (`clickhouse/<table>.jsonl.gz`). Silver tables are rebuilt
 *      deterministically from Bronze + Cube definitions on demand.
 *   3. `manifest.json` with SHA-256 integrity hashes for every file in the bundle.
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import Module from "node:module";
import path from "node:path";
import readline from "node:readline";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

const origResolve = (Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename;
(Module as unknown as { _resolveFilename: (...args: unknown[]) => string })._resolveFilename = function (
  request: unknown,
  ...rest: unknown[]
) {
  if (request === "server-only") return "node:path";
  return origResolve.call(this, request, ...rest);
};

interface BackupManifestEntry {
  path: string;
  sha256: string;
  bytes: number;
}

interface BackupManifest {
  version: 1;
  createdAt: string;
  clickhouseDatabase: string | null;
  clickhouseTables: Array<{ table: string; sourceId: string; columns: string[]; rowCount: number }>;
  files: BackupManifestEntry[];
}

async function hashFile(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash("sha256");
  const info = await stat(filePath);
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
  return { sha256: hash.digest("hex"), bytes: info.size };
}

async function createBackup(outDir: string): Promise<void> {
  const [
    { getConfig },
    { isClickHouseConfigured, getClickHouseClient },
    { closePool },
    { listDefinitions, listSourceTables },
    { listDashboards },
    { listSpaces },
    { listFolders },
    { listSyncRuns },
    { clickHouseTableForSource, checkClickHouseHealth },
    { quoteIdent },
  ] = await Promise.all([
    import("../src/lib/config"),
    import("../src/lib/db/clickhouse"),
    import("../src/lib/db/pool"),
    import("../src/lib/cube/definition-store"),
    import("../src/lib/dashboard/store"),
    import("../src/lib/dashboard/spaces"),
    import("../src/lib/report/folders"),
    import("../src/lib/sync/queue"),
    import("../src/lib/cube/clickhouse-store"),
    import("../src/lib/cube/exec/clickhouse/compile"),
  ]);

  try {
    await mkdir(outDir, { recursive: true });
    const [definitions, sources, dashboards, spaces, folders, syncRuns] = await Promise.all([
      listDefinitions(),
      listSourceTables(),
      listDashboards(),
      listSpaces(),
      listFolders(),
      listSyncRuns({ limit: 200 }),
    ]);

    const metadata = {
      version: 1,
      exportedAt: new Date().toISOString(),
      definitions: definitions.filter((d) => !d.builtin),
      sources: sources.filter((s) => s.kind !== "sample"),
      dashboards,
      spaces,
      folders,
      syncRuns,
    };

    const files: BackupManifestEntry[] = [];
    const metaRel = "metadata.json";
    const metaPath = path.join(outDir, metaRel);
    await writeFile(metaPath, JSON.stringify(metadata, null, 2), "utf8");
    const metaHash = await hashFile(metaPath);
    files.push({ path: metaRel, ...metaHash });

    const clickhouseTables: BackupManifest["clickhouseTables"] = [];
    let chDb: string | null = null;

    const health = await checkClickHouseHealth();
    if (isClickHouseConfigured() && health.configured && health.reachable) {
      chDb = getConfig().CLICKHOUSE_DATABASE;
      const chDir = path.join(outDir, "clickhouse");
      await mkdir(chDir, { recursive: true });
      const client = getClickHouseClient();

      for (const src of sources) {
        if (src.kind === "sample" || src.kind === "clickhouse") continue;
        const table = clickHouseTableForSource(src.id);
        const rel = `clickhouse/${table}.jsonl.gz`;
        const dest = path.join(outDir, rel);
        try {
          const rs = await client.query({
            query: `SELECT * FROM ${quoteIdent(chDb)}.${quoteIdent(table)} ORDER BY _row_ord`,
            format: "JSONEachRow",
          });
          const stream = rs.stream();
          const gzip = createGzip({ level: 6 });
          const out = createWriteStream(dest);

          let lineCount = 0;
          async function* toLines() {
            for await (const rows of stream) {
              for (const row of rows) {
                lineCount += 1;
                yield `${JSON.stringify(row.json())}\n`;
              }
            }
          }

          await pipeline(toLines(), gzip, out);
          const h = await hashFile(dest);
          files.push({ path: rel, ...h });
          clickhouseTables.push({
            table,
            sourceId: src.id,
            columns: src.columns,
            rowCount: lineCount,
          });
        } catch (err) {
          console.warn(
            JSON.stringify({
              event: "backup.clickhouse.skip",
              sourceId: src.id,
              table,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    }

    const manifest: BackupManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      clickhouseDatabase: chDb,
      clickhouseTables,
      files,
    };
    await writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");

    console.log(
      JSON.stringify({
        event: "backup.created",
        outDir,
        files: files.length,
        definitions: metadata.definitions.length,
        dashboards: dashboards.length,
        clickhouseTables: clickhouseTables.length,
      }),
    );
  } finally {
    await closePool().catch(() => undefined);
  }
}

async function verifyBackup(backupDir: string): Promise<BackupManifest> {
  const manifestRaw = await readFile(path.join(backupDir, "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as BackupManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.files)) {
    throw new Error("Ungültiges Backup-Manifest.");
  }
  for (const entry of manifest.files) {
    const abs = path.resolve(backupDir, entry.path);
    const actual = await hashFile(abs);
    if (actual.sha256 !== entry.sha256 || actual.bytes !== entry.bytes) {
      throw new Error(`Integritätsprüfung fehlgeschlagen für ${entry.path} (SHA-256 stimmt nicht überein).`);
    }
  }
  console.log(
    JSON.stringify({
      event: "backup.verified",
      backupDir,
      files: manifest.files.length,
      clickhouseTables: manifest.clickhouseTables.length,
    }),
  );
  return manifest;
}

async function restoreBackup(backupDir: string, confirmed: boolean): Promise<void> {
  if (!confirmed) {
    throw new Error("Restore erfordert explizit das Flag --confirm.");
  }
  const manifest = await verifyBackup(backupDir);

  const [
    { isClickHouseConfigured },
    { closePool },
    { saveDefinition },
    { saveDashboard },
    { createClickHouseStreamWriter },
  ] = await Promise.all([
    import("../src/lib/db/clickhouse"),
    import("../src/lib/db/pool"),
    import("../src/lib/cube/definition-store"),
    import("../src/lib/dashboard/store"),
    import("../src/lib/cube/clickhouse-store"),
  ]);

  try {
    const meta = JSON.parse(await readFile(path.join(backupDir, "metadata.json"), "utf8")) as {
      definitions?: Array<Parameters<typeof saveDefinition>[0]>;
      dashboards?: Array<Parameters<typeof saveDashboard>[0]>;
    };

    let restoredDefs = 0;
    for (const def of meta.definitions ?? []) {
      await saveDefinition(def, "backup-restore");
      restoredDefs += 1;
    }

    let restoredDashboards = 0;
    for (const dash of meta.dashboards ?? []) {
      await saveDashboard(dash);
      restoredDashboards += 1;
    }

    let restoredTables = 0;
    if (isClickHouseConfigured()) {
      for (const tbl of manifest.clickhouseTables) {
        const gzPath = path.resolve(backupDir, `clickhouse/${tbl.table}.jsonl.gz`);
        const writer = await createClickHouseStreamWriter(tbl.sourceId, tbl.columns);
        try {
          const rl = readline.createInterface({
            input: createReadStream(gzPath).pipe(createGunzip()),
            crlfDelay: Infinity,
          });
          let batch: Record<string, unknown>[] = [];
          for await (const line of rl) {
            if (!line.trim()) continue;
            const parsed = JSON.parse(line) as Record<string, unknown>;
            delete parsed._row_ord;
            batch.push(parsed);
            if (batch.length >= 25_000) {
              await writer.writeBatch(batch);
              batch = [];
            }
          }
          if (batch.length > 0) await writer.writeBatch(batch);
          await writer.commit();
          restoredTables += 1;
        } catch (err) {
          await writer.abort();
          throw err;
        }
      }
    }

    console.log(
      JSON.stringify({
        event: "backup.restored",
        backupDir,
        restoredDefs,
        restoredDashboards,
        restoredTables,
      }),
    );
  } finally {
    await closePool().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "create") {
    const outIdx = args.indexOf("--out");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const outDir =
      outIdx !== -1 && args[outIdx + 1]
        ? path.resolve(process.cwd(), args[outIdx + 1]!)
        : path.resolve(process.cwd(), "backups", `cockpit-${stamp}`);
    await createBackup(outDir);
    return;
  }

  if (cmd === "verify") {
    const dir = args[1];
    if (!dir) throw new Error("Verwendung: npm run backup -- verify <backup-dir>");
    await verifyBackup(path.resolve(process.cwd(), dir));
    return;
  }

  if (cmd === "restore") {
    const dir = args[1];
    if (!dir) throw new Error("Verwendung: npm run backup -- restore <backup-dir> --confirm");
    await restoreBackup(path.resolve(process.cwd(), dir), args.includes("--confirm"));
    return;
  }

  console.error("Verwendung: npm run backup -- <create [--out dir] | verify <dir> | restore <dir> --confirm>");
  process.exit(1);
}

main().catch((err) => {
  console.error(JSON.stringify({ event: "backup.error", error: err instanceof Error ? err.message : String(err) }));
  process.exit(1);
});
