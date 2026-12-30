import "server-only";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { getPool, isDatabaseConfigured, query } from "@/lib/db/pool";
import { ROLES, type Role } from "@/lib/roles";
import type { User } from "@/lib/session";

/**
 * Dashboard spaces: folders for dashboards on the Dashboards page (see
 * `browse.ts`). A dashboard names its space in `space`; a space may carry
 * optional RBAC `roles` (mirroring `report_folders`): when non-empty, only
 * people holding one of those roles (or admins) see the space and its
 * dashboards. Stored in PostgreSQL (`dashboard_spaces`, Migration 0006 + 0009)
 * when `DATABASE_URL` is configured, else in `dashboard-spaces.json`.
 */

export const SPACE_ID = /^[a-z0-9]{6,16}$/;

export const spaceSchema = z.object({
  id: z.string().regex(SPACE_ID),
  name: z.string().trim().min(1).max(80),
  roles: z.array(z.enum(ROLES)).max(ROLES.length).default([]),
  createdAt: z.string(),
});
export type DashboardSpace = z.infer<typeof spaceSchema>;

function file(): string {
  return path.resolve(process.cwd(), getConfig().DASHBOARDS_DIR, "..", "dashboard-spaces.json");
}

function fromRow(row: Record<string, unknown>): DashboardSpace {
  const parsedRoles = z.array(z.enum(ROLES)).safeParse(Array.isArray(row.roles) ? row.roles : []);
  return {
    id: String(row.id),
    name: String(row.name),
    roles: parsedRoles.success ? parsedRoles.data : [],
    createdAt: row.created_at ? new Date(String(row.created_at)).toISOString() : new Date().toISOString(),
  };
}

export async function listSpaces(): Promise<DashboardSpace[]> {
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT id, name, roles, created_at FROM dashboard_spaces ORDER BY created_at ASC, id ASC`,
    );
    return rows.map(fromRow);
  }
  try {
    const raw = JSON.parse((await readFile(file(), "utf8")).replace(/^\uFEFF/, "")) as unknown;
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
  const tmp = `${target}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await writeFile(tmp, JSON.stringify(spaces, null, 2), "utf8");
  await rename(tmp, target);
}

export async function loadSpace(id: string): Promise<DashboardSpace | null> {
  if (isDatabaseConfigured()) {
    const rows = await query<Record<string, unknown>>(
      `SELECT id, name, roles, created_at FROM dashboard_spaces WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ? fromRow(rows[0]) : null;
  }
  return (await listSpaces()).find((s) => s.id === id) ?? null;
}

export async function createSpace(name: string, roles: Role[] = []): Promise<DashboardSpace> {
  const space: DashboardSpace = {
    id: Math.random().toString(36).slice(2, 12).padEnd(6, "0"),
    name: name.trim(),
    roles: [...new Set(roles)],
    createdAt: new Date().toISOString(),
  };
  if (isDatabaseConfigured()) {
    const res = await getPool().query(
      `INSERT INTO dashboard_spaces (id, name, roles, created_at) VALUES ($1, $2, $3::jsonb, $4) RETURNING id, name, roles, created_at`,
      [space.id, space.name, JSON.stringify(space.roles), space.createdAt],
    );
    return fromRow(res.rows[0] as Record<string, unknown>);
  }
  const spaces = await listSpaces();
  await save([...spaces, space]);
  return space;
}

export async function updateSpace(
  id: string,
  patch: { name?: string; roles?: Role[] },
): Promise<DashboardSpace | null> {
  if (isDatabaseConfigured()) {
    const current = await loadSpace(id);
    if (!current) return null;
    const next: DashboardSpace = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.roles !== undefined ? { roles: [...new Set(patch.roles)] } : {}),
    };
    const res = await getPool().query(
      `UPDATE dashboard_spaces SET name = $2, roles = $3::jsonb WHERE id = $1 RETURNING id, name, roles, created_at`,
      [id, next.name, JSON.stringify(next.roles)],
    );
    return res.rows[0] ? fromRow(res.rows[0] as Record<string, unknown>) : null;
  }
  const spaces = await listSpaces();
  const current = spaces.find((s) => s.id === id);
  if (!current) return null;
  const next: DashboardSpace = {
    ...current,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.roles !== undefined ? { roles: [...new Set(patch.roles)] } : {}),
  };
  await save(spaces.map((s) => (s.id === id ? next : s)));
  return next;
}

export async function renameSpace(id: string, name: string): Promise<DashboardSpace | null> {
  return updateSpace(id, { name });
}

/** Whether the user may see this space and the dashboards inside it (admins always see everything). */
export function spaceOpenFor(
  user: Pick<User, "role" | "memberships">,
  space: DashboardSpace | undefined | null,
): boolean {
  if (!space || space.roles.length === 0 || user.role === "admin") return true;
  return space.roles.includes(user.role) || user.memberships.some((m) => space.roles.includes(m.role));
}

export async function deleteSpace(id: string): Promise<void> {
  if (isDatabaseConfigured()) {
    await getPool().query(`DELETE FROM dashboard_spaces WHERE id = $1`, [id]);
    return;
  }
  await save((await listSpaces()).filter((s) => s.id !== id));
}
