"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { Team } from "@/lib/teams";
import { TEAM_LABEL } from "@/lib/teams";

/** Anlegen eines neuen Reports: Titel + Team sind Pflicht, Beschreibung optional. */
export function NewReportForm({ teams }: { teams: Team[] }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [team, setTeam] = useState<Team>(teams[0] ?? "basic");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    if (!title.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: title.trim(), description: description.trim() || undefined, team }),
      });
      const data = (await res.json().catch(() => null)) as { slug?: string; error?: string } | null;
      if (!res.ok || !data?.slug) {
        setError(data?.error ?? "Speichern fehlgeschlagen.");
        setBusy(false);
        return;
      }
      router.push(`/reports/editor/${data.slug}`);
      router.refresh();
    } catch {
      setError("Netzwerkfehler beim Speichern.");
      setBusy(false);
    }
  }

  return (
    <form className="card report-new" onSubmit={submit}>
      <label>
        Titel <span className="req">*</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} autoFocus required />
      </label>

      <label>
        Team <span className="req">*</span>
        <select value={team} onChange={(e) => setTeam(e.target.value as Team)}>
          {teams.map((t) => (
            <option key={t} value={t}>
              {TEAM_LABEL[t]}
            </option>
          ))}
        </select>
      </label>

      <label>
        Beschreibung
        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          maxLength={400}
          placeholder="Worum geht es in dem Report?"
        />
      </label>

      {error && <p className="form-error">{error}</p>}

      <div className="form-actions">
        <button className="btn primary" type="submit" disabled={busy || !title.trim()}>
          {busy ? "Wird angelegt …" : "Report anlegen"}
        </button>
      </div>
    </form>
  );
}
