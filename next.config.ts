import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  // The MCP SDK spawns processes / opens sockets – keep it out of the bundler.
  serverExternalPackages: ["@modelcontextprotocol/sdk"],
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // The /preview route is the editor's live-preview iframe target
      // (ReportEditor + VisualReportEditor). The project-wide clickjacking
      // guard (frame-ancestors 'none' / X-Frame-Options DENY) would otherwise
      // make the browser load chrome-error://chromewebdata/ inside that frame.
      // Allow same-origin framing only here – never for any other route. The
      // remaining security headers (nosniff, Referrer-Policy, Permissions-Policy)
      // keep applying because this rule only overrides the two frame keys.
      {
        source: "/preview/:path*",
        headers: [
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'self'" },
        ],
      },
    ];
  },
};

// i18n (next-intl, de+en) – Locale wird aus Cookie/Accept-Language bestimmt (kein URL-Präfix).
export default createNextIntlPlugin("./src/i18n/request.ts")(nextConfig);
