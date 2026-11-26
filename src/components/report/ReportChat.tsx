"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { analysisToMdx, type Analysis } from "@/lib/report/editor/builder/spec";
import "./report-chat.css";

/**
 * The floating chat bubble of the Reports area (overview + editor): the user
 * prompts the LLM about a report. Multi-turn – every request sends the FULL
 * message history, plus the `slug` once it is known (edit mode: always).
 *
 * Contract of POST /api/reports/ai-chat:
 *   in : { messages: [{ role: "user" | "assistant", content }], slug? }
 *   out: { reply: string, analysis?: Analysis, error?: string }
 * `analysis` present = the report was (re)generated; absent = chat-only answer.
 * Errors (4xx/5xx, e.g. 502 without LLM_API_KEY) arrive as { error } in German
 * and are displayed verbatim in the bubble.
 *
 * mode "create": a response with `analysis` creates a draft (POST /api/reports,
 * title only when present), writes the analysis into it (PUT /api/reports/<slug>
 * with mdx via analysisToMdx, title/description when present), keeps the slug
 * for follow-ups, refreshes the list – and the answer carries an "Im Editor
 * öffnen" link.
 *
 * mode "edit": the slug is always sent; a response with `analysis` is handed to
 * the shell via onApply(analysis, metaPatch) (metaPatch only when title or
 * description is present). The component does NOT save – the shell's
 * auto-save persists.
 */

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  /** create mode: the slug the answer generated (editor link). */
  editorSlug?: string;
};

export type ReportChatProps =
  | { mode: "create" }
  | {
      mode: "edit";
      slug: string;
      /** The shell applies the analysis (+ title/description when present); its auto-save persists. */
      onApply: (analysis: Analysis, metaPatch?: { title?: string; description?: string }) => void;
    };

type ChatResponse = { reply?: string; analysis?: Analysis; error?: string };

/**
 * Create mode, response with `analysis`: draft first (POST /api/reports –
 * `title` only when present, team defaults server-side), then the analysis
 * (PUT /api/reports/<slug> with `mdx` + title/description when present).
 */
