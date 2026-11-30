"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { HOME_SECTIONS, type HomeSectionKey } from "@/lib/dashboard/home-sections";
import type { Placed } from "./TileGrid";

/**
 * The edit mode of the personal start page, shared by the report grid
 * (HomeBoard) and the fixed sections (HomeSection): whether the page is being
 * arranged, which fixed sections the person removed, and the one save path
 * (PUT /api/home, only the caller's own layout).
 */
type HomeEdit = {
  editing: boolean;
  setEditing: (on: boolean) => void;
  hidden: HomeSectionKey[];
  hide: (key: HomeSectionKey) => void;
  show: (key: HomeSectionKey) => void;
  busy: boolean;
  error: string | null;
  /** saves the given part of the layout; `refresh` = the server must compute the tiles again */
  save: (patch: { tiles?: Placed[]; hidden?: HomeSectionKey[] }, refresh: boolean) => Promise<boolean>;
};

const noop = () => {};
const Ctx = createContext<HomeEdit>({
  editing: false,
  setEditing: noop,
  hidden: [],
  hide: noop,
  show: noop,
  busy: false,
  error: null,
  save: async () => false,
});

export const useHomeEdit = () => useContext(Ctx);

export function HomeEditProvider({ hidden: initial, children }: { hidden: HomeSectionKey[]; children: React.ReactNode }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [hidden, setHidden] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = useCallback(
    async (patch: { tiles?: Placed[]; hidden?: HomeSectionKey[] }, refresh: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/home", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
        if (!res.ok) {
          setError((((await res.json().catch(() => null)) as { error?: string } | null)?.error) ?? "Speichern fehlgeschlagen.");
          return false;
        }
        if (refresh) router.refresh();
        return true;
      } catch {
        setError("Netzwerkfehler beim Speichern.");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [router],
  );

  const value = useMemo<HomeEdit>(() => {
    // removing or restoring shows at once; a failed save puts the old state back
    const change = (next: HomeSectionKey[]) => {
      const before = hidden;
      setHidden(next);
      void save({ hidden: next }, false).then((ok) => ok || setHidden(before));
    };
    return {
      editing,
      setEditing,
      hidden,
      hide: (key) => change([...hidden.filter((k) => k !== key), key]),
      show: (key) => change(hidden.filter((k) => k !== key)),
      busy,
      error,
      save,
    };
  }, [editing, hidden, busy, error, save]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/**
 * One fixed section of the start page. Hidden when the person removed it; in the
 * edit mode it is framed and carries an "Entfernen" button. The section keeps its
 * place in the page order, so putting it back restores it where it was.
 */
export function HomeSection({ name, className, pending, children }: { name: HomeSectionKey; className?: string; pending?: boolean; children: React.ReactNode }) {
  const { editing, hidden, hide, busy } = useHomeEdit();
  if (hidden.includes(name)) return null;
  const label = HOME_SECTIONS.find((s) => s.key === name)?.label ?? name;
  return (
    <div className={`hs${editing ? " editing" : ""}`}>
      {editing && (
        <div className="hs-bar">
          <button type="button" className="btn small" disabled={busy} aria-label={`${label} von der Startseite entfernen`} onClick={() => hide(name)}>
            Entfernen
          </button>
        </div>
      )}
      <section className={className ? `zone ${className}` : "zone"} id={name} data-pending={pending || undefined}>
        {children}
      </section>
    </div>
  );
}
