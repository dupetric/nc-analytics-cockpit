import "server-only";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { ROLES, type Role } from "@/lib/roles";
import type { User } from "@/lib/session";

/**
 * Report folders. A folder belongs to one cube and groups reports of that cube on
 * the Reports page. It can carry "data access roles": then only people who hold
 * one of these roles (in any team) see the folder and its reports; admins always
 * do. Without roles the folder is open to everyone who may see the reports.
 *
 * All folders live in one JSON file next to the report definitions.
 */

export const folderSchema = z.object({
  id: z.string().regex(/^[a-z0-9]{6,16}$/),
  /** Cube id the folder belongs to. */
  cube: z.string().min(1).max(120),
  name: z.string().trim().min(1).max(80),
  roles: z.array(z.enum(ROLES)).max(ROLES.length).default([]),
  createdAt: z.string(),
});
export type ReportFolder = z.infer<typeof folderSchema>;

function file(): string {
  return path.resolve(process.cwd(), getConfig().REPORT_DEFINITIONS_DIR, "..", "report-folders.json");
}

export async function listFolders(): Promise<ReportFolder[]> {
  try {
    const raw = JSON.parse((await readFile(file(), "utf8")).replace(/^﻿/, "")) as unknown;
    const parsed = z.array(folderSchema).safeParse(raw);
    return parsed.success ? parsed.data : [];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "report_folders_read_failed", error: String(err) }));
    }
    return [];
  }
}

async function save(folders: ReportFolder[]): Promise<void> {
  const target = file();
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  await writeFile(tmp, JSON.stringify(folders, null, 2), "utf8");
  await rename(tmp, target);
}

export async function loadFolder(id: string): Promise<ReportFolder | null> {
  return (await listFolders()).find((f) => f.id === id) ?? null;
}

export async function createFolder(cube: string, name: string): Promise<ReportFolder> {
  const folders = await listFolders();
  const folder: ReportFolder = { id: Math.random().toString(36).slice(2, 12).padEnd(6, "0"), cube, name: name.trim(), roles: [], createdAt: new Date().toISOString() };
  await save([...folders, folder]);
  return folder;
}

export async function updateFolder(id: string, patch: { name?: string; roles?: Role[] }): Promise<ReportFolder | null> {
  const folders = await listFolders();
  const current = folders.find((f) => f.id === id);
  if (!current) return null;
  const next: ReportFolder = { ...current, ...(patch.name ? { name: patch.name.trim() } : {}), ...(patch.roles ? { roles: [...new Set(patch.roles)] } : {}) };
  await save(folders.map((f) => (f.id === id ? next : f)));
  return next;
}

export async function deleteFolder(id: string): Promise<void> {
  await save((await listFolders()).filter((f) => f.id !== id));
}

/** Whether the user may see this folder and the reports in it. */
export function folderOpenFor(user: Pick<User, "role" | "memberships">, folder: ReportFolder | undefined): boolean {
  if (!folder || folder.roles.length === 0 || user.role === "admin") return true;
  return folder.roles.includes(user.role) || user.memberships.some((m) => folder.roles.includes(m.role));
}
