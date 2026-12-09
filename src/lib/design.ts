import "server-only";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write";
import { getConfig } from "./config";
import { getPool, isDatabaseConfigured, query } from "./db/pool";
import { isDesign, type Design } from "./design-tokens";

/*
 * The active corporate design: settings['design'] (database, or a JSON file in
 * SETTINGS_DIR without one) over the BRAND_DESIGN default. Never throws – on any
 * failure the default applies, so the interface always renders.
 */

function designFile(): string {
  return path.resolve(process.cwd(), getConfig().SETTINGS_DIR, "design.json");
}

export async function loadDesign(): Promise<Design> {
  const fallback = getConfig().BRAND_DESIGN;
  try {
    if (isDatabaseConfigured()) {
      const rows = await query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'design'`);
      const v = (rows[0]?.value as { design?: unknown } | undefined)?.design;
      return isDesign(v) ? v : fallback;
    }
    const v = (JSON.parse(await readFile(designFile(), "utf8")) as { design?: unknown }).design;
    return isDesign(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

export async function saveDesign(design: Design): Promise<void> {
  const value = JSON.stringify({ design });
  if (isDatabaseConfigured()) {
    await getPool().query(
      `INSERT INTO settings (key, value, updated_at) VALUES ('design', $1, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [value],
    );
    return;
  }
  const file = designFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, value);
}
