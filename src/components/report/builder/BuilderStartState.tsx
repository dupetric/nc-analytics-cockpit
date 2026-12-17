"use client";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { CockpitMarkOutline } from "@/components/CockpitMarkOutline";
import { ChartIcon } from "@/components/report/ChartIcon";
import { cubeLogicalDimensions, type CubeDef } from "@/lib/cube/schema";
import { TEMPLATES } from "./model";

const BUILTIN_CUBE_IDS = new Set(["eingang", "tickets", "mitarbeiter"]);
const RECENT_STORAGE_KEY = "cockpit:recent-cubes:v1";
const MAX_RECENT = 6;

type ScopeFilter = "all" | "recent" | "builtin" | "custom";

function readRecentCubeIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function recordRecentCubeId(id: string): void {
  if (typeof window === "undefined") return;
  try {
    const next = [id, ...readRecentCubeIds().filter((x) => x !== id)].slice(0, MAX_RECENT);
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* ignore storage quota/privacy refusal */
  }
}

function CubeMarkIcon() {
  return (
    <>
      <CockpitMarkOutline className="rb-icon cube-mark-anexia" />
      <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon cube-mark-netcup">
        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16zM3.27 6.96 12 12.01l8.73-5.05M12 22.08V12" />
      </svg>
    </>
  );
}

type IndexedCube = {
  cube: CubeDef;
  isBuiltin: boolean;
  dims: { key: string; label: string }[];
  measures: { key: string; label: string }[];
  searchBlob: string;
};

/**
 * Scalable Master-Detail Cube Selector designed for 3 to 500+ cubes:
 * - Instant full-schema search across cube name, ID, description, dimensions, and measures
 * - Scope filter pills (All, Recent, Standard, Custom)
 * - Fixed-height keyboard-navigable list (Up/Down/Enter/Escape)
 * - Live right-hand Schema Inspector showing description, dimensions, measures, and contextual templates
 */
