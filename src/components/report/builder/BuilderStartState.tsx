"use client";

import { useTranslations } from "next-intl";
import { ChartIcon } from "@/components/report/ChartIcon";
import { TEMPLATES } from "./model";

export function TemplateGrid({ onPick }: { onPick: (tpl: (typeof TEMPLATES)[number]) => void }) {
  return (
    <div className="rb-templates">
      {TEMPLATES.map((tpl) => (
        <button key={tpl.title} type="button" className="rb-template" onClick={() => onPick(tpl)}>
          <ChartIcon kind={tpl.analysis.chart} />
          <b>{tpl.title}</b>
          <small>{tpl.text}</small>
        </button>
      ))}
    </div>
  );
}

export function SourceOnlyNotice({
  onOpenSource,
  onPickTemplate,
}: {
  onOpenSource: () => void;
  onPickTemplate: (tpl: (typeof TEMPLATES)[number]) => void;
}) {
  const t = useTranslations("reportBuilder.builder");
  return (
    <div className="rb">
      <div className="card rb-notice">
        <h3>{t("sourceNotice")}</h3>
        <div className="rb-notice-actions">
          <button type="button" className="btn small primary" onClick={onOpenSource}>
            {t("openSource")}
          </button>
        </div>
        <p className="empty">{t("newFromTemplate")}</p>
        <TemplateGrid onPick={onPickTemplate} />
      </div>
    </div>
  );
}
