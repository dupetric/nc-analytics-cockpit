"use client";

/** How a list page shows its entries: one row each, or tiles. */
export type View = "list" | "grid";

/** The "list | tiles" switch of the Reports and the Dashboards page. */
export function ViewSwitch({ view, onChange }: { view: View; onChange: (next: View) => void }) {
  return (
    <div className="rl-tabs rl-view" role="radiogroup" aria-label="Ansicht">
      <button type="button" role="radio" aria-checked={view === "list"} title="Liste" aria-label="Liste" onClick={() => onChange("list")}>
        <svg viewBox="0 0 24 24" className="rb-icon" aria-hidden="true">
          <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
        </svg>
      </button>
      <button type="button" role="radio" aria-checked={view === "grid"} title="Kacheln" aria-label="Kacheln" onClick={() => onChange("grid")}>
        <svg viewBox="0 0 24 24" className="rb-icon" aria-hidden="true">
          <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />
        </svg>
      </button>
    </div>
  );
}
