"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import type { HomeSectionKey } from "@/lib/dashboard/home-sections";
import { HomeBoard } from "./dashboard/HomeBoard";
import type { AvailableReport, BoardTile } from "./dashboard/TileGrid";
import type { Range } from "@/lib/ranges";
import { RANGES } from "@/lib/ranges";
import type { Snapshot } from "@/lib/report/schema";
import type { Scope } from "@/lib/teams";
import type { Situation } from "@/lib/tidi/situation";
import { Actions } from "./Actions";
import { AiAnswers } from "./AiAnswers";
import { Ask } from "./Ask";
import { HomeEditProvider } from "./dashboard/HomeEdit";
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
  /** The person's start page grid (HomeBoard): their tiles, reports and widgets … */
  homeTiles: BoardTile[];
  /** … and the published reports they may add. */
  available: AvailableReport[];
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

/** One widget of the start page: the former fixed section, now a tile of the grid. */
function Widget({ name, className, pending, children }: { name: HomeSectionKey; className?: string; pending?: boolean; children: React.ReactNode }) {
  return (
    <section className={className ? `zone ${className}` : "zone"} id={name} data-pending={pending || undefined}>
      {children}
    </section>
  );
}

export function Cockpit({ snapshot, live, scope, scopes, scopeLabel, canSeePerPerson = true, brandName, brandLogo, title, subtitle, homeTiles, available }: Props) {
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

  // The widgets of the start page, placed by the person on the grid (HomeBoard).
  // Without a snapshot only "Aktuelle Lage" says so; TiDi down: every widget says so.
  const widgets: Partial<Record<HomeSectionKey, React.ReactNode>> = !snapshot
    ? {
        lage: (
          <Widget name="lage">
            <div className="card">
              <h3>{t("noReportTitle")}</h3>
              <p className="empty">{t("noReportText")}</p>
            </div>
          </Widget>
        ),
      }
    : {
        lage: (
          <Widget name="lage" pending={pending}>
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
          </Widget>
        ),
        ...(live && !live.ok
          ? // TiDi is configured but failed: say so instead of showing sample numbers
            {
              handlung: (
                <Widget name="handlung">
                  <Unavailable title={td("actions.title")} />
                </Widget>
              ),
              queues: (
                <Widget name="queues">
                  <Unavailable title={td("queues.title")} />
                </Widget>
              ),
              fluss: (
                <Widget name="fluss">
                  <Unavailable title={td("weekly.title")} />
                </Widget>
              ),
              team: (
                <Widget name="team">
                  <Unavailable title={td("teamStats.title")} />
                </Widget>
              ),
            }
          : live?.ok
            ? {
                handlung: (
                  <Widget name="handlung" pending={pending}>
                    <Actions actions={live.situation.actions} />
                  </Widget>
                ),
                // TiDi delivers no queue breakdown for the live view (see CLAUDE.md, TiDi access)
                queues: (
                  <Widget name="queues">
                    <Unavailable title={td("queues.title")} />
                  </Widget>
                ),
                fluss: (
                  <Widget name="fluss" pending={pending}>
                    <WeeklyFlow weekly={live.situation.weekly} scopeLabel={scopeLabel} />
                  </Widget>
                ),
                team: (
                  <Widget name="team" pending={pending}>
                    <TeamStats stats={live.situation.teamStats} range={range} scopeLabel={scopeLabel} canSeePerPerson={canSeePerPerson} />
                  </Widget>
                ),
              }
            : {
                handlung: (
                  <Widget name="handlung">
                    <Actions actions={snapshot.actions} />
                  </Widget>
                ),
                queues: (
                  <Widget name="queues">
                    <Queues queues={snapshot.openByQueue} filter={queue} channels={snapshot.channels} />
                  </Widget>
                ),
                fluss: (
                  <Widget name="fluss">
                    <FlowChart flow={snapshot.flow} />
                  </Widget>
                ),
                team: (
                  <Widget name="team">
                    <TeamTable members={snapshot.members} median={snapshot.medianWorklogs} />
                  </Widget>
                ),
              }),
      };

  return (
    <div className="app">
      <Nav brandName={brandName} brandLogo={brandLogo} />
      <main className={entering ? "entering" : undefined}>
        <HomeEditProvider>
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

        <HomeBoard tiles={homeTiles} available={available} widgets={widgets} />
        </HomeEditProvider>
      </main>
    </div>
  );
}
