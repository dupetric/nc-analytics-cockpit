"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { RELATIVE_TIME_PRESETS, type RelativeTimeId } from "@/lib/cube/time";
import {
  DASHBOARD_PERIOD_GROUPS,
  dashboardFilterQueryString,
  hasActiveDashboardFilter,
  type DashboardFilterConfig,
  type DashboardFilterMeta,
  type DashboardFilterOptionTeam,
  type DashboardFilterState,
} from "@/lib/dashboard/filters";

const PRESET_LABEL_MAP = new Map<RelativeTimeId, string>(
  RELATIVE_TIME_PRESETS.map((p) => [p.id, p.label]),
);

/**
 * Executive Global Filter Bar rendered above the dashboard tile grid.
 *
 * Syncs directly with URL search params (`/dashboards/<slug>?period=last_3_years&team=technical`)
 * so filtered dashboard views are bookmarkable, refreshable, shareable, and evaluated on the
 * server with strict viewer RBAC (`cubeScope`).
 */
export function DashboardFilterBar({
  slug,
  state,
  defaults,
  meta,
  teams,
}: {
  slug: string;
  state: DashboardFilterState;
  defaults?: DashboardFilterConfig;
  meta: DashboardFilterMeta;
  teams: readonly DashboardFilterOptionTeam[];
}) {
  const t = useTranslations("dashboard.filters");
  const router = useRouter();
  const [customMode, setCustomMode] = useState(state.period === "custom");
  const [from, setFrom] = useState(state.from ?? "");
  const [to, setTo] = useState(state.to ?? "");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCustomMode(state.period === "custom");
    setFrom(state.from ?? "");
    setTo(state.to ?? "");
  }, [state.period, state.from, state.to]);

  const active = hasActiveDashboardFilter(state);
  const canShowTime = meta.hasTimeCube;
  const canShowTeam = meta.hasTeamCube && teams.length > 0;

  if (!canShowTime && !canShowTeam) return null;

  function navigate(next: DashboardFilterState) {
    const qs = dashboardFilterQueryString(next, defaults);
    router.replace(`/dashboards/${slug}${qs}`, { scroll: false });
  }

  function onPeriodChange(val: string) {
    if (val === "custom") {
      setCustomMode(true);
      if (from || to) {
        navigate({ ...state, period: "custom", from: from || undefined, to: to || undefined, cleared: undefined });
      }
      return;
    }
    setCustomMode(false);
    setFrom("");
    setTo("");
    if (val === "") {
      const next: DashboardFilterState = { ...(state.team ? { team: state.team } : { cleared: true }) };
      navigate(next);
    } else {
      navigate({
        period: val as RelativeTimeId,
        ...(state.team ? { team: state.team } : {}),
      });
    }
  }

  function applyCustomDates(nextFrom: string, nextTo: string) {
    setFrom(nextFrom);
    setTo(nextTo);
    if (!nextFrom && !nextTo) {
      const next: DashboardFilterState = { ...(state.team ? { team: state.team } : { cleared: true }) };
      navigate(next);
      return;
    }
    if (nextFrom && nextTo && nextFrom > nextTo) return;
    navigate({
      period: "custom",
      ...(nextFrom ? { from: nextFrom } : {}),
      ...(nextTo ? { to: nextTo } : {}),
      ...(state.team ? { team: state.team } : {}),
    });
  }

  function onTeamChange(val: string) {
    const nextTeam = val || undefined;
    if (!nextTeam && !state.period) {
      navigate({ cleared: true });
      return;
    }
    navigate({
      ...(state.period ? { period: state.period } : {}),
      ...(state.from ? { from: state.from } : {}),
      ...(state.to ? { to: state.to } : {}),
      ...(nextTeam ? { team: nextTeam } : {}),
    });
  }

  function resetAll() {
    setCustomMode(false);
    setFrom("");
    setTo("");
    navigate({ cleared: true });
  }

  async function copyShareLink() {
    try {
      const qs = dashboardFilterQueryString(state, defaults);
      const url = `${window.location.origin}/dashboards/${slug}${qs}`;
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in restricted contexts; URL is already synced in address bar
    }
  }

  const periodSelectValue = customMode ? "custom" : (state.period ?? "");
  const invalidCustomRange = Boolean(from && to && from > to);

  // Human-readable active filter summary (also shown cleanly when printing)
  const summaryParts: string[] = [];
  if (state.period === "custom" && (state.from || state.to)) {
    summaryParts.push(`${state.from || "…"} – ${state.to || "…"}`);
  } else if (state.period && state.period !== "custom") {
    summaryParts.push(PRESET_LABEL_MAP.get(state.period) ?? state.period);
  }
  if (state.team) {
    const found = teams.find((tm) => tm.key === state.team);
    summaryParts.push(found?.label ?? state.team);
  }

  return (
    <section className={`db-filters${active ? " active" : ""}`} aria-label={t("barAria")}>
      <div className="db-filters-controls">
        <span className="db-filters-title">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
          </svg>
          {t("label")}
        </span>

        {canShowTime && (
          <label className="db-filter-field">
            <span className="db-filter-lbl">{t("period")}</span>
            <select
              className="select db-filter-select"
              value={periodSelectValue}
              aria-label={t("period")}
              onChange={(e) => onPeriodChange(e.target.value)}
            >
              <option value="">{t("periodDefault")}</option>
              {DASHBOARD_PERIOD_GROUPS.map((grp) => (
                <optgroup key={grp.groupKey} label={t(`group_${grp.groupKey}`)}>
                  {grp.ids.map((id) => (
                    <option key={id} value={id}>
                      {PRESET_LABEL_MAP.get(id) ?? id}
                    </option>
                  ))}
                </optgroup>
              ))}
              <option value="custom">{t("periodCustom")}</option>
            </select>
          </label>
        )}

        {canShowTime && customMode && (
          <div className="db-filter-dates">
            <label className="db-filter-field">
              <span className="db-filter-lbl">{t("from")}</span>
              <input
                type="date"
                className="dm-input db-filter-date"
                value={from}
                aria-label={t("from")}
                onChange={(e) => applyCustomDates(e.target.value, to)}
              />
            </label>
            <span className="db-filter-dash" aria-hidden="true">–</span>
            <label className="db-filter-field">
              <span className="db-filter-lbl">{t("to")}</span>
              <input
                type="date"
                className="dm-input db-filter-date"
                value={to}
                aria-label={t("to")}
                onChange={(e) => applyCustomDates(from, e.target.value)}
              />
            </label>
            {invalidCustomRange && (
              <span className="db-filter-err" role="alert">
                {t("invalidRange")}
              </span>
            )}
          </div>
        )}

        {canShowTeam && (
          <label className="db-filter-field">
            <span className="db-filter-lbl">{t("team")}</span>
            <select
              className="select db-filter-select"
              value={state.team ?? ""}
              aria-label={t("team")}
              onChange={(e) => onTeamChange(e.target.value)}
            >
              <option value="">{t("teamAll")}</option>
              {teams.map((tm) => (
                <option key={tm.key} value={tm.key}>
                  {tm.label}
                </option>
              ))}
            </select>
          </label>
        )}

        <span className="db-spacer" />

        {active && (
          <div className="db-filters-meta">
            <span className="db-filter-badge">
              {t("appliedCount", { applied: meta.appliedTileCount, total: meta.totalCubeTiles })}
            </span>
            <button type="button" className="btn small quiet" onClick={() => void copyShareLink()}>
              {copied ? t("copied") : t("copyLink")}
            </button>
            <button type="button" className="btn small quiet" onClick={resetAll}>
              {t("reset")}
            </button>
          </div>
        )}
      </div>

      {active && summaryParts.length > 0 && (
        <div className="db-filters-print">
          {t("label")}: {summaryParts.join(" · ")}
        </div>
      )}
    </section>
  );
}
