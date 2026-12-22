import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { z } from "zod";
import { getConfig } from "@/lib/config";
import { isDatabaseConfigured, query } from "@/lib/db/pool";
import { isDynamicTeamKey, TEAM_KEY_RE, type TeamKey } from "@/lib/teams";

/**
 * Issue #3 – editor-created report definitions.
 *
 * Two-layer storage, same rule as the snapshots (`src/lib/report/store.ts`):
 * the definition is ALWAYS written to a JSON file (REPORT_DEFINITIONS_DIR,
 * atomic tmp+rename) and ADDITIONALLY into the `reports` table when
 * DATABASE_URL is set. Reads are DB-first (when configured), file as fallback,
 * so a missing/wrong database never breaks the editor.
 *
 * MDX stays in the allowlist model from Issue #6: whatever is stored here is
 * compiled server-side with `next-mdx-remote/rsc` (blockJS default), and only
 * the allowlisted widgets may appear. Editor reports are user-authored, so the
 * role check (`canEditReportsIn`) is enforced by the calling route/page – this
 * module never checks permissions, it only reads/writes data.
 */

export const REPORT_STATUSES = ["draft", "published"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export type ReportRevision = {
  /** MDX state *before* the edit that created this revision. */
  mdx: string;
  by: string;
  at: string;
};

export type EditorReportDef = {
  slug: string;
  title: string;
  description?: string;
  team: TeamKey;
  ownerSub: string;
  ownerName: string;
  status: ReportStatus;
  updatedBySub: string;
  /** Display name of the last editor (older reports: missing). */
  updatedByName?: string;
  /** Folder (id from `folders.ts`) inside the report's cube; missing = top level. */
  folder?: string;
  /** Private reports are only visible to their owner. */
  private?: boolean;
  publishedAt?: string;
  createdAt: string;
  updatedAt: string;
  /** Current MDX body (without front-matter; front-matter is the meta fields). */
  mdx: string;
  /** Past states, newest first, capped at MAX_REVISIONS. */
  revisions: ReportRevision[];
};

export const editorReportDefSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/i),
  title: z.string().min(1).max(160),
  description: z.string().max(400).optional(),
  team: z.string().regex(TEAM_KEY_RE),
  ownerSub: z.string().min(1),
  ownerName: z.string().min(1),
  status: z.enum(REPORT_STATUSES),
  updatedBySub: z.string().min(1),
  updatedByName: z.string().max(160).optional(),
  folder: z.string().max(40).optional(),
  private: z.boolean().optional(),
  publishedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mdx: z.string(),
  revisions: z.array(z.object({ mdx: z.string(), by: z.string(), at: z.string() })).max(40).default([]),
});

export type EditorReportDefInput = z.input<typeof editorReportDefSchema>;
export type EditorReportDefParsed = z.infer<typeof editorReportDefSchema>;

/** Safe slug characters – same rule as the VCS reports in `src/lib/report/mdx/load.ts`. */
export const SLUG_RE = /^[a-z0-9-]+$/i;

const MAX_REVISIONS = 20;

function defsDir(): string {
  return path.resolve(process.cwd(), getConfig().REPORT_DEFINITIONS_DIR);
}

function fileFor(slug: string): string | null {
  if (!SLUG_RE.test(slug)) return null;
  const dir = defsDir();
  const file = path.resolve(dir, `${slug}.json`);
  return path.dirname(file) === dir ? file : null;
}

// ── Serialization helpers ─────────────────────────────────────────────────────

/** What we actually persist in the DB `definition` jsonb (mdx + history). */
export function dbPayload(def: EditorReportDefParsed): string {
  return JSON.stringify({
    ownerSub: def.ownerSub,
    mdx: def.mdx,
    revisions: def.revisions,
    ownerName: def.ownerName,
    updatedByName: def.updatedByName,
    folder: def.folder,
    private: def.private,
  });
}

function webRowToDef(row: { [key: string]: unknown }): EditorReportDef | null {
  const team = row.team;
  if (!isDynamicTeamKey(team)) return null;
  const definition = (row.definition ?? {}) as {
    ownerSub?: unknown;
    mdx?: unknown;
    revisions?: unknown;
    ownerName?: unknown;
    updatedByName?: unknown;
    folder?: unknown;
    private?: unknown;
  };
  /** Postgres returns real Date objects for timestamptz columns – zod wants ISO strings. */
  const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : typeof v === "string" ? v : "");
  const parsed = editorReportDefSchema.safeParse({
    slug: row.slug,
    title: row.title,
    description: row.description ?? undefined,
    team,
    ownerSub: row.owner_sub ?? definition.ownerSub ?? "",
    ownerName: typeof definition.ownerName === "string" ? definition.ownerName : "–",
    status: row.status ?? "draft",
    updatedBySub: row.updated_by_sub ?? row.owner_sub ?? "",
    updatedByName: typeof definition.updatedByName === "string" ? definition.updatedByName : undefined,
    folder: typeof definition.folder === "string" ? definition.folder : undefined,
    private: definition.private === true ? true : undefined,
    publishedAt: row.published_at ? iso(row.published_at) : undefined,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    mdx: typeof definition.mdx === "string" ? definition.mdx : "",
    revisions: Array.isArray(definition.revisions) ? definition.revisions : [],
  });
  return parsed.success ? parsed.data : null;
}

