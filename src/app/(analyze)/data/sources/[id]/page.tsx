import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { PageHead } from "@/components/PageHead";
import { SourceSettings } from "@/components/settings/SourceSettings";
import { getUser } from "@/lib/auth";
import { listSourceCubeLinks } from "@/lib/cube/source-links";
import { isAdmin } from "@/lib/roles";
import { SOURCE_TABS, type SourceTab } from "@/lib/source-types";
import { listSources } from "@/lib/sources";

export const dynamic = "force-dynamic";

/** Settings of a saved source application (admin only): the "Edit" action of the Source Data table. */
export default async function SourceSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");
  if (!isAdmin(user.role)) redirect("/data");

  const id = Number((await params).id);
  if (!Number.isInteger(id)) notFound();
  const source = (await listSources()).find((s) => s.id === id);
  if (!source) notFound();

  const [links, t, query] = await Promise.all([listSourceCubeLinks(), getTranslations("settings.sources"), searchParams]);
  const linked = links.find((l) => l.sourceKey === source.key) ?? null;
  const tab = (SOURCE_TABS as readonly string[]).includes(query.tab ?? "") ? (query.tab as SourceTab) : undefined;

  return (
    <>
      <PageHead back={{ href: "/data", label: "Source Data" }} title={t("dialog.title", { name: source.name })} lede="Verbindung, JavaScript, Data Mapping und Zeitplan dieser Quelle. Gespeichert wird für alle Abschnitte zusammen." />
      <SourceSettings kind={source.kind} source={source} linked={linked} initialTab={tab} />
    </>
  );
}
