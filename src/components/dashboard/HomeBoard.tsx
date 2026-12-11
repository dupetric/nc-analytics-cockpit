"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ChartIcon } from "@/components/report/ChartIcon";
import { HOME_SECTIONS, widgetRef, type HomeSectionKey } from "@/lib/dashboard/home-sections";
import { useHomeEdit } from "./HomeEdit";
import { NEW_TILE, REPORT_DRAG, TileGrid, assignGridRows, newTileId, readingOrder, useBoardLayout, type AvailableReport, type BoardTile, type Placed } from "./TileGrid";

type SideTab = "reports" | "widgets";

/**
 * The person's own start page below the question field: widgets (Aktuelle
 * Lage, Handlungsbedarf, Ticketfluss, Teamstatistik) and published reports
 * they may see, all as tiles of the dashboard grid (`TileGrid`).
 *
 * "Startseite anpassen" opens the edit mode: the grid cells appear and a sidebar
 * on the right ("Reports & Widgets") offers equal tabs for reports (with a pinned
 * search bar) and widgets (available first, placed ones compact below). Both are
 * dragged from the sidebar onto the grid (they land under the pointer) or added
 * with "+" at the end; a widget can be on the page once. On desktop (>= 900px)
 * the page reserves space for the sidebar or its 36px collapsed rail so nothing
 * is covered; below 900px the sidebar opens as a full-width overlay. Every change
 * is saved at once, only for this person (PUT /api/home, via HomeEditProvider).
 */
