import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { getConfig } from "../config";
import type { Team } from "../teams";
import { mockSnapshot } from "./mock-data";
import { snapshotSchema, type Snapshot } from "./schema";

function dir(team: Team): string {
  return path.resolve(getConfig().REPORTS_DIR, team);
}

export async function saveSnapshot(s: Snapshot): Promise<string> {
  const d = dir(s.team);
  await mkdir(d, { recursive: true });
  const json = JSON.stringify(s, null, 2);
  const dated = path.join(d, `${s.generatedAt.slice(0, 10)}.json`);
  await writeFile(dated, json, "utf8");
  // Atomic replace so the dashboard never reads a half-written file
  const tmp = path.join(d, "latest.json.tmp");
  await writeFile(tmp, json, "utf8");
  await rename(tmp, path.join(d, "latest.json"));
  return dated;
}

/** Latest pre-generated report; in mock mode falls back to the sample data. */
export async function loadSnapshot(team: Team): Promise<Snapshot | null> {
  try {
    const raw = await readFile(path.join(dir(team), "latest.json"), "utf8");
    return snapshotSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "snapshot_unreadable", team, error: String(err) }));
    }
    return getConfig().TIDI_MODE === "mock" ? mockSnapshot(team) : null;
  }
}
