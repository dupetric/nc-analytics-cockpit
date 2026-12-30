import "server-only";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { loadBrand, sanitizeLocalPath } from "@/lib/brand";
import { loadDesign } from "@/lib/design";
import { loadTheme } from "@/lib/theme-config";
import type { BriefBrand, BriefPalette } from "./brief";

const MAX_LOGO_BYTES = 128 * 1024;

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/**
 * Safely embeds a local logo under `publicDir` as a bounded `data:image/*;base64,...` URI
 * for self-contained offline HTML briefs. Rejects path traversal, symlinks, unknown extensions,
 * and files larger than 128 KiB.
 */
export async function embedLocalLogo(
  localPath: string | undefined,
  publicDir = path.resolve(process.cwd(), "public"),
): Promise<string | undefined> {
  const safePath = sanitizeLocalPath(localPath);
  if (!safePath) return undefined;

  const ext = path.extname(safePath).toLowerCase();
  const mime = EXT_TO_MIME[ext];
  if (!mime) return undefined;

  const root = path.resolve(publicDir);
  const candidate = path.resolve(root, safePath.replace(/^\/+/, ""));
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;

  try {
    const stat = await lstat(candidate);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > MAX_LOGO_BYTES) {
      return undefined;
    }
    const buf = await readFile(candidate);
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return undefined;
  }
}

/** Loads effective white-label brand metadata, embedded logo, and light-mode print palette. */
export async function loadBrandExportContext(): Promise<{
  brand: BriefBrand;
  palette: BriefPalette;
}> {
  const [brand, design] = await Promise.all([loadBrand(), loadDesign()]);
  const [theme, logoDataUri] = await Promise.all([
    loadTheme(design),
    embedLocalLogo(brand.logo),
  ]);

  return {
    brand: {
      name: brand.name,
      sub: brand.sub,
      logoDataUri,
      copyright: brand.copyright,
      supportEmail: brand.supportEmail,
    },
    palette: {
      primary: theme.light.link,
      accent: theme.light.accent,
      good: theme.light.lime,
    },
  };
}
