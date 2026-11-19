"use client";

import { useTranslations } from "next-intl";
import type { QueueLoad } from "@/lib/report/schema";

type Props = { queues: QueueLoad[]; filter: string; channels?: string };

export function Queues({ queues, filter, channels }: Props) {
  const t = useTranslations("dashboard.queues");
  const shown = filter ? queues.filter((q) => q.name === filter) : queues;
  const max = Math.max(1, ...queues.map((q) => q.open));
  const pct = (n: number) => `${(n / max) * 100}%`;

  return (
    <div className="card">
      <h3>{t("title")}</h3>
      <div className="sub">{t("subtitle")}</div>
      <div className="queues">
        {shown.map((q) => (
          <div className="qrow" key={q.name}>
            <span className="n" title={q.name}>
              {q.name}
            </span>
            <div className="qbar" role="img" aria-label={t("aria", { under: q.under24h, middle: q.from24to48h, over: q.over48h })}>
              <b className="a" style={{ width: pct(q.under24h) }} />
              <b className="b" style={{ width: pct(q.from24to48h) }} />
              <b className="c" style={{ width: pct(q.over48h) }} />
            </div>
            <span className="c2">
              <b>{q.open}</b> · {q.over48h} {t("legend.over48")}
            </span>
          </div>
        ))}
        {shown.length === 0 && <p className="empty">{t("empty")}</p>}
      </div>
      <div className="qlegend">
        <span>
          <i style={{ background: "var(--nc-light)" }} />
          {t("legend.under24")}
        </span>
        <span>
          <i style={{ background: "var(--nc)" }} />
          {t("legend.24to48")}
        </span>
        <span>
          <i style={{ background: "var(--bad)" }} />
          {t("legend.over48")}
        </span>
      </div>
      {channels && (
        <div className="sub" style={{ margin: "16px 0 0" }}>
          {t("channel", { channels })}
        </div>
      )}
    </div>
  );
}
