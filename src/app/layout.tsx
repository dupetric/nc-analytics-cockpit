import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { Titillium_Web } from "next/font/google";
import localFont from "next/font/local";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import { loadBrand } from "@/lib/brand";
import { AppFrame } from "@/components/AppFrame";
import { loadTheme, themeCss } from "@/lib/theme-config";
import { loadDesign } from "@/lib/design";
import "./globals.css";

// Self-hosted at build time – no requests to Google from the browser.
const titillium = Titillium_Web({
  subsets: ["latin", "latin-ext"],
  weight: ["400", "600", "700"],
  variable: "--font-titillium",
  display: "swap",
});

// Anexia design (Brand Relaunch 2026): DM Sans for text, Geist for headlines.
// Both from the Anexia Brand Hub, SIL Open Font License (src/fonts/anexia/OFL-*.txt).
const dmSans = localFont({ src: "../fonts/anexia/DMSans-Variable.ttf", variable: "--font-dm-sans", weight: "100 1000", display: "swap" });
const geist = localFont({ src: "../fonts/anexia/Geist-Variable.ttf", variable: "--font-geist", weight: "100 900", display: "swap" });

export async function generateMetadata(): Promise<Metadata> {
  const [brand, design] = await Promise.all([loadBrand(), loadDesign()]);
  // Favicon: netcup uses src/app/icon.svg via Next's file convention (with content hash);
  // Anexia sets `icons`, which replaces the file-based favicon. A custom logo from the
  // branding settings never becomes the favicon.
  return {
    title: brand.name,
    description: brand.description,
    robots: { index: false, follow: false },
    ...(design === "anexia" ? { icons: { icon: [{ url: "/brand/cockpit-mark.svg", type: "image/svg+xml" }] } } : {}),
  };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const design = await loadDesign();
  const [theme, locale, messages, brand] = await Promise.all([loadTheme(design), getLocale(), getMessages(), loadBrand()]);
  return (
    // data-theme is set by the init script before React hydrates, hence suppressHydrationWarning
    <html lang={locale} className={`${titillium.variable} ${dmSans.variable} ${geist.variable}`} data-design={design} suppressHydrationWarning>
      <head>
        {/* Whitelabel-Markenfarben (Design) – überschreiben die Defaults in globals.css */}
        <style dangerouslySetInnerHTML={{ __html: themeCss(theme, design) }} />
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <NextIntlClientProvider locale={locale} messages={messages}>
          <AppFrame brandName={brand.name} brandLogo={brand.logo}>
            {children}
          </AppFrame>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
