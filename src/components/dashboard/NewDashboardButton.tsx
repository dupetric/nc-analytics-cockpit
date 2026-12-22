"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { NameDialog } from "@/components/NameDialog";
import { notifyNavStart } from "@/components/navProgress";

/** Creates an empty dashboard and opens it, ready for adding reports. With `space` it is created inside that space. */
export function NewDashboardButton({ space }: { space?: string }) {
  const [open, setOpen] = useState(false);
  const t = useTranslations("workspace");
  const router = useRouter();

  async function create(title: string): Promise<string | null> {
    try {
      const res = await fetch("/api/dashboards", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title, space }) });
      const data = (await res.json().catch(() => null)) as { slug?: string; error?: string } | null;
      if (!res.ok || !data?.slug) return data?.error ?? t("failed");
      const href = `/dashboards/${data.slug}`;
      notifyNavStart(href);
      router.push(href);
      return null;
    } catch {
      return t("networkError");
    }
  }

  return (
    <>
      <button type="button" className="btn primary" onClick={() => setOpen(true)}>+ {t("newDashboard")}</button>
      {open && <NameDialog title={t("newDashboard")} label={t("dashboardName")} maxLength={160} submitLabel={t("create")}
        onClose={() => setOpen(false)} onSave={create} />}
    </>
  );
}
