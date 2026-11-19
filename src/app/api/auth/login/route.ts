import { NextResponse, type NextRequest } from "next/server";
import * as client from "openid-client";
import { getConfig } from "@/lib/config";
import { oidcConfig, redirectUri } from "@/lib/oidc";
import { cookieOptions, createLoginToken, LOGIN_COOKIE, safeReturnTo } from "@/lib/session";

export async function GET(req: NextRequest) {
  const cfg = getConfig();
  const returnTo = safeReturnTo(req.nextUrl.searchParams.get("returnTo"));
  if (cfg.AUTH_MODE === "dev") return NextResponse.redirect(new URL(returnTo, cfg.APP_URL));
  if (cfg.AUTH_MODE === "local") {
    const login = new URL("/login", cfg.APP_URL);
    login.searchParams.set("returnTo", returnTo);
    return NextResponse.redirect(login);
  }

  const oidc = await oidcConfig();
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();

  const url = client.buildAuthorizationUrl(oidc, {
    redirect_uri: redirectUri(),
    scope: cfg.OIDC_SCOPE,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });

  const res = NextResponse.redirect(url);
  res.cookies.set(LOGIN_COOKIE, await createLoginToken({ state, nonce, verifier, returnTo }), cookieOptions(600));
  return res;
}
