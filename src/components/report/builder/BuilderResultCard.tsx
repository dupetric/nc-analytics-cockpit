"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import { fmt } from "@/components/format";
import { cubeColumnKey, CubeView, type CubeTableInteraction } from "@/components/report/CubeView";
import type { LogicalDimensionMembersInfo } from "@/lib/cube/api";
import type { CascadingPageOption } from "@/lib/cube/axes";
import type { DrillThroughCell, DrillThroughCoord } from "@/lib/cube/drillthrough";
import type { CubeResult, CubeResultColumn, CubeResultRow } from "@/lib/cube/engine";
import { MEASURES_DIM, type CubeQueryV2 } from "@/lib/cube/query";
import { logicalDimension, type CubeDef } from "@/lib/cube/schema";
import type { AnalysisV2, SeriesStyle } from "@/lib/report/editor/builder/spec";
import { AXIS_KINDS, SERIES_KINDS, SeriesMenu } from "./BuilderToolbar";
import type { MenuTarget } from "./HeaderMenu";
import { columnMarks } from "./measures";
import { selectPageMemberSingle, toggleExpandedPath, togglePageMemberMulti, type Refusal } from "./model";
import { PageFilterButton } from "./PageFilterButton";

/**
 * Live result panel of the report builder:
 * - Page-filter dropdown row (supports logical dimensions & `Measures`, with
 *   cascading `Nonempty` filtering)
 * - Validation / error / loading placeholders
 * - Interactive `CubeView` (table header/member menus, inline +/- expand,
 *   drill-through, and chart series options)
 */
