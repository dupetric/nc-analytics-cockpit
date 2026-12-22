"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { NameDialog } from "@/components/NameDialog";

/** "New space" in the head of the Dashboards page: asks for the name and creates the space. */
export function NewSpaceButton() {
  const router = useRouter();
  const t = useTranslations("workspace");
  const [open, setOpen] = useState(false);

  async function create(name: string): Promise<string | null> {
    try {
      const res = await fetch("/api/dashboard-spaces", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      if (!res.ok) return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? t("failed");
      router.refresh();
      return null;
    } catch {
      return t("networkError");
    }
  }

  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        {t("newSpace")}
      </button>
      {open && <NameDialog title={t("newSpace")} label={t("spaceName")} submitLabel={t("create")} onClose={() => setOpen(false)} onSave={create} />}
    </>
  );
}
