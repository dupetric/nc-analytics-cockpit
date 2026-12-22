"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useTransition } from "react";
import type { Scope } from "@/lib/teams";

/** URL-backed so a handover link reopens the same scope; the server always checks membership. */
export function HomeScope({ scope, allowed }: { scope: Scope; allowed: Scope[] }) {
  const t = useTranslations("dashboard");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  if (allowed.length < 2) return <span>{t(`scope.${scope}`)}</span>;
  return (
    <select className="select" aria-label={t("cockpit.teamAria")} value={scope} disabled={pending}
      onChange={event => {
        const url = new URL(window.location.href);
        url.searchParams.set("team", event.currentTarget.value);
        startTransition(() => router.push(`${url.pathname}${url.search}`, { scroll: false }));
      }}>
      {allowed.map(key => <option key={key} value={key}>{t(`scope.${key}`)}</option>)}
    </select>
  );
}
