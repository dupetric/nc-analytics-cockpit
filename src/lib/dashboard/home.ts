import "server-only";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { HOME_SECTIONS, HOME_SECTION_KEYS, widgetRef } from "./home-sections";
import { dashboardTileSchema, GRID, placeTiles, type DashboardTile } from "./store";

/**
 * The personal start page: every person arranges reports AND widgets (the
 * former fixed sections, see home-sections.ts) on the grid of the dashboards.
 * Like a dashboard it only stores WHICH tiles are shown and where – never
 * numbers; they are computed with the viewer's rights on every visit.
 *
 * One JSON file per person in `DASHBOARDS_DIR/home/`, named by a hash of the
 * session `sub` (no name or e-mail in the file system), written via temp file +
 * rename. The dashboard list ignores the folder (it only reads `*.json` files).
 *
 * Version 2 (2026-12-01) puts the widgets on the grid. Files without `v` are
 * from before: their widgets (every section not in `hidden`) are placed once,
 * full width below the reports in the old order, so the page looks as before.
 *
 * Version 3 (2026-12-03): "Offene Tickets nach Queue" is a widget of its own.
 * A v2 file gets it added once on load (`withQueues`); every save writes v3, so
 * a person who removes the widget afterwards does not get it back.
 */

/** A start page tile: a report slug, or a widget as "@<key>". */
export const homeTileSchema = dashboardTileSchema.extend({
  report: z.union([z.string().regex(/^[a-z0-9-]{1,80}$/i), z.enum(HOME_SECTION_KEYS.map(widgetRef) as [string, ...string[]])]),
});
export type HomeTile = z.infer<typeof homeTileSchema>;

export const MAX_HOME_TILES = 24 + HOME_SECTIONS.length;

export const homeSchema = z.object({
  v: z.union([z.literal(2), z.literal(3)]).optional(),
  tiles: z.array(homeTileSchema).max(MAX_HOME_TILES).default([]),
  /** before v2: fixed sections this person removed from their start page */
  hidden: z.array(z.enum(HOME_SECTION_KEYS)).max(HOME_SECTION_KEYS.length).default([]),
  updatedAt: z.string(),
});
export type HomeLayout = z.infer<typeof homeSchema>;

function fileFor(sub: string): string {
  const id = createHash("sha256").update(sub).digest("hex").slice(0, 32);
  return path.resolve(process.cwd(), getConfig().DASHBOARDS_DIR, "home", `${id}.json`);
}

export type HomeState = { tiles: HomeTile[] };

/** Every widget that is not hidden, full width, stacked below `below`. */
function widgetTiles(hidden: readonly string[], below: number): HomeTile[] {
  let y = below;
  return HOME_SECTIONS.filter((s) => !hidden.includes(s.key)).map((s) => {
    const tile = { id: `w${s.key}`.slice(0, 16), report: widgetRef(s.key), x: 0, y, w: GRID.columns, h: s.h };
    y += s.h;
    return tile;
  });
}

/**
 * "Offene Tickets nach Queue" used to be part of the "Handlungsbedarf" widget
 * (until 2026-12-02). A layout from before gets it as its own widget right
 * below "Handlungsbedarf", full width; the tiles below move down.
 */
function withQueues(tiles: HomeTile[]): HomeTile[] {
  const handlung = tiles.find((t) => t.report === widgetRef("handlung"));
  if (!handlung || tiles.some((t) => t.report === widgetRef("queues"))) return tiles;
  const h = HOME_SECTIONS.find((s) => s.key === "queues")!.h;
  const y = (handlung.y ?? 0) + (handlung.h ?? 0);
  const moved = tiles.map((t) => (t.y !== undefined && t.y >= y ? { ...t, y: t.y + h } : t));
  return [...moved, { id: "wqueues", report: widgetRef("queues"), x: 0, y, w: GRID.columns, h }];
}

/** The person's start page layout; all widgets when they never arranged one. */
function initialTiles(): HomeTile[] {
  // Read across: current load; what needs attention and where; trend; staffing.
  // Packed layout measures widget heights, so y only establishes reading order.
  return widgetTiles([], 0).map(t => {
    if (t.report === widgetRef("handlung")) return { ...t, x: 0, w: 6 };
    if (t.report === widgetRef("queues")) return { ...t, x: 6, w: 6 };
    if (t.report === widgetRef("fluss")) return { ...t, x: 0, w: 6 };
    return t;
  });
}

export async function loadHome(sub: string): Promise<HomeState> {
  try {
    const parsed = homeSchema.safeParse(JSON.parse((await readFile(fileFor(sub), "utf8")).replace(/^﻿/, "")));
    if (!parsed.success) return { tiles: initialTiles() };
    const { v, tiles, hidden } = parsed.data;
    if (v === 3) return { tiles };
    // v2: from before the queues widget was split off – add it once
    if (v === 2) return { tiles: withQueues(tiles) };
    // before v2: the reports keep their places, the shown sections go below them
    const placed = placeTiles(tiles as DashboardTile[]);
    const bottom = placed.reduce((m, t) => Math.max(m, t.y + t.h), 0);
    return { tiles: [...placed, ...widgetTiles(hidden, bottom)] };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") console.error(JSON.stringify({ event: "home_read_failed", error: String(err) }));
    return { tiles: initialTiles() };
  }
}

export async function saveHome(sub: string, { tiles }: HomeState): Promise<void> {
  const file = fileFor(sub);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify({ v: 3, tiles, hidden: [], updatedAt: new Date().toISOString() } satisfies HomeLayout, null, 2));
}
