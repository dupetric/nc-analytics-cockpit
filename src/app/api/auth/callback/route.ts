import { NextResponse, type NextRequest } from "next/server";
import * as client from "openid-client";
import { getConfig } from "@/lib/config";
import { displayName, oidcConfig, roleFromClaims, teamsFromClaims } from "@/lib/oidc";
import {
  cookieOptions,
  createSessionToken,
  LOGIN_COOKIE,
  readLoginToken,
  SESSION_COOKIE,
  SESSION_HOURS,
} from "@/lib/session";

export async function GET(req: NextRequest) {
  const cfg = getConfig();
  const login = await readLoginToken(req.cookies.get(LOGIN_COOKIE)?.value);
  if (!login) return NextResponse.redirect(new URL("/api/auth/login", cfg.APP_URL));

  // Rebuild the callback URL from APP_URL – behind a reverse proxy req.url is the internal address.
  const currentUrl = new URL(req.nextUrl.pathname + req.nextUrl.search, cfg.APP_URL);

  let claims: Record<string, unknown>;
  try {
    const tokens = await client.authorizationCodeGrant(await oidcConfig(), currentUrl, {
      pkceCodeVerifier: login.verifier,
      expectedState: login.state,
      expectedNonce: login.nonce,
    });
    claims = { ...(tokens.claims() ?? {}) };
  } catch (err) {
    console.error(JSON.stringify({ event: "login_failed", error: String(err) }));
    return NextResponse.redirect(new URL("/denied?reason=login", cfg.APP_URL));
  }

  const name = displayName(claims);
  const teams = teamsFromClaims(claims);
  const role = roleFromClaims(claims);
  const sub = String(claims.sub);
  console.info(JSON.stringify({ event: teams.length ? "login" : "login_denied", sub, name, teams, role }));

  const res = NextResponse.redirect(new URL(teams.length ? login.returnTo : "/denied", cfg.APP_URL));
  res.cookies.delete(LOGIN_COOKIE);
  if (teams.length) {
    const email = typeof claims.email === "string" ? claims.email : undefined;
    const token = await createSessionToken({ sub, name, email, teams, role });
    res.cookies.set(SESSION_COOKIE, token, cookieOptions(SESSION_HOURS * 3600));
  }
  return res;
}
