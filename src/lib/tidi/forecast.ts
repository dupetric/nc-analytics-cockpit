/**
 * Weekly forecast for the question field: a damped linear trend with an 80 % band.
 * Deliberately simple and explainable – the method text goes into every answer.
 */

/** Trend weight per week ahead: 0.8 means the trend fades instead of running away. */
const DAMPING = 0.8;
/** z value of an 80 % two-sided interval */
const Z80 = 1.28;

export const FORECAST_METHOD =
  "Gedämpfter linearer Trend über die abgeschlossenen Kalenderwochen (der Trend schwächt sich pro Woche um 20 % ab), Spanne = 80 %-Bereich aus den bisherigen Schwankungen um den Trend, wird nach hinten breiter.";

export type Forecast = { mid: number[]; low: number[]; high: number[]; points: number; trendPerWeek: number };

export function forecast(history: number[], horizon: number): Forecast {
  const n = history.length;
  const mean = history.reduce((a, x) => a + x, 0) / Math.max(1, n);

  // Least-squares line through (0, y0) … (n-1, yn-1)
  let slope = 0;
  let intercept = mean;
  if (n >= 2) {
    const xm = (n - 1) / 2;
    let sxy = 0;
    let sxx = 0;
    history.forEach((y, x) => {
      sxy += (x - xm) * (y - mean);
      sxx += (x - xm) ** 2;
    });
    slope = sxx ? sxy / sxx : 0;
    intercept = mean - slope * xm;
  }

  // Spread around the line; with very few points fall back to 15 % of the mean
  const residuals = history.map((y, x) => y - (intercept + slope * x));
  const sd = n >= 3 ? Math.sqrt(residuals.reduce((a, r) => a + r * r, 0) / (n - 2)) : 0.15 * mean;

  const last = intercept + slope * (n - 1);
  const mid: number[] = [];
  const low: number[] = [];
  const high: number[] = [];
  let damped = 0;
  for (let h = 1; h <= horizon; h++) {
    damped += DAMPING ** h;
    const m = Math.max(0, last + slope * damped);
    const spread = Z80 * sd * Math.sqrt(1 + h / Math.max(1, n));
    mid.push(Math.round(m));
    low.push(Math.max(0, Math.round(m - spread)));
    high.push(Math.round(m + spread));
  }
  return { mid, low, high, points: n, trendPerWeek: Math.round(slope) };
}

/**
 * The weeks a forecast may learn from: complete weeks only. Leading weeks that are far
 * below the usual level (TiDi went live mid-week, partial imports) are left out.
 */
export function usableHistory(values: (number | null)[]): number[] {
  const known = values.map((v) => v ?? 0);
  const sorted = [...known].filter((v) => v > 0).sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const first = known.findIndex((v) => v >= 0.25 * median && v > 0);
  return first < 0 ? [] : known.slice(first);
}
