/**
 * Line icons of the report editor, drawn like `ChartIcon` (24 px grid, stroke only,
 * colored by the text color). They are decoration: the button around an icon
 * carries the accessible name.
 */

const PATHS = {
  cube: <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12L4 7.5M12 12v9" />,
  caret: <path d="M6 9l6 6 6-6" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  maximize: <path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5" />,
  restore: <path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5" />,
  undo: <path d="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />,
  redo: <path d="M15 14l5-5-5-5M20 9H10a6 6 0 0 0 0 12h3" />,
  note: <path d="M5 4h14v12H9l-4 4zM9 9h6M9 12h4" />,
  export: <path d="M12 4v11M7 10l5 5 5-5M5 20h14" />,
  refresh: <path d="M20 5v5h-5M4 19v-5h5M19 10a7.5 7.5 0 0 0-13.5-2.5M5 14a7.5 7.5 0 0 0 13.5 2.5" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  sliders: <path d="M4 6h16M4 12h16M4 18h16M15 3.5v5M9 9.5v5M16 15.5v5" />,
  grip: <path d="M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01" strokeWidth={2.6} />,
  dots: <path d="M12 6h.01M12 12h.01M12 18h.01" strokeWidth={2.6} />,
  dotsH: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth={2.6} />,
  bookmark: <path d="M7 4h10a1 1 0 0 1 1 1v15l-6-4-6 4V5a1 1 0 0 1 1-1z" />,
  calendar: <path d="M4 8h16M7 3v3M17 3v3M5 6h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z" />,
  search: <path d="M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4.2-4.2" />,
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="rb-icon">
      {PATHS[name]}
    </svg>
  );
}
