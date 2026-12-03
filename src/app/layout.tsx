import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { Titillium_Web } from "next/font/google";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import { loadBrand } from "@/lib/brand";
import { AppFrame } from "@/components/AppFrame";
import { loadTheme, themeCss } from "@/lib/theme-config";
import "./globals.css";

// Self-hosted at build time – no requests to Google from the browser.
const titillium = Titillium_Web({
  subsets: ["latin", "latin-ext"],
  weight: ["400", "600", "700"],
  variable: "--font-titillium",
  display: "swap",
});

export async function generateMetadata(): Promise<Metadata> {
  const brand = await loadBrand();
  return {
    title: brand.name,
    description: brand.description,
    robots: { index: false, follow: false },
    // The favicon is always the cube (src/app/icon.svg, Next's icon convention);
    // a custom brand logo is shown in the menu, not as favicon.
  };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const [theme, locale, messages, brand] = await Promise.all([loadTheme(), getLocale(), getMessages(), loadBrand()]);
  return (
    // data-theme is set by the init script before React hydrates, hence suppressHydrationWarning
    <html lang={locale} className={titillium.variable} suppressHydrationWarning>
      <head>
        {/* Whitelabel-Markenfarben (Design) – überschreiben die Defaults in globals.css */}
        <style dangerouslySetInnerHTML={{ __html: themeCss(theme) }} />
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