async function saveCreated(a: Analysis): Promise<{ slug?: string; error?: string }> {
  try {
    const res = await fetch("/api/reports", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(a.title ? { title: a.title } : {}),
    });
    const data = (await res.json().catch(() => null)) as { slug?: string; error?: string } | null;
    if (!res.ok || !data?.slug) {
      return { error: data?.error ?? "Der Report konnte nicht angelegt werden." };
    }

    const update: { mdx: string; title?: string; description?: string } = { mdx: analysisToMdx(a) };
    if (a.title) update.title = a.title;
    if (a.description) update.description = a.description;
    const res2 = await fetch(`/api/reports/${data.slug}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update),
    });
    if (!res2.ok) {
      const d2 = (await res2.json().catch(() => null)) as { error?: string } | null;
      return { error: d2?.error ?? "Die Analyse konnte nicht gespeichert werden." };
    }
    return { slug: data.slug };
  } catch {
    return { error: "Netzwerkfehler – bitte erneut versuchen." };
  }
}

export function ReportChat(props: ReportChatProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // create mode: the slug the first generated report got; follow-ups send it too
  const [createdSlug, setCreatedSlug] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const isEdit = props.mode === "edit";
  const slug = isEdit ? props.slug : createdSlug;

  const head = isEdit ? "Report per Chat anpassen" : "Neuer Report per Chat";
  const empty = isEdit
    ? "Stell eine Frage zu diesem Report oder beschreibe, wie du ihn ändern möchtest."
    : "Beschreibe, was dein Report zeigen soll – der Assistent legt ihn dir an.";
  const placeholder = isEdit ? "z. B. „Ziehe einen Zeitfilter für dieses Jahr hinzu“ …" : "z. B. „Umsatz der letzten 12 Monate, gruppiert nach Monat“ …";

  // the log follows new messages and the busy indicator
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  // Escape closes the panel (the bubble stays)
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  async function send() {
    const text = draft.trim();
    if (!text || busy) return;
    // multi-turn: this request carries the full history (and the last message is "user")
    const next: ChatMessage[] = [...messages, { role: "user", content: text }];
    setMessages(next);
    setDraft("");
    setErr(null);
    setBusy(true);
    try {
      const res = await fetch("/api/reports/ai-chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: next.map(({ role, content }) => ({ role, content })), ...(slug ? { slug } : {}) }),
      });
      const data = (await res.json().catch(() => null)) as ChatResponse | null;
      if (!res.ok) {
        // 401/403/404/400/429/502: the endpoint's German error, verbatim
        setErr(data?.error ?? "Die Anfrage ist fehlgeschlagen.");
        return;
      }
      if (data?.error) setErr(data.error);

      let assistant: ChatMessage | null = null;
      if (data?.analysis) {
        if (props.mode === "edit") {
          // hand the (re)generated analysis to the shell; its auto-save persists
          const a = data.analysis;
          const metaPatch =
            a.title !== undefined || a.description !== undefined
              ? {
                  ...(a.title !== undefined ? { title: a.title } : {}),
                  ...(a.description !== undefined ? { description: a.description } : {}),
                }
              : undefined;
          props.onApply(a, metaPatch);
          assistant = { role: "assistant", content: data.reply || "Die Analyse wurde übernommen." };
        } else {
          // POST /api/reports → 201 { slug } → PUT /api/reports/<slug> → refresh
          const saved = await saveCreated(data.analysis);
          if (saved.error) {
            setErr(saved.error);
            assistant = data.reply ? { role: "assistant", content: data.reply } : null;
          } else if (saved.slug) {
            setCreatedSlug(saved.slug);
            router.refresh();
            assistant = { role: "assistant", content: data.reply || "Der Report wurde angelegt.", editorSlug: saved.slug };
          }
        }
      } else if (data?.reply) {
        assistant = { role: "assistant", content: data.reply };
      }
      if (assistant) setMessages((m) => [...m, assistant]);
    } catch {
      setErr("Netzwerkfehler – bitte erneut versuchen.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rc">
      {open && (
        <section className="rc-panel" aria-label={head}>
          <header className="rc-head">
            <b>{head}</b>
            <button type="button" className="rc-close" aria-label="Chat schließen" onClick={() => setOpen(false)}>
              ×
            </button>
          </header>
          <div className="rc-log" ref={logRef}>
            {messages.length === 0 && !busy && (
              <p className="rc-empty">{empty}</p>
            )}
            {messages.map((m, i) => (
              <div key={i} className={m.role === "user" ? "rc-msg user" : "rc-msg assistant"}>
                <span className="rc-msg-text">{m.content}</span>
                {m.editorSlug && (
                  <a className="rc-link" href={`/reports/editor/${m.editorSlug}`}>
                    Im Editor öffnen
                  </a>
                )}
              </div>
            ))}
            {busy && (
              <div className="rc-msg assistant">
                <span className="rc-msg-busy">
                  <span className="thinking" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  Es wird nachgedacht …
                </span>
              </div>
            )}
          </div>
          {err && (
            <p className="rc-err" role="alert">
              {err}
            </p>
          )}
          <form
            className="rc-input"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <textarea
              className="rc-textarea"
              rows={2}
              maxLength={4000}
              value={draft}
              placeholder={placeholder}
              aria-label="Nachricht an den Report-Assistenten"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <button type="submit" className="btn small rc-send" disabled={busy || !draft.trim()}>
              Senden
            </button>
          </form>
        </section>
      )}
      <button
        type="button"
        className="rc-bubble"
        aria-expanded={open}
        aria-label={open ? "Report-Chat schließen" : "Report-Chat öffnen"}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </button>
    </div>
  );
}
