import type { PlacedTile } from "@/lib/dashboard/store";

/**
 * The layout of a dashboard in small: one box per tile, at its place on the
 * 12-column grid. `children` fills a box (the mini chart of its report); without
 * it the boxes stay empty. Rendered on the server and in the browser.
 */
export function DashboardThumb({ placed, children }: { placed: PlacedTile[]; children?: (t: PlacedTile) => React.ReactNode }) {
  const rows = Math.max(4, ...placed.map((t) => t.y + t.h));
  return (
    <div className="db-thumb" aria-hidden="true" style={{ gridTemplateRows: `repeat(${rows}, 1fr)` }}>
      {placed.map((t) => (
        <span key={t.id} style={{ gridColumn: `${t.x + 1} / span ${t.w}`, gridRow: `${t.y + 1} / span ${t.h}` }}>
          {children?.(t)}
        </span>
      ))}
    </div>
  );
}
