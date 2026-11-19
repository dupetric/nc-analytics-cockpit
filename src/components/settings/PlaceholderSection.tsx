"use client";

type Props = { title: string; text: string; repoUrl?: string };

export function PlaceholderSection({ title, text, repoUrl }: Props) {
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">{title}</div>
        <p className="hint-text">{text}</p>
        {repoUrl && (
          <p className="hint-text">
            Siehe <a href={`${repoUrl}/issues/7`}>Issue #7</a> im Backlog.
          </p>
        )}
      </div>
    </section>
  );
}
