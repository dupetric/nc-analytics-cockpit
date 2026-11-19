"use client";

const EVENT = "cockpit:ask";

/** Lets cards (actions, team table) send a follow-up question to the ask box. */
export function askCockpit(question: string) {
  window.dispatchEvent(new CustomEvent<string>(EVENT, { detail: question }));
}

export function onAsk(handler: (question: string) => void): () => void {
  const listener = (e: Event) => handler((e as CustomEvent<string>).detail);
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