export function CubeSelector({
  cubes,
  onPickCube,
  onPickTemplate,
}: {
  cubes: readonly CubeDef[];
  onPickCube: (cubeId: string) => void;
  onPickTemplate: (tpl: (typeof TEMPLATES)[number]) => void;
}) {
  const t = useTranslations("reportBuilder.builder");
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [recentIds, setRecentIds] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string>(() => cubes[0]?.id ?? "");

  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRowRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setRecentIds(readRecentCubeIds());
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const indexed: IndexedCube[] = useMemo(
    () =>
      cubes.map((cube) => {
        const dims = cubeLogicalDimensions(cube).map((d) => ({ key: d.key, label: d.label }));
        const measures = cube.measures
          .filter((m) => !m.hidden)
          .map((m) => ({ key: m.key, label: m.label }));
        const searchBlob = [
          cube.label,
          cube.id,
          cube.description,
          ...dims.map((d) => `${d.label} ${d.key}`),
          ...measures.map((m) => `${m.label} ${m.key}`),
        ]
          .join(" ")
          .toLowerCase();
        return {
          cube,
          isBuiltin: BUILTIN_CUBE_IDS.has(cube.id),
          dims,
          measures,
          searchBlob,
        };
      }),
    [cubes],
  );

  const validRecentIds = useMemo(
    () => recentIds.filter((id) => indexed.some((item) => item.cube.id === id)),
    [recentIds, indexed],
  );
  const builtinCount = useMemo(() => indexed.filter((i) => i.isBuiltin).length, [indexed]);
  const customCount = indexed.length - builtinCount;

  const needle = query.trim().toLowerCase();
  const terms = useMemo(() => needle.split(/\s+/).filter(Boolean), [needle]);

  const filtered = useMemo(() => {
    const recentOrder = new Map(validRecentIds.map((id, idx) => [id, idx]));
    const list = indexed.filter((item) => {
      if (scope === "recent" && !recentOrder.has(item.cube.id)) return false;
      if (scope === "builtin" && !item.isBuiltin) return false;
      if (scope === "custom" && item.isBuiltin) return false;
      if (terms.length === 0) return true;
      return terms.every((term) => item.searchBlob.includes(term));
    });

    if (scope === "recent") {
      return [...list].sort((a, b) => (recentOrder.get(a.cube.id) ?? 999) - (recentOrder.get(b.cube.id) ?? 999));
    }
    if (terms.length > 0) {
      // Rank direct name/id prefix matches above description/field matches
      const score = (item: IndexedCube) => {
        const lbl = item.cube.label.toLowerCase();
        const id = item.cube.id.toLowerCase();
        if (lbl.startsWith(needle) || id.startsWith(needle)) return 0;
        if (lbl.includes(needle) || id.includes(needle)) return 1;
        return 2;
      };
      return [...list].sort((a, b) => score(a) - score(b) || a.cube.label.localeCompare(b.cube.label, "de"));
    }
    return list;
  }, [indexed, scope, validRecentIds, terms, needle]);

  const activeItem = useMemo(
    () => filtered.find((i) => i.cube.id === activeId) ?? filtered[0] ?? null,
    [filtered, activeId],
  );

  useEffect(() => {
    if (activeItem && activeItem.cube.id !== activeId) {
      setActiveId(activeItem.cube.id);
    }
  }, [activeItem, activeId]);

  useEffect(() => {
    activeRowRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  function commitCube(cubeId: string) {
    recordRecentCubeId(cubeId);
    setRecentIds(readRecentCubeIds());
    onPickCube(cubeId);
  }

  function commitTemplate(tpl: (typeof TEMPLATES)[number]) {
    recordRecentCubeId(tpl.analysis.cube);
    onPickTemplate(tpl);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (filtered.length === 0) return;
    const idx = activeItem ? filtered.findIndex((i) => i.cube.id === activeItem.cube.id) : 0;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = filtered[(idx + 1) % filtered.length];
      if (next) setActiveId(next.cube.id);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = filtered[(idx - 1 + filtered.length) % filtered.length];
      if (prev) setActiveId(prev.cube.id);
    } else if (e.key === "Enter" && activeItem) {
      e.preventDefault();
      commitCube(activeItem.cube.id);
    } else if (e.key === "Escape" && query) {
      e.preventDefault();
      setQuery("");
    }
  }

  function matchedFieldsOf(item: IndexedCube): string[] {
    if (terms.length === 0) return [];
    const lbl = item.cube.label.toLowerCase();
    const id = item.cube.id.toLowerCase();
    if (terms.every((term) => lbl.includes(term) || id.includes(term))) return [];
    const hits: string[] = [];
    for (const d of item.dims) {
      if (terms.some((term) => d.label.toLowerCase().includes(term) || d.key.toLowerCase().includes(term))) {
        hits.push(d.label);
      }
    }
    for (const m of item.measures) {
      if (terms.some((term) => m.label.toLowerCase().includes(term) || m.key.toLowerCase().includes(term))) {
        hits.push(m.label);
      }
    }
    return hits.slice(0, 3);
  }

  const chipMatches = (label: string, key: string) =>
    terms.length > 0 && terms.some((term) => label.toLowerCase().includes(term) || key.toLowerCase().includes(term));

  const activeTemplates = useMemo(
    () => (activeItem ? TEMPLATES.filter((tpl) => tpl.analysis.cube === activeItem.cube.id) : []),
    [activeItem],
  );

  return (
    <div className="rb-start rb-picker-card" onKeyDown={onKeyDown}>
      <div className="rb-picker-header">
        <div className="rb-picker-title-row">
          <div>
            <h3>{t("chooseCubeTitle")}</h3>
            <p className="empty">{t("chooseCubeHint")}</p>
          </div>
          <span className="rb-picker-count" aria-live="polite">
            {filtered.length === indexed.length
              ? t("cubeCountAll", { total: indexed.length })
              : t("cubeCountFiltered", { shown: filtered.length, total: indexed.length })}
          </span>
        </div>

        <div className="rb-picker-controls">
          <div className="rb-picker-search-wrap">
            <svg viewBox="0 0 24 24" className="rb-picker-search-icon" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={inputRef}
              type="text"
              className="rb-picker-search"
              value={query}
              placeholder={t("searchCubesPlaceholder")}
              aria-label={t("searchCubesPlaceholder")}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="rb-picker-clear"
                aria-label={t("clearCubeSearch")}
                onClick={() => {
                  setQuery("");
                  inputRef.current?.focus();
                }}
              >
                ✕
              </button>
            ) : (
              <span className="rb-picker-kbd" aria-hidden="true">
                ↑↓ · Enter
              </span>
            )}
          </div>

          <div className="rb-picker-filters" role="tablist" aria-label={t("cubeFilterAria")}>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "all"}
              onClick={() => setScope("all")}
            >
              {t("filterAll")}
              <span className="count">{indexed.length}</span>
            </button>
            {validRecentIds.length > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={scope === "recent"}
                onClick={() => setScope("recent")}
              >
                {t("filterRecent")}
                <span className="count">{validRecentIds.length}</span>
              </button>
            )}
            {builtinCount > 0 && customCount > 0 && (
              <>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === "builtin"}
                  onClick={() => setScope("builtin")}
                >
                  {t("filterStandard")}
                  <span className="count">{builtinCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === "custom"}
                  onClick={() => setScope("custom")}
                >
                  {t("filterCustom")}
                  <span className="count">{customCount}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* ── Scalable Split Master-Detail Body (fixed max-height even at 100+ cubes) ── */}
      <div className="rb-picker-split">
        <div className="rb-picker-list" role="listbox" aria-label={t("cubeLabel")}>
          {filtered.length === 0 ? (
            <div className="rb-picker-empty">
              <p className="empty">{t("noMatchingCubes")}</p>
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  setQuery("");
                  setScope("all");
                  inputRef.current?.focus();
                }}
              >
                {t("resetCubeFilter")}
              </button>
            </div>
          ) : (
            filtered.map((item) => {
              const isSelected = activeItem?.cube.id === item.cube.id;
              const hits = matchedFieldsOf(item);
              return (
                <button
                  key={item.cube.id}
                  ref={isSelected ? activeRowRef : undefined}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`rb-picker-row${isSelected ? " active" : ""}`}
                  onClick={() => setActiveId(item.cube.id)}
                  onDoubleClick={() => commitCube(item.cube.id)}
                >
                  <span className="rb-picker-row-icon" aria-hidden="true">
                    <CubeMarkIcon />
                  </span>
                  <span className="rb-picker-row-main">
                    <span className="rb-picker-row-top">
                      <strong className="rb-picker-row-name">{item.cube.label}</strong>
                      {item.cube.perPerson && <span className="rb-picker-tag warn">{t("perPersonTag")}</span>}
                      {!item.isBuiltin && <span className="rb-picker-tag">{t("customTag")}</span>}
                    </span>
                    {hits.length > 0 && (
                      <span className="rb-picker-row-hit">
                        {t("matchedFieldPrefix")}: {hits.join(", ")}
                      </span>
                    )}
                  </span>
                  <span className="rb-picker-row-meta mono">
                    {item.dims.length}D · {item.measures.length}M
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Right: Live Schema Inspector for the highlighted cube */}
        <div className="rb-picker-preview" aria-live="polite">
          {activeItem ? (
            <>
              <div className="rb-picker-preview-head">
                <div className="rb-picker-preview-ident">
                  <span className="rb-picker-preview-icon" aria-hidden="true">
                    <CubeMarkIcon />
                  </span>
                  <div className="rb-picker-preview-titles">
                    <h4>{activeItem.cube.label}</h4>
                    <span className="rb-picker-preview-id mono">
                      {activeItem.cube.id}
                      {activeItem.cube.perPerson ? ` · ${t("perPersonTag")}` : ""}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="btn small primary rb-picker-cta"
                  onClick={() => commitCube(activeItem.cube.id)}
                >
                  {t("startWithCube")} →
                </button>
              </div>

              {activeItem.cube.description && (
                <p className="rb-picker-preview-desc">{activeItem.cube.description}</p>
              )}

              <div className="rb-picker-schema-sections">
                <div className="rb-picker-schema-group">
                  <div className="rb-picker-schema-label">
                    <span>Dimensions</span>
                    <span className="count">{activeItem.dims.length}</span>
                  </div>
                  {activeItem.dims.length > 0 ? (
                    <div className="rb-picker-chips">
                      {activeItem.dims.map((d) => (
                        <span
                          key={d.key}
                          className={`rb-picker-chip dim${chipMatches(d.label, d.key) ? " match" : ""}`}
                        >
                          {d.label}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="rb-picker-none">{t("noDimensionsInCube")}</span>
                  )}
                </div>

                <div className="rb-picker-schema-group">
                  <div className="rb-picker-schema-label">
                    <span>Measures</span>
                    <span className="count">{activeItem.measures.length}</span>
                  </div>
                  {activeItem.measures.length > 0 ? (
                    <div className="rb-picker-chips">
                      {activeItem.measures.map((m) => (
                        <span
                          key={m.key}
                          className={`rb-picker-chip meas${chipMatches(m.label, m.key) ? " match" : ""}`}
                        >
                          {m.label}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span className="rb-picker-none">{t("noMeasuresInCube")}</span>
                  )}
                </div>
              </div>

              {activeTemplates.length > 0 && (
                <div className="rb-picker-inline-tpls">
                  <span className="rb-picker-schema-label">{t("templatesForCube")}</span>
                  <div className="rb-picker-inline-tpl-list">
                    {activeTemplates.map((tpl) => (
                      <button
                        key={tpl.title}
                        type="button"
                        className="rb-picker-tpl-pill"
                        onClick={() => commitTemplate(tpl)}
                      >
                        <ChartIcon kind={tpl.analysis.chart} />
                        <span>{tpl.title}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="rb-picker-empty">
              <p className="empty">{t("noMatchingCubes")}</p>
            </div>
          )}
        </div>
      </div>

      {/* Compact Quick-Start Templates footer (always visible above the fold) */}
      <div className="rb-picker-footer">
        <span className="rb-picker-footer-label">{t("templatesDivider")}</span>
        <div className="rb-picker-footer-tpls">
          {TEMPLATES.map((tpl) => (
            <button key={tpl.title} type="button" className="rb-picker-tpl-pill" onClick={() => commitTemplate(tpl)}>
              <ChartIcon kind={tpl.analysis.chart} />
              <span>{tpl.title}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function TemplateGrid({ onPick }: { onPick: (tpl: (typeof TEMPLATES)[number]) => void }) {
  return (
    <div className="rb-templates">
      {TEMPLATES.map((tpl) => (
        <button key={tpl.title} type="button" className="rb-template" onClick={() => onPick(tpl)}>
          <ChartIcon kind={tpl.analysis.chart} />
          <b>{tpl.title}</b>
          <small>{tpl.text}</small>
        </button>
      ))}
    </div>
  );
}

export function SourceOnlyNotice({
  isSqlReport,
  onOpenSql,
  onOpenSource,
  onPickTemplate,
}: {
  isSqlReport?: boolean;
  onOpenSql?: () => void;
  onOpenSource: () => void;
  onPickTemplate: (tpl: (typeof TEMPLATES)[number]) => void;
}) {
  const t = useTranslations("reportBuilder.builder");
  return (
    <div className="rb">
      <div className="card rb-notice">
        <h3>
          {isSqlReport
            ? "Dieser Report basiert auf einer eigenen ClickHouse SQL-Abfrage."
            : t("sourceNotice")}
        </h3>
        <div className="rb-notice-actions">
          {isSqlReport && onOpenSql && (
            <button type="button" className="btn small primary" onClick={onOpenSql}>
              Im SQL-Editor bearbeiten
            </button>
          )}
          <button
            type="button"
            className={`btn small${isSqlReport ? "" : " primary"}`}
            onClick={onOpenSource}
          >
            {t("openSource")}
          </button>
        </div>
        <p className="empty">{t("newFromTemplate")}</p>
        <TemplateGrid onPick={onPickTemplate} />
      </div>
    </div>
  );
}
