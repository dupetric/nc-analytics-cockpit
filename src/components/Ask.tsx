"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { Answer } from "@/lib/ask";
import type { Range } from "@/lib/ranges";
import type { Scope } from "@/lib/teams";
import { AnswerChart } from "./AnswerChart";
import { onAsk } from "./askBus";
import { prefersReducedMotion } from "./motion";

type Props = {
  team: Scope;
  range: Range;
  scopeLabel?: string;
  queue?: string;
  suggestions: string[];
  canSeePerPerson?: boolean;
};

type State =
  | { kind: "idle" }
  | { kind: "loading"; question: string }
  | { kind: "answer"; question: string; answer: Answer }
  | { kind: "error"; question: string; message: string };

export function Ask({ team, range, scopeLabel, queue, suggestions, canSeePerPerson = true }: Props) {
  const t = useTranslations("ask");
  const tRange = useTranslations("dashboard.range");
  const [input, setInput] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const [showPrompts, setShowPrompts] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const trayId = useId();
  useEffect(() => () => pending.current?.abort(), []);

  const prompts = useMemo(() => {
    if (canSeePerPerson && suggestions.length > 0) return suggestions;
    const base = [t("defaultPrompts.waiting"), t("defaultPrompts.queues"), t("defaultPrompts.trend")];
    if (team !== "all" && canSeePerPerson) base.push(t("defaultPrompts.load"));
    return base;
  }, [canSeePerPerson, suggestions, team, t]);

  const dismiss = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    setState({ kind: "idle" });
  }, []);

  const submit = useCallback(
    async (question: string) => {
      const q = question.trim();
      if (q.length < 3) return;
      pending.current?.abort();
      const ctrl = new AbortController();
      pending.current = ctrl;
      setShowPrompts(false);
      setInput(q);
      setState({ kind: "loading", question: q });
      try {
        const res = await fetch("/api/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: q, team, range, queue }),
          signal: ctrl.signal,
        });
        if (res.status === 401) {
          window.location.href = "/api/auth/login";
          return;
        }
        const data = await res.json();
        if (!res.ok) throw new Error(data.error ?? t("httpError", { status: res.status }));
        setState({ kind: "answer", question: q, answer: data as Answer });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setState({ kind: "error", question: q, message: err instanceof Error ? err.message : t("errorUnknown") });
      }
    },
    [team, range, queue, t],
  );

  // Follow-up questions from actions, queue triage and team table
  useEffect(
    () =>
      onAsk((q) => {
        box.current?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
        void submit(q);
      }),
    [submit],
  );

  const rangeLabel = tRange(range);

  return (
    <div className="hm-ask-wrap" ref={box}>
      <form
        className="hm-ask"
        id="fragen"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(input);
        }}
      >
        <span className="hm-ask-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="miter">
            <path d="M12 2.5 14.3 9.7 21.5 12 14.3 14.3 12 21.5 9.7 14.3 2.5 12 9.7 9.7Z" />
          </svg>
        </span>
        {scopeLabel && (
          <span className="hm-ask-ctx" aria-label={t("contextAria", { scope: scopeLabel, range: rangeLabel })}>
            {scopeLabel} · {rangeLabel}
          </span>
        )}
        <input
          type="text"
          value={input}
          maxLength={500}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t("placeholder")}
          aria-label={t("placeholder")}
        />
        {prompts.length > 0 && (
          <button
            type="button"
            className="hm-ask-prompts-btn"
            aria-expanded={showPrompts}
            aria-controls={trayId}
            onClick={() => setShowPrompts((v) => !v)}
          >
            <span>{t("promptsToggle")}</span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        )}
        <button type="submit" className="hm-ask-submit" aria-label={t("send")} aria-busy={state.kind === "loading"} disabled={state.kind === "loading"}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 19V5" />
            <path d="M6 11l6-6 6 6" />
          </svg>
        </button>
      </form>

      {showPrompts && prompts.length > 0 && (
        <div
          id={trayId}
          className="hm-ask-tray"
          role="region"
          aria-label={t("suggestions")}
          onKeyDown={(e) => {
            if (e.key === "Escape") setShowPrompts(false);
          }}
        >
          {prompts.map((s) => (
            <button key={s} type="button" className="chip" onClick={() => void submit(s)}>
              {s}
            </button>
          ))}
        </div>
      )}

      <div aria-live="polite">
        {state.kind === "loading" && (
          <div className="hm-answer" aria-busy="true">
            <div className="hm-answer-top">
              <div className="hm-answer-q">{state.question}</div>
              <button type="button" className="hm-answer-close" aria-label={t("closeAnswer")} onClick={dismiss}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <span className="thinking" role="status" aria-label={t("thinking")}>
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {state.kind === "error" && (
          <div className="hm-answer error" role="alert">
            <div className="hm-answer-top">
              <div className="hm-answer-q">{state.question}</div>
              <button type="button" className="hm-answer-close" aria-label={t("closeAnswer")} onClick={dismiss}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <h3>{t("failGeneric")}</h3>
            <p>{state.message}</p>
          </div>
        )}
        {state.kind === "answer" && (
          <div className="hm-answer">
            <div className="hm-answer-top">
              <div className="hm-answer-q">{state.question}</div>
              <button type="button" className="hm-answer-close" aria-label={t("closeAnswer")} onClick={dismiss}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
            <h3>{state.answer.title}</h3>
            {state.answer.items.length > 0 && (
              <ol>
                {state.answer.items.map((it, i) => (
                  <li key={i}>{it.replace(/^\s*\d+[.)]\s*/, "")}</li>
                ))}
              </ol>
            )}
            {state.answer.paragraphs.map((p, i) => (
              <p key={i}>{p}</p>
            ))}
            {state.answer.chart && <AnswerChart chart={state.answer.chart} />}
            {state.answer.basis && <div className="src">{state.answer.basis}</div>}
          </div>
        )}
      </div>
    </div>
  );
}
