"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { fmt } from "@/components/format";

/**
 * "Source files" of the Source Data page: the uploaded files, each with the cube
 * it feeds, the size of the last import and its actions (column mapping, delete).
 */

export type SourceFileRow = {
  id: string;
  name: string;
  kind: "csv" | "api";
  url?: string;
  cubeId?: string;
  cubeLabel?: string;
  rows: number;
  columns: number;
  importedAt: string;
  importedBy?: string;
};

export function SourceFiles({ files, admin }: { files: SourceFileRow[]; admin: boolean }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function remove(file: SourceFileRow) {
    if (!file.cubeId) return;
    if (!window.confirm(`Datei „${file.name}“ und den Cube „${file.cubeLabel}“ endgültig löschen? Reports auf diesem Cube zeigen danach einen Fehler.`)) return;
    setBusy(file.id);
    setError(null);
    try {
      const res = await fetch(`/api/data/cubes/${file.cubeId}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(data?.error ?? "Löschen fehlgeschlagen.");
      } else router.refresh();
    } catch {
      setError("Netzwerkfehler beim Löschen.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="section-head">
        <h2>
          Source files <span className="count">{files.length}</span>
        </h2>
        {admin && (
          <div className="section-actions">
            <Link className="btn primary" href="/data/new">
              + Add file
            </Link>
          </div>
        )}
      </div>
      <div className="table-card">
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        {files.length === 0 ? (
          <p className="empty">Noch keine Datei hochgeladen.{admin ? " Über „+ Add file“ lädst du eine CSV-Datei hoch und ordnest ihre Spalten zu." : ""}</p>
        ) : (
          <div className="tablewrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>File</th>
                  <th>Cube</th>
                  <th className="n">Rows</th>
                  <th className="n">Columns</th>
                  <th>Last import</th>
                  <th className="row-actions" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {files.map((f) => (
                  <tr key={f.id}>
                    <td>
                      <span className="sd-src-name">
                        <b>{f.name}</b>
                        <span className={f.kind === "api" ? "pill-tag brand" : "pill-tag"}>{f.kind === "api" ? "API" : "CSV"}</span>
                      </span>
                      {f.kind === "api" && f.url && (
                        <div className="sd-src-url">
                          <a href={f.url} target="_blank" rel="noreferrer">
                            {f.url}
                          </a>
                        </div>
                      )}
                    </td>
                    <td>{f.cubeLabel ?? "–"}</td>
                    <td className="n">{fmt(f.rows)}</td>
                    <td className="n">{f.columns}</td>
                    <td>
                      {f.importedAt}
                      {f.importedBy ? ` · ${f.importedBy}` : ""}
                    </td>
                    <td className="row-actions">
                      {f.cubeId && (
                        <Link className="btn small" href={`/data/${f.cubeId}`}>
                          {admin ? "Edit mapping" : "View mapping"}
                        </Link>
                      )}
                      {admin && f.cubeId && (
                        <button type="button" className="btn small danger" disabled={busy === f.id} onClick={() => void remove(f)}>
                          Delete
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
