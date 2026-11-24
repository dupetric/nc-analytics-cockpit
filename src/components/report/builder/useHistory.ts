"use client";

import { useCallback, useRef, useState } from "react";

type Stack<T> = { past: T[]; present: T; future: T[] };

/**
 * A value with undo and redo, kept in memory.
 *
 * `set` records the previous value, `reset` starts over without a way back (a
 * report loaded from outside is not an editing step). The newest value is also
 * readable without waiting for a render (`latest`): two quick clicks arrive before
 * React has rendered the first one, and the second must build on the first.
 */
export function useHistory<T>(initial: () => T, same: (a: T, b: T) => boolean, depth = 50) {
  const [stack, setStack] = useState<Stack<T>>(() => ({ past: [], present: initial(), future: [] }));
  const ref = useRef(stack);
  const sameRef = useRef(same);
  sameRef.current = same;

  const write = useCallback((next: Stack<T>) => {
    ref.current = next;
    setStack(next);
  }, []);

  const latest = useCallback(() => ref.current.present, []);

  const set = useCallback(
    (next: T) => {
      const s = ref.current;
      if (sameRef.current(s.present, next)) return;
      write({ past: [...s.past, s.present].slice(-depth), present: next, future: [] });
    },
    [write, depth],
  );

  const reset = useCallback((next: T) => write({ past: [], present: next, future: [] }), [write]);

  const undo = useCallback(() => {
    const s = ref.current;
    if (s.past.length === 0) return;
    write({ past: s.past.slice(0, -1), present: s.past[s.past.length - 1], future: [s.present, ...s.future] });
  }, [write]);

  const redo = useCallback(() => {
    const s = ref.current;
    if (s.future.length === 0) return;
    write({ past: [...s.past, s.present].slice(-depth), present: s.future[0], future: s.future.slice(1) });
  }, [write, depth]);

  return { value: stack.present, latest, set, reset, undo, redo, canUndo: stack.past.length > 0, canRedo: stack.future.length > 0 };
}
