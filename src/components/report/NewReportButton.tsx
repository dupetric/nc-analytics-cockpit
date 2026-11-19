"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * Creates a draft report immediately and jumps straight into the editor – the
 * report details (Titel, Beschreibung, Team) are entered there, not in a form
 * in between. The draft is created with the first team the user may edit in.
 */
export function NewReportButton({ defaultTeam }: { defaultTeam: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function create() {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "", description: "", team: defaultTeam }),
      });
      const data = (await res.json().catch(() => null)) as { slug?: string; error?: string } | null;
      if (!res.ok || !data?.slug) {
        setErr(data?.error ?? "Report konnte nicht angelegt werden.");
        setBusy(false);
        return;
      }
      router.push(`/reports/editor/${data.slug}`);
    } catch {
      setErr("Netzwerkfehler beim Anlegen.");
      setBusy(false);
    }
  }

  return (
    <>
      <button className="btn primary" type="button" disabled={busy} onClick={() => void create()}>
        {busy ? "Wird erstellt …" : "+ Neuer Report"}
      </button>
      {err && (
        <span className="report-create-err" role="alert">
          {err}
        </span>
      )}
    </>
  );
}
