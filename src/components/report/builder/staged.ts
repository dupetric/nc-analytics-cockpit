import { MEASURES_DIM, type CubeQueryV2, type DimensionSpec } from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
import { isRefusal, placeDimension, type Refusal, type Zone } from "./model";

/**
 * Preselection of a dimension that lies in the "Dimensions" strip (not placed).
 *
 * A card can be opened there like everywhere else. What is chosen in it is kept
 * here, outside the query: it does not change the result while the card is
 * unplaced, and it is taken along when the card is placed in a zone.
 */
export type StagedSpecs = Readonly<Record<string, DimensionSpec>>;

/** True when a spec holds nothing beyond the default (`mode: "all"`). */
export function isDefaultSpec(spec: DimensionSpec | undefined): boolean {
  if (!spec) return true;
  return (
    spec.mode === "all" &&
    spec.hierarchy === undefined &&
    spec.level === undefined &&
    !spec.members?.length &&
    spec.drilledLevel === undefined &&
    !spec.expanded?.length &&
    !spec.hiddenParents?.length &&
    spec.expandAll === undefined &&
    !spec.bookmarks?.length &&
    spec.page === undefined &&
    !spec.timeFilter?.from &&
    !spec.timeFilter?.to
  );
}

/**
 * A scratch query in which `dim` alone lies on Rows with its preselection, so
 * the pure model actions (`toggleAxisMember`, `selectLevel`, …) can be reused
 * for an unplaced card. It is never executed.
 */
export function stagedQuery(q: CubeQueryV2, dim: string, spec: DimensionSpec | undefined): CubeQueryV2 {
  return {
    v: 2,
    measures: [...q.measures],
    rows: [{ dim }],
    columns: [{ dim: MEASURES_DIM }],
    dimensions: spec ? { [dim]: spec } : {},
    ...(q.calculated ? { calculated: q.calculated } : {}),
    ...(q.calculatedMembers ? { calculatedMembers: q.calculatedMembers } : {}),
    ...(q.memberLabels ? { memberLabels: q.memberLabels } : {}),
  };
}

/** The preselection to keep after a model action ran on a `stagedQuery`. */
export function stagedSpecOf(next: CubeQueryV2, dim: string): DimensionSpec | undefined {
  const spec = next.dimensions[dim];
  return isDefaultSpec(spec) ? undefined : spec;
}

/**
 * The query with the preselection of `dim` put in, ready for `placeDimension`.
 * On Rows and Columns the spec is used as it is. In Page filters, chosen
 * members become the page selection; level and drill settings have no meaning
 * there and are dropped.
 */
export function withStagedSpec(q: CubeQueryV2, dim: string, to: Zone, spec: DimensionSpec | undefined): CubeQueryV2 {
  if (!spec || isDefaultSpec(spec)) return q;
  if (to !== "pages") return { ...q, dimensions: { ...q.dimensions, [dim]: spec } };
  const pageSpec: DimensionSpec = { mode: "all" };
  if (spec.hierarchy) pageSpec.hierarchy = spec.hierarchy;
  if (spec.bookmarks?.length) pageSpec.bookmarks = spec.bookmarks;
  if (spec.timeFilter) pageSpec.timeFilter = spec.timeFilter;
  if (spec.mode === "members" && spec.members?.length) pageSpec.page = { members: spec.members };
  return { ...q, dimensions: { ...q.dimensions, [dim]: pageSpec } };
}

/**
 * The preselection that remains when a card leaves `from` and is placed nowhere
 * else: its spec without the page part. A page selection becomes chosen members.
 */
export function specToStage(spec: DimensionSpec | undefined, from: Zone): DimensionSpec | undefined {
  if (!spec) return undefined;
  const { page, ...rest } = spec;
  const next: DimensionSpec = { ...rest };
  if (from === "pages" && page?.members.length && next.mode === "all") {
    next.mode = "members";
    next.members = page.members;
  }
  return isDefaultSpec(next) ? undefined : next;
}

/**
 * Places an unplaced dimension and takes its preselection along. A preselection
 * that chose no members or level (`mode: "all"`) keeps the usual default of the
 * zone and only brings its bookmarks and time filter.
 */
export function placeWithStaged(
  q: CubeQueryV2,
  dim: string,
  to: Zone,
  index: number | undefined,
  cube: CubeDef | undefined,
  spec: DimensionSpec | undefined,
): CubeQueryV2 | Refusal {
  const next = placeDimension(withStagedSpec(q, dim, to, spec), dim, to, index, cube);
  if (isRefusal(next) || !spec || to === "pages" || spec.mode !== "all") return next;
  const placedSpec: DimensionSpec = next.dimensions[dim] ?? { mode: "all" };
  const merged: DimensionSpec = {
    ...placedSpec,
    ...(spec.bookmarks?.length ? { bookmarks: spec.bookmarks } : {}),
    ...(spec.timeFilter ? { timeFilter: spec.timeFilter } : {}),
  };
  return { ...next, dimensions: { ...next.dimensions, [dim]: merged } };
}
