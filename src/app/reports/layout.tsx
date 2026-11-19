import type { Metadata } from "next";
import Link from "next/link";
import "./reports.css";

export const metadata: Metadata = {
  title: "Berichte · netcup Analytics Cockpit",
  description: "Selbst erstellte MDX-Berichte mit Kennzahlen, Charts und Tabellen",
};

/** Shared shell for the report list and single reports (same layout rules as the dashboard). */
export default function ReportsLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="app">
      <nav className="side" aria-label="Bereiche">
        <div className="brand">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/netcup-logo.png" alt="netcup" />
          <div>
            <b>netcup Analytics</b>
            <small>Berichte</small>
          </div>
        </div>
        <div className="navlinks">
          <Link href="/">Überblick</Link>
          <Link href="/reports" data-active="true" aria-current="location">
            Berichte
          </Link>
        </div>
        <div className="navfoot">
          <form method="post" action="/api/auth/logout">
            <button className="linkbtn" type="submit">
              Abmelden
            </button>
          </form>
        </div>
      </nav>
      <main>{children}</main>
    </div>
  );
}
