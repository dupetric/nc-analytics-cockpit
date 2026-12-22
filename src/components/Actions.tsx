"use client";

import { useTranslations } from "next-intl";
import type { Action } from "@/lib/report/schema";
import { askCockpit } from "./askBus";
import { keepUnits } from "./format";
import "./home.css";

type Props = {
  actions: Action[];
  headingLevel?: "h2" | "h3";
  sourceNote?: string;
};

export function Actions({ actions, headingLevel = "h3", sourceNote }: Props) {
  const t = useTranslations("dashboard.actions");
  const Heading = headingLevel;

  const badCount = actions.filter((a) => a.severity === "bad").length;
  const warnCount = actions.filter((a) => a.severity === "warn").length;
  const goodCount = actions.filter((a) => a.severity === "good").length;

  return (
    <div className="card">
      <div className="hm-card-head">
        <div className="hm-card-title-wrap">
          <Heading className="hm-card-title">{t("title")}</Heading>
        </div>
        <div className="hm-card-meta">
          {badCount > 0 && <span className="pill-tag bad">{t("urgentCount", { n: badCount })}</span>}
          {warnCount > 0 && <span className="pill-tag warn">{t("watchCount", { n: warnCount })}</span>}
          {badCount === 0 && warnCount === 0 && actions.length > 0 && (
            <span className="pill-tag good">{goodCount > 0 ? t("allClear") : t("okCount", { n: goodCount })}</span>
          )}
        </div>
      </div>
      <div className="hm-sub">{t("subtitle")}</div>

      {actions.length === 0 ? (
        <div className="hm-empty-box">
          <p>{t("empty")}</p>
          <div className="hm-empty-actions">
            <button type="button" className="btn small" onClick={() => askCockpit(t("emptyAsk"))}>
              {t("emptyAction")}
            </button>
          </div>
        </div>
      ) : (
        <div className="hm-acts">
          {actions.map((a, idx) => {
            const sevKey = a.severity === "bad" ? "bad" : a.severity === "good" ? "good" : "watch";
            const pillTone = a.severity === "bad" ? "bad" : a.severity === "good" ? "good" : "warn";
            return (
              <div className={`hm-act ${a.severity}`} key={`${a.title}-${idx}`}>
                <span className={`pill-tag ${pillTone}`}>{t(`severity.${sevKey}`)}</span>
                <div className="hm-act-body">
                  <b>{keepUnits(a.title)}</b>
                  <small>{keepUnits(a.detail)}</small>
                </div>
                {a.href ? (
                  <a className="btn small hm-act-cta" href={a.href} target="_blank" rel="noreferrer">
                    {a.cta}
                  </a>
                ) : a.ask ? (
                  <button type="button" className="btn small hm-act-cta" onClick={() => askCockpit(a.ask!)}>
                    {a.cta}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      {sourceNote && <div className="src-note">{sourceNote}</div>}
    </div>
  );
}
