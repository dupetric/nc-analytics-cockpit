"use client";

export function AboutSection() {
  return (
    <section className="settings-section">
      <div className="admin-card">
        <div className="card-title">netcup Analytics Cockpit</div>
        <p className="hint-text">
          Internes Analytics-Cockpit für die Teamleads des Kundensupports (Basic &amp; Technical).
          Einfacher Login ohne ADFS (AUTH_MODE=local), Rollen je Team, Subteams und die
          Einstellungsseite sind als erste Ausbaustufe umgesetzt.
        </p>
        <p className="hint-text">
          <a href="https://github.com/dupetric/nc-analytics-cockpit">Repository</a> ·{" "}
          <a href="https://github.com/dupetric/nc-analytics-cockpit/issues">Issues &amp; Backlog</a>
        </p>
      </div>
    </section>
  );
}
