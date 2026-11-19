import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { getConfig } from "../config";
import type { Team } from "../teams";
import { loadLatestPersistent, saveSnapshotPersistent } from "../db/history";
import { mockSnapshot } from "./mock-data";
import { snapshotSchema, type Snapshot } from "./schema";

function dir(team: Team): string {
  return path.resolve(getConfig().REPORTS_DIR, team);
}

function datedPath(s: Snapshot): string {
  return path.join(dir(s.team), `${s.generatedAt.slice(0, 10)}.json`);
}

/** Writes the JSON files (dated copy + atomic latest.json). */
async function writeFiles(s: Snapshot): Promise<string> {
  const d = dir(s.team);
  await mkdir(d, { recursive: true });
  const json = JSON.stringify(s, null, 2);
  const dated = datedPath(s);
  await writeFile(dated, json, "utf8");
  // Atomic replace so the dashboard never reads a half-written file
  const tmp = path.join(d, "latest.json.tmp");
  await writeFile(tmp, json, "utf8");
  await rename(tmp, path.join(d, "latest.json"));
  return dated;
}

/**
 * Persists a snapshot. The PostgreSQL history store is written when
 * DATABASE_URL is set, the JSON files are ALWAYS written (zweischichtbetrieb:
 * dashboard + rollback work without the DB).
 */
export async function saveSnapshot(s: Snapshot): Promise<string> {
  await saveSnapshotPersistent(s);
  return writeFiles(s);
}

/** Latest pre-generated report: DB-first (when configured), then JSON file, then sample data. */
export async function loadSnapshot(team: Team): Promise<Snapshot | null> {
  const fromDb = await loadLatestPersistent(team);
  if (fromDb) return fromDb;

  return loadSnapshotFile(team);
}

/** Reads only the JSON file – used by the import script (no DB/mock mixed in). */
export async function loadSnapshotFile(team: Team): Promise<Snapshot | null> {
  try {
    const raw = await readFile(path.join(dir(team), "latest.json"), "utf8");
    return snapshotSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "snapshot_unreadable", team, error: String(err) }));
    }
  }
  // Fallback: no file, no DB → sample data in mock mode, otherwise null.
  if (getConfig().TIDI_MODE === "mock") return mockSnapshot(team);
  return null;
}
