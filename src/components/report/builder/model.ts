/**
 * Report editor: the pure part. What a drag, a click on a tile or a member
 * selection does to the query of the report.
 *
 * Every change is a function from the current query to the next one, or a
 * `Refusal` with a German hint when a limit would be exceeded. Nothing here knows
 * about React, so the rules can be read (and checked) in one place.
 *
 * One rule runs through all of it: a dimension has ONE member selection, its entry
 * in `filters`. The zones only say where the dimension is shown: on the rows, on
 * the columns, or as a dropdown above the result (`pages`). The selection goes
 * away with the last tile of the dimension.
 */

import type { HierNode } from "@/lib/cube/definition";
import { CUBE_LIMITS, EMPTY_QUERY, querySpec, type CubeQuery } from "@/lib/cube/query";
import type { Analysis } from "@/lib/report/editor/builder/spec";

/** The three places a dimension tile can sit in. "list" is the row of unused dimensions. */
export type Zone = "pages" | "rows" | "columns";
export type Place = Zone | "list";

export type Member = { key: string; label: string };
/** Members per dimension key, as `/api/cubes/{id}/members` returns them. */
export type Members = Record<string, Member[]>;
/** A node of a dimension hierarchy: a branch (with children) or a real member (a leaf). */
export type { HierNode };
/** Hierarchies per dimension key, as `/api/cubes/{id}/members` returns them (time dimensions only). */
export type Hierarchies = Record<string, HierNode[]>;

/** A report folder as the editor needs it for "Move to". */
export type EditorFolder = { id: string; cube: string; name: string };

/** A change that was not made, with the reason for the author. */
export type Refusal = { refused: string };

export function isRefusal(v: unknown): v is Refusal {
  return typeof v === "object" && v !== null && "refused" in v;
}

export const MAX_ROW_DIMS = CUBE_LIMITS.rows;
export const MAX_PAGES = CUBE_LIMITS.pages;
export const MAX_FILTERS = CUBE_LIMITS.filters;
/** The members API lists at most this many members; a filter holds at most as many. */
export const MAX_MEMBERS = CUBE_LIMITS.filterMembers;

export const EMPTY: Analysis = { cube: "", chart: "table", query: EMPTY_QUERY };

/** Ready-made starting points, shown while the report is still empty. */
export const TEMPLATES: { title: string; text: string; analysis: Analysis }[] = [
  {
    title: "Incoming and closed per week",
    text: "Is more coming in than gets closed?",
    analysis: {
      cube: "eingang",
      chart: "line",
      query: { ...EMPTY_QUERY, measures: ["eingang", "geschlossen"], rows: ["Zeit"] },
    },
  },
  {
    title: "Ticket backlog by queue and age",
    text: "Where are the old tickets?",
    analysis: {
      cube: "tickets",
      chart: "stacked",
      query: { ...EMPTY_QUERY, measures: ["offene"], rows: ["Queue"], columns: ["Alter"] },
    },
  },
  {
    title: "Reopen rate by queue",
    text: "Which queue reopens the most?",
    analysis: {
      cube: "eingang",
      chart: "hbar",
      query: { ...EMPTY_QUERY, measures: ["reopenquote"], rows: ["Queue"], sort: { by: "reopenquote", dir: "desc" } },
    },
  },
];

/** A new report starts with the starter text of the source editor or with nothing. */
export function isStarter(mdx: string): boolean {
  const body = mdx.trim();
  return body === "" || (body.startsWith('<KpiBand horizon="day" />') && body.includes("Baustein einfügen"));
}

/** Nothing chosen yet: switching the cube loses nothing. */
export function isEmptyAnalysis(a: Analysis): boolean {
  const q = a.query;
  return (
    q.measures.length === 0 &&
    q.rows.length === 0 &&
    q.columns.length === 0 &&
    q.filters.length === 0 &&
    !q.pages?.length &&
    !q.calculated?.length &&
    !q.calculatedMembers?.length
  );
}

/** Two states of the editor are the same when they would be stored as the same text. */
export function sameAnalysis(a: Analysis | null, b: Analysis | null): boolean {
  if (a === null || b === null) return a === b;
  const text = (x: Analysis) => JSON.stringify([x.cube, x.chart, x.title ?? "", x.description ?? "", x.labels ? 1 : 0, x.axis ?? null, x.series ?? null, querySpec(x.query)]);
  return a === b || text(a) === text(b);
}

