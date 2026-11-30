import "server-only";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { dashboardTileSchema, type DashboardTile } from "./store";

/**
 * The personal start page: every person arranges their own reports on the grid
 * of the dashboards. Like a dashboard it only stores WHICH reports are shown and
 * where – never numbers; they are computed with the viewer's rights on every visit.
 *
 * One JSON file per person in `DASHBOARDS_DIR/home/`, named by a hash of the
 * session `sub` (no name or e-mail in the file system), written via temp file +
 * rename. The dashboard list ignores the folder (it only reads `*.json` files).
 */

export const homeSchema = z.object({
  tiles: z.array(dashboardTileSchema).max(24).default([]),
  updatedAt: z.string(),
});
export type HomeLayout = z.infer<typeof homeSchema>;

function fileFor(sub: string): string {
  const id = createHash("sha256").update(sub).digest("hex").slice(0, 32);
  return path.resolve(process.cwd(), getConfig().DASHBOARDS_DIR, "home", `${id}.json`);
}

/** The person's start page layout; empty when they never arranged one. */
export async function loadHome(sub: string): Promise<DashboardTile[]> {
  try {
    const parsed = homeSchema.safeParse(JSON.parse((await readFile(fileFor(sub), "utf8")).replace(/^﻿/, "")));
    return parsed.success ? parsed.data.tiles : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(JSON.stringify({ event: "home_read_failed", error: String(err) }));
    return [];
  }
}

export async function saveHome(sub: string, tiles: DashboardTile[]): Promise<void> {
  const file = fileFor(sub);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify({ tiles, updatedAt: new Date().toISOString() } satisfies HomeLayout, null, 2), "utf8");
  await rename(tmp, file);
}
