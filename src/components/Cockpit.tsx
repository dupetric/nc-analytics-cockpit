"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import type { Range } from "@/lib/ranges";
import { RANGES } from "@/lib/ranges";
import type { Snapshot } from "@/lib/report/schema";
import type { Scope } from "@/lib/teams";
import type { Situation } from "@/lib/tidi/situation";
import { Actions } from "./Actions";
import { AiAnswers } from "./AiAnswers";
import { Ask } from "./Ask";
import { FlowChart } from "./FlowChart";
import { Kpis } from "./Kpis";
import { pillStyle, useSlidingPill } from "./motion";
import { Nav } from "./Nav";
import { Queues } from "./Queues";
import { TeamStats } from "./TeamStats";
import { TeamTable } from "./TeamTable";
import { ThemeToggle } from "./ThemeToggle";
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
  /** Show the "Einstellungen" link in the side nav (admins only). */
  isAdmin?: boolean;
  /** Whitelabel branding (Issue #17), from getBrand(). */
  brandName?: string;
  brandSub?: string;
  brandLogo?: string;
  title: string;
  subtitle: string;
};

const ALL = "";

function clock(iso: string): string {
  return new Intl.DateTimeFormat("de-DE", { timeStyle: "short", timeZone: "Europe/Berlin" }).format(new Date(iso));
}

function date(iso: string, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat("de-DE", { ...opts, timeZone: "Europe/Berlin" }).format(new Date(iso));
}

function Unavailable({ title, id }: { title: string; id?: string }) {
  const t = useTranslations("dashboard.cockpit");
  return (
    <div className="card" id={id}>
      <h3>{title}</h3>
      <p className="empty">{t("unavailable")}</p>
    </div>
  );
}

export function Cockpit({ snapshot, live, scope, scopes, scopeLabel, canSeePerPerson = true, isAdmin = false, brandName, brandSub, brandLogo, title, subtitle }: Props) {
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
      <Nav isAdmin={isAdmin} brandName={brandName} brandSub={brandSub} brandLogo={brandLogo} />
      <main className={entering ? "entering" : undefined}>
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
            <ThemeToggle />
          </div>
        </header>

        <Ask team={scope} range={range} queue={queue || undefined} suggestions={snapshot?.suggestedQuestions ?? []} />

        {!snapshot ? (
          <section className="zone">
            <div className="card">
              <h3>{t("noReportTitle")}</h3>
              <p className="empty">{t("noReportText")}</p>
            </div>
          </section>
        ) : (
          <>
            <section className="zone" id="lage" data-pending={pending || undefined}>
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
            </section>

            {live && !live.ok ? (
              // TiDi is configured but failed: say so instead of showing sample numbers
              <>
                <section className="zone" id="handlung">
                  <Unavailable title={td("actions.title")} />
                </section>
                <section className="zone">
                  <Unavailable title={td("weekly.title")} id="fluss" />
                </section>
                <section className="zone">
                  <Unavailable title={td("teamStats.title")} id="team" />
                </section>
              </>
            ) : live?.ok ? (
              <>
                <section className="zone" id="handlung" data-pending={pending || undefined}>
                  <Actions actions={live.situation.actions} />
                </section>
                <section className="zone" data-pending={pending || undefined}>
                  <WeeklyFlow weekly={live.situation.weekly} scopeLabel={scopeLabel} />
                </section>
                <section className="zone" data-pending={pending || undefined}>
                  <TeamStats stats={live.situation.teamStats} range={range} scopeLabel={scopeLabel} canSeePerPerson={canSeePerPerson} />
                </section>
              </>
            ) : (
              <>
                <section className="zone grid" id="handlung">
                  <Actions actions={snapshot.actions} />
                  <Queues queues={snapshot.openByQueue} filter={queue} channels={snapshot.channels} />
                </section>
                <section className="zone">
                  <FlowChart flow={snapshot.flow} />
                </section>
                <section className="zone">
                  <TeamTable members={snapshot.members} median={snapshot.medianWorklogs} />
                </section>
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}