export function BuilderResultCard({
  cube,
  analysis,
  valid,
  validationError,
  result,
  queryError,
  loading,
  logicalInfo,
  membersLoading,
  cascading,
  onApply,
  onSeriesChange,
  onOpenHeaderMenu,
  onOpenDrillThrough,
}: {
  cube: CubeDef;
  analysis: AnalysisV2;
  valid: boolean;
  validationError: string | null;
  result: { result: CubeResult; source?: string; sourceLabel?: string } | null;
  queryError: string | null;
  loading: boolean;
  logicalInfo: Record<string, LogicalDimensionMembersInfo>;
  membersLoading: boolean;
  cascading: Record<string, CascadingPageOption>;
  onApply: (next: CubeQueryV2 | Refusal) => boolean;
  onSeriesChange: (key: string, patch: SeriesStyle) => void;
  onOpenHeaderMenu: (target: MenuTarget) => void;
  onOpenDrillThrough: (cell: DrillThroughCell, title: string) => void;
}) {
  const tBuilder = useTranslations("reportBuilder.builder");
  const [seriesMenu, setSeriesMenu] = useState<{ key: string; anchor: DOMRect } | null>(null);
  const q = analysis.query;

  const tableInteraction: CubeTableInteraction = {
    onMeasureHeader: (column, anchor) => onOpenHeaderMenu({ kind: "column", column, anchor }),
    onRowMember: (dimIndex, memberKey, memberLabel, anchor) => {
      const field = result?.result.rowFields[dimIndex];
      if (!field) return;
      const dim = field.dim ?? field.key;
      const level = field.dim && field.dim !== field.key ? field.key : undefined;
      onOpenHeaderMenu({ kind: "member", dim, dimLabel: field.label, level, member: memberKey, memberLabel, anchor });
    },
    onToggleExpand: (dim, path) => {
      onApply(toggleExpandedPath(q, dim, path, cube));
    },
    onCellDrillThrough: (row: CubeResultRow, column: CubeResultColumn) => {
      if (!result || column.calc) return;
      const rows: DrillThroughCoord[] = result.result.rowFields
        .map((f, i) => ({
          dim: f.dim ?? f.key,
          ...(f.dim && f.dim !== f.key ? { level: f.key } : {}),
          member: row.keys[i] ?? "",
        }))
        .filter((c) => c.member !== "" && c.dim !== MEASURES_DIM);
      const colFields = result.result.columnFields ?? (result.result.columnField ? [result.result.columnField] : []);
      const colKeys = column.member !== undefined ? column.member.split("\u0001") : [];
      const columns: DrillThroughCoord[] = colFields
        .filter((f) => (f.dim ?? f.key) !== MEASURES_DIM)
        .map((f, i) => ({
          dim: f.dim ?? f.key,
          ...(f.dim && f.dim !== f.key ? { level: f.key } : {}),
          member: colKeys[i] ?? "",
        }))
        .filter((c) => c.member !== "");
      const cell: DrillThroughCell = {
        ...(rows.length ? { rows } : {}),
        ...(columns.length === 1 ? { column: columns[0] } : columns.length > 1 ? { columns } : {}),
        ...(column.measure ? { measure: column.measure } : {}),
      };
      onOpenDrillThrough(cell, `${row.label} · ${column.label}`);
    },
    sortMark:
      q.sort && !q.sort.total
        ? {
            key: q.sort.by,
            ...(q.sort.colCoord?.length ? { member: q.sort.colCoord.join("\u0001") } : {}),
            dir: q.sort.dir,
          }
        : undefined,
    marks: columnMarks(q),
  };

  return (
    <div className="card rb-result" data-loading={loading || undefined}>
      {valid && (q.pages?.length ?? 0) > 0 && (
        <div className="eb-pages">
          {(q.pages ?? []).map((dimKey) => (
            <PageFilterButton
              key={dimKey}
              dimKey={dimKey}
              dim={dimKey === MEASURES_DIM ? undefined : logicalDimension(cube, dimKey)}
              cube={cube}
              query={q}
              info={dimKey === MEASURES_DIM ? undefined : logicalInfo[dimKey]}
              cascading={cascading[dimKey]}
              nonEmptyActive={q.nonEmpty?.pages === true}
              loading={membersLoading}
              onSelectSingle={(ref) => onApply(selectPageMemberSingle(q, dimKey, ref))}
              onToggleMulti={(ref) => onApply(togglePageMemberMulti(q, dimKey, ref))}
            />
          ))}
        </div>
      )}

      {!valid ? (
        <div className="rb-placeholder">
          <b>{validationError}</b>
          <span>{tBuilder("emptyHint")}</span>
        </div>
      ) : queryError ? (
        <div className="rb-placeholder err">
          <b>{queryError}</b>
        </div>
      ) : result ? (
        <>
          <CubeView
            result={result.result}
            chart={analysis.chart}
            height={340}
            labels={analysis.labels}
            axis={analysis.axis}
            series={analysis.series}
            onSeriesClick={
              SERIES_KINDS.includes(analysis.chart)
                ? (key, x, y) => setSeriesMenu({ key, anchor: new DOMRect(x, y, 0, 0) })
                : undefined
            }
            {...tableInteraction}
          />
          {seriesMenu && (
            <SeriesMenu
              anchor={seriesMenu.anchor}
              label={result.result.columnMeta.find((c) => cubeColumnKey(c.measure, c.member) === seriesMenu.key)?.label ?? ""}
              style={analysis.series?.[seriesMenu.key] ?? {}}
              axes={AXIS_KINDS.includes(analysis.chart)}
              onChange={(patch) => onSeriesChange(seriesMenu.key, patch)}
              onClose={() => setSeriesMenu(null)}
            />
          )}
          <div className="src-note">
            {fmt(result.result.rows.length)} {result.result.rows.length === 1 ? "row" : "rows"}
            {result.sourceLabel ? ` · ${result.sourceLabel}` : ""}
            {result.source === "sample" ? " (sample)" : ""}
          </div>
        </>
      ) : (
        <div className="rb-placeholder">
          <span>{tBuilder("computing")}</span>
        </div>
      )}
    </div>
  );
}
