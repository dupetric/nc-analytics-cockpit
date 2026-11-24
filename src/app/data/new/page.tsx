import Link from "next/link";
import { redirect } from "next/navigation";
import { ThemeToggle } from "@/components/ThemeToggle";
import { NewDataArea } from "@/components/data/NewDataArea";
import { getUser } from "@/lib/auth";
import { isAdmin } from "@/lib/roles";

export const dynamic = "force-dynamic";

/** New data area from a CSV file (admin only). */
export default async function NewDataAreaPage() {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");
  if (!isAdmin(user.role)) redirect("/data");

  return (
    <>
      <header className="top reports-head">
        <h1>
          Neuer Cube
        </h1>
        <div className="filters">
          <Link className="btn small" href="/data">
            ← Source Data
          </Link>
          <ThemeToggle />
        </div>
      </header>
      <NewDataArea />
    </>
  );
}
