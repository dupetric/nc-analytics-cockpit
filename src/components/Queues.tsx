"use client";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import type { QueueLoad } from "@/lib/report/schema";
import type { QueuePressure } from "@/lib/tidi/queue-pressure";
import { askCockpit } from "./askBus";
import { fmt, keepUnits } from "./format";

type LiveProps = {
  mode: "live";
  queues: QueuePressure[];
  scopeLabel: string;
  sourceNote?: string;
};

type SnapshotProps = {
  mode: "snapshot";
  queues: QueueLoad[];
  teamLabel: string;
  channels?: string;
  sourceNote?: string;
};

type Props = LiveProps | SnapshotProps;

type NormalizedRow = {
  key: string;
  rawName: string | null;
  displayName: string;
  isNull: boolean;
  open: number;
  under24h: number;
  from24to48h: number;
  over48h: number;
  unknownAge: number;
  unassigned: number | null;
  serverRank: number;
};

type SortMode = "priority" | "unassigned" | "volume";

const INITIAL_LIMIT = 5;

export function Queues(props: Props) {
  const t = useTranslations("dashboard.queues");
  const isLive = props.mode === "live";
  const [focusOnly, setFocusOnly] = useState(false);
  const [sortBy, setSortBy] = useState<SortMode>("priority");
  const [expanded, setExpanded] = useState(false);

  const normalized = useMemo<NormalizedRow[]>(() => {
    const noQueueLabel = t("noQueue");
    if (props.mode === "live") {
      return props.queues.map((q, idx) => ({
        key: q.name === null ? `__no_queue__-${idx}` : `${q.name}-${idx}`,
        rawName: q.name,
        displayName: q.name ?? noQueueLabel,
        isNull: q.name === null,
        open: q.open,
        under24h: q.under24h,
        from24to48h: q.from24to48h,
        over48h: q.over48h,
        unknownAge: q.unknownAge,
        unassigned: q.unassigned,
        serverRank: idx,
      }));
    }
    return [...props.queues]
      .sort((a, b) => b.over48h - a.over48h || b.from24to48h - a.from24to48h || b.open - a.open)
      .map((q, idx) => ({
        key: `${q.name}-${idx}`,
        rawName: q.name,
        displayName: q.name,
        isNull: false,
        open: q.open,
        under24h: q.under24h,
        from24to48h: q.from24to48h,
        over48h: q.over48h,
        unknownAge: 0,
        unassigned: null,
        serverRank: idx,
      }));
  }, [props, t]);

  const totals = useMemo(() => {
    let open = 0;
    let over48h = 0;
    let from24to48h = 0;
    let unknownAge = 0;
    let unassigned = 0;
    let focusCount = 0;
    for (const q of normalized) {
      open += q.open;
      over48h += q.over48h;
      from24to48h += q.from24to48h;
      unknownAge += q.unknownAge;
      if (q.unassigned !== null) unassigned += q.unassigned;
      if (q.over48h > 0 || (q.unassigned !== null && q.unassigned > 0)) focusCount += 1;
    }
    return { open, over48h, from24to48h, unknownAge, unassigned, focusCount };
  }, [normalized]);

  const hasUnknown = totals.unknownAge > 0;
  const missingAssignments = props.mode === "live" ? props.queues.reduce((n, q) => n + q.unknownAssignment, 0) : 0;
  const maxOpen = useMemo(
    () => Math.max(1, ...normalized.map((q) => Math.max(q.open, q.under24h + q.from24to48h + q.over48h + q.unknownAge))),
    [normalized],
  );

  const canToggleFocus = totals.focusCount > 0 && totals.focusCount < normalized.length;
  const effectiveFocusOnly = canToggleFocus && focusOnly;
  const effectiveSortBy: SortMode = !isLive && sortBy === "unassigned" ? "priority" : sortBy;

  const visibleRows = useMemo(() => {
    const filtered = effectiveFocusOnly
      ? normalized.filter((q) => q.over48h > 0 || (q.unassigned !== null && q.unassigned > 0))
      : normalized;

    const sorted = [...filtered].sort((a, b) => {
      if (effectiveSortBy === "unassigned" && isLive) {
        return (b.unassigned ?? 0) - (a.unassigned ?? 0) || b.over48h - a.over48h || b.open - a.open || a.serverRank - b.serverRank;
      }
      if (effectiveSortBy === "volume") {
        return b.open - a.open || b.over48h - a.over48h || a.serverRank - b.serverRank;
      }
      return a.serverRank - b.serverRank;
    });
    return sorted;
  }, [normalized, effectiveFocusOnly, effectiveSortBy, isLive]);

  const shownRows = expanded ? visibleRows : visibleRows.slice(0, INITIAL_LIMIT);
  const pct = (n: number) => `${(n / maxOpen) * 100}%`;
  const footnote = props.sourceNote ?? (isLive ? t("liveFootnote", { scope: props.scopeLabel }) : undefined);

  const inspectQueue = (q: NormalizedRow) => {
    const prompt = q.isNull ? t("askNoQueue") : t("askQueue", { name: q.displayName });
    askCockpit(prompt);
  };

  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <h2 className="hm-card-title">{t("title")}</h2>
        </div>
        {isLive && totals.over48h > 0 && (
          <div className="hm-card-meta">
            <span className="pill-tag bad">{keepUnits(t("badgeOver48", { n: fmt(totals.over48h) }))}</span>
          </div>
        )}
      </div>
      <div className="hm-sub">
        {isLive ? t("subtitleLive") : t("subtitleSnapshot", { team: props.teamLabel })}
      </div>

      {normalized.length === 0 ? (
        <div className="hm-empty-box">
          <p>{isLive ? t("emptyLive") : t("empty")}</p>
          <div className="hm-empty-actions">
            <button type="button" className="btn small" onClick={() => askCockpit(t("emptyAsk"))}>
              {t("emptyAction")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="hm-qt-summary" aria-label={t("title")}>
            <div className="hm-qt-stat">
              <span className="hm-qt-stat-label">{t("summaryOpen")}</span>
              <span className="hm-qt-stat-val">{fmt(totals.open)}</span>
            </div>
            <div className={`hm-qt-stat${totals.over48h > 0 ? " bad" : ""}`}>
              <span className="hm-qt-stat-label">{keepUnits(t("summaryOver48"))}</span>
              <span className="hm-qt-stat-val">{fmt(totals.over48h)}</span>
            </div>
            <div className={`hm-qt-stat${totals.from24to48h > 0 ? " warn" : ""}`}>
              <span className="hm-qt-stat-label">{keepUnits(t("summary24to48"))}</span>
              <span className="hm-qt-stat-val">{fmt(totals.from24to48h)}</span>
            </div>
            {isLive && (
              <div className={`hm-qt-stat${totals.unassigned > 0 ? " warn" : ""}`}>
                <span className="hm-qt-stat-label">{t("summaryUnassigned")}</span>
                <span className="hm-qt-stat-val">{fmt(totals.unassigned)}</span>
              </div>
            )}
            {hasUnknown && (
              <div className="hm-qt-stat">
                <span className="hm-qt-stat-label">{t("summaryUnknown")}</span>
                <span className="hm-qt-stat-val">{fmt(totals.unknownAge)}</span>
              </div>
            )}
          </div>

          {(canToggleFocus || normalized.length > 1) && (
            <div className="hm-qt-controls">
              <div className="hm-qt-pills" role="group" aria-label={t("title")}>
                {canToggleFocus && (
                  <>
                    <button
                      type="button"
                      className="hm-qt-chip"
                      aria-pressed={!effectiveFocusOnly}
                      onClick={() => setFocusOnly(false)}
                    >
                      {t("filterAll", { n: normalized.length })}
                    </button>
                    <button
                      type="button"
                      className="hm-qt-chip"
                      aria-pressed={effectiveFocusOnly}
                      onClick={() => setFocusOnly(true)}
                    >
                      {t("filterFocus", { n: totals.focusCount })}
                    </button>
                  </>
                )}
              </div>
              {normalized.length > 1 && (
                <div className="hm-qt-pills" role="group" aria-label={t("sortAria")}>
                  <button
                    type="button"
                    className="hm-qt-chip"
                    aria-pressed={effectiveSortBy === "priority"}
                    onClick={() => setSortBy("priority")}
                  >
                    {t("sortPriority")}
                  </button>
                  {isLive && (
                    <button
                      type="button"
                      className="hm-qt-chip"
                      aria-pressed={effectiveSortBy === "unassigned"}
                      onClick={() => setSortBy("unassigned")}
                    >
                      {t("sortUnassigned")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="hm-qt-chip"
                    aria-pressed={effectiveSortBy === "volume"}
                    onClick={() => setSortBy("volume")}
                  >
                    {t("sortVolume")}
                  </button>
                </div>
              )}
            </div>
          )}

          {visibleRows.length === 0 ? (
            <div className="hm-empty-box">
              <p>{t("emptyFocus")}</p>
              <button type="button" className="btn small" onClick={() => setFocusOnly(false)}>
                {t("showAllQueuesAction")}
              </button>
            </div>
          ) : (
            <div className="hm-qt-list">
              <div className={`hm-qt-head${isLive ? "" : " snapshot"}`} aria-hidden="true">
                <span>{t("colQueue")}</span>
                <span>{t("colAge")}</span>
                <span className="n">{t("colOpen")}</span>
                <span className="n">{keepUnits(t("colOver48"))}</span>
                {isLive && <span className="n">{t("colUnassigned")}</span>}
                {isLive && <span />}
              </div>

              {shownRows.map((q) => {
                const barAria = isLive
                  ? q.unknownAge > 0
                    ? t("ariaWithUnknown", {
                        name: q.displayName,
                        open: q.open,
                        under: q.under24h,
                        middle: q.from24to48h,
                        over: q.over48h,
                        unknown: q.unknownAge,
                        unassigned: q.unassigned ?? 0,
                      })
                    : t("ariaLive", {
                        name: q.displayName,
                        open: q.open,
                        under: q.under24h,
                        middle: q.from24to48h,
                        over: q.over48h,
                        unassigned: q.unassigned ?? 0,
                      })
                  : t("aria", { under: q.under24h, middle: q.from24to48h, over: q.over48h });

                const breakdown =
                  q.unknownAge > 0
                    ? t("bandBreakdownUnknown", {
                        under: fmt(q.under24h),
                        mid: fmt(q.from24to48h),
                        over: fmt(q.over48h),
                        unknown: fmt(q.unknownAge),
                      })
                    : t("bandBreakdown", {
                        under: fmt(q.under24h),
                        mid: fmt(q.from24to48h),
                        over: fmt(q.over48h),
                      });

                return (
                  <div className={`hm-qt-row${isLive ? "" : " snapshot"}`} key={q.key}>
                    <div className="hm-qt-name-col">
                      <span className={`hm-qt-name${q.isNull ? " is-null" : ""}`} title={q.displayName}>
                        {q.displayName}
                      </span>
                      {q.unknownAge > 0 && (
                        <div className="hm-qt-sub-badges">
                          <span className="pill-tag">{t("badgeUnknown", { n: fmt(q.unknownAge) })}</span>
                        </div>
                      )}
                    </div>

                    <div className="hm-qt-bar-col">
                      <div className="hm-qt-bar" role="img" aria-label={barAria}>
                        {q.over48h > 0 && <span className="b-over" style={{ width: pct(q.over48h) }} />}
                        {q.from24to48h > 0 && <span className="b-mid" style={{ width: pct(q.from24to48h) }} />}
                        {q.under24h > 0 && <span className="b-under" style={{ width: pct(q.under24h) }} />}
                        {q.unknownAge > 0 && <span className="b-unknown" style={{ width: pct(q.unknownAge) }} />}
                      </div>
                      <span className="hm-qt-bar-meta">{keepUnits(breakdown)}</span>
                    </div>

                    <div className="hm-qt-num open">{fmt(q.open)}</div>

                    <div className={`hm-qt-num${q.over48h === 0 ? " muted" : ""}`}>
                      {q.over48h > 0 ? <span className="pill-tag bad">{fmt(q.over48h)}</span> : "0"}
                    </div>

                    {isLive && (
                      <div className={`hm-qt-num${(q.unassigned ?? 0) === 0 ? " muted" : ""}`}>
                        {(q.unassigned ?? 0) > 0 ? <span className="pill-tag warn">{fmt(q.unassigned!)}</span> : "0"}
                      </div>
                    )}

                    {isLive && (
                      <div className="hm-qt-action-col">
                        <button
                          type="button"
                          className="btn small quiet"
                          aria-label={t("inspectAria", { name: q.displayName })}
                          onClick={() => inspectQueue(q)}
                        >
                          {t("inspect")}
                        </button>
                      </div>
                    )}

                    <div className="hm-qt-inline-meta">
                      <span className="pill-tag">{`${fmt(q.open)} ${t("colOpen").toLowerCase()}`}</span>
                      {q.over48h > 0 && <span className="pill-tag bad">{keepUnits(t("badgeOver48", { n: fmt(q.over48h) }))}</span>}
                      {isLive && (q.unassigned ?? 0) > 0 && (
                        <span className="pill-tag warn">{t("badgeUnassigned", { n: fmt(q.unassigned!) })}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="hm-qt-foot">
            <div className="hm-qt-legend">
              <span>
                <i className="hm-qt-swatch b-over" aria-hidden="true" />
                {keepUnits(t("legend.over48"))}
              </span>
              <span>
                <i className="hm-qt-swatch b-mid" aria-hidden="true" />
                {keepUnits(t("legend.24to48"))}
              </span>
              <span>
                <i className="hm-qt-swatch b-under" aria-hidden="true" />
                {keepUnits(t("legend.under24"))}
              </span>
              {hasUnknown && (
                <span>
                  <i className="hm-qt-swatch b-unknown" aria-hidden="true" />
                  {t("legend.unknown")}
                </span>
              )}
            </div>

            {visibleRows.length > INITIAL_LIMIT && (
              <button
                type="button"
                className="btn small quiet"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? t("showLess") : t("showAll", { n: visibleRows.length })}
              </button>
            )}
          </div>

          {props.mode === "snapshot" && props.channels && (
            <div className="src-note">{t("channel", { channels: props.channels })}</div>
          )}
          {footnote && <div className="src-note">{footnote}</div>}
          {missingAssignments > 0 && <div className="src-note">{t("assignmentCoverage", { n: missingAssignments })}</div>}
        </>
      )}
    </div>
  );
}
