"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import type { HomeSectionKey } from "@/lib/dashboard/home-sections";
import type { Range } from "@/lib/ranges";
import { RANGES } from "@/lib/ranges";
import type { Snapshot } from "@/lib/report/schema";
import type { Scope } from "@/lib/teams";
import type { Situation } from "@/lib/tidi/situation";
import { Actions } from "./Actions";
import { AiAnswers } from "./AiAnswers";
import { Ask } from "./Ask";
import { HomeEditProvider, HomeSection } from "./dashboard/HomeEdit";
import { FlowChart } from "./FlowChart";
import { Kpis } from "./Kpis";
import { pillStyle, useSlidingPill } from "./motion";
import { Nav } from "./Nav";
import { Queues } from "./Queues";
import { TeamStats } from "./TeamStats";
import { TeamTable } from "./TeamTable";
import { WeeklyFlow } from "./WeeklyFlow";

/** Live "Aktuelle Lage" from the TiDi API: ok, or failed (TiDi unreachable). */
export type Live = { ok: true; situation: Situation } | { ok: false };

type Props = {
  snapshot: Snapshot | null;
  /** null when the TiDi API is not configured – then the section shows sample data */
  live: Live | null;
  scope: Scope;
  /** Selections the user may switch between (only shown when there is more than one) */
  scopes: { id: Scope; label: string }[];
  scopeLabel: string;
  /** false for employees – persons may not see per-person data (see src/lib/roles.ts) */
  canSeePerPerson?: boolean;
  /** Whitelabel branding (Issue #17), from getBrand(). */
  brandName?: string;
  brandLogo?: string;
  title: string;
  subtitle: string;
  /** The person's own reports (HomeBoard), below the question field. */
  home?: React.ReactNode;
  /** fixed sections the person removed from their start page */
  hidden?: HomeSectionKey[];
};

const ALL = "";

function clock(iso: string): string {
  return new Intl.DateTimeFormat("de-DE", { timeStyle: "short", timeZone: "Europe/Berlin" }).format(new Date(iso));
}

function date(iso: string, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("de-DE", { ...opts, timeZone: "Europe/Berlin" }).format(new Date(iso));
}

function Unavailable({ title }: { title: string }) {
  const t = useTranslations("dashboard.cockpit");
  return (
    <div className="card">
      <h3>{title}</h3>
      <p className="empty">{t("unavailable")}</p>
    </div>
  );
}

