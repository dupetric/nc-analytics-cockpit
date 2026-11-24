import type { ChartKind } from "@/lib/report/editor/builder/spec";

const PATHS: Record<ChartKind | "text", React.ReactNode> = {
  table: <path d="M3 5h18v14H3zM3 10h18M3 15h18M9 5v14" />,
  bar: <path d="M5 20V10M10 20V4M15 20v-8M20 20v-5" />,
  hbar: <path d="M4 5h10M4 10h16M4 15h8M4 20h13" />,
  stacked: <path d="M6 20V11M6 8V5M12 20v-6M12 11V7M18 20v-4M18 13V9" />,
  line: <path d="M3 17l5-6 4 3 4-8 5 5" />,
  area: <path d="M3 19v-4l5-5 4 3 4-7 5 5v8z" />,
  pie: <path d="M12 3a9 9 0 1 0 9 9h-9zM14 3v7h7" />,
  kpi: <path d="M4 7h16v10H4zM8 14v-4M12 14v-2M16 14v-3" />,
  // axes with a few loose points
  scatter: <path d="M4 4v16h16M8.5 15.5h.01M11 10.5h.01M14.5 13h.01M16 7.5h.01M19 10h.01" />,
  // a line with the range selector below it
  timeline: <path d="M3 12l4-4 4 3 4-6 6 5M3 19h18M8 17v4M16 17v4" />,
  // dial with a needle
  gauge: <path d="M4 17a8 8 0 0 1 16 0M12 17l4-5.5M12 17h.01" />,
  // web with a data shape inside
  radar: <path d="M12 3l8.5 6.2-3.2 10H6.7l-3.2-10zM12 8l4 3-1.5 4.5h-5L8 11z" />,
  // a report written as text with several blocks
  text: <path d="M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7" />,
};

/** Small line icon for a kind of chart; "text" stands for a hand-written report. */
export function ChartIcon({ kind }: { kind: ChartKind | "text" }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      {PATHS[kind]}
    </svg>
  );
}
