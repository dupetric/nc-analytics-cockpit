"use client";

import { createContext, useCallback, useContext, useRef } from "react";
import type { Snapshot } from "@/lib/report/schema";
import type { Team } from "@/lib/teams";
import type { SourceKind } from "@/lib/cube/exec/source-schema";
import type { CubeFact } from "@/lib/cube/schema";
import { runCubeQuery, type CubeRun } from "@/lib/cube/run";

/**
 * A cube result that was computed on the server with the viewer's rights.
 * `pageLine` is the page-filter selection of the query as text, built on the
 * server from the cube's labels (see `CubeAnswer` in `cube/resolve.ts`).
 */
export type ServerCubeRun = CubeRun & { source?: SourceKind; sourceLabel?: string; asOf?: string; pageLine?: string };

export type ReportData = {
  team: Team;
  snapshot: Snapshot | null;
  /**
   * Facts aus konfigurierten Datenquellen (Cube ← Quelle), serverseitig
   * geladen und hier als Input mitgegeben (können nicht client-seitig aus der
   * DB gelesen werden). Leer = Snapshot bleibt die Quelle.
   */
  sourceFacts: Record<string, CubeFact[]>;
  /**
   * Runs a cube query (any number of cubes per report) against this report's
   * snapshot + source facts, keyed by cubeId. Results are cached per (cubeId,
   * query) so the same block never recomputes. The exact same pipeline is the
   * publish guard, so preview and publication always agree.
   */
  runCube: (cubeId: string, query: string) => CubeRun;
  /**
   * Results of the report's `<QueryCube … />` blocks, computed on the server and
   * keyed by `resultKey`. Widgets read from here; no facts reach the browser.
   */
  cubeResults: Record<string, ServerCubeRun>;
  /**
   * Title and description of the report itself (its page head). A widget does not
   * repeat them as its own heading, so a builder report shows its name once.
   */
  report?: { title?: string; description?: string };
};

/** Provides the report's team + snapshot to every allowlisted widget. */
const ReportDataContext = createContext<ReportData | null>(null);

export function ReportDataProvider({
  team,
  snapshot,
  sourceFacts = {},
  cubeResults = {},
  report,
  children,
}: {
  team: Team;
  snapshot: Snapshot | null;
  sourceFacts?: Record<string, CubeFact[]>;
  cubeResults?: Record<string, ServerCubeRun>;
  report?: { title?: string; description?: string };
  children: React.ReactNode;
}) {
  // Results map keyed by cubeId → (query → result). A report may embed queries
  // against ANY number of cubes; there is no fixed set of two.
  const cache = useRef(new Map<string, Map<string, CubeRun>>());

  const runCube = useCallback(
    (cubeId: string, query: string): CubeRun => {
      let byQuery = cache.current.get(cubeId);
      if (!byQuery) {
        byQuery = new Map();
        cache.current.set(cubeId, byQuery);
      }
      const cached = byQuery.get(query);
      if (cached) return cached;
      const result = runCubeQuery(cubeId, query, snapshot, sourceFacts[cubeId] ?? []);
      byQuery.set(query, result);
      return result;
    },
    [snapshot, sourceFacts],
  );

  return <ReportDataContext.Provider value={{ team, snapshot, sourceFacts, runCube, cubeResults, report }}>{children}</ReportDataContext.Provider>;
}

/** The snapshot the author picked via the front-matter "team" field; null outside a provider. */
export function useReportData(): ReportData | null {
  return useContext(ReportDataContext);
}
