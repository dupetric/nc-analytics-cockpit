import { notFound, redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { MappingEditor } from "@/components/data/MappingEditor";
import { getUser } from "@/lib/auth";
import { loadMappingData } from "@/lib/cube/mapping-data";

export const dynamic = "force-dynamic";

/**
 * The column mapping of one cube whose source has no settings page of its own
 * (the built-in sample data, uploaded CSV files). Mappings of API sources are
 * shown in the Data Mapping tab of the source (`/data/sources/[id]`).
 */
export default async function DataAreaPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { id } = await params;
  const data = await loadMappingData(user, id);
  if (!data) notFound();

  return (
    <>
      <PageHead back={{ href: "/data", label: "Source Data" }} title={data.source.label} />
      <MappingEditor initial={data.definition} source={data.source} preview={data.preview} readOnly={data.readOnly} builtin={data.builtin} />
    </>
  );
}
