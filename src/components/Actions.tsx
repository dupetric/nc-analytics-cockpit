"use client";

import { useTranslations } from "next-intl";
import type { Action } from "@/lib/report/schema";
import { askCockpit } from "./askBus";
import { keepUnits } from "./format";

export function Actions({ actions }: { actions: Action[] }) {
  const t = useTranslations("dashboard.actions");
  return (
    <div className="card">
      <h3>{t("title")}</h3>
      <div className="sub">{t("subtitle")}</div>
      {actions.length === 0 ? (
        <p className="empty">{t("empty")}</p>
      ) : (
        <div className="acts">
          {actions.map((a) => (
            <div className="act" key={a.title}>
              <i className={a.severity} role="img" aria-label={t(`severity.${a.severity === "bad" ? "bad" : a.severity === "good" ? "good" : "watch"}`)} />
              <div>
                <b>{keepUnits(a.title)}</b>
                <small>{keepUnits(a.detail)}</small>
              </div>
              {a.href ? (
                <a className="cta" href={a.href} target="_blank" rel="noreferrer">
                  {a.cta}
                </a>
              ) : a.ask ? (
                <button type="button" className="cta" onClick={() => askCockpit(a.ask!)}>
                  {a.cta}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