export function HomeBoard({
  tiles,
  available,
  widgets,
}: {
  tiles: BoardTile[];
  available: AvailableReport[];
  /** The widget contents, rendered by the page (Cockpit) with its live data. */
  widgets: Partial<Record<HomeSectionKey, React.ReactNode>>;
}) {
  const t = useTranslations("dashboard.homeBoard");
  const { editing, setEditing, busy, error, save } = useHomeEdit();
  const [open, setOpen] = useState(true);
  const [prevEditing, setPrevEditing] = useState(editing);
  const [tab, setTab] = useState<SideTab>(() => (available.length > 0 ? "reports" : "widgets"));
  const [search, setSearch] = useState("");
  const [layout, setLayout] = useBoardLayout(tiles);

  const reportsTabRef = useRef<HTMLButtonElement>(null);
  const widgetsTabRef = useRef<HTMLButtonElement>(null);
  const mobileOpenBtnRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  // Re-open the sidebar whenever edit mode is freshly entered
  if (editing !== prevEditing) {
    setPrevEditing(editing);
    if (editing) setOpen(true);
  }

  // While editing on desktop, the page reserves space for the open sidebar or its collapsed 36px rail
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("home-editing", editing && open);
    root.classList.toggle("home-editing-min", editing && !open);
    return () => root.classList.remove("home-editing", "home-editing-min");
  }, [editing, open]);

  // Below 900px the sidebar acts as a full-width overlay; Escape closes it and restores focus
  useEffect(() => {
    if (!editing || !open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!window.matchMedia("(max-width: 899px)").matches) return;
      if (document.activeElement instanceof HTMLInputElement && document.activeElement.value) return;
      e.preventDefault();
      setOpen(false);
      requestAnimationFrame(() => mobileOpenBtnRef.current?.focus());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, open]);

  function arrange(next: Placed[], refresh: boolean) {
    setLayout(next);
    void save(next, refresh);
  }

  function add(report: string) {
    const tile: Placed = { id: newTileId(), report, x: 0, y: 0, ...NEW_TILE };
    void arrange(assignGridRows([...readingOrder(layout), tile]), true);
  }

  function addWidget(key: HomeSectionKey) {
    const h = HOME_SECTIONS.find((s) => s.key === key)?.h ?? NEW_TILE.h;
    const tile: Placed = { id: newTileId(), report: widgetRef(key), x: 0, y: 0, w: 12, h };
    void arrange(assignGridRows([...readingOrder(layout), tile]), true);
  }

  function onTabKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const next: SideTab =
      e.key === "Home" ? "reports" : e.key === "End" ? "widgets" : tab === "reports" ? "widgets" : "reports";
    setTab(next);
    (next === "reports" ? reportsTabRef : widgetsTabRef).current?.focus();
  }

  function closeMobileOverlay() {
    setOpen(false);
    requestAnimationFrame(() => mobileOpenBtnRef.current?.focus());
  }

  function openMobileOverlay() {
    setOpen(true);
    requestAnimationFrame(() => closeBtnRef.current?.focus());
  }

  const onPage = new Set(layout.map((tile) => tile.report));
  const needle = search.trim().toLowerCase();
  const shown = needle ? available.filter((r) => `${r.title} ${r.cubeLabel ?? ""}`.toLowerCase().includes(needle)) : available;
  const availableWidgets = HOME_SECTIONS.filter((s) => !onPage.has(widgetRef(s.key)));
  const placedWidgets = HOME_SECTIONS.filter((s) => onPage.has(widgetRef(s.key)));

  // Nothing arranged and not editing: one quiet line instead of an empty grid
  if (!editing && layout.length === 0) {
    return (
      <div className="hb-invite">
        <span>{t("invite")}</span>
        <button type="button" className="btn small" onClick={() => setEditing(true)}>
          {t("customize")}
        </button>
      </div>
    );
  }

  return (
    <section className="zone hb" id="meine" data-busy={busy || undefined}>
      {(editing || error) && (
        <div className="hb-actions">
          {error && (
            <span className="rb-state err" role="alert">
              {error}
            </span>
          )}
          {editing && !open && (
            <button
              ref={mobileOpenBtnRef}
              type="button"
              className="btn small hb-open-btn"
              aria-expanded={false}
              aria-controls="hb-side-panel"
              onClick={openMobileOverlay}
            >
              {t("title")}
            </button>
          )}
          {editing && (
            <button type="button" className="btn small primary" onClick={() => setEditing(false)}>
              {t("done")}
            </button>
          )}
        </div>
      )}

      <TileGrid
        tiles={tiles}
        layout={layout}
        editing={editing}
        busy={busy}
        onLayout={arrange}
        widgets={widgets}
        noScroll
        layoutMode="packed"
        emptyHint={t("emptyGridHint")}
      />

      {editing && (
        <aside id="hb-side-panel" className={`hb-side${open ? " open" : ""}`} aria-label={t("panelAria")}>
          <button
            type="button"
            className="hb-toggle"
            aria-expanded={open}
            aria-controls="hb-side-body"
            aria-label={open ? t("collapse") : t("expand")}
            title={open ? t("collapse") : t("expand")}
            onClick={() => setOpen((v) => !v)}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d={open ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} />
            </svg>
            {!open && <span aria-hidden="true">{t("title")}</span>}
          </button>

          <div id="hb-side-body" className="hb-side-body" aria-hidden={!open}>
            <div className="hb-side-title">
              <div className="hb-side-title-row">
                <h2>{t("title")}</h2>
                <button
                  ref={closeBtnRef}
                  type="button"
                  className="hb-side-close"
                  aria-label={t("closePanel")}
                  title={t("closePanel")}
                  onClick={closeMobileOverlay}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" />
                  </svg>
                </button>
              </div>
              <p className="hint-text">{t("subtitle")}</p>
            </div>

            <div className="tabs hb-tabs" role="tablist" aria-label={t("tabsAria")} onKeyDown={onTabKeyDown}>
              <button
                ref={reportsTabRef}
                id="hb-tab-reports"
                type="button"
                role="tab"
                aria-selected={tab === "reports"}
                aria-controls="hb-panel-reports"
                tabIndex={tab === "reports" ? 0 : -1}
                onClick={() => setTab("reports")}
              >
                <span>{t("tabReports")}</span>
                <span className="hb-tab-count">{available.length}</span>
              </button>
              <button
                ref={widgetsTabRef}
                id="hb-tab-widgets"
                type="button"
                role="tab"
                aria-selected={tab === "widgets"}
                aria-controls="hb-panel-widgets"
                tabIndex={tab === "widgets" ? 0 : -1}
                onClick={() => setTab("widgets")}
              >
                <span>{t("tabWidgets")}</span>
                <span className="hb-tab-count">{HOME_SECTIONS.length}</span>
              </button>
            </div>

            {tab === "reports" ? (
              <div id="hb-panel-reports" className="hb-panel" role="tabpanel" aria-labelledby="hb-tab-reports">
                <div className="hb-side-search">
                  <div className="hb-search-wrap">
                    <svg className="hb-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                    <input
                      className="field-input hb-search-input"
                      type="search"
                      value={search}
                      placeholder={t("searchPlaceholder")}
                      aria-label={t("searchAria")}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                    {search && (
                      <button
                        type="button"
                        className="hb-search-clear"
                        aria-label={t("clearSearch")}
                        title={t("clearSearch")}
                        onClick={() => setSearch("")}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M6 6l12 12M18 6L6 18" />
                        </svg>
                      </button>
                    )}
                  </div>
                  <p className="hint-text">{t("reportsHint")}</p>
                </div>

                <div className="hb-panel-scroll">
                  {available.length === 0 ? (
                    <div className="hb-side-empty">
                      <p className="empty-text">{t("noReports")}</p>
                      <Link href="/reports" className="btn small">
                        {t("openReports")}
                      </Link>
                    </div>
                  ) : shown.length === 0 ? (
                    <div className="hb-side-empty">
                      <p className="empty-text">{t("noReportsMatch", { query: search })}</p>
                      <button type="button" className="btn small" onClick={() => setSearch("")}>
                        {t("resetSearch")}
                      </button>
                    </div>
                  ) : (
                    <ul className="hb-list">
                      {shown.map((r) => (
                        <li
                          key={r.slug}
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.setData(REPORT_DRAG, r.slug);
                            e.dataTransfer.effectAllowed = "copy";
                          }}
                          title={t("dragHint")}
                        >
                          <span className="hb-item-icon" aria-hidden="true">
                            <ChartIcon kind={r.chart ?? "text"} />
                          </span>
                          <span className="hb-item-text">
                            <b>{r.title}</b>
                            <small>
                              {r.cubeLabel ?? t("reportFallback")}
                              {onPage.has(r.slug) ? ` · ${t("onStartPageLower")}` : ""}
                            </small>
                          </span>
                          <button
                            type="button"
                            className="hb-add"
                            aria-label={t("addItem", { name: r.title })}
                            title={t("addEndTitle")}
                            disabled={busy}
                            onClick={() => add(r.slug)}
                          >
                            +
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ) : (
              <div
                id="hb-panel-widgets"
                className="hb-panel"
                role="tabpanel"
                aria-labelledby="hb-tab-widgets"
                tabIndex={availableWidgets.length === 0 ? 0 : undefined}
              >
                <div className="hb-panel-scroll">
                  {availableWidgets.length > 0 ? (
                    <ul className="hb-list" aria-label={t("availableWidgetsAria")}>
                      {availableWidgets.map((s) => {
                        const label = t(`widgets.${s.key}`);
                        return (
                          <li
                            key={s.key}
                            draggable
                            onDragStart={(e) => {
                              e.dataTransfer.setData(REPORT_DRAG, widgetRef(s.key));
                              e.dataTransfer.effectAllowed = "copy";
                            }}
                            title={t("dragHint")}
                          >
                            <span className="hb-item-icon" aria-hidden="true">
                              <ChartIcon kind="kpi" />
                            </span>
                            <span className="hb-item-text">
                              <b>{label}</b>
                              <small>{t("widgetKind")}</small>
                            </span>
                            <button
                              type="button"
                              className="hb-add"
                              aria-label={t("addItem", { name: label })}
                              title={t("addEndTitle")}
                              disabled={busy}
                              onClick={() => addWidget(s.key)}
                            >
                              +
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <p className="hint-text hb-widgets-all-placed">{t("allWidgetsPlaced")}</p>
                  )}

                  {placedWidgets.length > 0 && (
                    <div className="hb-placed-group">
                      <h3 className="hb-placed-head">
                        <span>{t("onStartPage")}</span>
                        <span className="hb-tab-count">{placedWidgets.length}</span>
                      </h3>
                      <ul className="hb-list hb-list-compact">
                        {placedWidgets.map((s) => {
                          const label = t(`widgets.${s.key}`);
                          return (
                            <li key={s.key} className="static on">
                              <span className="hb-placed-check" aria-hidden="true">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                  <path d="M5 12.5 9.5 17 19 7.5" />
                                </svg>
                              </span>
                              <span className="hb-item-text">
                                <b>{label}</b>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </section>
  );
}
