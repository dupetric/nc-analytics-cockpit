import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { getConfig } from "../../src/lib/config";
import { fail } from "./runtime";

// The manifest contains logical names only. Directories always come from local config.
function stores() {
  const c = getConfig();
  const id = /^[a-zA-Z0-9_-]+\.json$/;
  const snapshot = /^(latest|\d{4}-\d{2}-\d{2})\.json$/;
  return {
    cubes: [path.join(c.DATA_MODEL_DIR, "cubes"), id],
    sources: [path.join(c.DATA_MODEL_DIR, "sources"), id],
    connectors: ["data/data-sources", /^(\.next-id|[a-z0-9_-]+)\.json$/],
    dashboards: [c.DASHBOARDS_DIR, id],
    home: [path.join(c.DASHBOARDS_DIR, "home"), /^[a-f0-9]{32}\.json$/],
    spaces: [path.dirname(c.DASHBOARDS_DIR), /^dashboard-spaces\.json$/],
    folders: [path.dirname(c.REPORT_DEFINITIONS_DIR), /^report-folders\.json$/],
    reports: [c.REPORT_DEFINITIONS_DIR, id],
    sync: [c.DATA_MODEL_DIR, /^sync-(jobs|runs)\.json$/],
    alertrules: [c.DATA_MODEL_DIR, /^alerts-rules\.json$/],
    alertdeliveries: [c.DATA_MODEL_DIR, /^alerts-deliveries\.json$/],
    settings: [c.SETTINGS_DIR, /^(design|brand|theme|ai|audit)\.json$/],
    basic: [path.join(c.REPORTS_DIR, "basic"), snapshot],
    technical: [path.join(c.REPORTS_DIR, "technical"), snapshot],
  } as const;
}

export type Store = keyof ReturnType<typeof stores>;
export function destination(name: string) {
  const match = /^([a-z]+)@([.a-zA-Z0-9_-]+)$/.exec(name);
  if (!match || !Object.hasOwn(stores(), match[1])) fail("Unknown file store");
  const store = match[1] as Store;
  const [dir, allowed] = stores()[store];
  const file = match[2];
  if (!allowed.test(file)) fail("Invalid file name");
  return { store, file, name, target: path.resolve(dir, file) };
}

export async function projectFiles() {
  const files: ReturnType<typeof destination>[] = [];
  for (const [store, [dir, allowed]] of Object.entries(stores())) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const file of names.sort()) {
      if (!allowed.test(file)) {
        if (
          file.endsWith(".json") &&
          !["sync", "alertrules", "alertdeliveries", "spaces", "folders", "settings"].includes(store)
        ) {
          fail("Unexpected JSON filename in " + store);
        }
        continue;
      }
      const entry = destination(store + "@" + file);
      if (!(await lstat(entry.target)).isFile()) fail("Not a regular file: " + entry.name);
      files.push(entry);
    }
  }
  return files;
}

export async function readJson(file: string): Promise<unknown> {
  const text = await readFile(file, "utf8");
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    fail("Invalid JSON in " + path.basename(file));
  }
}
