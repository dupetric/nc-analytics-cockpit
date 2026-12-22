import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { fail } from "./runtime";

export async function digest(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile()) fail("Expected a regular file");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return { bytes: stat.size, sha256: hash.digest("hex") };
}

// Hash the logical row stream separately for read-back checks after import.
export async function writeRows(lines: AsyncIterable<string>, file?: string) {
  const hash = createHash("sha256");
  let rows = 0;
  async function* encode() {
    for await (const line of lines) {
      hash.update(line).update("\n");
      rows++;
      yield line + "\n";
    }
  }
  if (file) {
    await pipeline(encode(), createGzip(), createWriteStream(file, { flags: "wx", mode: 0o600 }));
  } else {
    for await (const line of encode()) void line;
  }
  return { rows, content: hash.digest("hex") };
}

export async function* readRows(file: string) {
  const input = createReadStream(file);
  const stream = createGunzip();
  const completion = pipeline(input, stream);
  completion.catch(() => undefined);
  stream.setEncoding("utf8");
  let rest = "";
  try {
    for await (const chunk of stream) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      yield* lines;
    }
    await completion;
    if (rest) fail("Truncated row stream");
  } finally {
    stream.destroy();
    input.destroy();
  }
}

export function checkRows(expected: { rows: number; content: string }, actual: { rows: number; content: string }) {
  if (expected.rows !== actual.rows || expected.content !== actual.content) fail("Row count or content mismatch");
}
