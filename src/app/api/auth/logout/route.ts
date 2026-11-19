import { NextResponse } from "next/server";
import * as client from "openid-client";
import { getConfig } from "@/lib/config";
import { oidcConfig } from "@/lib/oidc";
import { SESSION_COOKIE } from "@/lib/session";

// POST only, so a link or prefetch can't log someone out.
export async function POST() {
  const cfg = getConfig();
  let target = new URL("/denied?reason=logout", cfg.APP_URL);

  if (cfg.AUTH_MODE === "oidc" && cfg.OIDC_END_SESSION) {
    const oidc = await oidcConfig();
    if (oidc.serverMetadata().end_session_endpoint) {
      target = client.buildEndSessionUrl(oidc, { post_logout_redirect_uri: target.toString() });
    }
  }

  const res = NextResponse.redirect(target, 303);
  res.cookies.delete(SESSION_COOKIE);
  return res;
}
