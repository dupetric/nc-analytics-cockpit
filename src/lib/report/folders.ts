import "server-only";
import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { getPool, isDatabaseConfigured, query } from "@/lib/db/pool";
import { ROLES, type Role } from "@/lib/roles";
import type { User } from "@/lib/session";

/**
 * Report folders. A folder belongs to one cube and groups reports of that cube on
 * the Reports page. It can carry "data access roles": then only people who hold
 * one of these roles (in any team) see the folder and its reports; admins always
 * do. Without roles the folder is open to everyone who may see the reports.
 *
 * Stored in PostgreSQL (`report_folders`, Migration 0006) when `DATABASE_URL` is
 * set, otherwise in `report-folders.json`.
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

function fromRow(row: Record<string, unknown>): ReportFolder | null {
  const parsed = folderSchema.safeParse({
    id: String(row.id),
    cube: String(row.cube),
    name: String(row.name),
    roles: Array.isArray(row.roles) ? row.roles : [],
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
  });
  return parsed.success ? parsed.data : null;
}

export async function listFolders(): Promise<ReportFolder[]> {
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT id, cube, name, roles, created_at FROM report_folders ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(fromRow).filter((f): f is ReportFolder => f !== null);
  }
  try {
    const raw = JSON.parse((await readFile(file(), "utf8")).replace(/^\uFEFF/, "")) as unknown;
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
  await writeFileAtomic(target, JSON.stringify(folders, null, 2));
}

export async function loadFolder(id: string): Promise<ReportFolder | null> {
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT id, cube, name, roles, created_at FROM report_folders WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }
  return (await listFolders()).find((f) => f.id === id) ?? null;
}

export async function createFolder(cube: string, name: string): Promise<ReportFolder> {
  const folder: ReportFolder = {
    id: Math.random().toString(36).slice(2, 12).padEnd(6, "0"),
    cube,
    name: name.trim(),
    roles: [],
    createdAt: new Date().toISOString(),
  };
  if (isDatabaseConfigured()) {
    const res = await getPool().query(
      `INSERT INTO report_folders (id, cube, name, roles, created_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id, cube, name, roles, created_at`,
      [folder.id, folder.cube, folder.name, JSON.stringify(folder.roles), folder.createdAt],
    );
    return fromRow(res.rows[0] as Record<string, unknown>) ?? folder;
  }
  const folders = await listFolders();
  await save([...folders, folder]);
  return folder;
}

export async function updateFolder(id: string, patch: { name?: string; roles?: Role[] }): Promise<ReportFolder | null> {
  if (isDatabaseConfigured()) {
    const current = await loadFolder(id);
    if (!current) return null;
    const next: ReportFolder = {
      ...current,
      ...(patch.name ? { name: patch.name.trim() } : {}),
      ...(patch.roles ? { roles: [...new Set(patch.roles)] } : {}),
    };
    const res = await getPool().query(
      `UPDATE report_folders SET name = $2, roles = $3::jsonb WHERE id = $1
       RETURNING id, cube, name, roles, created_at`,
      [id, next.name, JSON.stringify(next.roles)],
    );
    return res.rows[0] ? fromRow(res.rows[0] as Record<string, unknown>) : null;
  }
  const folders = await listFolders();
  const current = folders.find((f) => f.id === id);
  if (!current) return null;
  const next: ReportFolder = {
    ...current,
    ...(patch.name ? { name: patch.name.trim() } : {}),
    ...(patch.roles ? { roles: [...new Set(patch.roles)] } : {}),
  };
  await save(folders.map((f) => (f.id === id ? next : f)));
  return next;
}

export async function deleteFolder(id: string): Promise<void> {
  if (isDatabaseConfigured()) {
    await getPool().query(`DELETE FROM report_folders WHERE id = $1`, [id]);
    return;
  }
  await save((await listFolders()).filter((f) => f.id !== id));
}

/** Whether the user may see this folder and the reports in it. */
export function folderOpenFor(user: Pick<User, "role" | "memberships">, folder: ReportFolder | undefined): boolean {
  if (!folder || folder.roles.length === 0 || user.role === "admin") return true;
  return folder.roles.includes(user.role) || user.memberships.some((m) => folder.roles.includes(m.role));
}
