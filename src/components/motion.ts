"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export type PillRect = { x: number; y: number; w: number; h: number };

/**
 * Position of the `[data-active="true"]` child inside `container`, for a
 * highlight that slides between items instead of jumping.
 */
export function useSlidingPill(container: RefObject<HTMLElement | null>, activeKey: unknown): PillRect | null {
  const [rect, setRect] = useState<PillRect | null>(null);

  useLayoutEffect(() => {
    const c = container.current;
    if (!c) return;
    const measure = () => {
      const el = c.querySelector<HTMLElement>('[data-active="true"]');
      setRect(el ? { x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight } : null);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(c);
    c.querySelectorAll<HTMLElement>("a, button").forEach((el) => ro.observe(el));
    void document.fonts?.ready.then(measure);
    return () => ro.disconnect();
  }, [container, activeKey]);

  return rect;
}

export function pillStyle(r: PillRect): CSSProperties {
  return { transform: `translate(${r.x}px, ${r.y}px)`, width: r.w, height: r.h };
}

/** Eases a number from its previous to its new value (ease-out cubic). */
export function useTweenedNumber(target: number, ms = 550): number {
  const [value, setValue] = useState(target);
  const current = useRef(target);

  useEffect(() => {
    const from = current.current;
    if (from === target || prefersReducedMotion()) {
      current.current = target;
      setValue(target);
      return;
    }
    const start = performance.now();
    let raf = requestAnimationFrame(function tick(now) {
      const p = Math.min(1, (now - start) / ms);
      const v = from + (target - from) * (1 - Math.pow(1 - p, 3));
      current.current = v;
      setValue(v);
      if (p < 1) raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);

  // Keep the target's precision so 312 never shows as "311,6"
  const decimals = Number.isInteger(target) ? 0 : 1;
  return Number(value.toFixed(decimals));
}
