import type { Metadata } from "next";
import { Titillium_Web } from "next/font/google";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import { loadBrand } from "@/lib/brand";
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
    icons: { icon: brand.logo },
  };
}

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