/**
 * Optional keys are left out instead of stored empty or with their default value:
 * the schema only knows the non-default value of a flag, and the stored text of a
 * report must not change just because a list became empty again.
 */
export function tidy(q: CubeQuery): CubeQuery {
  const next: CubeQuery = { ...q };
  if (!next.sort) delete next.sort;
  if (!next.limit) delete next.limit;
  if (!next.pages?.length) delete next.pages;
  if (!next.showEmpty) delete next.showEmpty;
  if (!next.rowFilters?.length) delete next.rowFilters;
  if (!next.top) delete next.top;
  if (!next.calcs?.length) delete next.calcs;
  if (!next.calculated?.length) delete next.calculated;
  if (next.totalRow !== false) delete next.totalRow;
  if (!next.totalColumn) delete next.totalColumn;
  if (!next.calculatedMembers?.length) delete next.calculatedMembers;
  if (next.memberLabels) {
    const cleaned: Record<string, Record<string, string>> = {};
    for (const [d, map] of Object.entries(next.memberLabels)) {
      const entries = Object.entries(map).filter(([, v]) => v.trim() !== "");
      if (entries.length) cleaned[d] = Object.fromEntries(entries);
    }
    if (Object.keys(cleaned).length) next.memberLabels = cleaned;
    else delete next.memberLabels;
  }
  return next;
}

/**
 * The dimensions shown as page filters: `pages` in their order, then every filter
 * on a dimension that is neither a page filter nor on the rows or columns. The
 * second part are reports stored before `pages` existed: their filters appear as
 * page filters without the report being rewritten. (Same rule as `pageFilterLine`.)
 */
export function pageDims(q: CubeQuery): string[] {
  const pages = q.pages ?? [];
  const onAxis = new Set([...q.rows, ...q.columns]);
  return [...new Set([...pages, ...q.filters.map((f) => f.dim).filter((d) => !onAxis.has(d))])];
}

/** The selected members of a dimension; empty = all. */
export function selection(q: CubeQuery, dim: string): string[] {
  return q.filters.find((f) => f.dim === dim)?.members ?? [];
}

/** Writes the page filters an old report only implies into `pages`, before they are changed. */
function withPages(q: CubeQuery): CubeQuery {
  return { ...q, pages: pageDims(q) };
}

/**
 * Sorting, row filters and top n can name a member of the column dimension. When
 * that dimension goes or is replaced the member means nothing any more: sorting
 * falls back to the measure, the filters and top n on that column are dropped
 * (as a filter on the whole row they would be a different question).
 */
function withoutColumnRefs(q: CubeQuery, keep?: (member: string) => boolean): CubeQuery {
  const gone = (member: string | undefined) => member !== undefined && !keep?.(member);
  const sortReset = q.sort && (gone(q.sort.member) || (!keep && q.sort.total));
  return {
    ...q,
    sort: sortReset ? { by: q.sort!.by, dir: q.sort!.dir } : q.sort,
    rowFilters: q.rowFilters?.filter((f) => !gone(f.member)),
    top: q.top && gone(q.top.member) ? undefined : q.top,
  };
}

/** What every change of the zones ends with: the keys that depend on the column dimension. */
function settle(before: CubeQuery, after: CubeQuery): CubeQuery {
  let q = after;
  if (before.columns[0] !== q.columns[0]) q = withoutColumnRefs(q);
  if (q.columns.length === 0) q = { ...q, totalColumn: undefined };
  return tidy(q);
}

/** The selection of a dimension goes with its last tile. */
function dropUnusedSelection(q: CubeQuery, dim: string): CubeQuery {
  const used = q.rows.includes(dim) || q.columns.includes(dim) || (q.pages ?? []).includes(dim);
  return used ? q : { ...q, filters: q.filters.filter((f) => f.dim !== dim) };
}

/**
 * `key` at the place of `target`. Inside one zone the dragged tile takes the
 * position of the tile it was dropped on; coming from elsewhere it is put in front
 * of it. Without a target it goes to the end.
 */
