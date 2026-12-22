"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { HomeSectionKey } from "@/lib/dashboard/home-sections";
import { HomeBoard } from "./dashboard/HomeBoard";
import { HomeScope } from "./dashboard/HomeScope";
import type { AvailableReport, BoardTile } from "./dashboard/TileGrid";
import type { Range } from "@/lib/ranges";
import { RANGES } from "@/lib/ranges";
import { readDefaultRange } from "@/lib/user-prefs";
import type { Snapshot } from "@/lib/report/schema";
import { teamDisplayLabel, type Scope } from "@/lib/teams";
import type { Situation } from "@/lib/tidi/situation";
import { Actions } from "./Actions";
import { AiAnswers } from "./AiAnswers";
import { Ask } from "./Ask";
import { askCockpit } from "./askBus";
import { HomeEditButton, HomeEditProvider } from "./dashboard/HomeEdit";
import { FlowChart } from "./FlowChart";
import { Kpis } from "./Kpis";
import { pillStyle, useSlidingPill } from "./motion";
import { Queues } from "./Queues";
import { TeamStats } from "./TeamStats";
import { TeamTable } from "./TeamTable";
import { WeeklyFlow } from "./WeeklyFlow";
import "./home.css";

/** Live operational situation from the connected source: ok, or failed (source unreachable). */
export type Live = { ok: true; situation: Situation } | { ok: false };

type Props = {
  snapshot: Snapshot | null;
  /** null when no live API source is configured – falls back to snapshot if present */
  live: Live | null;
  scope: Scope;
  allowed: Scope[];
  scopeLabel: string;
  /** false for restricted viewers – never render per-person data (see src/lib/roles.ts) */
  canSeePerPerson: boolean;
  title: string;
  subtitle: string;
  /** The person's start page grid (HomeBoard): their tiles, reports and widgets … */
  homeTiles: BoardTile[];
  /** … and the published reports they may add. */
  available: AvailableReport[];
};

function fmtLocale(locale: string): string {
  return locale === "en" ? "en-GB" : "de-DE";
}

function clock(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(fmtLocale(locale), { timeStyle: "short", timeZone: "Europe/Berlin" }).format(new Date(iso));
}

function formatDate(iso: string, locale: string, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(fmtLocale(locale), { ...opts, timeZone: "Europe/Berlin" }).format(new Date(iso));
}

function WidgetMessage({
  title,
  text,
  action,
}: {
  title: string;
  text: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <h2 className="hm-card-title">{title}</h2>
        </div>
      </div>
      <div className="hm-empty-box">
        <p>{text}</p>
        {action && <div className="hm-empty-actions">{action}</div>}
      </div>
    </div>
  );
}

/** One widget of the start page: a tile of the personal HomeBoard grid. */
function Widget({ name, className, children }: { name: HomeSectionKey; className?: string; children: React.ReactNode }) {
  return (
    <section className={className ? `zone ${className}` : "zone"} id={name}>
      {children}
    </section>
  );
}

