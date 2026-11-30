import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { PageHead } from "@/components/PageHead";
import { SourceIcon } from "@/components/settings/SourceIcon";
import { SourceSettings } from "@/components/settings/SourceSettings";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";
import { SOURCE_KINDS, SOURCE_TABS, type SourceKind, type SourceTab } from "@/lib/source-types";

export const dynamic = "force-dynamic";

/**
 * New source application (admin only), like "Add new source application" in
 * eazyBI: first the type, then the same settings page that edits a saved source.
 */
export default async function NewSourcePage({ searchParams }: { searchParams: Promise<{ kind?: string; tab?: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");
  if (!isAdmin(user.role)) redirect("/data");

  const t = await getTranslations("settings.sources");
  const params = await searchParams;
  const kind = (SOURCE_KINDS as readonly string[]).includes(params.kind ?? "") ? (params.kind as SourceKind) : null;
  const back = { href: "/data", label: "Source Data" };

  if (!kind) {
    return (
      <>
        <PageHead back={back} title={t("wizard.titleCreate")} lede="Wähle, woher die Daten kommen. Verbindung, Test und Data Mapping richten sich nach dem Typ." />
        <div className="source-type-grid src-type-grid">
          {SOURCE_KINDS.map((k) => (
            <Link key={k} className="source-type-card" href={`/data/sources/new?kind=${k}`}>
              <SourceIcon kind={k} className="source-icon" />
              <span>{t(`types.${k}`)}</span>
            </Link>
          ))}
        </div>
      </>
    );
  }

  const tab = (SOURCE_TABS as readonly string[]).includes(params.tab ?? "") ? (params.tab as SourceTab) : undefined;
  return (
    <>
      <PageHead back={back} title={t("wizard.titleCreate")} lede="Verbinde die Quelle, teste sie und lege fest, in welchen Cube ihre Daten fließen." />
      <SourceSettings kind={kind} initialTab={tab} />
    </>
  );
}
