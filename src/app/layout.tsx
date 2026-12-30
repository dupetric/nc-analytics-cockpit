import type { Metadata } from "next";
import { connection } from "next/server";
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
  await connection();
  const [brand, design] = await Promise.all([loadBrand(), loadDesign()]);
  // Favicon: explicit BRAND_FAVICON / brand.favicon overrides the design default;
  // otherwise netcup uses src/app/icon.svg (file convention) and Anexia uses cockpit-mark.svg.
  const faviconUrl = brand.favicon || (design === "anexia" ? "/brand/cockpit-mark.svg" : undefined);
  const faviconType = faviconUrl?.endsWith(".svg") ? "image/svg+xml" : undefined;
  return {
    title: brand.name,
    description: brand.description,
    robots: { index: false, follow: false },
    ...(faviconUrl
      ? { icons: { icon: [{ url: faviconUrl, ...(faviconType ? { type: faviconType } : {}) }] } }
      : {}),
  };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await getLocale();
  const [design, messages, brand] = await Promise.all([loadDesign(), getMessages(), loadBrand()]);
  const theme = await loadTheme(design);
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
