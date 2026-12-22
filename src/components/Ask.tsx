"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { Answer } from "@/lib/ask";
import type { Range } from "@/lib/ranges";
import type { Scope } from "@/lib/teams";
import { AnswerChart } from "./AnswerChart";
import { onAsk } from "./askBus";
import { prefersReducedMotion } from "./motion";

type Props = { team: Scope; range: Range; queue?: string; suggestions: string[] };

type State =
  | { kind: "idle" }
  | { kind: "loading"; question: string }
  | { kind: "answer"; question: string; answer: Answer }
  | { kind: "error"; question: string; message: string };

export function Ask({ team, range, queue, suggestions }: Props) {
  const t = useTranslations("ask");
  const [input, setInput] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const box = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);

  const submit = useCallback(
    async (question: string) => {
      const q = question.trim();
      if (q.length < 3) return;
      pending.current?.abort();
      const ctrl = new AbortController();
      pending.current = ctrl;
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
        if (!res.ok) throw new Error(data.error ?? `Fehler ${res.status}`);
        setState({ kind: "answer", question: q, answer: data as Answer });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        setState({ kind: "error", question: q, message: err instanceof Error ? err.message : "Unbekannter Fehler" });
      }
    },
    [team, range, queue],
  );

  // Follow-up questions from the action list and team table
  useEffect(
    () =>
      onAsk((q) => {
        box.current?.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
        void submit(q);
      }),
    [submit],
  );

  return (
    <div ref={box}>
      <form
        className="ask"
        id="fragen"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(input);
        }}
      >
        <span className="ask-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="miter">
            <path d="M12 2.5 14.3 9.7 21.5 12 14.3 14.3 12 21.5 9.7 14.3 2.5 12 9.7 9.7Z" />
          </svg>
        </span>
        <input
          type="text"
          value={input}
          maxLength={500}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t("placeholder")}
          aria-label={t("placeholder")}
        />
        <button type="submit" aria-label={t("send")} disabled={state.kind === "loading"}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 19V5" />
            <path d="M6 11l6-6 6 6" />
          </svg>
        </button>
      </form>

      {suggestions.length > 0 && (
        <div className="chips">
          {suggestions.map((s) => (
            <button key={s} type="button" className="chip" onClick={() => void submit(s)}>
              {s}
            </button>
          ))}
        </div>
      )}

      <div aria-live="polite">
        {state.kind === "loading" && (
          <div className="answer">
            <div className="q">{state.question}</div>
            <span className="thinking" aria-label={t("thinking")}>
              <i />
              <i />
              <i />
            </span>
          </div>
        )}
        {state.kind === "error" && (
          <div className="answer error">
            <div className="q">{state.question}</div>
            <h3>{t("failGeneric")}</h3>
            <p>{state.message}</p>
          </div>
        )}
        {state.kind === "answer" && (
          <div className="answer">
            <div className="q">{state.question}</div>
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
