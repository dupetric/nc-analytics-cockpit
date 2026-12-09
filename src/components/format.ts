const nf = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const UNIT_SPACE = /(\d) (?=(?:[%‰€]|(?:h|min|ms|s|d|EUR|KB|MB|GB|TB)\b))/g;
const KW_SPACE = /\b(KW) (?=\d)/g;

/** German number format: 2,9 · 1.532 */
export function fmt(n: number): string {
  return nf.format(n);
}

/** Keeps numbers glued to their following unit (e.g. "19,9 %", "4 h", "KW 38") across line wraps. */
export function keepUnits(text: string): string {
  return text.replace(UNIT_SPACE, "$1\u00A0").replace(KW_SPACE, "$1\u00A0");
}
