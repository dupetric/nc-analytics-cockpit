"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { TEAM_LABEL } from "@/lib/teams";
import type { ReportCard as ReportCardData } from "@/lib/report/reader";

type CardMode = "normal" | "rename" | "confirm";

/**
 * A report card on `/reports` – the management surface for editor-source reports.
 *
 * The card is a plain `<div>` (no interactive element may be nested inside an
 * anchor): the title is the link (draft → editor, published → public view), and
 * for reports the user may edit, an action bar offers
 * Umbenennen / Löschen (two-step German confirmation) / Veröffentlichen /
 * Zurückziehen directly on the card – no editor round-trip. VCS cards and
 * non-editable cards render without the action bar (plain link, as before).
 */
export function ReportCard({ report }: { report: ReportCardData }) {
  const router = useRouter();
  const [mode, setMode] = useState<CardMode>("normal");
  const [title, setTitle] = useState(report.title);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  /** Guards against overlapping requests (double clicks, Enter + blur). */
  const opRef = useRef(false);
  const titleLinkRef = useRef<HTMLAnchorElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  /** Focus the title link once the card has left rename mode (link renders after the state update). */
  const focusLinkRef = useRef(false);

  const isDraft = report.status === "draft";
  const href = isDraft ? `/reports/editor/${report.slug}` : `/reports/${report.slug}`;
  const showActions = report.source === "editor" && report.editable;

  // After router.refresh() the server props change (new title, section move);
  // the local state follows the props and exits rename/confirm mode.
  useEffect(() => {
    setTitle(report.title);
    setMode("normal");
    setErr(null);
  }, [report.title, report.slug]);

  // Entering rename/confirm hands focus to the input / "Abbrechen" button;
  // leaving rename returns focus to the title link (spec).
  useEffect(() => {
    if (mode === "rename") renameInputRef.current?.focus();
    else if (mode === "confirm") cancelBtnRef.current?.focus();
    else if (focusLinkRef.current) {
      focusLinkRef.current = false;
      titleLinkRef.current?.focus();
    }
  }, [mode]);

  function exitRename() {
    setMode("normal");
    focusLinkRef.current = true;
  }

  function startRename() {
    if (opRef.current) return;
    setErr(null);
    setTitle(report.title);
    setMode("rename");
  }

  function onRenameBlur() {
    if (opRef.current || mode !== "rename") return;
    exitRename();
  }

  async function saveTitle() {
    if (opRef.current) return;
    const next = title.trim();
    if (next === report.title) {
      exitRename(); // unchanged – no request
      return;
    }
    opRef.current = true;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`/api/reports/${report.slug}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: next }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setErr(data?.error ?? "Ungültige Eingabe.");
        exitRename();
        return;
      }
      setMode("normal"); // the refresh effect re-syncs the title from props
      router.refresh();
    } catch {
      setErr("Netzwerkfehler beim Speichern.");
      exitRename();
    } finally {
      opRef.current = false;
      setBusy(false);
    }
  }

  function startConfirmDelete() {
    if (opRef.current) return;
    setErr(null);
    setMode("confirm");
  }

  /** Focus leaving the card entirely cancels the confirmation (no request). */
  function onConfirmBlur(e: React.FocusEvent<HTMLDivElement>) {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    setMode("normal");
  }

  async function confirmDelete() {
    if (opRef.current) return;
    opRef.current = true;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`/api/reports/${report.slug}`, { method: "DELETE" });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setErr(data?.error ?? "Report konnte nicht gelöscht werden.");
        setMode("normal");
        return;
      }
      setMode("normal");
      router.refresh();
    } catch {
      setErr("Netzwerkfehler beim Löschen.");
      setMode("normal");
    } finally {
      opRef.current = false;
      setBusy(false);
    }
  }

  async function setStatus(status: "published" | "draft") {
    if (opRef.current) return;
    const action = status === "published" ? "Veröffentlichen" : "Zurückziehen";
    opRef.current = true;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`/api/reports/${report.slug}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setErr(data?.error ?? `${action} fehlgeschlagen.`);
        return;
      }
      setMode("normal");
      router.refresh(); // the card moves between sections server-side
    } catch {
      setErr(`Netzwerkfehler beim ${action}.`);
    } finally {
      opRef.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="report-card">
      <span className="team">
        {report.editable && (
          <span className="report-edit-badge" title="Diesen Report im Editor öffnen">
            ✎
          </span>
        )}
        {TEAM_LABEL[report.team]}
        {isDraft && <span className="badge draft">Entwurf</span>}
      </span>
      <h3>
        {mode === "rename" ? (
          <input
            ref={renameInputRef}
            className="report-card-rename-input"
            type="text"
            aria-label="Titel ändern"
            value={title}
            size={Math.max(10, title.length)}
            maxLength={160}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void saveTitle();
              } else if (e.key === "Escape") {
                e.preventDefault();
                exitRename();
              }
            }}
            onBlur={onRenameBlur}
          />
        ) : (
          <a href={href} ref={titleLinkRef}>
            {report.title}
          </a>
        )}
      </h3>
      {report.description && <p>{report.description}</p>}
      <span className="meta">
        {report.source === "editor" ? "Editor-Report" : "VCS-Report"}
        {report.ownerName ? <span className="owner">· {report.ownerName}</span> : null}
      </span>
      {showActions &&
        (mode === "confirm" ? (
          <div className="report-card-actions-confirm" onBlur={onConfirmBlur}>
            <span className="report-card-actions-confirm-text">
              Report wirklich löschen? Das kann nicht rückgängig gemacht werden.
            </span>
            <div className="report-card-actions-confirm-buttons">
              <button
                type="button"
                className="report-card-actions-btn report-card-actions-solid"
                disabled={busy}
                onClick={() => void confirmDelete()}
              >
                {busy ? "Wird gelöscht …" : "Ja, löschen"}
              </button>
              <button
                type="button"
                className="report-card-actions-btn"
                ref={cancelBtnRef}
                onClick={() => setMode("normal")}
              >
                Abbrechen
              </button>
            </div>
          </div>
        ) : (
          <div className="report-card-actions">
            <button
              type="button"
              className="report-card-actions-btn"
              aria-label="Titel ändern"
              disabled={busy}
              onClick={startRename}
            >
              ✎
            </button>
            <button
              type="button"
              className="report-card-actions-btn report-card-actions-destructive"
              aria-label="Report löschen"
              disabled={busy}
              onClick={startConfirmDelete}
            >
              ✕
            </button>
            {isDraft ? (
              <button
                type="button"
                className="report-card-actions-btn"
                aria-label="Report veröffentlichen"
                disabled={busy}
                onClick={() => void setStatus("published")}
              >
                {busy ? "Wird veröffentlicht …" : "Veröffentlichen"}
              </button>
            ) : (
              <button
                type="button"
                className="report-card-actions-btn"
                aria-label="Report zurückziehen"
                disabled={busy}
                onClick={() => void setStatus("draft")}
              >
                {busy ? "Wird zurückgezogen …" : "Zurückziehen"}
              </button>
            )}
          </div>
        ))}
      {err && (
        <span role="alert" className="report-card-actions-error">
          {err}
        </span>
      )}
    </div>
  );
}
