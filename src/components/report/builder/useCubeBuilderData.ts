"use client";

import { useEffect, useState } from "react";
import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import type { CascadingPageOption } from "@/lib/cube/axes";
import type { CubeResult } from "@/lib/cube/engine";
import type { CubeDef } from "@/lib/cube/schema";
import type { AnalysisV2 } from "@/lib/report/editor/builder/spec";
import type { Members } from "./model";

export interface CubeBuilderData {
  logicalInfo: Record<string, LogicalDimensionMembersInfo>;
  legacyMembers: Members;
  membersLoading: boolean;
  cascading: Record<string, CascadingPageOption>;
  result: { result: CubeResult; source?: string; sourceLabel?: string } | null;
  queryError: string | null;
  loading: boolean;
}

/**
 * Fetches cube member metadata, live query results, and cascading `Nonempty`
 * page-filter options for the active report builder state.
 */
export function useCubeBuilderData(
  cube: CubeDef | undefined,
  analysis: AnalysisV2 | null,
  valid: boolean,
  fallbackError: string,
): CubeBuilderData {
  const [logicalInfo, setLogicalInfo] = useState<Record<string, LogicalDimensionMembersInfo>>({});
  const [legacyMembers, setLegacyMembers] = useState<Members>({});
  const [membersLoading, setMembersLoading] = useState(false);
  const [cascading, setCascading] = useState<Record<string, CascadingPageOption>>({});
  const [result, setResult] = useState<{ result: CubeResult; source?: string; sourceLabel?: string } | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // 1. Dimension members & hierarchy level counts on cube change
  useEffect(() => {
    if (!cube) {
      setLogicalInfo({});
      setLegacyMembers({});
      return;
    }
    let stale = false;
    setMembersLoading(true);
    fetch(`/api/cubes/${encodeURIComponent(cube.id)}/members`)
      .then((r) => (r.ok ? r.json() : { members: {}, logicalDimensions: [] }))
      .then((d: { members?: Members; logicalDimensions?: LogicalDimensionMembersInfo[] }) => {
        if (stale) return;
        setLegacyMembers(d.members ?? {});
        const map: Record<string, LogicalDimensionMembersInfo> = {};
        for (const ld of d.logicalDimensions ?? []) map[ld.key] = ld;
        setLogicalInfo(map);
      })
      .catch(() => {
        if (stale) return;
        setLegacyMembers({});
        setLogicalInfo({});
      })
      .finally(() => !stale && setMembersLoading(false));
    return () => {
      stale = true;
    };
  }, [cube]);

  // 2. Live query execution (debounced)
  const queryKey = valid && analysis ? JSON.stringify([analysis.cube, analysis.query]) : "";
  useEffect(() => {
    if (!queryKey || !analysis) {
      setResult(null);
      setQueryError(null);
      return;
    }
    let stale = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      fetch("/api/cubes/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cube: analysis.cube, query: analysis.query }),
      })
        .then(
          async (r) =>
            ({
              ok: r.ok,
              data: (await r.json().catch(() => null)) as {
                result?: CubeResult;
                source?: string;
                sourceLabel?: string;
                error?: string;
              } | null,
            }),
        )
        .then(({ ok, data }) => {
          if (stale) return;
          if (ok && data?.result) {
            setResult({ result: data.result, source: data.source, sourceLabel: data.sourceLabel });
            setQueryError(null);
          } else {
            setResult(null);
            setQueryError(data?.error ?? fallbackError);
          }
        })
        .catch(() => !stale && setQueryError(fallbackError))
        .finally(() => !stale && setLoading(false));
    }, 180);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey covers analysis
  }, [queryKey, fallbackError]);

  // 3. Cascading Nonempty page-filter options (only when Nonempty on pages is active)
  const cascadeKey =
    valid && analysis && analysis.query.nonEmpty?.pages === true && (analysis.query.pages?.length ?? 0) > 0
      ? queryKey
      : "";
  useEffect(() => {
    if (!cascadeKey || !analysis) {
      setCascading({});
      return;
    }
    let stale = false;
    const timer = window.setTimeout(() => {
      fetch(`/api/cubes/${encodeURIComponent(analysis.cube)}/members`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: analysis.query }),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((d: { cascadingPageMembers?: Record<string, CascadingPageOption> } | null) => {
          if (!stale) setCascading(d?.cascadingPageMembers ?? {});
        })
        .catch(() => !stale && setCascading({}));
    }, 150);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cascadeKey covers analysis
  }, [cascadeKey]);

  return { logicalInfo, legacyMembers, membersLoading, cascading, result, queryError, loading };
}
