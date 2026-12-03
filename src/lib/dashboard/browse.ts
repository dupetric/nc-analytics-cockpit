/**
 * What the Dashboards page shows where. Pure functions, used by the page, the
 * API routes and `npm run dashboard:check`.
 *
 * A "Space" is a folder for dashboards: a dashboard is either at the top level or
 * in exactly one space. Spaces are not nested.
 */

export type SpaceRef = { id: string; name: string };

/** Cookie that remembers "list" or "grid" on the Dashboards page (read by the server: the list needs no previews). */
export const VIEW_COOKIE = "cockpit-dashboards-view";
/** Cookie that remembers whether the tiles show the preview of the dashboard ("off" = names only). */
export const PREVIEW_COOKIE = "cockpit-dashboards-preview";

/** Whether `text` contains what was typed into the search field (case does not matter; nothing typed = everything matches). */
export function matches(needle: string, ...text: (string | undefined)[]): boolean {
  const n = needle.trim().toLocaleLowerCase("de");
  return !n || text.some((t) => t?.toLocaleLowerCase("de").includes(n));
}

/** The space a dashboard is shown in; null = top level (no space, or its space is gone). */
export function spaceOf(d: { space?: string }, spaces: SpaceRef[]): string | null {
  return d.space && spaces.some((s) => s.id === d.space) ? d.space : null;
}

/**
 * The content of one level: `current` = null is the overview (all spaces with the
 * number of their dashboards, plus the dashboards without a space); inside a space
 * only its dashboards.
 */
export function browse<T extends { space?: string }>(
  dashboards: T[],
  spaces: SpaceRef[],
  current: string | null,
): { spaces: (SpaceRef & { count: number })[]; dashboards: T[] } {
  const here = dashboards.filter((d) => spaceOf(d, spaces) === current);
  if (current !== null) return { spaces: [], dashboards: here };
  return {
    spaces: [...spaces]
      .sort((a, b) => a.name.localeCompare(b.name, "de"))
      .map((s) => ({ ...s, count: dashboards.filter((d) => spaceOf(d, spaces) === s.id).length })),
    dashboards: here,
  };
}

/** Why a space may not carry this name (null = fine). `self` is the space being renamed. */
export function spaceNameError(name: string, spaces: SpaceRef[], self?: string): string | null {
  const wanted = name.trim();
  if (!wanted) return "Der Space braucht einen Namen.";
  if (wanted.length > 80) return "Der Name darf höchstens 80 Zeichen lang sein.";
  const taken = spaces.some((s) => s.id !== self && s.name.trim().toLocaleLowerCase("de") === wanted.toLocaleLowerCase("de"));
  return taken ? `Einen Space „${wanted}“ gibt es schon.` : null;
}

/** "1 Dashboard", "3 Dashboards". */
export function countLabel(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}
