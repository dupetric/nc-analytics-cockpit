"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { Placed } from "./TileGrid";

/**
 * The edit mode of the personal start page: whether the page is being
 * arranged, and the one save path (PUT /api/home, only the caller's own
 * layout). Reports and widgets are both tiles of the same grid (HomeBoard).
 */
type HomeEdit = {
  editing: boolean;
  setEditing: (on: boolean) => void;
  busy: boolean;
  error: string | null;
  /** saves the tiles; `refresh` = the server must compute the tiles again */
  save: (tiles: Placed[], refresh: boolean) => Promise<boolean>;
};

const noop = () => {};
const Ctx = createContext<HomeEdit>({
  editing: false,
  setEditing: noop,
  busy: false,
  error: null,
  save: async () => false,
});

export const useHomeEdit = () => useContext(Ctx);

export function HomeEditProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = useCallback(
    async (tiles: Placed[], refresh: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/home", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ tiles }) });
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

  const value = useMemo<HomeEdit>(() => ({ editing, setEditing, busy, error, save }), [editing, busy, error, save]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
