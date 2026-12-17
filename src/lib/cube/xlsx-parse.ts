/**
 * Zero-dependency OOXML Excel (`.xlsx`) parser using Node's built-in `node:zlib`.
 *
 * Reads standard ZIP Central Directory entries (stored or deflate), parses
 * `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`, `xl/sharedStrings.xml`,
 * `xl/styles.xml` (for Excel serial date -> ISO `YYYY-MM-DD` detection), and
 * `xl/worksheets/sheetN.xml` sparse cell references into flat `FetchedRow[]`.
 *
 * Includes zip-bomb guards (max entries & max uncompressed bytes).
 */

import { inflateRawSync } from "node:zlib";
import type { FetchedRow } from "@/lib/source-types";

const MAX_ZIP_ENTRIES = 250;
const MAX_UNCOMPRESSED_BYTES = 32_000_000;

/** Returns true when `buf` starts with the ZIP local-file magic bytes (`PK\x03\x04`). */
export function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/** Extracts all entries from a ZIP buffer by reading its End-of-Central-Directory & Central Directory. */
function readZipEntries(buf: Buffer): Map<string, Buffer> {
  if (!isZipBuffer(buf)) {
    throw new Error("Datei ist keine gültige .xlsx-Arbeitsmappe (kein ZIP/OOXML-Header).");
  }

  // Locate EOCD signature 0x06054b50 from the end of buffer (max 64 KB comment)
  const minPos = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Ungültige .xlsx-Datei (ZIP-Verzeichnis nicht gefunden).");
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`Die .xlsx-Datei enthält zu viele Einträge (max. ${MAX_ZIP_ENTRIES}).`);
  }

  const files = new Map<string, Buffer>();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Beschädigter ZIP-Eintrag in der .xlsx-Datei.");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("Die .xlsx-Datei überschreitet das entpackte Größenlimit (32 MB).");
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Lokaler ZIP-Header für „${name}“ ungültig.`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = rawSlice;
    } else if (method === 8) {
      data = inflateRawSync(rawSlice, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`Nicht unterstützte ZIP-Komprimierung (${method}) in .xlsx-Datei.`);
    }
    files.set(name.replace(/^\/+/, ""), data);
  }

  return files;
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function attrOf(tag: string, name: string): string | undefined {
  const m = tag.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, "i"));
  return m ? decodeXmlEntities(m[1]!) : undefined;
}

/** Converts an Excel column letter sequence ("A" -> 0, "Z" -> 25, "AA" -> 26). */
function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

/** Built-in OOXML date/datetime number format IDs. */
const BUILTIN_DATE_NUMFMTS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** Heuristic check for custom Excel date format codes (ignoring quoted literals and `[Color]` brackets). */
function isDateFormatCode(code: string): boolean {
  const stripped = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
  return /[ymd]/i.test(stripped) && !/^[^ymd]*[0#?]+/i.test(stripped);
}

/** Parses `xl/styles.xml` and returns the set of `cellXfs` style indices formatted as dates. */
function parseDateStyleIndices(stylesXml: string | undefined): Set<number> {
  const dateStyles = new Set<number>();
  if (!stylesXml) return dateStyles;

  const customDateFmts = new Set<number>();
  for (const m of stylesXml.matchAll(/<numFmt\b([^>]*?)\/?>/g)) {
    const attrs = m[1] ?? "";
    const id = Number(attrOf(attrs, "numFmtId"));
    const code = attrOf(attrs, "formatCode") ?? "";
    if (Number.isFinite(id) && isDateFormatCode(code)) {
      customDateFmts.add(id);
    }
  }

  const xfsMatch = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
  if (!xfsMatch?.[1]) return dateStyles;

  let xfIdx = 0;
  for (const m of xfsMatch[1].matchAll(/<xf\b([^>]*?)(?:\/>|>[\s\S]*?<\/xf>)/g)) {
    const attrs = m[1] ?? "";
    const numFmtId = Number(attrOf(attrs, "numFmtId"));
    if (BUILTIN_DATE_NUMFMTS.has(numFmtId) || customDateFmts.has(numFmtId)) {
      dateStyles.add(xfIdx);
    }
    xfIdx++;
  }
  return dateStyles;
}

/** Converts an Excel serial date number (1900 date system, incl. Lotus 1-2-3 leap-year offset) to `"YYYY-MM-DD"`. */
function excelSerialToIsoDate(serial: number): string {
  // Excel epoch: 1899-12-30 UTC (accounts for Excel's fictional 1900-02-29)
  const wholeDays = Math.floor(serial);
  const ms = Date.UTC(1899, 11, 30) + wholeDays * 86_400_000;
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return String(serial);
  return d.toISOString().slice(0, 10);
}

/** Parses `xl/sharedStrings.xml` into an indexed string array. */
function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const inner = si[1] ?? "";
    let text = "";
    for (const t of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      text += decodeXmlEntities(t[1] ?? "");
    }
    strings.push(text);
  }
  return strings;
}

/** Resolves sheet name -> worksheet path inside the ZIP archive. */
function resolveWorksheetPath(
  files: Map<string, Buffer>,
  requestedSheet?: string,
): { sheetName: string; sheetPath: string; availableSheets: string[] } {
  const wbXml = files.get("xl/workbook.xml")?.toString("utf8");
  const relsXml = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8");

  const relTargets = new Map<string, string>();
  if (relsXml) {
    for (const m of relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
      const attrs = m[1] ?? "";
      const id = attrOf(attrs, "Id");
      const target = attrOf(attrs, "Target");
      if (id && target) {
        const norm = target.startsWith("/") ? target.slice(1) : target.startsWith("xl/") ? target : `xl/${target}`;
        relTargets.set(id, norm);
      }
    }
  }

  const sheets: { name: string; path: string }[] = [];
  if (wbXml) {
    let idx = 1;
    for (const m of wbXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
      const attrs = m[1] ?? "";
      const name = attrOf(attrs, "name") ?? `Sheet${idx}`;
      const rId = attrOf(attrs, "r:id");
      const sheetPath = (rId && relTargets.get(rId)) || `xl/worksheets/sheet${idx}.xml`;
      sheets.push({ name, path: sheetPath });
      idx++;
    }
  }

  if (sheets.length === 0) {
    const fallback = [...files.keys()].find((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k));
    if (!fallback) throw new Error("Keine Tabellenblätter in der .xlsx-Datei gefunden.");
    return { sheetName: "Sheet1", sheetPath: fallback, availableSheets: ["Sheet1"] };
  }

  const availableSheets = sheets.map((s) => s.name);
  const wanted = requestedSheet?.trim();
  if (wanted) {
    const match =
      sheets.find((s) => s.name === wanted) ??
      sheets.find((s) => s.name.toLowerCase() === wanted.toLowerCase());
    if (!match) {
      throw new Error(
        `Tabellenblatt „${wanted}“ nicht gefunden. Verfügbare Blätter: ${availableSheets.join(", ")}.`,
      );
    }
    return { sheetName: match.name, sheetPath: match.path, availableSheets };
  }

  return { sheetName: sheets[0]!.name, sheetPath: sheets[0]!.path, availableSheets };
}

/** Parses one worksheet XML into a dense 2D string grid. */
function parseWorksheetGrid(
  sheetXml: string,
  sharedStrings: readonly string[],
  dateStyleIndices: ReadonlySet<number>,
): string[][] {
  const rows: string[][] = [];
  let maxCols = 0;

  for (const rowMatch of sheetXml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const rowBody = rowMatch[1] ?? "";
    const cells: string[] = [];
    let autoCol = 0;

    for (const cellMatch of rowBody.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1] ?? "";
      const body = cellMatch[2] ?? "";
      const ref = attrOf(attrs, "r");
      const colIdx = ref ? colLettersToIndex(ref.replace(/\d+$/, "")) : autoCol;
      autoCol = colIdx + 1;

      const type = attrOf(attrs, "t") ?? "";
      const styleIdx = Number(attrOf(attrs, "s") ?? "-1");
      let value = "";

      if (type === "inlineStr") {
        for (const t of body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
          value += decodeXmlEntities(t[1] ?? "");
        }
      } else {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const raw = vMatch?.[1] ? decodeXmlEntities(vMatch[1]) : "";
        if (type === "s") {
          const si = Number(raw);
          value = Number.isInteger(si) && si >= 0 ? (sharedStrings[si] ?? "") : "";
        } else if (type === "b") {
          value = raw === "1" ? "true" : "false";
        } else if (type === "str" || type === "e") {
          value = raw;
        } else if (raw !== "") {
          const num = Number(raw);
          if (Number.isFinite(num) && dateStyleIndices.has(styleIdx) && num >= 1 && num < 2958466) {
            value = excelSerialToIsoDate(num);
          } else {
            value = raw;
          }
        }
      }

      cells[colIdx] = value;
      if (colIdx + 1 > maxCols) maxCols = colIdx + 1;
    }

    if (cells.some((c) => c !== undefined && c.trim() !== "")) {
      rows.push(cells);
    }
  }

  return rows.map((r) => {
    const out: string[] = [];
    for (let i = 0; i < maxCols; i++) out.push((r[i] ?? "").trim());
    return out;
  });
}

export type ParseXlsxOptions = {
  /** Optional sheet name (empty = first sheet). */
  sheet?: string;
  /** Whether the first non-empty row contains column headers (default: true). */
  header?: boolean;
};

/** Parses a binary `.xlsx` buffer into flat `FetchedRow[]` + sheet metadata. */
export function parseXlsxBuffer(
  buf: Buffer,
  opts?: ParseXlsxOptions,
): { rows: FetchedRow[]; sheetName: string; availableSheets: string[] } {
  const files = readZipEntries(buf);
  const { sheetName, sheetPath, availableSheets } = resolveWorksheetPath(files, opts?.sheet);
  const sheetXml = files.get(sheetPath)?.toString("utf8");
  if (!sheetXml) {
    throw new Error(`Arbeitsblatt-XML „${sheetPath}“ fehlt in der .xlsx-Datei.`);
  }

  const sharedStrings = parseSharedStrings(files.get("xl/sharedStrings.xml")?.toString("utf8"));
  const dateStyleIndices = parseDateStyleIndices(files.get("xl/styles.xml")?.toString("utf8"));
  const grid = parseWorksheetGrid(sheetXml, sharedStrings, dateStyleIndices);
  if (grid.length === 0) return { rows: [], sheetName, availableSheets };

  const hasHeader = opts?.header !== false;
  const rawHeaders = hasHeader
    ? grid[0]!.map((h, i) => h.trim() || `col_${i + 1}`)
    : grid[0]!.map((_, i) => `col_${i + 1}`);
  // Deduplicate identical headers cleanly
  const seen = new Map<string, number>();
  const headers = rawHeaders.map((h) => {
    const count = seen.get(h) ?? 0;
    seen.set(h, count + 1);
    return count === 0 ? h : `${h}_${count + 1}`;
  });

  const dataRows = hasHeader ? grid.slice(1) : grid;
  const rows: FetchedRow[] = dataRows.map((r) =>
    Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ""])),
  );

  return { rows, sheetName, availableSheets };
}
