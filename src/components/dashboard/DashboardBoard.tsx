"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { PageHead } from "@/components/PageHead";
import { NEW_TILE, TileGrid, bottomOf, newTileId, useBoardLayout, type AvailableReport, type BoardTile, type Placed } from "./TileGrid";

export type { AvailableReport, BoardTile } from "./TileGrid";

const BOARD_TIME_FMT = new Intl.DateTimeFormat("de-DE", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "Europe/Berlin",
});

/** Formats a dashboard refresh timestamp in `de-DE` / `Europe/Berlin`. */
export function formatBoardTime(date: Date): string {
  return BOARD_TIME_FMT.format(date);
}

/**
 * A dashboard: saved reports placed on the shared tile grid (`TileGrid`).
 * Viewing shows the reports plus a manual refresh action and last-updated timestamp;
 * "Bearbeiten" turns the page into an editor with title, description and
 * "+ Report hinzufügen". Every change is saved at once.
 */
export function DashboardBoard({
  slug,
  title,
  description,
  tiles,
  available,
  canEdit,
  back,
}: {
  slug: string;
  title: string;
  description: string;
  tiles: BoardTile[];
  available: AvailableReport[];
  canEdit: boolean;
  /** Where "back" leads: the space the dashboard is in, or the overview. */
  back?: { href: string; label: string };
}) {
  const t = useTranslations("dashboard.board");
  const router = useRouter();
  const [editing, setEditing] = useState(canEdit && tiles.length === 0);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState(title);
  const [text, setText] = useState(description);
  const [pick, setPick] = useState("");
  const [layout, setLayout] = useBoardLayout(tiles);
  const refreshTimerRef = useRef<number | null>(null);

  const effectiveBack = back ?? { href: "/dashboards", label: t("allDashboards") };

  // Sync `lastUpdated` on mount and whenever refreshed `tiles` props arrive after `router.refresh()`.
  useEffect(() => {
    setLastUpdated(new Date());
    setRefreshing(false);
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
  }, [tiles]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);

  function handleRefresh() {
    if (refreshing || busy) return;
    setRefreshing(true);
    if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      setRefreshing(false);
    }, 2500);
    router.refresh();
  }

  async function put(patch: { title?: string; description?: string; tiles?: Placed[] }, refresh: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/dashboards/${slug}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(data?.error ?? t("saveError"));
        return;
      }
      if (refresh) router.refresh();
    } catch {
      setError(t("networkError"));
    } finally {
      setBusy(false);
    }
  }

  function arrange(next: Placed[], refresh: boolean) {
    setLayout(next);
    void put({ tiles: next }, refresh);
  }

  function add() {
    if (!pick) return;
    arrange([...layout, { id: newTileId(), report: pick, x: 0, y: bottomOf(layout), ...NEW_TILE }], true);
    setPick("");
  }

  async function remove() {
    if (!window.confirm(t("deleteConfirm", { title }))) return;
    const res = await fetch(`/api/dashboards/${slug}`, { method: "DELETE" });
    if (res.ok) window.location.href = effectiveBack.href;
    else setError((((await res.json().catch(() => null)) as { error?: string } | null)?.error) ?? t("deleteError"));
  }

  const head = editing ? (
    <PageHead
      back={effectiveBack}
      title={t("editTitle")}
      actions={
        <>
          <button type="button" className="btn danger" disabled={busy} onClick={() => void remove()}>
            {t("deleteButton")}
          </button>
          <button type="button" className="btn primary" onClick={() => setEditing(false)}>
            {t("done")}
          </button>
        </>
      }
    />
  ) : (
    <PageHead
      back={effectiveBack}
      title={title}
      lede={description || undefined}
      actions={
        <>
          {lastUpdated && (
            <span
              className="hint-text"
              style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}
              aria-live="polite"
            >
              {t("lastUpdated", { time: formatBoardTime(lastUpdated) })}
            </span>
          )}
          <button
            type="button"
            className="btn small"
            disabled={busy || refreshing}
            aria-label={t("refresh")}
            onClick={handleRefresh}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              style={
                refreshing
                  ? { transform: "rotate(180deg)", transition: "transform var(--dur-slow) var(--ease-out)" }
                  : { transition: "transform var(--dur-fast) var(--ease-out)" }
              }
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <polyline points="21 3 21 9 15 9" />
            </svg>
            {refreshing ? t("refreshing") : t("refresh")}
          </button>
          {canEdit && (
            <button type="button" className="btn" onClick={() => setEditing(true)}>
              {t("edit")}
            </button>
          )}
        </>
      }
    />
  );

  return (
    <div className="db" data-busy={busy || undefined}>
      {head}
      {canEdit && (editing || error) && (
        <div className="db-bar">
          {editing && (
            <>
              <input className="rb-title" value={name} maxLength={160} aria-label={t("titleAria")} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== title && void put({ title: name }, true)} />
              <input
                className="rb-desc"
                value={text}
                maxLength={400}
                aria-label={t("descAria")}
                placeholder={t("descPlaceholder")}
                onChange={(e) => setText(e.target.value)}
                onBlur={() => text !== description && void put({ description: text }, true)}
              />
              <div className="db-add">
                <select className="select" value={pick} aria-label={t("selectReportAria")} onChange={(e) => setPick(e.target.value)}>
                  <option value="">{t("selectReport")}</option>
                  {available.map((r) => (
                    <option key={r.slug} value={r.slug}>
                      {r.title}
                      {r.cubeLabel ? ` · ${r.cubeLabel}` : ""}
                    </option>
                  ))}
                </select>
                <button type="button" className="btn" disabled={!pick || busy} onClick={add}>
                  {t("addReport")}
                </button>
              </div>
              {available.length === 0 && (
                <p className="dm-muted">
                  {t.rich("noPublishedReports", {
                    reports: (chunks) => <Link href="/reports">{chunks}</Link>,
                  })}
                </p>
              )}
              {layout.length > 0 && <p className="dm-muted">{t("dragHint")}</p>}
            </>
          )}
          {error && (
            <p className="rb-state err" role="alert">
              {error}
            </p>
          )}
        </div>
      )}

      {layout.length === 0 && !editing ? (
        <div className="card db-empty">
          <h3>{t("emptyTitle")}</h3>
          <p className="empty">{canEdit ? t("emptyEditHint") : t("emptyViewHint")}</p>
        </div>
      ) : (
        <TileGrid tiles={tiles} layout={layout} editing={editing} busy={busy} onLayout={arrange} emptyHint={t("emptyGridHint")} />
      )}
    </div>
  );
}
