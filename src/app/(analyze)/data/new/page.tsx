import { redirect } from "next/navigation";
import { PageHead } from "@/components/PageHead";
import { NewDataArea } from "@/components/data/NewDataArea";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

/** New cube from a CSV file (admin only). */
export default async function NewDataAreaPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");
  if (!isAdmin(user.role)) redirect("/data");

  return (
    <>
      <PageHead back={{ href: "/data", label: "Source Data" }} title="Neuer Cube" />
      <NewDataArea />
    </>
  );
}
