/**
 * Bar ends: the rounded corners always sit at the outer end of a bar, away from
 * zero. ECharts applies `borderRadius` to the drawn rectangle, so a negative bar
 * with the radius of a positive one would be rounded at zero and flat at its end.
 * Hence the radius (and the label side) is set per value.
 */
const R = 4;

export function barRadius(value: number | null | undefined, horizontal: boolean): number[] {
  const negative = typeof value === "number" && value < 0;
  if (horizontal) return negative ? [R, 0, 0, R] : [0, R, R, 0];
  return negative ? [0, 0, R, R] : [R, R, 0, 0];
}

/** Where a data label goes: beyond the end of the bar. */
export function barLabelSide(value: number | null | undefined, horizontal: boolean): "top" | "bottom" | "left" | "right" {
  const negative = typeof value === "number" && value < 0;
  return horizontal ? (negative ? "left" : "right") : negative ? "bottom" : "top";
}

/** Bar data with the radius (and optionally the label side) per value; null/"-" stay gaps. */
export function barData<T extends number | null | undefined | "-">(values: T[], horizontal: boolean, labels = false) {
  return values.map((v) =>
    typeof v === "number" ? { value: v, itemStyle: { borderRadius: barRadius(v, horizontal) }, ...(labels ? { label: { position: barLabelSide(v, horizontal) } } : {}) } : v,
  );
}
