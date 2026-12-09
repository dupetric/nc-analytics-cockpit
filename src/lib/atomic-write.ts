import { randomBytes } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

// Windows: rename onto a target that is open at that moment (a reader, or a save from another
// process replacing it) fails briefly with one of these codes. Retry for up to about 5 s.
const RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_BUDGET_MS = 5000;

function errorCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      if (!RETRY_CODES.has(errorCode(e) ?? "") || Date.now() - started > RETRY_BUDGET_MS) throw e;
      // growing pause with jitter, so competing saves do not retry in step
      const delay = Math.min(100, 2 ** attempt) * (0.5 + Math.random());
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function replaceFile(file: string, content: string): Promise<void> {
  // Its OWN temp file per save: with a fixed name two saves at the same moment write into one
  // file, and the tail of the longer content can stay behind the shorter one.
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
    await renameWithRetry(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Saves in flight per target; saves of one target run one after another within this process. */
const queues = new Map<string, Promise<void>>();

/**
 * Replaces `file` with `content` in one step: write to a unique temp file, then rename onto the
 * target. Readers see either the old or the new document, never a mix. Saves to the same target
 * are applied in call order (last call wins); saves from other processes are safe as well, there
 * the last rename wins. The directory must exist.
 */
export function writeFileAtomic(file: string, content: string): Promise<void> {
  const key = path.resolve(file);
  const run = (queues.get(key) ?? Promise.resolve()).then(() => replaceFile(file, content));
  const tail = run.catch(() => {}); // a failed save must not block the ones behind it
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}
