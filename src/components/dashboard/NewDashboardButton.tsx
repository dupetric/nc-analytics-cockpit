"use client";

import { useState } from "react";

/** Creates an empty dashboard and opens it, ready for adding reports. With `space` it is created inside that space. */
export function NewDashboardButton({ space }: { space?: string }) {
  const [busy, setBusy] = useState(false);

  async function create() {
    const title = window.prompt("Name des neuen Dashboards:", "Neues Dashboard")?.trim();
    if (!title) return;
    setBusy(true);
    try {
      const res = await fetch("/api/dashboards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title, space }) });
      const data = (await res.json().catch(() => null)) as { slug?: string; error?: string } | null;
      if (res.ok && data?.slug) window.location.href = `/dashboards/${data.slug}`;
      else window.alert(data?.error ?? "Das Dashboard konnte nicht angelegt werden.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button type="button" className="btn primary" disabled={busy} onClick={() => void create()}>
      {busy ? "Wird erstellt …" : "+ Neues Dashboard"}
    </button>
  );
}