function insert(list: string[], key: string, target: string | undefined): string[] {
  if (target === key && list.includes(key)) return list;
  const rest = list.filter((d) => d !== key);
  const at = target === undefined ? -1 : list.includes(key) ? list.indexOf(target) : rest.indexOf(target);
  if (at < 0) return [...rest, key];
  return [...rest.slice(0, at), key, ...rest.slice(at)];
}

/** Takes a dimension out of one zone. */
export function removeDimension(q0: CubeQuery, key: string, zone: Zone): CubeQuery {
  let q = withPages(q0);
  if (zone === "pages") q = { ...q, pages: (q.pages ?? []).filter((d) => d !== key) };
  else if (zone === "rows") q = { ...q, rows: q.rows.filter((d) => d !== key) };
  else q = { ...q, columns: q.columns.filter((d) => d !== key) };
  return settle(q0, dropUnusedSelection(q, key));
}

/**
 * Moves a dimension tile: from the list of unused dimensions or from a zone, to a
 * zone or back to the list. `target` is the tile it was dropped on, if any.
 *
 * - A dimension sits on the rows OR on the columns, never on both.
 * - It may be a page filter in addition (the "Page filters" button does that with
 *   `from: "list"`); dragging a tile from a zone moves it.
 * - The columns hold one dimension: a second one replaces it.
 */
export function moveDimension(q0: CubeQuery, key: string, from: Place, to: Place, target?: string): CubeQuery | Refusal {
  if (to === "list") return from === "list" ? q0 : removeDimension(q0, key, from);
  let q = withPages(q0);
  const pages = q.pages ?? [];

  if (to === "pages") {
    if (!pages.includes(key) && pages.length >= MAX_PAGES) return { refused: `A maximum of ${MAX_PAGES} page filters is allowed.` };
    if (from === "rows") q = { ...q, rows: q.rows.filter((d) => d !== key) };
    if (from === "columns") q = { ...q, columns: q.columns.filter((d) => d !== key) };
    q = { ...q, pages: insert(pages, key, target) };
  } else {
    if (to === "rows") {
      if (!q.rows.includes(key) && q.rows.length >= MAX_ROW_DIMS) return { refused: `A maximum of ${MAX_ROW_DIMS} row dimensions is allowed.` };
      q = { ...q, rows: insert(q.rows, key, target), columns: q.columns.filter((d) => d !== key) };
    } else {
      const replaced = q.columns.find((d) => d !== key);
      q = { ...q, rows: q.rows.filter((d) => d !== key), columns: [key] };
      // the dimension that was on the columns goes back to the list
      if (replaced !== undefined) q = dropUnusedSelection(q, replaced);
    }
    if (from === "pages") q = { ...q, pages: pages.filter((d) => d !== key) };
  }
  return settle(q0, q);
}

/**
 * Moves the tile of a dimension with levels: in a zone such a dimension is ONE
 * tile that stands for all its levels there (`keys`, in zone order). The tile
 * moves as a whole, and it moves completely or not at all:
 *
 * - one level behaves exactly like `moveDimension`;
 * - the columns hold one level, so a tile with several levels is refused there;
 * - inside its zone the block of levels takes the position of the tile it was
 *   dropped on and keeps its inner order;
 * - to another zone or back to the list the levels follow one another in order;
 *   if one of them is refused (e.g. the row limit), nothing changes.
 */
export function moveDimensions(q0: CubeQuery, keys: string[], from: Place, to: Place, target?: string): CubeQuery | Refusal {
  if (keys.length === 0) return q0;
  if (keys.length === 1) return moveDimension(q0, keys[0], from, to, target);
  if (target !== undefined && keys.includes(target)) return q0;
  if (to === "columns") return { refused: "The columns hold one level of a dimension. Remove the other levels from the tile first." };
  if (from === to && (to === "rows" || to === "pages")) {
    let q = withPages(q0);
    const list = to === "rows" ? q.rows : q.pages ?? [];
    const rest = list.filter((k) => !keys.includes(k));
    let at = rest.length;
    if (target !== undefined && rest.includes(target)) {
      // coming from the front the block lands behind the target, from behind in front of it
      const fromFront = list.indexOf(keys[0]) < list.indexOf(target);
      at = rest.indexOf(target) + (fromFront ? 1 : 0);
    }
    const next = [...rest.slice(0, at), ...keys, ...rest.slice(at)];
    q = to === "rows" ? { ...q, rows: next } : { ...q, pages: next };
    return settle(q0, q);
  }
  let q = q0;
  for (const k of keys) {
    const next = moveDimension(q, k, from, to, target);
    if (isRefusal(next)) return next;
    q = next;
  }
  return q;
}

