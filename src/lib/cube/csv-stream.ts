import type { SourceRow } from "./definition";

/**
 * Streaming RFC-4180 CSV parser designed for large datasets (hundreds of thousands to
 * millions of rows) with constant Node.js memory usage.
 *
 * Instead of materializing all rows in a single JS array, invokes `onBatch(rows)`
 * every `batchSize` rows (default 25,000) so rows flow straight into ClickHouse
 * staging tables.
 */

export type StreamCsvOptions = {
  delimiter?: string;
  quote?: string;
  batchSize?: number;
  maxRows?: number;
  maxColumns?: number;
};

export type StreamCsvResult =
  | { ok: true; columns: string[]; rowCount: number }
  | { ok: false; error: string };

function detectDelimiter(firstLine: string): string {
  const counts = [";", "\t", ","].map((s) => ({ s, n: firstLine.split(s).length }));
  counts.sort((a, b) => b.n - a.n);
  return counts[0]?.s ?? ",";
}

/**
 * Streams a CSV string or AsyncIterable of UTF-8 chunks in bounded row batches.
 * Guarantees exact RFC-4180 quote handling (`""` escaped quotes, embedded newlines).
 */
export async function streamCsv(
  input: string | AsyncIterable<string | Uint8Array>,
  onBatch: (columns: readonly string[], batch: readonly SourceRow[]) => Promise<void>,
  opts: StreamCsvOptions = {},
): Promise<StreamCsvResult> {
  const batchSize = Math.max(100, Math.min(50_000, opts.batchSize ?? 25_000));
  const maxRows = opts.maxRows ?? 2_000_000;
  const maxColumns = opts.maxColumns ?? 160;
  const quoteChar = opts.quote && opts.quote.length === 1 ? opts.quote : '"';

  let delimiter = opts.delimiter && opts.delimiter.length === 1 ? opts.delimiter : "";
  let columns: string[] | null = null;
  let totalRows = 0;
  let batch: SourceRow[] = [];

  let field = "";
  let record: string[] = [];
  let inQuote = false;
  let pendingQuote = false;
  let firstChunk = true;
  const decoder = new TextDecoder("utf-8");

  async function flushRecord(): Promise<string | null> {
    if (!record.some((f) => f.trim() !== "")) {
      record = [];
      return null;
    }
    if (columns === null) {
      const cols = record.map((c, idx) => c.trim() || `spalte_${idx + 1}`);
      if (cols.length > maxColumns) {
        return `Mehr als ${maxColumns} Spalten sind nicht möglich.`;
      }
      if (new Set(cols).size !== cols.length) {
        return "Spaltennamen in der Kopfzeile müssen eindeutig sein.";
      }
      columns = cols;
      record = [];
      return null;
    }

    totalRows += 1;
    if (totalRows > maxRows) {
      return `Mehr als ${maxRows.toLocaleString("de-DE")} Zeilen sind nicht möglich.`;
    }
    const row: SourceRow = {};
    for (let i = 0; i < columns.length; i += 1) {
      row[columns[i]!] = (record[i] ?? "").trim();
    }
    batch.push(row);
    record = [];

    if (batch.length >= batchSize) {
      const toSend = batch;
      batch = [];
      await onBatch(columns, toSend);
    }
    return null;
  }

  async function processChunk(rawText: string): Promise<string | null> {
    let text = rawText;
    if (firstChunk) {
      firstChunk = false;
      text = text.replace(/^\uFEFF/, "");
      if (!delimiter) {
        const nl = text.indexOf("\n");
        delimiter = detectDelimiter(nl === -1 ? text : text.slice(0, nl));
      }
    }

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;

      if (pendingQuote) {
        pendingQuote = false;
        if (ch === quoteChar) {
          field += quoteChar;
          continue;
        }
        // Previous quote closed the quoted field; fall through to parse `ch` outside quotes
        inQuote = false;
      }

      if (inQuote) {
        if (ch === quoteChar) {
          pendingQuote = true;
        } else {
          field += ch;
        }
        continue;
      }

      if (ch === quoteChar && field === "") {
        inQuote = true;
      } else if (ch === delimiter) {
        record.push(field);
        field = "";
      } else if (ch === "\r") {
        // Ignore CR (LF will flush; bare CR handled if next is not LF)
        if (text[i + 1] !== "\n") {
          record.push(field);
          field = "";
          const err = await flushRecord();
          if (err) return err;
        }
      } else if (ch === "\n") {
        record.push(field);
        field = "";
        const err = await flushRecord();
        if (err) return err;
      } else {
        field += ch;
      }
    }
    return null;
  }

  if (typeof input === "string") {
    const err = await processChunk(input);
    if (err) return { ok: false, error: err };
  } else {
    for await (const chunk of input) {
      const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      const err = await processChunk(text);
      if (err) return { ok: false, error: err };
    }
    const tail = decoder.decode();
    if (tail) {
      const err = await processChunk(tail);
      if (err) return { ok: false, error: err };
    }
  }

  // Final trailing record without trailing newline
  if (field !== "" || record.length > 0) {
    record.push(field);
    field = "";
    const err = await flushRecord();
    if (err) return { ok: false, error: err };
  }

  if (!columns || totalRows === 0) {
    return { ok: false, error: "Die Datei braucht eine Kopfzeile und mindestens eine Datenzeile." };
  }

  if (batch.length > 0) {
    await onBatch(columns, batch);
  }

  return { ok: true, columns, rowCount: totalRows };
}
