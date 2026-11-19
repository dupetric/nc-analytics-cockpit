import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { Team } from "@/lib/teams";
import { isTeam } from "@/lib/teams";

export type ReportMeta = {
  /** URL slug = file name without ".mdx" */
  slug: string;
  title: string;
  description?: string;
  /** Team whose snapshot the report's widgets read from */
  team: Team;
};

export type Report = { meta: ReportMeta; content: string };

/** Only safe characters in a slug: letters, digits, dashes. No separators, no traversal. */
const SLUG = /^[a-z0-9-]+$/i;

/** MDX report definitions live in the repo next to the source (VCS-reviewed, not runtime data). */
function reportsDir(): string {
  return path.resolve(process.cwd(), "reports");
}

/**
 * Reads a tiny `--- ... ---` front-matter block (title/description/team). Everything after
 * the block is the MDX body. Other front-matter fields are deliberately ignored.
 */
function readFrontmatter(source: string): { meta: Partial<ReportMeta>; content: string } {
  const lines = source.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return { meta: {}, content: source };

  const fields = new Map<string, string>();
  let i = 1;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "---") break;
    const m = /^([A-Za-z0-9_-]+)\s*:\s?(.*)$/.exec(line);
    if (m) fields.set(m[1], m[2].trim().replace(/^["']|["']$/g, ""));
  }
  const closed = lines[i]?.trim() === "---";

  return {
    meta: {
      title: fields.get("title"),
      description: fields.get("description"),
      team: isTeam(fields.get("team")) ? (fields.get("team") as Team) : undefined,
    },
    content: closed ? lines.slice(i + 1).join("\n") : source,
  };
}

function metaOf(slug: string, source: string): { meta?: ReportMeta; content: string } {
  const { meta, content } = readFrontmatter(source);
  const title = meta.title?.trim();
  if (!title) return { content };
  return { meta: { slug, title, description: meta.description?.trim() || undefined, team: meta.team ?? "basic" }, content };
}

async function readFileSafe(slug: string): Promise<string | null> {
  if (!SLUG.test(slug)) return null;
  const dir = reportsDir();
  const file = path.resolve(dir, `${slug}.mdx`);
  // Second guard in case the slug pattern ever changes: the file must live inside reports/.
  if (path.dirname(file) !== dir) return null;
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "mdx_read_failed", slug, error: String(err) }));
    }
    return null;
  }
}

/** Returns the parsed report for a slug, or null when the file or its front-matter is missing. */
export async function loadReport(slug: string): Promise<Report | null> {
  const source = await readFileSafe(slug);
  if (source === null) return null;
  const { meta, content } = metaOf(slug, source);
  return meta ? { meta, content } : null;
}

/** All valid reports for the overview page, sorted by title. */
export async function listReports(): Promise<ReportMeta[]> {
  const dir = reportsDir();
  const entries = await readdir(dir).catch(() => []);
  const metas: ReportMeta[] = [];
  for (const name of entries) {
    if (!name.endsWith(".mdx")) continue;
    const slug = name.slice(0, -".mdx".length);
    const source = await readFileSafe(slug);
    if (source === null) continue;
    const { meta } = metaOf(slug, source);
    if (meta) metas.push(meta);
  }
  metas.sort((a, b) => a.title.localeCompare(b.title, "de"));
  return metas;
}
