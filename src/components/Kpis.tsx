"use client";

import { useLayoutEffect, useRef, useState } from "react";
import type { Kpi } from "@/lib/report/schema";
import { fmt, keepUnits } from "./format";
import { useTweenedNumber } from "./motion";

/**
 * Distributes `count` tiles across balanced rows of at most `maxCols` tiles so
 * every row fills the full width without leaving a narrow orphan (e.g. 5 tiles:
 * 5, 3 + 2, or 2 + 2 + 1 full-width on phones). Returns each tile's row size.
 */
export function balancedRowCols(count: number, maxCols: number): number[] {
  if (count <= 0) return [];
  const cap = Math.max(1, maxCols);
  const rows = Math.ceil(count / cap);
  const base = Math.floor(count / rows);
  const extra = count % rows;
  const perItem: number[] = [];
  for (let r = 0; r < rows; r++) {
    const size = r < extra ? base + 1 : base;
    for (let j = 0; j < size; j++) perItem.push(size);
  }
  return perItem;
}

/**
 * Observes a flex container of KPI tiles and returns the balanced row size per
 * tile for its live width (null before first measurement so SSR stays stable).
 */
export function useBalancedRows(count: number): [React.RefObject<HTMLDivElement | null>, number[] | null] {
  const ref = useRef<HTMLDivElement>(null);
  const [maxCols, setMaxCols] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w <= 0) return;
      const gap = parseFloat(getComputedStyle(el).columnGap) || 16;
      // On phones (<= 480px) tile padding shrinks to 16px, so two tiles fit comfortably at 360px.
      const minTile = w <= 480 ? 144 : 176;
      const cols = Math.max(1, Math.floor((w + gap) / (minTile + gap)));
      setMaxCols((prev) => (prev === cols ? prev : cols));
    };
    measure();
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    });
    ro.observe(el);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [count]);

  return [ref, maxCols === null ? null : balancedRowCols(count, maxCols)];
}

function Value({ value }: { value: number }) {
  return <>{fmt(useTweenedNumber(value))}</>;
}

export function Kpis({ kpis }: { kpis: Kpi[] }) {
  const [ref, spans] = useBalancedRows(kpis.length);
  if (kpis.length === 0) return null;
  return (
    <div ref={ref} className="kpis" data-n={kpis.length} style={{ "--kpi-cols": kpis.length } as React.CSSProperties}>
      {kpis.map((k, i) => (
        <div
          key={`${k.label}-${i}`}
          className={`kpi ${k.status}`}
          style={spans ? ({ "--kpi-span": spans[i] } as React.CSSProperties) : undefined}
        >
          <div className="l">{keepUnits(k.label)}</div>
          <div className="v">
            <Value value={k.value} />
            {k.suffix && <em>{"\u00A0"}{keepUnits(k.suffix)}</em>}
          </div>
          {k.hint && (
            // key forces a soft fade-in when the text changes with the time range
            <div className="t swap" key={`${k.hint.pre}${k.hint.bold}${k.hint.post}`}>
              {k.hint.pre && keepUnits(k.hint.pre)}
              {k.hint.pre && k.hint.bold && " "}
              {k.hint.bold && <b>{keepUnits(k.hint.bold)}</b>}
              {(k.hint.pre || k.hint.bold) && k.hint.post && " "}
              {k.hint.post && keepUnits(k.hint.post)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
