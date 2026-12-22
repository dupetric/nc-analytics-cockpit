/** Offline recovery of the file stores, PostgreSQL and managed ClickHouse Bronze data. */
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { fail, run } from "./recovery/runtime";
import { isDatabaseConfigured } from "../src/lib/db/pool";
import { encryptSecret, decryptSecret } from "../src/lib/secrets";
import { destination, projectFiles, readJson } from "./recovery/files";
import { digest, checkRows, writeRows, readRows } from "./recovery/streams";
import { exportTable, migrationFiles, names, pgFile, restoreTables, transaction } from "./recovery/postgres";
import { addSource, bronzeFile, checkTarget, exportBronze, restoreBronze, type Bronze } from "./recovery/bronze";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative().safe();
const fileSchema = z.object({ bytes: count, sha256: hash }).strict();
const streamSchema = fileSchema.extend({
  rows: count,
  content: hash,
  next: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .nullable(),
});
const schema = z
  .object({
    version: z.literal(2),
    createdAt: z.string().datetime(),
    keyCheck: z.string(),
    migrations: z.array(z.string()),
    files: z.record(fileSchema),
    postgres: z.record(streamSchema).nullable(),
    bronze: z.record(streamSchema),
  })
  .strict();
type Manifest = z.infer<typeof schema>;

async function copyChecked(from: string, to: string) {
  await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
  await copyFile(from, to, constants.COPYFILE_EXCL);
  return digest(to);
}

// Derive required tables from the actual descriptors, not an optional list in the manifest.
async function bronzeTargets(dir: string, m: Manifest) {
  const targets = new Map<string, Bronze>();
  if (m.postgres) {
    for await (const line of readRows(path.join(dir, pgFile("source_tables")))) {
      addSource(targets, JSON.parse(line).payload);
    }
  } else {
    for (const name of Object.keys(m.files)) {
      if (destination(name).store === "sources") addSource(targets, await readJson(path.join(dir, name)));
    }
  }
  return [...targets.values()];
}

async function create(dir: string) {
  await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 });
  await mkdir(dir, { mode: 0o700 }); // no mixing backups, even after an interrupted export
  const m: Manifest = {
    version: 2,
    createdAt: new Date().toISOString(),
    files: {},
    postgres: null,
    bronze: {},
    keyCheck: encryptSecret("cockpit-recovery-v2"),
    migrations: await migrationFiles(),
  };
  for (const { name, target } of await projectFiles()) {
    const src = await digest(target);
    m.files[name] = await copyChecked(target, path.join(dir, name));
    if (src.sha256 !== m.files[name].sha256) fail("File changed during backup: " + name);
  }
  if (isDatabaseConfigured()) {
    m.postgres = await transaction("backup", async (db) => {
      const tables: NonNullable<Manifest["postgres"]> = {};
      for (const name of names) {
        const summary = await exportTable(db, name, dir);
        tables[pgFile(name)] = { ...summary, ...(await digest(path.join(dir, pgFile(name)))) };
      }
      return tables;
    });
  }
  for (const target of await bronzeTargets(dir, m)) {
    const name = bronzeFile(target);
    const summary = await exportBronze(dir, target);
    m.bronze[name] = { ...summary, next: null, ...(await digest(path.join(dir, name))) };
  }
  const manifest = path.join(dir, "manifest.json");
  await writeFile(manifest, JSON.stringify(m, null, 2), { flag: "wx", mode: 0o600 });
  await writeFile(manifest + ".sha256", (await digest(manifest)).sha256, { flag: "wx", mode: 0o600 });
  await verify(dir);
}

async function verify(dir: string) {
  const manifest = path.join(dir, "manifest.json");
  const manifestDigest = await digest(manifest);
  const raw = await readJson(manifest);
  if ((raw as { version?: number })?.version === 1)
    fail("Legacy v1 is a partial export. Keep the original data and recreate a v2 backup.");
  if (manifestDigest.sha256 !== (await readFile(manifest + ".sha256", "utf8"))) fail("Manifest checksum mismatch");
  const parsed = schema.safeParse(raw);
  if (!parsed.success) fail("Invalid or incompatible backup manifest");
  const m = parsed.data;
  if (JSON.stringify(m.migrations) !== JSON.stringify(await migrationFiles()))
    fail("Use the checkout matching the backup schema");
  if (decryptSecret(m.keyCheck) !== "cockpit-recovery-v2") fail("Source encryption key required");
  async function check(name: string, expected: z.infer<typeof fileSchema>) {
    const actual = await digest(path.join(dir, name));
    if (expected.sha256 !== actual.sha256 || expected.bytes !== actual.bytes) fail("Checksum mismatch: " + name);
  }
  for (const [name, meta] of Object.entries(m.files)) {
    destination(name);
    await check(name, meta);
    await readJson(path.join(dir, name));
  }
  async function checkStream(name: string, meta: z.infer<typeof streamSchema>) {
    if (!meta) fail("Missing stream: " + name);
    await check(name, meta);
    checkRows(meta, await writeRows(readRows(path.join(dir, name))));
  }
  if (m.postgres) {
    if (Object.keys(m.postgres).length !== names.length) fail("Incomplete PostgreSQL inventory");
    for (const table of names) await checkStream(pgFile(table), m.postgres[pgFile(table)]);
  }
  const targets = await bronzeTargets(dir, m);
  if (targets.length !== Object.keys(m.bronze).length) fail("Incomplete ClickHouse inventory");
  for (const target of targets) {
    const name = bronzeFile(target);
    await checkStream(name, m.bronze[name]);
    if (m.bronze[name].rows !== target.count) fail("Bronze row count mismatch");
  }
  return { m, targets };
}

async function restore(dir: string) {
  const { m, targets } = await verify(dir);
  if (Boolean(m.postgres) !== isDatabaseConfigured()) fail("Restore using the original storage mode");
  if ((await projectFiles()).length) fail("Refusing to overwrite an existing file store");
  for (const target of targets) await checkTarget(target, true);
  async function publish() {
    for (const target of targets) await restoreBronze(dir, target, m.bronze[bronzeFile(target)]);
    for (const [name, meta] of Object.entries(m.files)) {
      const actual = await copyChecked(path.join(dir, name), destination(name).target);
      if (actual.sha256 !== meta.sha256) fail("Restored file mismatch: " + name);
    }
  }
  const tables = m.postgres;
  if (tables) {
    await transaction("restore", async (db) => {
      await restoreTables(db, dir, tables);
      await publish();
    });
  } else await publish();
}

void run(async () => {
  const [command, arg, option, ...extra] = process.argv.slice(2);
  if (extra.length) fail("Unexpected arguments");
  if (command === "create" && (!arg || (arg === "--out" && option))) {
    const dir = path.resolve(option ?? path.join("backups", "cockpit-" + Date.now()));
    await create(dir);
    console.log(JSON.stringify({ event: "backup.created", dir }));
  } else if (command === "verify" && arg && !option) {
    await verify(path.resolve(arg));
    console.log(JSON.stringify({ event: "backup.verified" }));
  } else if (command === "restore" && arg && option === "--confirm") {
    await restore(path.resolve(arg));
    console.log(JSON.stringify({ event: "backup.restored" }));
  } else fail("Usage: backup create [--out NEW_DIR] | verify DIR | restore DIR --confirm");
});
