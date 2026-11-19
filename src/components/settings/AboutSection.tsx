"use client";

type Props = { brandName?: string; repoUrl?: string };

export function AboutSection({ brandName = "Analytics Cockpit", repoUrl }: Props) {
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">{brandName}</div>
        <p className="hint-text">
          Internes Analytics-Cockpit für die Teamleads des Kundensupports (Basic &amp; Technical).
          Einfacher Login ohne ADFS (AUTH_MODE=local), Rollen je Team, Subteams, API/MCP und die
          Einstellungsseite sind als erste Ausbaustufe umgesetzt.
        </p>
        {repoUrl && (
          <p className="hint-text">
            <a href={repoUrl}>Repository</a> · <a href={`${repoUrl}/issues`}>Issues &amp; Backlog</a>
          </p>
        )}
      </div>
    </section>
  );
}
