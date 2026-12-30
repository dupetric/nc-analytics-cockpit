"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { AboutSection } from "./AboutSection";
import { AiSettingsSection } from "./AiSettingsSection";
import { AlertsSection } from "./AlertsSection";
import { AuditSection } from "./AuditSection";
import { DesignSection } from "./DesignSection";
import { OverviewSection } from "./OverviewSection";
import { ProfileSection, type SettingsViewer } from "./ProfileSection";
import { SourcesSection } from "./SourcesSection";
import { TeamsSection } from "./TeamsSection";
import { TokensSection } from "./TokensSection";
import { UserSettingsSection } from "./UserSettingsSection";
import { UsersSection } from "./UsersSection";
import {
  canAccessSection,
  defaultSection,
  getSection,
  resolveSection,
  visibleGroups,
  type SettingsSectionId,
} from "./registry";

type Props = {
  isAdmin?: boolean;
  viewer: SettingsViewer;
  brandName?: string;
  brandLogo?: string;
  brandRepoUrl?: string;
  brandSupportEmail?: string;
  brandSupportUrl?: string;
  brandImprintUrl?: string;
  brandPrivacyUrl?: string;
  brandCopyright?: string;
};

export function SettingsPage({
  isAdmin = false,
  viewer,
  brandName,
  brandLogo = "/logo.svg",
  brandRepoUrl,
  brandSupportEmail,
  brandSupportUrl,
  brandImprintUrl,
  brandPrivacyUrl,
  brandCopyright,
}: Props) {
  const t = useTranslations("settings");
  const [active, setActive] = useState<SettingsSectionId>(() => defaultSection(isAdmin));
  const [menuOpen, setMenuOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<"active" | "last" | null>(null);
  const panelId = useId();

  const groups = useMemo(() => visibleGroups(isAdmin), [isAdmin]);
  const personalGroups = useMemo(() => groups.filter((g) => g.group.scope === "personal"), [groups]);
  const adminGroups = useMemo(() => groups.filter((g) => g.group.scope === "admin"), [groups]);
  const adminScopeId = `${panelId}-scope-admin`;

  useEffect(() => {
    const sync = () => {
      const raw = window.location.hash.replace(/^#/, "").trim();
      const next = resolveSection(raw, isAdmin);
      setActive(next);
      setMenuOpen(false);
      // Rewrite disallowed or legacy hashes so non-admins never linger on an admin hash.
      if (raw && raw !== next) {
        window.history.replaceState(null, "", `#${next}`);
      }
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, [isAdmin]);

  useEffect(() => {
    if (!menuOpen) return;
    const panel = panelRef.current;
    if (panel) {
      const items = [...panel.querySelectorAll<HTMLButtonElement>(".nav-item")];
      const activeEl = panel.querySelector<HTMLButtonElement>(".nav-item.active");
      activeEl?.scrollIntoView({ block: "nearest" });
      if (pendingFocusRef.current === "active") {
        (activeEl ?? items[0])?.focus({ preventScroll: true });
      } else if (pendingFocusRef.current === "last") {
        items[items.length - 1]?.focus({ preventScroll: true });
      }
      pendingFocusRef.current = null;
    }

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (target && navRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuOpen(false);
        if (triggerRef.current && triggerRef.current.offsetParent !== null) {
          triggerRef.current.focus({ preventScroll: true });
        }
      }
    };
    const mq = window.matchMedia("(min-width: 901px)");
    const onMqChange = (e: MediaQueryListEvent) => {
      if (e.matches) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    mq.addEventListener("change", onMqChange);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      mq.removeEventListener("change", onMqChange);
    };
  }, [menuOpen]);

  const select = useCallback(
    (id: SettingsSectionId) => {
      if (!canAccessSection(id, isAdmin)) return;
      const focusInPanel = Boolean(panelRef.current?.contains(document.activeElement));
      setActive(id);
      setMenuOpen(false);
      // On mobile the panel collapses via display:none; keep keyboard focus on the trigger.
      if (focusInPanel && triggerRef.current && triggerRef.current.offsetParent !== null) {
        triggerRef.current.focus({ preventScroll: true });
      }
      if (window.location.hash !== `#${id}`) {
        window.location.hash = id;
      }
    },
    [isAdmin],
  );

  // Defense in depth: never render an admin section for a regular user.
  const safeActive: SettingsSectionId = canAccessSection(active, isAdmin) ? active : defaultSection(isAdmin);

  const sectionLabel = useCallback(
    (id: SettingsSectionId) => {
      if (t.has(`sections.${id}`)) return t(`sections.${id}`);
      if (id === "audit") return "Audit-Protokoll";
      return id;
    },
    [t],
  );

  const sectionDescription = useCallback(
    (id: SettingsSectionId) => {
      if (t.has(`descriptions.${id}`)) return t(`descriptions.${id}`);
      if (id === "audit") return "Protokoll administrativer Änderungen, Anmeldungen und Sicherheitsereignisse.";
      return "";
    },
    [t],
  );

  const sectionTitle = sectionLabel(safeActive);
  const sectionSub = sectionDescription(safeActive);
  const activeDef = getSection(safeActive);
  const activeGroupLabel = activeDef.adminOnly
    ? `${t("adminSettingsTitle")} · ${t(`groups.${activeDef.group}`)}`
    : t(`groups.${activeDef.group}`);

  const onTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (menuOpen) {
        const panel = panelRef.current;
        const target =
          panel?.querySelector<HTMLButtonElement>(".nav-item.active") ??
          panel?.querySelector<HTMLButtonElement>(".nav-item");
        target?.focus({ preventScroll: true });
      } else {
        pendingFocusRef.current = "active";
        setMenuOpen(true);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (menuOpen) {
        const items = [...(panelRef.current?.querySelectorAll<HTMLButtonElement>(".nav-item") ?? [])];
        items[items.length - 1]?.focus({ preventScroll: true });
      } else {
        pendingFocusRef.current = "last";
        setMenuOpen(true);
      }
    }
  };

  const onPanelKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const items = [...(panelRef.current?.querySelectorAll<HTMLButtonElement>(".nav-item") ?? [])];
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    e.preventDefault();
    if (e.key === "Home") {
      items[0].focus();
    } else if (e.key === "End") {
      items[items.length - 1].focus();
    } else {
      const next = e.key === "ArrowDown" ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
      items[next].focus();
    }
  };

  const renderSection = () => {
    switch (safeActive) {
      // Personal sections (every user)
      case "profile":
        return <ProfileSection viewer={viewer} />;
      case "appearance":
        return <UserSettingsSection />;

      // Administration sections (admins only)
      case "overview":
        return isAdmin ? <OverviewSection /> : null;
      case "audit":
        return isAdmin ? <AuditSection /> : null;
      case "branding":
        return isAdmin ? <DesignSection /> : null;
      case "about":
        return isAdmin ? (
          <AboutSection
            brandName={brandName}
            brandLogo={brandLogo}
            repoUrl={brandRepoUrl}
            supportEmail={brandSupportEmail}
            supportUrl={brandSupportUrl}
            imprintUrl={brandImprintUrl}
            privacyUrl={brandPrivacyUrl}
            copyright={brandCopyright}
          />
        ) : null;
      case "users":
        return isAdmin ? <UsersSection /> : null;
      case "teams":
        return isAdmin ? <TeamsSection /> : null;
      case "tokens":
        return isAdmin ? <TokensSection /> : null;
      case "sources":
        return isAdmin ? <SourcesSection embedded /> : null;
      case "alerts":
        return isAdmin ? <AlertsSection /> : null;
      case "ai":
        return isAdmin ? <AiSettingsSection /> : null;
    }
  };

  const renderGroup = ({ group, items }: (typeof groups)[number]) => {
    const labelId = `${panelId}-group-${group.id}`;
    return (
      <div key={group.id} className="settings-nav-group">
        <p id={labelId} className="nav-group-label">
          {t(`groups.${group.id}`)}
        </p>
        <ul className="settings-nav-items" aria-labelledby={labelId}>
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className={`nav-item${safeActive === item.id ? " active" : ""}`}
                aria-current={safeActive === item.id ? "page" : undefined}
                onClick={() => select(item.id)}
              >
                <span>{sectionLabel(item.id)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  };

  return (
    <div className="settings-page">
      <nav ref={navRef} className={`settings-nav${menuOpen ? " open" : ""}`} aria-label={t("title")}>
        <button
          ref={triggerRef}
          type="button"
          className="settings-nav-trigger"
          aria-expanded={menuOpen}
          aria-controls={panelId}
          aria-label={t("mobileNavLabel", { section: sectionTitle })}
          onClick={() => setMenuOpen((open) => !open)}
          onKeyDown={onTriggerKeyDown}
        >
          <span className="settings-nav-trigger-text">
            <span className="settings-nav-trigger-meta">{activeGroupLabel}</span>
            <span className="settings-nav-trigger-value">{sectionTitle}</span>
          </span>
          <svg
            className={`chevron${menuOpen ? " open" : ""}`}
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>

        <div ref={panelRef} id={panelId} className="settings-nav-panel" onKeyDown={onPanelKeyDown}>
          {personalGroups.map(renderGroup)}

          {isAdmin && adminGroups.length > 0 && (
            <div className="settings-nav-admin" role="group" aria-labelledby={adminScopeId}>
              <p id={adminScopeId} className="settings-nav-scope">
                {t("adminSettingsTitle")}
              </p>
              <div className="settings-nav-admin-groups">{adminGroups.map(renderGroup)}</div>
            </div>
          )}
        </div>
      </nav>

      <div className="settings-main">
        <div className="section-head settings-section-head">
          <div className="settings-section-head-text">
            <h2>{sectionTitle}</h2>
            <p className="settings-section-sub">{sectionSub}</p>
          </div>
        </div>
        {renderSection()}
      </div>
    </div>
  );
}
