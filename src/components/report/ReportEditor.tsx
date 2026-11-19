"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import type { EditorReportDef as Def } from "@/lib/report/editor/store";
import { BLOCK_GROUPS, BLOCK_BY_KEY, REPORT_BLOCKS } from "@/lib/report/editor/blocks";
import { TEAM_LABEL, type Team } from "@/lib/teams";

type SaveState = {
  title: string;
  description: string;
  mdx: string;
  team: Team;
  status: "draft" | "published";
};

type StatusMsg = { kind: "ok" | "err"; text: string } | null;

const EMPTY_REVISION = "__current__";

/** Holds the editor state and talks to PUT /api/reports/[slug]. */
export function ReportEditor({ def: initial, editableTeams }: { def: Def; editableTeams: Team[] }) {
  const [form, setForm] = useState<SaveState>({
    title: initial.title,
    description: initial.description ?? "",
    mdx: initial.mdx,
    team: initial.team,
    status: initial.status,
  });
  const [saved, setSaved] = useState<SaveState>(form);
  const [live, setLive] = useState(true);
  const [previewKey, setPreviewKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<StatusMsg>(null);
  const [revisionChoice, setRevisionChoice] = useState(EMPTY_REVISION);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dirty =
    form.title !== saved.title ||
    form.description !== saved.description ||
    form.mdx !== saved.mdx ||
    form.team !== saved.team ||
    form.status !== saved.status;
  const isDraft = form.status === "draft";

  // Live-Vorschau (Entwürfe): speichert nach kurzer Pause automatisch als Entwurf.
  function scheduleLiveSave(next: SaveState) {
    if (!live || next.status !== "draft") return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      void save({ title: next.title, description: next.description, mdx: next.mdx, team: next.team }, "draft", { silent: true });
    }, 700);
  }

  function setMdx(mdx: string) {
    const next = { ...form, mdx };
    setForm(next);
    scheduleLiveSave(next);
  }

  async function save(
    patchBody: Pick<SaveState, "title" | "description" | "mdx" | "team"> & Partial<Pick<SaveState, "status">>,
    statusLabel: string,
    opts: { silent?: boolean } = {},
  ): Promise<boolean> {
    setBusy(true);
    if (!opts.silent) setMsg(null);
    try {
      const res = await fetch(`/api/reports/${initial.slug}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: patchBody.title,
          description: patchBody.description || undefined,
          mdx: patchBody.mdx,
          status: patchBody.status,
          team: patchBody.team,
        }),
      });
      const data = (await res.json().catch(() => null)) as { report?: { status?: "draft" | "published" }; error?: string } | null;
      if (!res.ok) {
        if (!opts.silent) setMsg({ kind: "err", text: data?.error ?? "Speichern fehlgeschlagen." });
        return false;
      }
      const nextSaved: SaveState = {
        title: patchBody.title,
        description: patchBody.description,
        mdx: patchBody.mdx,
        team: patchBody.team,
        status: data?.report?.status ?? "draft",
      };
      setSaved(nextSaved);
      setForm((f) => ({ ...f, status: nextSaved.status }));
      setPreviewKey((k) => k + 1);
      if (!opts.silent) {
        setMsg({ kind: "ok", text: `${statusLabel} · ${new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}` });
      }
      return true;
    } catch {
      if (!opts.silent) setMsg({ kind: "err", text: "Netzwerkfehler beim Speichern." });
      return false;
    } finally {
      setBusy(false);
    }
  }

  function insertBlock(key: string) {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    const block = BLOCK_BY_KEY.get(key);
    const ta = textareaRef.current;
    if (!block || !ta) return;
    const start = ta.selectionStart ?? form.mdx.length;
    const end = ta.selectionEnd ?? form.mdx.length;
    const before = form.mdx.slice(0, start);
    const after = form.mdx.slice(end);
    const sepBefore = before.length > 0 && !before.endsWith("\n\n") ? "\n\n" : "";
    const sepAfter = after.length > 0 && !after.startsWith("\n\n") ? "\n\n" : "";
    const nextMdx = before + sepBefore + block.insert.replace(/\s+$/, "") + sepAfter + after;
    setMdx(nextMdx);
    // Cursor hinter das eingefügte Snippet setzen.
    const pos = start + sepBefore.length + block.insert.replace(/\s+$/, "").length;
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(pos, pos);
    });
  }

  function restoreRevision(value: string) {
    if (value === EMPTY_REVISION) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    setMdx(value);
    setRevisionChoice(EMPTY_REVISION);
    setMsg({ kind: "ok", text: "Version geladen – jetzt speichern, um sie zu übernehmen." });
  }

  async function publish() {
    await save({ title: form.title, description: form.description, mdx: form.mdx, team: form.team, status: "published" }, isDraft ? "Veröffentlicht" : "Zurückgezogen");
  }

  async function deleteReport() {
    if (!window.confirm(`Report „${form.title}“ wirklich endgültig löschen?`)) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/reports/${initial.slug}`, { method: "DELETE" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setMsg({ kind: "err", text: data?.error ?? "Löschen fehlgeschlagen." });
        return;
      }
      window.location.href = "/reports";
    } finally {
      setBusy(false);
    }
  }

  const blocksByGroup = (group: (typeof BLOCK_GROUPS)[number]) => REPORT_BLOCKS.filter((b) => b.group === group);

  return (
    <div className="editor">
      {/* ── Kopfzeile: Metadaten + Aktionen ─────────────────────────────── */}
      <div className="editor-head">
        <div className="editor-fields">
          <input
            className="editor-title"
            value={form.title}
            onChange={(e) => {
              const next = { ...form, title: e.target.value };
              setForm(next);
              scheduleLiveSave(next);
            }}
            maxLength={160}
            aria-label="Titel"
            placeholder="Titel des Reports"
          />
          <input
            className="editor-desc"
            value={form.description}
            onChange={(e) => {
              const next = { ...form, description: e.target.value };
              setForm(next);
              scheduleLiveSave(next);
            }}
            maxLength={400}
            aria-label="Beschreibung"
            placeholder="Kurzbeschreibung (optional)"
          />
          <select
            className="editor-team"
            value={form.team}
            aria-label="Team"
            title="Team, für das dieser Report steht (Daten & Sichtbarkeit)"
            onChange={(e) => setForm({ ...form, team: e.target.value as Team })}
          >
            {editableTeams.map((t) => (
              <option key={t} value={t}>
                {TEAM_LABEL[t]}
              </option>
            ))}
          </select>
        </div>
        <div className="editor-status">
          <span className={`badge ${isDraft ? "draft" : "published"}`}>{isDraft ? "Entwurf" : "Veröffentlicht"}</span>
          {dirty && <span className="dirty-dot" title="Ungespeicherte Änderungen" />}
        </div>
        <div className="editor-actions">
          <button className="btn small" type="button" disabled={busy} onClick={() => save({ title: form.title, description: form.description, mdx: form.mdx, team: form.team }, isDraft ? "Entwurf gespeichert" : "Gespeichert")}>
            Speichern
          </button>
          <button className="btn small primary" type="button" disabled={busy} onClick={() => void publish()}>
            {isDraft ? "Veröffentlichen" : "Zurückziehen"}
          </button>
          <button className="btn small danger" type="button" disabled={busy} onClick={() => void deleteReport()}>
            Löschen
          </button>
          <Link className="btn small" href={`/reports/${initial.slug}`}>
            Ansicht
          </Link>
        </div>
      </div>

      {msg && <p className={`save-note ${msg.kind}`}>{msg.text}</p>}

      {/* ── Toolbar: Bausteine + Kennzahlen + Versionen + Live ──────────── */}
      <div className="editor-toolbar">
        <select
          aria-label="Baustein einfügen"
          value=""
          onChange={(e) => {
            if (e.target.value) insertBlock(e.target.value);
            e.target.value = "";
          }}
        >
          <option value="">＋ Baustein einfügen …</option>
          {BLOCK_GROUPS.map((group) => (
            <optgroup key={group} label={group}>
              {blocksByGroup(group).map((b) => (
                <option key={b.key} value={b.key} title={b.blurb}>
                  {b.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        <label className="live-toggle">
          <input type="checkbox" checked={live} disabled={!isDraft} onChange={(e) => setLive(e.target.checked)} />
          Live-Vorschau{!isDraft ? " (nur Entwürfe)" : ""}
        </label>

        <button className="btn small" type="button" onClick={() => setPreviewKey((k) => k + 1)}>
          Vorschau aktualisieren
        </button>

        <select aria-label="Version wiederherstellen" value={revisionChoice} onChange={(e) => restoreRevision(e.target.value)}>
          <option value={EMPTY_REVISION}>Version wiederherstellen …</option>
          <option value={form.mdx}>Aktueller Stand</option>
          {initial.revisions.map((r, i) => (
            <option key={i} value={r.mdx}>
              {new Date(r.at).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })} · gespeichert von {r.by}
            </option>
          ))}
        </select>
      </div>

      {/* ── Quelltext links, Live-Vorschau rechts ───────────────────────── */}
      <div className="editor-split">
        <div className="editor-source">
          <div className="editor-pane-label">MDX-Quelltext</div>
          <textarea
            ref={textareaRef}
            className="mdx-textarea"
            value={form.mdx}
            onChange={(e) => setMdx(e.target.value)}
            spellCheck={false}
            onKeyDown={(e) => {
              // Tab fügt zwei Leerzeichen ein statt den Fokus zu verlassen.
              if (e.key === "Tab") {
                e.preventDefault();
                const ta = e.currentTarget;
                const start = ta.selectionStart;
                setMdx(form.mdx.slice(0, start) + "  " + form.mdx.slice(ta.selectionEnd));
                requestAnimationFrame(() => ta.setSelectionRange(start + 2, start + 2));
              }
            }}
            aria-label="MDX-Quelltext des Reports"
          />
        </div>

        <div className="editor-preview">
          <div className="editor-pane-label">Vorschau (letzter gespeicherter Stand)</div>
          <iframe
            key={previewKey}
            src={`/preview/${initial.slug}?v=${previewKey}`}
            title="Vorschau des Reports"
            className="editor-preview-frame"
          />
        </div>
      </div>
    </div>
  );
}