function filePathOf(slug: string): string | null {
  return fileFor(slug);
}

// ── JSON file layer (always written) ──────────────────────────────────────────

async function readFileDef(slug: string): Promise<EditorReportDef | null> {
  const file = filePathOf(slug);
  if (!file) return null;
  try {
    const content = await readFile(file, "utf8");
    // Tolerate a UTF-8 BOM (Notepad/PowerShell "UTF-8" writes one), JSON.parse rejects it.
    const raw = JSON.parse(content.replace(/^\uFEFF/, "")) as unknown;
    const parsed = editorReportDefSchema.safeParse(raw);
    if (!parsed.success) {
      console.error(JSON.stringify({ event: "report_def_invalid", slug, error: parsed.error.message }));
      return null;
    }
    return parsed.data;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "report_def_read_failed", slug, error: String(err) }));
    }
    return null;
  }
}

async function listFileDefs(): Promise<EditorReportDef[]> {
  const dir = defsDir();
  const names = await readdir(dir).catch(() => []);
  const defs: EditorReportDef[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const slug = name.slice(0, -".json".length);
    const def = await readFileDef(slug);
    if (def) defs.push(def);
  }
  defs.sort((a, b) => a.title.localeCompare(b.title, "de"));
  return defs;
}

async function writeFileDef(def: EditorReportDefParsed): Promise<void> {
  const file = filePathOf(def.slug);
  if (!file) return;
  const dir = defsDir();
  await mkdir(dir, { recursive: true });
  const json = JSON.stringify(def, null, 2);
  // Atomic replace so the reader never sees a half-written file.
  await writeFileAtomic(file, json);
}

async function deleteFileDef(slug: string): Promise<void> {
  const file = filePathOf(slug);
  if (!file) return;
  try {
    await unlink(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "report_def_delete_failed", slug, error: String(err) }));
    }
  }
}

// ── PostgreSQL layer (when DATABASE_URL is set) ───────────────────────────────

const DEF_COLUMNS = `
  slug, title, description, team, status,
  owner_sub, updated_by_sub, published_at, created_at, updated_at, definition`;

async function readDbDef(slug: string): Promise<EditorReportDef | null> {
  if (!isDatabaseConfigured()) return null;
  try {
    const rows = await query<{ [key: string]: unknown }>(`SELECT ${DEF_COLUMNS} FROM reports WHERE slug = $1`, [slug]);
    return rows.length ? webRowToDef(rows[0]) : null;
  } catch (err) {
    console.error(JSON.stringify({ event: "report_def_db_read_failed", slug, error: String(err) }));
    return null;
  }
}

async function listDbDefs(): Promise<EditorReportDef[]> {
  if (!isDatabaseConfigured()) return [];
  try {
    const rows = await query<{ [key: string]: unknown }>(
      `SELECT ${DEF_COLUMNS} FROM reports ORDER BY lower(title)`,
    );
    return rows.map(webRowToDef).filter((d): d is EditorReportDef => d !== null);
  } catch (err) {
    console.error(JSON.stringify({ event: "report_def_db_list_failed", error: String(err) }));
    return [];
  }
}

async function writeDbDef(def: EditorReportDefParsed): Promise<void> {
  if (!isDatabaseConfigured()) return;
  await query(
    `INSERT INTO reports
       (slug, title, description, team, status, owner_sub, updated_by_sub, published_at, definition)
     VALUES ($1, $2, $3, $4, $5, (SELECT subject FROM users WHERE subject = $6), $7, $8, $9::jsonb)
     ON CONFLICT (slug) DO UPDATE SET
       title = EXCLUDED.title,
       description = EXCLUDED.description,
       team = EXCLUDED.team,
       status = EXCLUDED.status,
       updated_by_sub = EXCLUDED.updated_by_sub,
       published_at = EXCLUDED.published_at,
       definition = EXCLUDED.definition,
       updated_at = now()`,
    [
      def.slug,
      def.title,
      def.description ?? null,
      def.team,
      def.status,
      def.ownerSub,
      def.updatedBySub,
      def.publishedAt ?? null,
      dbPayload(def),
    ],
  );
}

