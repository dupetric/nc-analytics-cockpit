"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import type { Range } from "@/lib/ranges";
import type { AiAnswerStats } from "@/lib/tidi/ai-answers";
import { fmt, keepUnits } from "./format";

/** Share of all sent answers, e.g. "43 %" */
function share(n: number, total: number): string {
  return total ? `${fmt(Math.round((n / total) * 100))}\u00A0%` : "–";
}

function pctWidth(n: number, total: number): string {
  if (!total || n <= 0) return "0%";
  return `${Math.min(100, Math.max(2, (n / total) * 100))}%`;
}

type Props = { stats: AiAnswerStats; range: Range; teamLabel: string; note: string };

/**
 * Compact AI answer adoption strip inside the shift overview.
 * Outcomes (ready, edited, prompted) are rendered as independent non-stacked
 * tracks against total sent posts, because prompted and edited can overlap.
 */
export function AiAnswers({ stats, range, teamLabel, note }: Props) {
  const t = useTranslations("dashboard.ai");
  const tRange = useTranslations("dashboard.range");
  const [showNote, setShowNote] = useState(false);
  const noteId = useId();

  const cur = stats.totals[range];
  const rangeText = tRange(range);
  const readyPct = share(cur.ready, cur.posts);

  const tracks = [
    {
      key: "ready",
      label: t("readyLabel"),
      hint: t("readyHint"),
      value: cur.ready,
      shareText: share(cur.ready, cur.posts),
      tone: "s1",
    },
    {
      key: "edited",
      label: t("editedLabel"),
      hint: t("editedHint"),
      value: cur.edited,
      shareText: share(cur.edited, cur.posts),
      tone: "s2",
    },
    {
      key: "prompted",
      label: t("promptedLabel"),
      hint: t("promptedHint"),
      value: cur.prompted,
      shareText: share(cur.prompted, cur.posts),
      tone: "s3",
    },
  ] as const;

  return (
    <div className="card hm-ai" aria-label={`${t("title")} (${teamLabel})`}>
      <div className="hm-ai-head">
        <div className="hm-ai-title">
          <h3>{t("title")}</h3>
          <span className="hm-ai-summary">
            {keepUnits(t("summary", { posts: fmt(cur.posts), range: rangeText, readyPct }))}
          </span>
        </div>
        <button
          type="button"
          className="linkbtn"
          aria-expanded={showNote}
          aria-controls={noteId}
          onClick={() => setShowNote((v) => !v)}
        >
          {t("detailsToggle")}
        </button>
      </div>

      {cur.posts === 0 ? (
        <p className="empty" style={{ margin: 0 }}>
          {t("empty")}
        </p>
      ) : (
        <div className="hm-ai-grid">
          {tracks.map((item) => (
            <div className="hm-ai-item" key={item.key} title={item.hint}>
              <div className="hm-ai-row">
                <span className="hm-ai-label">{item.label}</span>
                <span className="hm-ai-val">
                  {fmt(item.value)}
                  <em>{item.shareText}</em>
                </span>
              </div>
              <div
                className="hm-ai-track"
                role="img"
                aria-label={`${item.label}: ${fmt(item.value)} (${item.shareText})`}
              >
                <span className={item.tone} style={{ width: pctWidth(item.value, cur.posts) }} />
              </div>
            </div>
          ))}
        </div>
      )}

      {showNote && (
        <div id={noteId} className="hm-ai-note">
          {note} {keepUnits(t("overlapNote"))}
        </div>
      )}
    </div>
  );
}
