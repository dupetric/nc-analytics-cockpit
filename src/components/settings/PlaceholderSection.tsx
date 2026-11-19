"use client";

export function PlaceholderSection({ title, text }: { title: string; text: string }) {
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">{title}</div>
        <p className="hint-text">{text}</p>
        <p className="hint-text">
          Siehe <a href="https://github.com/dupetric/nc-analytics-cockpit/issues/7">Issue #7</a> im
          Backlog.
        </p>
      </div>
    </section>
  );
}
