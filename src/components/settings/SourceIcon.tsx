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
};

export function SourceIcon({ kind, className }: { kind: SourceKind; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {PATHS[kind] ?? PATHS.csv}
    </svg>
  );
}
