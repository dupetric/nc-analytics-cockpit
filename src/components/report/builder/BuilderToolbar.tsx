"use client";

import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ChartIcon } from "@/components/report/ChartIcon";
import type { CubeResult } from "@/lib/cube/engine";
import {
  CHART_KINDS,
  CHART_LABEL,
  SERIES_COLORS,
  type AnalysisV2,
  type ChartKind,
  type SeriesColor,
  type SeriesStyle,
} from "@/lib/report/editor/builder/spec";
import { downloadCsv } from "./csv";
import { Switch } from "./DimensionTile";
import { Icon } from "./icons";
import { Popover, useDropdown } from "./Popover";

const MAIN_CHART_KINDS: ChartKind[] = ["table", "bar", "line", "pie"];
export const SERIES_KINDS: ChartKind[] = ["bar", "hbar", "stacked", "line", "area", "timeline"];
export const AXIS_KINDS: ChartKind[] = ["bar", "line", "area", "timeline"];

/**
 * Toolbar above the result view: Undo/Redo, chart type picker (+ More popover),
 * Maximize toggle, Chart options popover (data labels & axes), and CSV download.
 */
export function BuilderToolbar({
  analysis,
  canUndo,
  canRedo,
  maximized,
  result,
  reportTitle,
  onUndo,
  onRedo,
  onChartChange,
  onToggleMaximize,
  onPatch,
  onInspectSql,
}: {
  analysis: AnalysisV2;
  canUndo: boolean;
  canRedo: boolean;
  maximized: boolean;
  result: CubeResult | null;
  reportTitle: string;
  onUndo: () => void;
  onRedo: () => void;
  onChartChange: (kind: ChartKind) => void;
  onToggleMaximize: () => void;
  onPatch: (patch: Partial<Pick<AnalysisV2, "labels" | "axis">>) => void;
  onInspectSql?: () => void;
}) {
  const t = useTranslations("reportBuilder.toolbar");
  const moreKinds = useDropdown();
  const chartOpts = useDropdown();

  const shownKinds = MAIN_CHART_KINDS.includes(analysis.chart)
    ? MAIN_CHART_KINDS
    : [...MAIN_CHART_KINDS.slice(0, 3), analysis.chart];
  const restKinds = CHART_KINDS.filter((k) => !shownKinds.includes(k));

  return (
    <>
      <div className="eb-toolbar">
        <span className="eb-undo">
          <button type="button" className="eb-iconbtn" title={t("undo")} aria-label={t("undo")} disabled={!canUndo} onClick={onUndo}>
            <Icon name="undo" />
          </button>
          <button type="button" className="eb-iconbtn" title={t("redo")} aria-label={t("redo")} disabled={!canRedo} onClick={onRedo}>
            <Icon name="redo" />
          </button>
        </span>

        <div className="rb-kinds" role="radiogroup" aria-label={t("chartAria")}>
          {shownKinds.map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={analysis.chart === k}
              title={CHART_LABEL[k]}
              onClick={() => onChartChange(k)}
            >
              <ChartIcon kind={k} />
              <span>{CHART_LABEL[k]}</span>
            </button>
          ))}
          <button type="button" className="rb-kinds-more" title={t("moreCharts")} {...moreKinds.trigger}>
            <span>{t("moreCharts")}</span>
            <Icon name="caret" />
          </button>
        </div>

        {moreKinds.anchor && (
          <Popover anchor={moreKinds.anchor} onClose={moreKinds.close} label={t("moreCharts")}>
            {restKinds.map((k) => (
              <button
                key={k}
                type="button"
                role="menuitemradio"
                aria-checked={analysis.chart === k}
                className="eb-item"
                title={CHART_LABEL[k]}
                onClick={() => {
                  moreKinds.close();
                  onChartChange(k);
                }}
              >
                <span className="eb-item-tick">{analysis.chart === k && <Icon name="check" />}</span>
                <ChartIcon kind={k} />
                <span className="eb-item-text">{CHART_LABEL[k]}</span>
              </button>
            ))}
          </Popover>
        )}

        <span className="eb-toolbar-actions">
          <button
            type="button"
            className="eb-iconbtn"
            aria-pressed={maximized}
            title={maximized ? t("restore") : t("maximize")}
            aria-label={maximized ? t("restore") : t("maximize")}
            onClick={onToggleMaximize}
          >
            <Icon name={maximized ? "restore" : "maximize"} />
          </button>
          <button
            type="button"
            className="eb-iconbtn"
            title={t("chartOptions")}
            aria-label={t("chartOptions")}
            {...chartOpts.trigger}
          >
            <Icon name="sliders" />
          </button>
          {onInspectSql && (
            <button
              type="button"
              className="btn small eb-sql-btn"
              title="Generiertes ClickHouse SQL anzeigen"
              onClick={onInspectSql}
            >
              SQL
            </button>
          )}
          <button
            type="button"
            className="btn small eb-csv"
            title={t("exportCsv")}
            disabled={!result}
            onClick={() => result && downloadCsv(reportTitle, result)}
          >
            <Icon name="export" /> CSV
          </button>
        </span>
      </div>

      {chartOpts.anchor && (
        <Popover anchor={chartOpts.anchor} onClose={chartOpts.close} label={t("chartOptions")} role="dialog" className="eb-chartopts" align="right">
          <Switch label={t("dataLabels")} checked={!!analysis.labels} onChange={(v) => onPatch({ labels: v || undefined })} />
          <div className="eb-divider" />
          <div className="eb-opt-head">{t("yAxis")}</div>
          <label className="eb-opt-row">
            <span>{t("axisTitle")}</span>
            <input
              className="eb-input"
              value={analysis.axis?.title ?? ""}
              maxLength={40}
              aria-label={t("axisTitle")}
              onChange={(e) => onPatch({ axis: { ...analysis.axis, title: e.target.value || undefined } })}
            />
          </label>
          <div className="eb-opt-grid">
            <AxisNum label={t("axisMin")} value={analysis.axis?.min} onCommit={(v) => onPatch({ axis: { ...analysis.axis, min: v } })} />
            <AxisNum label={t("axisMax")} value={analysis.axis?.max} onCommit={(v) => onPatch({ axis: { ...analysis.axis, max: v } })} />
            <AxisNum label={t("axisStep")} value={analysis.axis?.step} onCommit={(v) => onPatch({ axis: { ...analysis.axis, step: v } })} />
          </div>
        </Popover>
      )}
    </>
  );
}

