import "server-only";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "@/lib/atomic-write";
import path from "node:path";
import { decryptSourceConfig, encryptSourceConfig } from "./source-secrets";
import { SOURCE_KINDS, type DataSource, type SourceConfig, type SourceKind } from "./source-types";

/*
 * Datei-Store für data_sources (A4): gilt nur, wenn keine Datenbank
 * konfiguriert ist (isDatabaseConfigured() = false). Jede Quelle ist eine
 * Datei data/data-sources/{key}.json im DataSource-Shape. Die ID ist eine
 * fortlaufende Nummer (High-Water-Mark in .next-id.json), damit sich das
 * Verhalten der API-Wege (/api/admin/sources/{id}) exakt wie der DB-Weg liest.
 * Bei konfigurierter DB bleibt PostgreSQL die alleinige Quelle (kein Dual-Write).
 */

const DIR = path.resolve(process.cwd(), "data", "data-sources");
const NEXT_ID_FILE = path.join(DIR, ".next-id.json");

export const SOURCE_KEY_RE_FILE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function fileFor(key: string): string | null {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(key)) return null;
  const file = path.resolve(DIR, `${key}.json`);
  return path.dirname(file) === DIR ? file : null;
}

function toSource(value: unknown): DataSource | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const kind = (SOURCE_KINDS as readonly string[]).includes(String(v.kind)) ? (String(v.kind) as SourceKind) : "api";
  const config = typeof v.config === "object" && v.config !== null ? decryptSourceConfig(v.config as SourceConfig) : {};
  return {
    id: Number(v.id),
    key: String(v.key),
    name: String(v.name),
    kind,
    config,
    enabled: Boolean(v.enabled),
    createdAt: String(v.createdAt),
    updatedAt: String(v.updatedAt),
  };
}

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^﻿/, ""));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(JSON.stringify({ event: "data_sources_read_failed", file, error: String(err) }));
    }
    return null;
  }
}

async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await mkdir(DIR, { recursive: true });
  await writeFileAtomic(file, JSON.stringify(value, null, 2));
}

async function listFiles(): Promise<string[]> {
  const names = await readdir(DIR).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".json") && !n.startsWith(".")).map((n) => n.slice(0, -5)).sort();
}

async function allSources(): Promise<DataSource[]> {
  const stored = await Promise.all((await listFiles()).map(async (key) => toSource(await readJsonFile(path.join(DIR, `${key}.json`)))));
  return stored.filter((s): s is DataSource => s !== null);
}

async function findSource(id: number): Promise<DataSource | null> {
  return (await allSources()).find((s) => s.id === id) ?? null;
}

async function readNextId(): Promise<number> {
  const raw = await readJsonFile(NEXT_ID_FILE);
  const n = Number((raw as { nextId?: unknown } | null)?.nextId);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

export async function fileListSources(): Promise<DataSource[]> {
  return allSources();
}

export async function fileCreateSource(input: {
  key: string;
  name: string;
  kind: SourceKind;
  config?: Record<string, unknown>;
  enabled?: boolean;
}): Promise<DataSource> {
  const key = input.key.trim();
  const name = input.name.trim();
  if (!SOURCE_KEY_RE_FILE.test(key)) {
    throw new Error("Ungültiger Quell-Key (a-z, 0-9, _ und –, 1–64).");
  }
  if (!name) throw new Error("Name darf nicht leer sein.");
  const kind: SourceKind = (SOURCE_KINDS as readonly string[]).includes(input.kind) ? input.kind : "api";

  const existing = await allSources();
  if (existing.some((s) => s.key === key)) throw new Error(`Quelle "${key}" existiert bereits.`);

  const id = await readNextId();
  const now = new Date().toISOString();
  const stored: DataSource = {
    id,
    key,
    name,
    kind,
    config: encryptSourceConfig(input.config),
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  };
  const file = fileFor(key);
  if (!file) throw new Error("Ungültiger Quell-Key (a-z, 0-9, _ und –, 1–64).");
  await writeJsonFile(file, stored);
  await writeJsonFile(NEXT_ID_FILE, { nextId: id + 1 });
  return { ...stored, config: decryptSourceConfig(stored.config) };
}

export type DataSourcePatch = {
  name?: string;
  kind?: SourceKind;
  config?: Record<string, unknown>;
  enabled?: boolean;
};

export async function fileUpdateSource(id: number, patch: DataSourcePatch): Promise<DataSource> {
  const current = await findSource(id);
  if (!current) throw new Error("Quelle nicht gefunden.");
  if (patch.name !== undefined) {
    if (!patch.name.trim()) throw new Error("Name darf nicht leer sein.");
    current.name = patch.name.trim();
  }
  if (patch.kind !== undefined) {
    current.kind = (SOURCE_KINDS as readonly string[]).includes(patch.kind) ? patch.kind : "api";
  }
  if (patch.config !== undefined) current.config = (patch.config ?? {}) as SourceConfig;
  if (patch.enabled !== undefined) current.enabled = Boolean(patch.enabled);
  current.updatedAt = new Date().toISOString();
  const file = fileFor(current.key);
  if (!file) throw new Error("Quelle nicht gefunden.");
  const toStore: DataSource = { ...current, config: encryptSourceConfig(current.config) };
  await writeJsonFile(file, toStore);
  return current;
}

export async function fileDeleteSource(id: number): Promise<void> {
  const current = await findSource(id);
  if (!current) throw new Error("Quelle nicht gefunden.");
  const file = fileFor(current.key);
  if (file) await unlink(file).catch(() => undefined);
}
