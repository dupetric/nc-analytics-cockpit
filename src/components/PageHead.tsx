import Link from "next/link";

/**
 * Head of an Analyze page (see docs/ui-redesign.md): an optional back link, the
 * page title, one sentence on what the page is for, and the page's actions on
 * the right (at most one `.btn.primary`). Server and client components can use it.
 */
export function PageHead({
  title,
  lede,
  back,
  actions,
  className,
}: {
  title: React.ReactNode;
  /** One sentence in plain words: what the reader does on this page. May be rendered Markdown. */
  lede?: React.ReactNode;
  back?: { href: string; label: string };
  actions?: React.ReactNode;
  /** Extra classes on the header, e.g. `print-hide`. */
  className?: string;
}) {
  return (
    <header className={className ? `page-head ${className}` : "page-head"}>
      <div className="page-head-text">
        {back && (
          <Link className="back-link" href={back.href}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M15 18l-6-6 6-6" />
            </svg>
            {back.label}
          </Link>
        )}
        <h1>{title}</h1>
        {/* a div, not a p: the lede may be rendered Markdown with block elements */}
        {lede && <div className="page-lede">{lede}</div>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </header>
  );
}
