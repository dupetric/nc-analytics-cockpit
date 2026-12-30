import { NextResponse, type NextRequest } from "next/server";
import { recordAudit } from "@/lib/audit";
import { getConfig } from "@/lib/config";
import { verifyLocalCredentials } from "@/lib/local-auth";
import { cookieOptions, createSessionToken, SESSION_COOKIE, safeReturnTo } from "@/lib/session";

// POST only: a link or prefetch must not be able to start a session.
export async function POST(req: NextRequest) {
  const cfg = getConfig();
  if (cfg.AUTH_MODE !== "local") return NextResponse.redirect(new URL("/", cfg.APP_URL), 303);

  const form = await req.formData();
  const username = String(form.get("username") ?? "");
  const password = String(form.get("password") ?? "");
  const target = safeReturnTo(form.get("returnTo"));

  // Behind the reverse proxy the real client IP is in the first x-forwarded-for entry.
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const user = await verifyLocalCredentials(username, password, `${ip}|${username.toLowerCase()}`);

  if (!user) {
    await recordAudit({
      actorSub: username.trim().toLowerCase() || "anonymous",
      action: "auth.login.local.denied",
      targetType: "auth",
      targetId: "local",
      outcome: "denied",
      meta: { ip },
    });
    const url = new URL("/login", cfg.APP_URL);
    url.searchParams.set("error", "1");
    url.searchParams.set("returnTo", target);
    return NextResponse.redirect(url, 303);
  }

  await recordAudit({
    actorSub: user.sub,
    actorName: user.name,
    action: "auth.login.local",
    targetType: "auth",
    targetId: "local",
    outcome: "ok",
    meta: { role: user.role, teams: user.teams },
  });

  const res = NextResponse.redirect(new URL(target, cfg.APP_URL), 303);
  res.cookies.set(SESSION_COOKIE, await createSessionToken(user), cookieOptions(8 * 60 * 60));
  return res;
}