export function Cockpit({ snapshot, live, scope, scopes, scopeLabel, canSeePerPerson = true, brandName, brandLogo, title, subtitle, home, hidden = [] }: Props) {
  const router = useRouter();
  const t = useTranslations("dashboard.cockpit");
  const tRange = useTranslations("dashboard.range");
  const td = useTranslations("dashboard");
  const [range, setRange] = useState<Range>("day");
  // The rise-in entrance runs once; afterwards it must not be able to replay (see globals.css)
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    const t = window.setTimeout(() => setEntering(false), 1000);
    return () => window.clearTimeout(t);
  }, []);
  const [queue, setQueue] = useState(ALL);
  // The team switch reloads the data on the server; the pill moves at once
  const [pending, startTransition] = useTransition();
  const [picked, setPicked] = useState<Scope | null>(null);
  const shownScope = pending && picked ? picked : scope;

  const segRef = useRef<HTMLDivElement>(null);
  const segPill = useSlidingPill(segRef, range);
  const teamRef = useRef<HTMLDivElement>(null);
  const teamPill = useSlidingPill(teamRef, shownScope);

  function pickScope(s: Scope) {
    if (s === scope) return;
    setPicked(s);
    startTransition(() => router.replace(`/?team=${s}`, { scroll: false }));
  }

  return (
    <div className="app">
      <Nav brandName={brandName} brandLogo={brandLogo} />
      <main className={entering ? "entering" : undefined}>
        <HomeEditProvider hidden={hidden}>
        <header className="top">
          <h1>
            {title}
            <small>{subtitle}</small>
          </h1>
          <div className="filters">
            {scopes.length > 1 && (
              <div className="seg" role="group" aria-label={t("teamAria")} ref={teamRef}>
                {teamPill && <span className="pill" aria-hidden="true" style={pillStyle(teamPill)} />}
                {scopes.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    data-active={s.id === shownScope}
                    aria-pressed={s.id === shownScope}
                    onClick={() => pickScope(s.id)}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            )}
            <div className="seg" role="group" aria-label={t("rangeAria")} ref={segRef}>
              {segPill && <span className="pill" aria-hidden="true" style={pillStyle(segPill)} />}
              {RANGES.map((r) => (
                <button key={r} type="button" data-active={r === range} aria-pressed={r === range} onClick={() => setRange(r)}>
                  {tRange(r)}
                </button>
              ))}
            </div>
            {/* The queue filter only drives the sample queue card; live data has no queue card */}
            {snapshot && !live && (
              <select className="select" aria-label={t("queueAria")} value={queue} onChange={(e) => setQueue(e.target.value)}>
                <option value={ALL}>{t("allQueues")}</option>
                {snapshot.queues.map((q) => (
                  <option key={q}>{q}</option>
                ))}
              </select>
            )}
          </div>
        </header>

        <Ask team={scope} range={range} queue={queue || undefined} suggestions={snapshot?.suggestedQuestions ?? []} />

        {home}

        {!snapshot ? (
          <section className="zone">
            <div className="card">
              <h3>{t("noReportTitle")}</h3>
              <p className="empty">{t("noReportText")}</p>
            </div>
          </section>
        ) : (
          <>
            <HomeSection name="lage" pending={pending}>
              <div className="zone-h">
                <h2>{t("situation")}</h2>
                <span>
                  {live?.ok
                    ? t("liveAt", { time: clock(live.situation.fetchedAt) })
                    : live
                      ? t("tidiDown")
                      : `${t("dataAsOf", {
                          data: date(snapshot.dataAsOf, { dateStyle: "medium" }),
                          generated: date(snapshot.generatedAt, { dateStyle: "short", timeStyle: "short" }),
                        })}${snapshot.source === "mock" ? ` · ${t("sample")}` : ""}`}
                </span>
              </div>
              {live && !live.ok ? (
                <div className="card">
                  <h3>{t("tidiDownTitle")}</h3>
                  <p className="empty">{t("tidiDownText")}</p>
                </div>
              ) : live?.ok ? (
                <>
                  <Kpis kpis={live.situation.kpis[range]} />
                  <div className="stack">
                    <AiAnswers
                      stats={live.situation.ai}
                      range={range}
                      teamLabel={scopeLabel}
                      note={scope === "all" ? t("aiNoteAll") : t("aiNote", { scopeLabel })}
                    />
                  </div>
                </>
              ) : (
                <Kpis kpis={snapshot.kpis[range]} />
              )}
            </HomeSection>

            {live && !live.ok ? (
              // TiDi is configured but failed: say so instead of showing sample numbers
              <>
                <HomeSection name="handlung">
                  <Unavailable title={td("actions.title")} />
                </HomeSection>
                <HomeSection name="fluss">
                  <Unavailable title={td("weekly.title")} />
                </HomeSection>
                <HomeSection name="team">
                  <Unavailable title={td("teamStats.title")} />
                </HomeSection>
              </>
            ) : live?.ok ? (
              <>
                <HomeSection name="handlung" pending={pending}>
                  <Actions actions={live.situation.actions} />
                </HomeSection>
                <HomeSection name="fluss" pending={pending}>
                  <WeeklyFlow weekly={live.situation.weekly} scopeLabel={scopeLabel} />
                </HomeSection>
                <HomeSection name="team" pending={pending}>
                  <TeamStats stats={live.situation.teamStats} range={range} scopeLabel={scopeLabel} canSeePerPerson={canSeePerPerson} />
                </HomeSection>
              </>
            ) : (
              <>
                <HomeSection name="handlung" className="grid">
                  <Actions actions={snapshot.actions} />
                  <Queues queues={snapshot.openByQueue} filter={queue} channels={snapshot.channels} />
                </HomeSection>
                <HomeSection name="fluss">
                  <FlowChart flow={snapshot.flow} />
                </HomeSection>
                <HomeSection name="team">
                  <TeamTable members={snapshot.members} median={snapshot.medianWorklogs} />
                </HomeSection>
              </>
            )}
          </>
        )}
        </HomeEditProvider>
      </main>
    </div>
  );
}