export function Cockpit({
  snapshot,
  live,
  scope,
  allowed,
  scopeLabel,
  canSeePerPerson,
  title,
  subtitle,
  homeTiles,
  available,
}: Props) {
  const locale = useLocale();
  const t = useTranslations("dashboard.cockpit");
  const tRange = useTranslations("dashboard.range");
  const td = useTranslations("dashboard");
  const [range, setRange] = useState<Range>("day");

  // Apply the viewer's saved default range preference (Settings -> Appearance & views)
  useEffect(() => {
    const preferred = readDefaultRange();
    if (preferred !== "day") setRange(preferred);
  }, []);

  const segRef = useRef<HTMLDivElement>(null);
  const segPill = useSlidingPill(segRef, range);

  const isLiveOk = live?.ok === true;
  const isLiveDown = live !== null && !live.ok;
  const isSnapshotOnly = live === null && snapshot !== null;

  const rangeLabel = tRange(range);
  const snapshotTeamLabel = snapshot
    ? snapshot.team === "basic" || snapshot.team === "technical"
      ? td(`scope.${snapshot.team}`)
      : teamDisplayLabel(snapshot.team)
    : null;
  const snapshotIsSample = snapshot?.source === "mock";
  const snapshotDateMedium = snapshot ? formatDate(snapshot.dataAsOf, locale, { dateStyle: "medium" }) : "";
  const snapshotGeneratedShort = snapshot
    ? formatDate(snapshot.generatedAt, locale, { dateStyle: "short", timeStyle: "short" })
    : "";
  const snapshotCrossTeamMismatch = isSnapshotOnly && snapshot !== null && scope !== snapshot.team;
  const snapshotSourceShort = snapshotIsSample ? t("sourceSample") : "Snapshot";
  const snapshotFootnote =
    isSnapshotOnly && snapshotTeamLabel
      ? td("queues.snapshotFootnote", {
          source: snapshotSourceShort,
          team: snapshotTeamLabel,
          date: snapshotDateMedium,
        })
      : undefined;

  // Scope pill in header reflects the data actually rendered (snapshot team in snapshot-only mode).
  const activeScopeDisplay = isSnapshotOnly && snapshotTeamLabel ? snapshotTeamLabel : scopeLabel;

  const reloadAction = (
    <button type="button" className="btn small" onClick={() => window.location.reload()}>
      {t("reload")}
    </button>
  );

  const reportsAction = (
    <Link href="/reports" className="btn small">
      {t("openReports")}
    </Link>
  );

  let widgets: Partial<Record<HomeSectionKey, React.ReactNode>>;

  if (isLiveOk) {
    const sit = live.situation;
    const liveTime = clock(sit.fetchedAt, locale);
    widgets = {
      lage: (
        <Widget name="lage">
          <div className="hm-zone-head">
            <h2>{t("situation")}</h2>
            <span>
              {t("situationHint", { range: rangeLabel })} · {t("sourceLiveAt", { time: liveTime })}
            </span>
          </div>
          <Kpis kpis={sit.kpis[range]} />
          <AiAnswers
            stats={sit.ai}
            range={range}
            teamLabel={scopeLabel}
            note={scope === "all" ? t("aiNoteAll") : t("aiNote", { scopeLabel })}
          />
        </Widget>
      ),
      handlung: (
        <Widget name="handlung">
          <Actions actions={sit.actions} headingLevel="h2" />
        </Widget>
      ),
      queues: (
        <Widget name="queues">
          <Queues mode="live" queues={sit.queuePressure} scopeLabel={scopeLabel} />
        </Widget>
      ),
      fluss: (
        <Widget name="fluss">
          <WeeklyFlow weekly={sit.weekly} scopeLabel={scopeLabel} />
        </Widget>
      ),
      team: (
        <Widget name="team">
          <TeamStats stats={sit.teamStats} range={range} scopeLabel={scopeLabel} canSeePerPerson={canSeePerPerson} />
        </Widget>
      ),
    };
  } else if (isLiveDown) {
    // Live source is configured but unreachable: never silently substitute mock/snapshot data.
    widgets = {
      lage: (
        <Widget name="lage">
          <WidgetMessage title={t("tidiDownTitle")} text={t("tidiDownText")} action={reloadAction} />
        </Widget>
      ),
      handlung: (
        <Widget name="handlung">
          <WidgetMessage title={td("actions.title")} text={t("unavailable")} action={reloadAction} />
        </Widget>
      ),
      queues: (
        <Widget name="queues">
          <WidgetMessage title={td("queues.title")} text={t("unavailable")} action={reloadAction} />
        </Widget>
      ),
      fluss: (
        <Widget name="fluss">
          <WidgetMessage title={td("weekly.title")} text={t("unavailable")} action={reloadAction} />
        </Widget>
      ),
      team: (
        <Widget name="team">
          <WidgetMessage
            title={td("teamStats.title")}
            text={canSeePerPerson ? t("unavailable") : td("teamStats.noPerPerson")}
            action={canSeePerPerson ? reloadAction : undefined}
          />
        </Widget>
      ),
    };
  } else if (isSnapshotOnly && snapshot && snapshotTeamLabel) {
    widgets = {
      lage: (
        <Widget name="lage">
          <div className="hm-zone-head">
            <h2>{t("situation")}</h2>
            <span>
              {t("situationSnapshotHint", { team: snapshotTeamLabel, range: rangeLabel })}
            </span>
          </div>
          <Kpis kpis={snapshot.kpis[range]} />
        </Widget>
      ),
      handlung: (
        <Widget name="handlung">
          {canSeePerPerson
            ? <Actions actions={snapshot.actions} headingLevel="h2" sourceNote={snapshotFootnote} />
            : <WidgetMessage title={td("actions.title")} text={t("snapshotLimited")} />}
        </Widget>
      ),
      queues: (
        <Widget name="queues">
          <Queues
            mode="snapshot"
            queues={snapshot.openByQueue}
            teamLabel={snapshotTeamLabel}
            channels={snapshot.channels}
            sourceNote={snapshotFootnote}
          />
        </Widget>
      ),
      fluss: (
        <Widget name="fluss">
          <FlowChart
            flow={snapshot.flow}
            headingLevel="h2"
            teamLabel={snapshotTeamLabel}
            sourceNote={snapshotFootnote}
          />
        </Widget>
      ),
      team: (
        <Widget name="team">
          {canSeePerPerson ? (
            <TeamTable
              members={snapshot.members}
              median={snapshot.medianWorklogs}
              canSeePerPerson={canSeePerPerson}
              headingLevel="h2"
              teamLabel={snapshotTeamLabel}
              sourceNote={snapshotFootnote}
            />
          ) : (
            <WidgetMessage title={td("teamStats.title")} text={td("teamStats.noPerPerson")} />
          )}
        </Widget>
      ),
    };
  } else {
    // No live source configured and no snapshot yet: every widget gives a helpful empty state.
    widgets = {
      lage: (
        <Widget name="lage">
          <WidgetMessage
            title={t("noReportTitle")}
            text={t("noReportText")}
            action={
              <>
                {reportsAction}
                <button type="button" className="btn small quiet" onClick={() => askCockpit(t("askOverviewPrompt"))}>
                  {t("askOverview")}
                </button>
              </>
            }
          />
        </Widget>
      ),
      handlung: (
        <Widget name="handlung">
          <WidgetMessage title={td("actions.title")} text={t("emptyWidget.handlungText")} action={reportsAction} />
        </Widget>
      ),
      queues: (
        <Widget name="queues">
          <WidgetMessage title={td("queues.title")} text={t("emptyWidget.queuesText")} action={reportsAction} />
        </Widget>
      ),
      fluss: (
        <Widget name="fluss">
          <WidgetMessage title={td("weekly.title")} text={t("emptyWidget.flussText")} action={reportsAction} />
        </Widget>
      ),
      team: (
        <Widget name="team">
          <WidgetMessage
            title={td("teamStats.title")}
            text={canSeePerPerson ? t("emptyWidget.teamText") : td("teamStats.noPerPerson")}
            action={canSeePerPerson ? reportsAction : undefined}
          />
        </Widget>
      ),
    };
  }

  return (
    <main className="home-cockpit">
      <HomeEditProvider>
        <header className="hm-head">
          <div className="hm-head-main">
            <div className="hm-title-row">
              <h1>{title}</h1>
              <span className="hm-date">{subtitle}</span>
            </div>
            <div className="hm-meta">
              {isLiveOk ? (
                <span className="hm-pill live">
                  <i className="hm-dot" aria-hidden="true" />
                  {t("sourceLiveAt", { time: clock(live.situation.fetchedAt, locale) })}
                </span>
              ) : isLiveDown ? (
                <span className="hm-pill bad">
                  <i className="hm-dot" aria-hidden="true" />
                  {t("sourceLiveDown")}
                </span>
              ) : isSnapshotOnly && snapshot ? (
                <span className={`hm-pill ${snapshotIsSample ? "warn" : "info"}`}>
                  <i className="hm-dot" aria-hidden="true" />
                  {snapshotIsSample ? t("sourceSample") : t("sourceSnapshot", { date: snapshotDateMedium })}
                </span>
              ) : (
                <span className="hm-pill">
                  <i className="hm-dot" aria-hidden="true" />
                  {t("sourceNone")}
                </span>
              )}

               <HomeScope allowed={allowed} scope={scope} />

              {snapshotCrossTeamMismatch && snapshotTeamLabel && (
                <span className="hm-scope-warn">{t("snapshotScopeNote", { team: snapshotTeamLabel })}</span>
              )}
            </div>
          </div>

          <div className="hm-controls">
            <div className="seg" role="group" aria-label={t("rangeAria")} ref={segRef}>
              {segPill && <span className="pill" aria-hidden="true" style={pillStyle(segPill)} />}
              {RANGES.map((r) => (
                <button key={r} type="button" data-active={r === range} aria-pressed={r === range} onClick={() => setRange(r)}>
                  {tRange(r)}
                </button>
              ))}
            </div>
            <HomeEditButton />
          </div>
        </header>

        {isLiveDown && (
          <div className="hm-banner bad" role="alert">
            <div className="hm-banner-text">{t("liveDownBanner")}</div>
            {reloadAction}
          </div>
        )}

        {isSnapshotOnly && snapshot && snapshotTeamLabel && (
          <div className={`hm-banner ${snapshotIsSample ? "warn" : "info"}`} role="status">
            <div className="hm-banner-text">
              {snapshotIsSample
                ? t("snapshotBannerSample", { team: snapshotTeamLabel, data: snapshotDateMedium })
                : t("snapshotBannerDated", {
                    team: snapshotTeamLabel,
                    data: snapshotDateMedium,
                    generated: snapshotGeneratedShort,
                  })}
              {snapshotCrossTeamMismatch && ` · ${t("snapshotScopeNote", { team: snapshotTeamLabel })}`}
            </div>
          </div>
        )}

         <Ask
           key={`${scope}:${range}`}
           team={scope}
          range={range}
          scopeLabel={activeScopeDisplay}
          suggestions={snapshot && !isLiveDown && scope === snapshot.team ? snapshot.suggestedQuestions : []}
          canSeePerPerson={canSeePerPerson}
        />

        <HomeBoard tiles={homeTiles} available={available} widgets={widgets} />
      </HomeEditProvider>
    </main>
  );
}
