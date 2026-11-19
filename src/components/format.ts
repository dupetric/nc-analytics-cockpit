const nf = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });

/** German number format: 2,9 · 1.532 */
export function fmt(n: number): string {
  return nf.format(n);
}
