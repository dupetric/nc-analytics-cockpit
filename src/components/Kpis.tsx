"use client";

import type { Kpi } from "@/lib/report/schema";
import { fmt } from "./format";
import { useTweenedNumber } from "./motion";

function Value({ value }: { value: number }) {
  return <>{fmt(useTweenedNumber(value))}</>;
}

export function Kpis({ kpis }: { kpis: Kpi[] }) {
  return (
    <div className="kpis" data-n={kpis.length} style={{ "--kpi-cols": kpis.length } as React.CSSProperties}>
      {kpis.map((k) => (
        <div key={k.label} className={`kpi ${k.status}`}>
          <div className="l">{k.label}</div>
          <div className="v">
            <Value value={k.value} />
            {k.suffix && <em> {k.suffix}</em>}
          </div>
          {k.hint && (
            // key forces a soft fade-in when the text changes with the time range
            <div className="t swap" key={`${k.hint.pre}${k.hint.bold}${k.hint.post}`}>
              {k.hint.pre}
              {k.hint.pre && k.hint.bold && " "}
              {k.hint.bold && <b>{k.hint.bold}</b>}
              {(k.hint.pre || k.hint.bold) && k.hint.post && " "}
              {k.hint.post}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