function AxisNum({ label, value, onCommit }: { label: string; value?: number; onCommit: (v: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  useEffect(() => {
    setText(value === undefined ? "" : String(value));
  }, [value]);

  function onChange(e: React.ChangeEvent<HTMLInputElement>) {
    const raw = e.target.value;
    setText(raw);
    if (raw.trim() === "") {
      if (value !== undefined) onCommit(undefined);
      return;
    }
    const n = Number(raw);
    if (Number.isFinite(n)) onCommit(n);
  }

  return (
    <label className="eb-opt-num">
      <span>{label}</span>
      <input className="eb-input" type="text" inputMode="decimal" value={text} onChange={onChange} aria-label={label} />
    </label>
  );
}

const COLOR_VAR: Record<SeriesColor, string> = {
  accent: "var(--chart-1)",
  lime: "var(--chart-2)",
  warn: "var(--chart-3)",
  bad: "var(--chart-4)",
  accent2: "var(--chart-5)",
  good: "var(--chart-6)",
  ink3: "var(--chart-7)",
  nc: "var(--chart-8)",
};

const COLOR_NAME: Record<SeriesColor, string> = {
  accent: "Series 1",
  lime: "Series 2",
  warn: "Series 3",
  bad: "Series 4",
  accent2: "Series 5",
  good: "Series 6",
  ink3: "Series 7",
  nc: "Series 8",
};

const SWATCH_ORDER: SeriesColor[] = [...SERIES_COLORS].sort((a, b) => COLOR_NAME[a].localeCompare(COLOR_NAME[b]));

/** eazyBI-style series settings popover opened from a chart legend entry. */
export function SeriesMenu({
  anchor,
  label,
  style,
  axes,
  onChange,
  onClose,
}: {
  anchor: DOMRect;
  label: string;
  style: SeriesStyle;
  axes: boolean;
  onChange: (patch: SeriesStyle) => void;
  onClose: () => void;
}) {
  const t = useTranslations("reportBuilder.toolbar");
  return (
    <Popover anchor={anchor} onClose={onClose} label={`${t("seriesOptions")}: ${label}`} role="dialog" className="eb-seriesopts">
      <div className="eb-opt-head">{label}</div>
      <div className="eb-opt-sub">{t("seriesColor")}</div>
      <div className="eb-swatches">
        <button
          type="button"
          className="eb-swatch auto"
          aria-pressed={!style.color}
          title={t("seriesAuto")}
          onClick={() => onChange({ color: undefined })}
        >
          {t("seriesAuto")}
        </button>
        {SWATCH_ORDER.map((c) => (
          <button
            key={c}
            type="button"
            className="eb-swatch"
            aria-pressed={style.color === c}
            aria-label={COLOR_NAME[c]}
            title={COLOR_NAME[c]}
            style={{ background: COLOR_VAR[c] }}
            onClick={() => onChange({ color: c })}
          />
        ))}
      </div>
      {axes && (
        <>
          <div className="eb-divider" />
          <div className="eb-opt-sub">{t("yAxis")}</div>
          <div className="eb-opt-row eb-axis-radios" role="radiogroup" aria-label={t("yAxis")}>
            <label>
              <input type="radio" name="series-axis" checked={style.axis !== "right"} onChange={() => onChange({ axis: undefined })} />
              <span>Left</span>
            </label>
            <label>
              <input type="radio" name="series-axis" checked={style.axis === "right"} onChange={() => onChange({ axis: "right" })} />
              <span>Right</span>
            </label>
          </div>
        </>
      )}
    </Popover>
  );
}