/**
 * The key a tile is really dropped on when the tile under the pointer stands for
 * several levels (`tileKeys`, in zone order): a tile that comes from the front of
 * the same zone goes behind the whole tile, every other one in front of it. So a
 * drop never lands between the levels of one dimension.
 */
export function dropTarget(list: string[], moving: string[], from: Place, zone: Place, tileKeys: string[]): string {
  const fromFront = from === zone && list.indexOf(moving[0]) >= 0 && list.indexOf(moving[0]) < list.indexOf(tileKeys[0]);
  return fromFront ? tileKeys[tileKeys.length - 1] : tileKeys[0];
}

/** Sets the member selection of a dimension; an empty list means "all". */
export function setMembers(q0: CubeQuery, dim: string, members: string[]): CubeQuery | Refusal {
  if (members.length > MAX_MEMBERS) return { refused: `A maximum of ${MAX_MEMBERS} members can be selected individually.` };
  // an implied page filter would vanish with its last member: make it a real one first
  let q = withPages(q0);
  const others = q.filters.filter((f) => f.dim !== dim);
  if (members.length === 0) {
    q = { ...q, filters: others };
  } else if (q.filters.some((f) => f.dim === dim)) {
    // in place: the order of the filters is part of the stored text
    let done = false;
    q = {
      ...q,
      filters: q.filters.flatMap((f) => {
        if (f.dim !== dim) return [f];
        if (done) return [];
        done = true;
        return [{ dim, members }];
      }),
    };
  } else {
    if (others.length >= MAX_FILTERS) return { refused: `A maximum of ${MAX_FILTERS} dimensions can be limited at the same time.` };
    q = { ...q, filters: [...others, { dim, members }] };
  }
  // columns that are no longer selected cannot be sorted or filtered by
  if (dim === q.columns[0] && members.length > 0) q = withoutColumnRefs(q, (m) => members.includes(m));
  return tidy(q);
}

/** "Select this" on a row member: only this member of the dimension. */
export function selectMember(q: CubeQuery, dim: string, member: string): CubeQuery | Refusal {
  return setMembers(q, dim, [member]);
}

/**
 * "Remove" on a row member: every member but this one. With a selection the member
 * is taken out of it; without one all other known members are selected.
 */
export function removeMember(q: CubeQuery, dim: string, member: string, known: Member[]): CubeQuery | Refusal {
  const current = selection(q, dim);
  const next = (current.length ? current : known.map((m) => m.key)).filter((k) => k !== member);
  if (next.length === 0) return { refused: "The last member cannot be removed. Select other members instead." };
  return setMembers(q, dim, next);
}

/** The selectable member keys of a hierarchy node: its leaves, or itself. */
export function subtreeKeys(node: HierNode): string[] {
  return node.children?.length ? node.children.flatMap(subtreeKeys) : [node.key];
}

/** Clicking one element of the dimension tree: toggles it in the selection. */
export function toggleMember(q: CubeQuery, dim: string, member: string): CubeQuery | Refusal {
  const current = selection(q, dim);
  return setMembers(q, dim, current.includes(member) ? current.filter((k) => k !== member) : [...current, member]);
}

/**
 * Clicking a branch of the dimension tree (a year or a month): if the branch is
 * selected completely it is taken out of the selection, otherwise all its members
 * are selected (on top of what is already selected).
 */
export function toggleBranch(q: CubeQuery, dim: string, node: HierNode): CubeQuery | Refusal {
  const current = selection(q, dim);
  const keys = subtreeKeys(node);
  const allIn = current.length > 0 && keys.every((k) => current.includes(k));
  return setMembers(q, dim, allIn ? current.filter((k) => !keys.includes(k)) : [...new Set([...current, ...keys])]);
}
