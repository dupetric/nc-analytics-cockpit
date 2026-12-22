"use client";

import { useTranslations } from "next-intl";
import type { Member } from "@/lib/report/schema";
import { askCockpit } from "./askBus";
import { fmt } from "./format";
import "./home.css";

const ASSESSMENT_TAG: Record<Member["assessment"], "good" | "warn" | "bad" | undefined> = {
  strong: "good",
  ok: undefined,
  overloaded: "warn",
  below_median: "warn",
  check_quality: "bad",
  talk: "bad",
};

/** Difference to the median with its sign: "+2,5" / "−3,2" / "±0". */
function diff(d: number): string {
  const r = Math.round(d * 10) / 10;
  return r === 0 ? "±0" : `${r > 0 ? "+" : "−"}${fmt(Math.abs(r))}`;
}

type Props = {
  members: Member[];
  median: number;
  canSeePerPerson?: boolean;
  headingLevel?: "h2" | "h3";
  teamLabel?: string;
  sourceNote?: string;
};

export function TeamTable({
  members,
  median,
  canSeePerPerson = true,
  headingLevel = "h3",
  teamLabel,
  sourceNote,
}: Props) {
  const t = useTranslations("dashboard.teamStats");
  const Heading = headingLevel;

  if (!canSeePerPerson) {
    return (
      <div className="card">
        <div className="hm-card-head">
          <div className="hm-card-title-wrap">
            <Heading className="hm-card-title">{t("title")}</Heading>
          </div>
        </div>
        <p className="empty">{t("noPerPerson")}</p>
      </div>
    );
  }

  const scale = Math.max(1, median * 1.35, ...members.map((m) => m.worklogsPerDay));
  const maxOpen = Math.max(1, ...members.flatMap((m) => m.openAssigned));
  const pct = (v: number) => `${Math.min(100, (v / scale) * 100)}%`;

  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <Heading className="hm-card-title">
            {teamLabel ? t("snapshotTitle", { team: teamLabel }) : t("title")}
          </Heading>
        </div>
        <div className="hm-card-meta">
          <span className="pill-tag">{t("membersCount", { n: members.length })}</span>
        </div>
      </div>

      {members.length === 0 ? (
        <p className="empty">{t("empty")}</p>
      ) : (
        <>
          <div className="hm-sub">{t("snapshotSub", { median: fmt(median) })}</div>
          <div className="tablewrap">
            <table className="home-table">
              <thead>
                <tr>
                  <th>{t("column.member")}</th>
                  <th>{t("snapshotColOpen")}</th>
                  <th className="n">{t("snapshotColWorklogs")}</th>
                  <th>{t("snapshotColMedian")}</th>
                  <th className="n">{t("column.reopen")}</th>
                  <th>{t("snapshotColAssessment")}</th>
                </tr>
              </thead>
              <tbody>
                {members.map((m) => {
                  const tag = ASSESSMENT_TAG[m.assessment];
                  const label = t(`assessment.${m.assessment}`);
                  return (
                    <tr key={m.name}>
                      <td className="name">
                        <button type="button" onClick={() => askCockpit(t("askMember", { name: m.name }))}>
                          {m.name}
                        </button>
                      </td>
                      <td data-label={t("snapshotColOpen")}>
                        <div className="opencell" title={t("snapshotLast5", { days: m.openAssigned.join(" · ") })}>
                          <b className={m.overloaded ? "high" : undefined}>{m.openAssigned[m.openAssigned.length - 1] ?? "–"}</b>
                          <div className={m.overloaded ? "load high" : "load"} aria-hidden="true">
                            {m.openAssigned.map((v, i) => (
                              <b key={i} style={{ height: `${Math.max(8, (v / maxOpen) * 100)}%` }} />
                            ))}
                          </div>
                        </div>
                      </td>
                      <td className="n" data-label={t("snapshotColWorklogs")}>{fmt(m.worklogsPerDay)}</td>
                      <td className="home-wide" data-label={t("snapshotColMedian")}>
                        <div className="loadcell">
                          <div className={m.worklogsPerDay < median * 0.85 ? "bar low" : "bar"}>
                            <b style={{ width: pct(m.worklogsPerDay) }} />
                            <span className="median" style={{ left: pct(median) }} />
                          </div>
                          <span className="delta">{diff(m.worklogsPerDay - median)}</span>
                        </div>
                      </td>
                      <td className="n" data-label={t("column.reopen")}>
                        {fmt(m.reopenRate)}{"\u00A0"}%
                      </td>
                      <td className="home-status" data-label={t("snapshotColAssessment")}>
                        {tag ? <span className={`tag ${tag}`}>{label}</span> : label}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {sourceNote && <div className="src-note">{sourceNote}</div>}
        </>
      )}
    </div>
  );
}
