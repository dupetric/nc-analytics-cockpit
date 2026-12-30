import { NextResponse, type NextRequest } from "next/server";
import * as client from "openid-client";
import { recordAudit } from "@/lib/audit";
import { getConfig } from "@/lib/config";
import { displayName, membershipsFromClaims, oidcConfig, roleFromClaims } from "@/lib/oidc";
import {
  cookieOptions,
  createSessionToken,
  LOGIN_COOKIE,
  readLoginToken,
  SESSION_COOKIE,
  SESSION_HOURS,
} from "@/lib/session";
import { isTeam, TEAMS, type Team } from "@/lib/teams";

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
    await recordAudit({
      actorSub: "anonymous",
      action: "auth.login.oidc.error",
      targetType: "auth",
      targetId: "oidc",
      outcome: "error",
    });
    return NextResponse.redirect(new URL("/denied?reason=login", cfg.APP_URL));
  }

  const name = displayName(claims);
  const role = roleFromClaims(claims);
  const memberships = membershipsFromClaims(claims);
  // Cockpit teams: from explicit memberships; for admins all cockpit teams.
  const memberTeams: Team[] = [...new Set(memberships.map((m) => m.team).filter(isTeam))];
  const userTeams = memberTeams.length ? memberTeams : role === "admin" ? [...TEAMS] : [];
  const sub = typeof claims.sub === "string" ? claims.sub : String(claims.sub ?? "");
  const allowed = Boolean(userTeams.length || role === "admin");
  console.info(
    JSON.stringify({ event: allowed ? "login" : "login_denied", sub, name, role, teams: userTeams }),
  );
  await recordAudit({
    actorSub: sub || "anonymous",
    actorName: name,
    action: allowed ? "auth.login.oidc" : "auth.login.oidc.denied",
    targetType: "auth",
    targetId: "oidc",
    outcome: allowed ? "ok" : "denied",
    meta: { role, teams: userTeams },
  });

  const res = NextResponse.redirect(new URL(allowed ? login.returnTo : "/denied", cfg.APP_URL));
  res.cookies.delete(LOGIN_COOKIE);
  if (allowed) {
    const email = typeof claims.email === "string" ? claims.email : undefined;
    const token = await createSessionToken({ sub, name, email, role, memberships, teams: userTeams });
    res.cookies.set(SESSION_COOKIE, token, cookieOptions(SESSION_HOURS * 3600));
  }
  return res;
}
