import type { Metadata } from "next";
import { Titillium_Web } from "next/font/google";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import "./globals.css";

// Self-hosted at build time – no requests to Google from the browser.
const titillium = Titillium_Web({
  subsets: ["latin", "latin-ext"],
  weight: ["400", "600", "700"],
  variable: "--font-titillium",
  display: "swap",
});

export const metadata: Metadata = {
  title: "netcup Analytics Cockpit",
  description: "Analytics und Berichte für netcup",
  robots: { index: false, follow: false },
  icons: { icon: "/netcup-logo.png" },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // data-theme is set by the init script before React hydrates, hence suppressHydrationWarning
    <html lang="de" className={titillium.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
