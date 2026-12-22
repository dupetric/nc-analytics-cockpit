"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { SEARCH_MIN, type SearchHit, type SearchResult } from "@/lib/search";
import { notifyNavStart } from "./navProgress";

/**
 * The search field of the top bar, right before the icons (it folds to its
 * lens where the bar gets tight, see globals.css). It searches reports and
 * dashboards (`/api/search`) while typing; the hits open below the field,
 * split into "Reports" and "Dashboards" – a group only appears when it has hits.
 *
 * Keys: Ctrl+K (⌘K) focuses the field, ↑/↓ choose a hit, Enter opens it,
 * Escape dismisses the search and returns to the shortcut's opener.
 */
export function GlobalSearch() {
  const t = useTranslations("workspace");
  const router = useRouter();
  const pathname = usePathname();
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const shortcutOpener = useRef<HTMLElement | null>(null);
  const [text, setText] = useState("");
  const [response, setResponse] = useState<{ term: string; data?: SearchResult } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  const query = text.trim();
  const current = response?.term === query ? response : null;
  const result = current?.data;
  const hits: (SearchHit & { group: "reports" | "dashboards" })[] = result
    ? [...result.reports.map((h) => ({ ...h, group: "reports" as const })), ...result.dashboards.map((h) => ({ ...h, group: "dashboards" as const }))]
    : [];

  // search while typing, a moment after the last key; an older answer never overwrites a newer one
  useEffect(() => {
    if (!open || query.length < SEARCH_MIN) return;
    const ctrl = new AbortController();
    setResponse(null);
    const timer = window.setTimeout(() => {
      fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal: ctrl.signal })
        .then((r) => {
          if (!r.ok) throw new Error("search unavailable");
          return r.json() as Promise<SearchResult>;
        })
        .then((data) => {
          if (ctrl.signal.aborted) return;
          setResponse({ term: query, data });
          setActive(0);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setResponse({ term: query });
        });
    }, 150);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [query, open, attempt]);

  useEffect(() => {
    const reset = () => {
      shortcutOpener.current = null;
      setOpen(false);
      setText("");
    };
    reset();
    window.addEventListener("popstate", reset);
    return () => window.removeEventListener("popstate", reset);
  }, [pathname]);

  // Ctrl+K / ⌘K from anywhere
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('[aria-modal="true"], dialog[open]'))) return;
        e.preventDefault();
        const from = document.activeElement;
        if (from instanceof HTMLElement && !boxRef.current?.contains(from)) shortcutOpener.current = from;
        inputRef.current?.focus();
        inputRef.current?.select();
        setOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // a click outside closes the list
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  function go(hit: SearchHit) {
    setOpen(false);
    setText("");
    inputRef.current?.blur();
    notifyNavStart(hit.href);
    router.push(hit.href);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open || !hits.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(hits[Math.min(active, hits.length - 1)]);
    }
  }

  const showList = open && query.length >= SEARCH_MIN;
  useEffect(() => {
    if (showList) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [listId, active, showList]);
  const group = (key: "reports" | "dashboards", label: string) => {
    const items = hits.map((h, i) => ({ h, i })).filter((x) => x.h.group === key);
    if (!items.length) return null;
    return (
      <div className="gs-group" role="group" aria-label={label}>
        <div className="gs-group-label" aria-hidden="true">
          {label}
        </div>
        {items.map(({ h, i }) => (
          <a
            key={h.href}
            id={`${listId}-${i}`}
            role="option"
            tabIndex={-1}
            aria-selected={i === active}
            className={`gs-hit${i === active ? " active" : ""}`}
            href={h.href}
            onMouseEnter={() => setActive(i)}
            onClick={(e) => {
              if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              go(h);
            }}
          >
            <span className="gs-icon" aria-hidden="true">
              {key === "reports" ? (
                <svg viewBox="0 0 24 24">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 17v-3M12 17v-7M16 17v-5" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24">
                  <path d="M4 4h7v9H4zM13 4h7v5h-7zM13 11h7v9h-7zM4 15h7v5H4z" />
                </svg>
              )}
            </span>
            <span className="gs-text">
              <b>{h.title}</b>
              {h.meta && <small>{h.meta}</small>}
            </span>
          </a>
        ))}
      </div>
    );
  };

  return (
    <div className="gs" ref={boxRef}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          shortcutOpener.current = null;
          setOpen(false);
        }
      }}
      onKeyDown={e => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        setOpen(false);
        setText("");
        const opener = shortcutOpener.current;
        if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
        else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      }}>
      {/* two lenses, the design decides which shows (globals.css, [data-design]): the round one and the octagon of the Anexia Icon Kit */}
      <svg className="gs-lens gs-lens-default" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <svg className="gs-lens gs-lens-anexia" viewBox="0 0 88 88" aria-hidden="true">
        <path d="M59.04 15.56H38.59L24.13 30.02v20.45l14.46 14.45h20.45L73.5 50.47V30.02L59.04 15.56ZM30.31 56.64 14.5 72.44" />
      </svg>
      <input
        ref={inputRef}
        className="gs-input"
        type="search"
        value={text}
        placeholder={t("search")}
        aria-label={t("search")}
        role="combobox"
        aria-expanded={showList}
        aria-controls={showList ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={showList && hits.length ? `${listId}-${active}` : undefined}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      <kbd className="gs-kbd" aria-hidden="true">
        Ctrl / ⌘ K
      </kbd>
      {showList && (
        <div className="gs-list">
          <div id={listId} role="listbox" aria-label={t("results")} aria-busy={!current}>
            {group("reports", t("reports"))}
            {group("dashboards", t("dashboards"))}
          </div>
          <div className={hits.length ? "sr-only" : "gs-empty"} role="status">
            {!current ? t("searching") : !result ? t("searchError") : hits.length ? t("found", { n: hits.length }) : t("noMatches", { query })}
          </div>
          {current && !result && <button type="button" className="btn small" onClick={() => { inputRef.current?.focus(); setAttempt(n => n + 1); }}>{t("retry")}</button>}
        </div>
      )}
      {open && query.length > 0 && query.length < SEARCH_MIN && <div className="gs-list gs-empty" role="status">{t("typeMore", { n: SEARCH_MIN })}</div>}
    </div>
  );
}
