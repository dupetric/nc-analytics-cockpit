import "server-only";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { getPool, isDatabaseConfigured, query } from "@/lib/db/pool";
import { dashboardFilterConfigSchema, type DashboardFilterConfig } from "./filters";

export type { DashboardFilterConfig };

/**
 * Dashboards: saved reports arranged on one page (the third step after Source
 * Data and Reports). A dashboard only stores WHICH reports it shows and how wide;
 * the numbers are computed when it is opened, with the viewer's rights.
 *
 * Stored in PostgreSQL (`dashboards`, Migration 0006) when `DATABASE_URL` is set,
 * otherwise as atomic JSON files in `DASHBOARDS_DIR`.
 */

export const dashboardTileSchema = z.object({
  /** Stable id of the tile on this dashboard (a report may appear more than once). */
  id: z.string().regex(/^[a-z0-9]{4,16}$/),
  /** Slug of the report shown in the tile. */
  report: z.string().regex(/^[a-z0-9-]{1,80}$/i),
  /** Position and size on the 12-column grid (`GRID`); rows are counted from the top. */
  x: z.number().int().min(0).max(11).optional(),
  y: z.number().int().min(0).max(500).optional(),
  w: z.number().int().min(2).max(12).optional(),
  h: z.number().int().min(2).max(24).optional(),
  /** Older dashboards: half or full width, stacked in order. */
  width: z.enum(["half", "full"]).optional(),
});

/** The dashboard grid: 12 columns; a tile is at least 3 wide and 2 high. */
export const GRID = { columns: 12, minW: 3, minH: 2, defaultW: 6, defaultH: 4 };

export type PlacedTile = { id: string; report: string; x: number; y: number; w: number; h: number };

/** Gives every tile a place on the grid; tiles of older dashboards are laid out in rows. */
export function placeTiles(tiles: DashboardTile[]): PlacedTile[] {
  const placed: PlacedTile[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const t of tiles) {
    if (t.x !== undefined && t.y !== undefined && t.w !== undefined && t.h !== undefined) {
      const w = Math.min(t.w, GRID.columns);
      placed.push({ id: t.id, report: t.report, x: Math.max(0, Math.min(t.x, GRID.columns - w)), y: t.y, w, h: t.h });
      continue;
    }
    const w = t.width === "full" ? GRID.columns : GRID.defaultW;
    if (x + w > GRID.columns) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    const floor = placed.reduce((m, p) => Math.max(m, p.y + p.h), 0);
    placed.push({ id: t.id, report: t.report, x, y: Math.max(y, x === 0 ? floor : y), w, h: GRID.defaultH });
    y = placed[placed.length - 1].y;
    x += w;
    rowH = GRID.defaultH;
  }
  return placed;
}
export type DashboardTile = z.infer<typeof dashboardTileSchema>;

export const dashboardSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{1,80}$/),
  title: z.string().trim().min(1).max(160),
  description: z.string().max(400).default(""),
  tiles: z.array(dashboardTileSchema).max(24).default([]),
  /** Id of the space (folder) the dashboard is in; without it the dashboard is at the top level. */
  space: z.string().regex(/^[a-z0-9]{6,16}$/).optional(),
  /** Optional global dashboard filter bar config & defaults (period / team). */
  filters: dashboardFilterConfigSchema.optional(),
  ownerSub: z.string().default(""),
  ownerName: z.string().default("–"),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

const SLUG = /^[a-z0-9-]{1,80}$/;

function dir(): string {
  return path.resolve(process.cwd(), getConfig().DASHBOARDS_DIR);
}

function fileFor(slug: string): string | null {
  if (!SLUG.test(slug)) return null;
  const file = path.resolve(dir(), `${slug}.json`);
  return path.dirname(file) === dir() ? file : null;
}

export async function loadDashboard(slug: string): Promise<Dashboard | null> {
  if (!SLUG.test(slug)) return null;
  if (isDatabaseConfigured()) {
    const rows = await query<{ payload: unknown }>(
      `SELECT payload FROM dashboards WHERE slug = $1 LIMIT 1`,
      [slug],
    );
    if (rows[0]) {
      const parsed = dashboardSchema.safeParse(rows[0].payload);
      return parsed.success ? parsed.data : null;
    }
    return null;
  }
  const file = fileFor(slug);
  if (!file) return null;
  try {
    const parsed = dashboardSchema.safeParse(JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")));
    return parsed.success ? parsed.data : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "dashboard_read_failed", slug, error: String(err) }));
    }
    return null;
  }
}

export async function listDashboards(): Promise<Dashboard[]> {
  if (isDatabaseConfigured()) {
    const rows = await query<{ payload: unknown }>(`SELECT payload FROM dashboards`);
    const all = rows
      .map((r) => dashboardSchema.safeParse(r.payload))
      .filter((r) => r.success)
      .map((r) => r.data);
    return all.sort((a, b) => a.title.localeCompare(b.title, "de"));
  }
  const names = await readdir(dir()).catch(() => [] as string[]);
  const all = await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => loadDashboard(n.slice(0, -5))));
  return all.filter((d): d is Dashboard => d !== null).sort((a, b) => a.title.localeCompare(b.title, "de"));
}

export async function saveDashboard(d: Dashboard): Promise<void> {
  if (!SLUG.test(d.slug)) throw new Error("invalid slug");
  if (isDatabaseConfigured()) {
    await getPool().query(
      `INSERT INTO dashboards (slug, title, space_id, payload, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, now())
       ON CONFLICT (slug) DO UPDATE
       SET title = EXCLUDED.title,
           space_id = EXCLUDED.space_id,
           payload = EXCLUDED.payload,
           updated_at = now()`,
      [d.slug, d.title, d.space ?? null, JSON.stringify(d)],
    );
    return;
  }
  const file = fileFor(d.slug);
  if (!file) throw new Error("invalid slug");
  await mkdir(dir(), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(d, null, 2));
}

export async function deleteDashboard(slug: string): Promise<void> {
  if (!SLUG.test(slug)) return;
  if (isDatabaseConfigured()) {
    await getPool().query(`DELETE FROM dashboards WHERE slug = $1`, [slug]);
    return;
  }
  const file = fileFor(slug);
  if (file) await unlink(file).catch(() => undefined);
}

/** A free slug derived from the title. */
export async function uniqueDashboardSlug(title: string): Promise<string> {
  const base =
    title
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "dashboard";
  let slug = base;
  for (let i = 2; (await loadDashboard(slug)) !== null; i++) slug = `${base}-${i}`;
  return slug;
}
