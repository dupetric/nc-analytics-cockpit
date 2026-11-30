"use client";

import { useState } from "react";

/**
 * Upload of a CSV file as a new cube. The file is read in the browser and
 * sent as text; the server stores it, suggests a column mapping and the mapping
 * page opens for checking.
 */
export function NewDataArea() {
  const [label, setLabel] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!file || !label.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const csv = await file.text();
      const res = await fetch("/api/data/cubes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ label, csv }) });
      const data = (await res.json().catch(() => null)) as { id?: string; error?: string } | null;
      if (!res.ok || !data?.id) {
        setError(data?.error ?? "Der Cube konnte nicht angelegt werden.");
        return;
      }
      window.location.href = `/data/${data.id}`;
    } catch {
      setError("Netzwerkfehler beim Hochladen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card dm-new" onSubmit={submit}>
      <h3>CSV-Datei hochladen</h3>
      <p className="sub">
        Eine Tabelle mit einer Zeile pro Vorgang. Die erste Zeile enthält die Spaltennamen. Trennzeichen: Semikolon, Komma oder Tabulator. Datum als
        JJJJ-MM-TT oder TT.MM.JJJJ. Höchstens 50.000 Zeilen und 8 MB.
      </p>
      <label>
        Name des Cubes
        <input className="dm-input" value={label} maxLength={80} required placeholder="z. B. Telefonie" onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label>
        Datei
        <input
          className="dm-input"
          type="file"
          accept=".csv,text/csv,text/plain"
          required
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            setFile(f);
            if (f && !label.trim()) setLabel(f.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " "));
          }}
        />
      </label>
      <p className="dm-muted">
        Nach dem Hochladen schlägt das Cockpit eine Zuordnung der Spalten vor. Du prüfst sie und speicherst; erst dann ist der Cube sinnvoll
        nutzbar. Lade keine Dateien mit Kundendaten oder Tickettexten hoch.
      </p>
      {error && (
        <p className="rb-state err" role="alert">
          {error}
        </p>
      )}
      <div>
        <button className="btn primary" type="submit" disabled={busy || !file || !label.trim()}>
          {busy ? "Wird hochgeladen …" : "Hochladen und Spalten zuordnen"}
        </button>
      </div>
    </form>
  );
}
