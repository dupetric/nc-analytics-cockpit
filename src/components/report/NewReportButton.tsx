"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { notifyNavStart } from "@/components/navProgress";

/**
 * Creates a draft report immediately and jumps straight into the editor – the
 * report details (Titel, Beschreibung, Team) are entered there, not in a form
 * in between. The draft is created with the first team the user may edit in.
 * With `cube` (a button under a cube name), the editor opens with that cube
 * already selected; `small` renders the compact, brand-accented "New report"
 * button of a cube section (lighter than the filled primary "+ Neuer Report"
 * in the page head, while standing out from the neutral section actions).
 */
export function NewReportButton({ defaultTeam, cube, small }: { defaultTeam: string; cube?: string; small?: boolean }) {
  const router = useRouter();
  const t = useTranslations("workspace");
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
        setErr(data?.error ?? t("createFailed"));
        setBusy(false);
        return;
      }
      const href = cube ? `/reports/editor/${data.slug}?cube=${encodeURIComponent(cube)}` : `/reports/editor/${data.slug}`;
      notifyNavStart(href);
      router.push(href);
    } catch {
      setErr(t("networkError"));
      setBusy(false);
    }
  }

  return (
    <>
      <button className={small ? "btn small accent" : "btn primary"} type="button" disabled={busy} onClick={() => void create()}>
        {busy ? t("creating") : `${small ? "" : "+ "}${t("newReport")}`}
      </button>
      {err && (
        <span className="report-create-err" role="alert">
          {err}
        </span>
      )}
    </>
  );
}
