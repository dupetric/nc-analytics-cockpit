import { redirect } from "next/navigation";
import { getUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * WG1-A – backward-compat redirect (L0: old links/bookmarks must keep working).
 *
 * The visual editor is now the default view ("Visuell" tab) of
 * /reports/editor/[slug], so this sub-route no longer renders an editor: it
 * authenticates first (same rule as before) and then 307-redirects to the
 * single-page editor. notFound handling for unknown slugs stays with the
 * target page.
 */
export default async function VisualEditorPage({ params }: { params: Promise<{ slug: string }> }) {
  const user = await getUser();
  if (!user) redirect("/api/auth/login");

  const { slug } = await params;
  redirect(`/reports/editor/${slug}`);
}