// ── API (public) ──────────────────────────────────────────────────────────────

/** Saves a definition to the JSON file (always) and the DB (when configured). */
export async function saveReportDefinition(def: EditorReportDefParsed): Promise<void> {
  await writeFileDef(def);
  try {
    await writeDbDef(def);
  } catch (err) {
    // DB is optional – the file is already written, keep going.
    console.error(JSON.stringify({ event: "report_def_db_write_failed", slug: def.slug, error: String(err) }));
  }
}

/** Loads one definition: DB-first when configured, then the JSON file. */
export async function loadReportDefinition(slug: string): Promise<EditorReportDef | null> {
  const fromDb = await readDbDef(slug);
  if (fromDb) return fromDb;
  return readFileDef(slug);
}

/** All definitions, DB-first when configured, otherwise from the JSON files. */
export async function listReportDefinitions(): Promise<EditorReportDef[]> {
  const fromDb = await listDbDefs();
  if (isDatabaseConfigured() && fromDb.length > 0) return fromDb;
  return listFileDefs();
}

/** Deletes a definition from the DB (when configured) and the JSON file. */
export async function deleteReportDefinition(slug: string): Promise<void> {
  await deleteFileDef(slug);
  if (!isDatabaseConfigured()) return;
  try {
    await query(`DELETE FROM reports WHERE slug = $1`, [slug]);
  } catch (err) {
    console.error(JSON.stringify({ event: "report_def_db_delete_failed", slug, error: String(err) }));
  }
}

/** True when the slug is already used by an editor report OR a VCS report. */
export async function slugExists(slug: string): Promise<boolean> {
  if (!SLUG_RE.test(slug)) return true;
  if (await loadReportDefinition(slug)) return true;
  // VCS reports live next to the source in `reports/`.
  try {
    const { readFile } = await import("node:fs/promises");
    await readFile(path.resolve(process.cwd(), "reports", `${slug}.mdx`), "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Turns a title into a slug and guarantees uniqueness by appending -2, -3, … */
export async function uniqueSlug(title: string): Promise<string> {
  const base =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "report";
  let slug = base;
  let n = 2;
  while (await slugExists(slug)) {
    slug = `${base}-${n}`;
    n += 1;
  }
  return slug;
}

/** Builds a fresh draft definition from a title/team/owner. */
export function newDraft(input: {
  slug: string;
  title: string;
  description?: string;
  team: TeamKey;
  userSub: string;
  userName: string;
  mdx: string;
}): EditorReportDef {
  const now = new Date().toISOString();
  return {
    slug: input.slug,
    title: input.title.trim(),
    description: input.description?.trim() || undefined,
    team: input.team,
    ownerSub: input.userSub,
    ownerName: input.userName,
    status: "draft",
    updatedBySub: input.userSub,
    updatedByName: input.userName,
    createdAt: now,
    updatedAt: now,
    mdx: input.mdx,
    revisions: [],
  };
}

/**
 * Applies an edit to a definition and records the previous MDX as a revision
 * (newest first, capped). Status transitions set/clear `publishedAt`.
 */
export function applyEdit(
  current: EditorReportDefParsed,
  patch: {
    title?: string;
    description?: string;
    mdx?: string;
    status?: ReportStatus;
    team?: TeamKey;
    /** Folder id, or null to move the report to the top level of its cube. */
    folder?: string | null;
    private?: boolean;
    userSub: string;
    userName?: string;
  },
): EditorReportDefParsed {
  const now = new Date().toISOString();
  const revisions =
    patch.mdx !== undefined && patch.mdx !== current.mdx
      ? [{ mdx: current.mdx, by: current.updatedBySub, at: current.updatedAt }, ...current.revisions].slice(0, MAX_REVISIONS)
      : current.revisions;

  const status = patch.status ?? current.status;
  const publishedAt =
    status === "published" ? (current.publishedAt ?? now) : status === "draft" ? undefined : current.publishedAt;

  return {
    ...current,
    title: patch.title?.trim() ? patch.title.trim() : current.title,
    // only a description that was sent changes it ("" clears it)
    description: patch.description !== undefined ? patch.description.trim() || undefined : current.description,
    team: patch.team ?? current.team,
    folder: patch.folder === undefined ? current.folder : (patch.folder ?? undefined),
    private: patch.private === undefined ? current.private : patch.private || undefined,
    status,
    publishedAt,
    updatedBySub: patch.userSub,
    updatedByName: patch.userName ?? current.updatedByName,
    updatedAt: now,
    mdx: patch.mdx ?? current.mdx,
    revisions,
  };
}
