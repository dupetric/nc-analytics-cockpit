"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { NameDialog } from "@/components/dashboard/NameDialog";

/** "New space" in the head of the Dashboards page: asks for the name and creates the space. */
export function NewSpaceButton() {
  const router = useRouter();
  const [open, setOpen] = useState(false);

  async function create(name: string): Promise<string | null> {
    try {
      const res = await fetch("/api/dashboard-spaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      if (!res.ok) return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Der Space konnte nicht angelegt werden.";
      router.refresh();
      return null;
    } catch {
      return "Netzwerkfehler.";
    }
  }

  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        Neuer Space
      </button>
      {open && <NameDialog title="Neuer Space" label="Space-Name" onClose={() => setOpen(false)} onSave={create} />}
    </>
  );
}
