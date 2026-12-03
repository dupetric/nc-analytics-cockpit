/**
 * The search in the top bar: which reports and dashboards match a search text,
 * best hits first. Pure functions, used by `/api/search` and
 * `npm run search:check`.
 */

export type SearchHit = {
  /** Where the hit leads. */
  href: string;
  title: string;
  /** One short line under the title (e.g. "Entwurf · User"). */
  meta?: string;
};

export type SearchResult = { reports: SearchHit[]; dashboards: SearchHit[] };

/** At most this many hits per group; more would not fit in the list under the field. */
export const SEARCH_LIMIT = 8;

/** Shorter texts are not searched (one letter matches almost everything). */
export const SEARCH_MIN = 2;

const norm = (s: string | undefined) => (s ?? "").toLocaleLowerCase("de").normalize("NFC");

/**
 * How well an entry matches, or null when it does not. Every word of the search
 * text must appear somewhere (title, description or owner). Lower is better:
 * 0 title starts with the text, 1 a word of the title starts with it, 2 the title
 * contains it, 3 only the other texts contain the words.
 */
export function rank(needle: string, title: string, ...other: (string | undefined)[]): number | null {
  const n = norm(needle).trim();
  if (n.length < SEARCH_MIN) return null;
  const t = norm(title);
  const all = [t, ...other.map(norm)].join(" ");
  if (!n.split(/\s+/).every((w) => all.includes(w))) return null;
  if (t.startsWith(n)) return 0;
  if (t.split(/[\s\-–·/()]+/).some((w) => w.startsWith(n))) return 1;
  if (t.includes(n)) return 2;
  return 3;
}

/** The matching entries, best first (then by title), at most `SEARCH_LIMIT`. */
export function pick<T>(needle: string, items: T[], fields: (item: T) => { title: string; other?: (string | undefined)[] }, limit = SEARCH_LIMIT): T[] {
  return items
    .map((item) => {
      const f = fields(item);
      return { item, title: f.title, score: rank(needle, f.title, ...(f.other ?? [])) };
    })
    .filter((x): x is { item: T; title: string; score: number } => x.score !== null)
    .sort((a, b) => a.score - b.score || a.title.localeCompare(b.title, "de"))
    .slice(0, limit)
    .map((x) => x.item);
}
