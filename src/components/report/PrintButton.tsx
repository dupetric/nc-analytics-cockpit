"use client";

/** Small print button – uses the browser print dialog (produces a PDF). */
export function PrintButton({ label = "Als PDF drucken" }: { label?: string }) {
  return (
    <button
      type="button"
      className="btn small"
      onClick={() => window.print()}
      title="Öffnet den Druckdialog (PDF speichern)"
    >
      {label}
    </button>
  );
}
