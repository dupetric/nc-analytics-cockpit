import type { SourceKind } from "@/lib/source-types";

const PATHS: Record<SourceKind, React.ReactNode> = {
  tidi: (
    <>
      <path d="M20 12 12 4H5a1 1 0 0 0-1 1v7l8 8z" />
      <circle cx="9" cy="9" r="1.4" />
    </>
  ),
  api: (
    <>
      <path d="M8 3H6a2 2 0 0 0-2 2v6L2 12l2 2v6a2 2 0 0 0 2 2h2" />
      <path d="M16 3h2a2 2 0 0 1 2 2v6l2 2-2 2v6a2 2 0 0 1-2 2h-2" />
      <path d="M12 2v20" />
    </>
  ),
  mcp: (
    <>
      <path d="m12 3 9 5-9 5-9-5z" />
      <path d="m3 13 9 5 9-5" />
      <path d="m3 17 9 5 9-5" />
    </>
  ),
  jira: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M8 5v14M16 5v14" />
    </>
  ),
  excel: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="M3 9h18M3 15h18M9 3v18M15 3v18" />
    </>
  ),
  csv: (
    <>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M9 13h6M9 17h6" />
    </>
  ),
  sql: (
    <>
      <ellipse cx="12" cy="5" rx="8" ry="3" />
      <path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
      <path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
    </>
  ),
  db: (
    <>
      <ellipse cx="12" cy="5" rx="7.5" ry="2.8" />
      <path d="M4.5 5v14c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8V5" />
      <path d="M4.5 10c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8" />
      <path d="M4.5 15c0 1.55 3.36 2.8 7.5 2.8s7.5-1.25 7.5-2.8" />
    </>
  ),
};

const ANEXIA_PATHS: Record<SourceKind, React.ReactNode> = {
  api: (
    <>
      <path d="M37.6242 21.9133L26.1441 15.2845L14.6641 21.9133V35.1615L26.1441 41.7904L37.6242 35.1615V21.9133Z" />
      <path d="M73.3371 21.9133L61.857 15.2845L50.377 21.9133V35.1615L61.857 41.7904L73.3371 35.1615V21.9133Z" />
      <path d="M55.4757 66.0866V52.8384L43.9957 46.2095L32.5156 52.8384V66.0866L43.9957 72.7154L55.4757 66.0866Z" />
      <circle cx="43.996" cy="28.5424" r="2.26" fill="currentColor" stroke="none" />
      <circle cx="35.0702" cy="43.9999" r="2.26" fill="currentColor" stroke="none" />
      <circle cx="52.9316" cy="43.9999" r="2.26" fill="currentColor" stroke="none" />
    </>
  ),
  mcp: (
    <>
      <circle cx="43.7958" cy="29.4932" r="2.26" fill="currentColor" stroke="none" />
      <path d="M21.5117 25.9981V32.9572L43.7939 45.2763L66.086 32.9572V25.9981L43.7939 13.6889L21.5117 25.9981Z" />
      <path d="M43.7939 45.276L28.2777 36.6981L21.5117 40.4392V47.4081L43.7939 59.7173L66.086 47.4081V40.4392L59.32 36.6981L43.7939 45.276Z" />
      <path d="M59.32 51.1402L43.7939 59.7181L28.2777 51.1402L21.5117 54.8813V61.8503L43.7939 74.1595L66.086 61.8503V54.8813L59.32 51.1402Z" />
    </>
  ),
  jira: (
    <>
      <path d="M56.0597 14.4619H31.9324L14.875 31.5266V55.6508L31.9324 72.706H56.0597L73.1267 55.6508V31.5266L56.0597 14.4619Z" />
      <path d="M37.9591 14.701L27.1582 34.9033V53.336L37.9591 73.5382" />
      <path d="M50.1172 73.5382L60.918 53.336V34.9033L50.1172 14.701" />
      <path d="M43.9961 14.4619V72.706" />
      <path d="M14.875 43.5887H73.1267" />
    </>
  ),
  tidi: (
    <>
      <path d="M62.0289 54.1681H25.9719L13.7266 65.8284V74.2364H74.2743V54.2637L62.0289 54.1681Z" />
      <circle cx="66.3241" cy="64.2024" r="2.26" fill="currentColor" stroke="none" />
      <path d="M62.0289 34.0425H25.9719L13.7266 45.7028V54.1204H74.2743V34.1477L62.0289 34.0425Z" />
      <circle cx="66.3241" cy="44.0861" r="2.26" fill="currentColor" stroke="none" />
      <path d="M62.0247 13.7636H25.9752L13.7324 25.5378V34.0376H74.2675V13.8602L62.0247 13.7636Z" />
      <circle cx="66.3241" cy="23.7979" r="2.26" fill="currentColor" stroke="none" />
    </>
  ),
  excel: (
    <>
      <path d="M15 15H61L73 27V73H15V15Z" />
      <path d="M15 34H73" />
      <path d="M15 53.5H73" />
      <path d="M35 15V73" />
      <path d="M54 15V73" />
      <circle cx="25" cy="24.5" r="2.26" fill="currentColor" stroke="none" />
    </>
  ),
  csv: (
    <>
      <path d="M56.9571 74.0068H51.925H19.0825H7.92773V13.993H61.7214V27.6143" />
      <path d="M63.7118 73.9973H32.7252H19.791L31.3572 27.6143H72.9915L80.0709 36.0798L70.6189 73.9973H63.7118Z" />
      <circle cx="49.9355" cy="50.8107" r="2.26" fill="currentColor" stroke="none" />
    </>
  ),
  sql: (
    <>
      <path d="M16 25.5L44 13.5L72 25.5V62.5L44 74.5L16 62.5V25.5Z" />
      <path d="M16 25.5L44 37.5L72 25.5" />
      <path d="M16 44L44 56L72 44" />
      <circle cx="44" cy="25.5" r="2.26" fill="currentColor" stroke="none" />
    </>
  ),
  db: (
    <>
      <ellipse cx="44" cy="23" rx="26" ry="9" />
      <path d="M18 23V65C18 70 29.6 74 44 74C58.4 74 70 70 70 65V23" />
      <path d="M18 37C18 42 29.6 46 44 46C58.4 46 70 42 70 37" />
      <path d="M18 51C18 56 29.6 60 44 60C58.4 60 70 56 70 51" />
      <circle cx="58" cy="23" r="2.26" fill="currentColor" stroke="none" />
    </>
  ),
};

export function SourceIcon({ kind, className }: { kind: SourceKind; className?: string }) {
  const base = className ? `${className} ` : "";
  return (
    <>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`${base}src-icon-default`}
        aria-hidden="true"
      >
        {PATHS[kind] ?? PATHS.csv}
      </svg>
      <svg
        viewBox="0 0 88 88"
        fill="none"
        stroke="currentColor"
        strokeWidth="4.2"
        strokeMiterlimit="10"
        strokeLinecap="butt"
        className={`${base}src-icon-anexia`}
        aria-hidden="true"
      >
        {ANEXIA_PATHS[kind] ?? ANEXIA_PATHS.csv}
      </svg>
    </>
  );
}
