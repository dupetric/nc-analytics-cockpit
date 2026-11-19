import { getRequestConfig } from "next-intl/server";
import { cookies, headers } from "next/headers";
import { DEFAULT_LOCALE, isLocale } from "./config";

function pickLocale(cookie: string | undefined, acceptLang: string | null): string {
  if (cookie && isLocale(cookie)) return cookie;
  if (acceptLang) {
    const first = acceptLang.split(",")[0]?.trim().split(";")[0]?.trim();
    const base = first?.split("-")[0];
    if (base && isLocale(base)) return base;
  }
  return DEFAULT_LOCALE;
}

export default getRequestConfig(async () => {
  const locale = pickLocale((await cookies()).get("NEXT_LOCALE")?.value, (await headers()).get("accept-language"));
  return { locale, messages: (await import(`../../messages/${locale}.json`)).default };
});
