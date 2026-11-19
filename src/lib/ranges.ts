export const RANGES = ["day", "7d", "30d"] as const;
export type Range = (typeof RANGES)[number];
export const RANGE_LABEL: Record<Range, string> = { day: "Letzter Werktag", "7d": "7 Tage", "30d": "30 Tage" };
