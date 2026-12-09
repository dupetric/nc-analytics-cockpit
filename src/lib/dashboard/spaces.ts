import "server-only";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";

/**
 * Dashboard spaces: folders for dashboards on the Dashboards page (see
 * `browse.ts`). A dashboard names its space in `space`; a space itself only has a
 * name. All spaces live in one JSON file next to the dashboards.
 */

export const SPACE_ID = /^[a-z0-9]{6,16}$/;

export const spaceSchema = z.object({
  id: z.string().regex(SPACE_ID),
  name: z.string().trim().min(1).max(80),
  createdAt: z.string(),
});
export type DashboardSpace = z.infer<typeof spaceSchema>;

function file(): string {
  return path.resolve(process.cwd(), getConfig().DASHBOARDS_DIR, "..", "dashboard-spaces.json");
}

export async function listSpaces(): Promise<DashboardSpace[]> {
  try {
    const raw = JSON.parse((await readFile(file(), "utf8")).replace(/^﻿/, "")) as unknown;
    const parsed = z.array(spaceSchema).safeParse(raw);
    return parsed.success ? parsed.data : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "dashboard_spaces_read_failed", error: String(err) }));
    }
    return [];
  }
}

async function save(spaces: DashboardSpace[]): Promise<void> {
  const target = file();
  await mkdir(path.dirname(target), { recursive: true });
  // its own temp file per save: two saves at the same moment must not write into one file
  const tmp = `${target}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await writeFile(tmp, JSON.stringify(spaces, null, 2), "utf8");
  await rename(tmp, target);
}

export async function loadSpace(id: string): Promise<DashboardSpace | null> {
  return (await listSpaces()).find((s) => s.id === id) ?? null;
}

export async function createSpace(name: string): Promise<DashboardSpace> {
  const spaces = await listSpaces();
  const space: DashboardSpace = { id: Math.random().toString(36).slice(2, 12).padEnd(6, "0"), name: name.trim(), createdAt: new Date().toISOString() };
  await save([...spaces, space]);
  return space;
}

export async function renameSpace(id: string, name: string): Promise<DashboardSpace | null> {
  const spaces = await listSpaces();
  const current = spaces.find((s) => s.id === id);
  if (!current) return null;
  const next: DashboardSpace = { ...current, name: name.trim() };
  await save(spaces.map((s) => (s.id === id ? next : s)));
  return next;
}

export async function deleteSpace(id: string): Promise<void> {
  await save((await listSpaces()).filter((s) => s.id !== id));
}
