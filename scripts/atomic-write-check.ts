// Atomares Speichern: viele gleichzeitige Saves unterschiedlich langer Dokumente auf EIN Ziel.
// Die Datei muss danach immer parsen und genau einem der geschriebenen Dokumente entsprechen
// (last writer wins ist ok, eine gemischte Datei nicht). Läuft im OS-Temp-Verzeichnis.
import { fork } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "../src/lib/atomic-write";

function check(name: string, ok: boolean, extra = "") {
  console.log(`${ok ? "ok  " : "FAIL"} – ${name}${extra ? ` (${extra})` : ""}`);
  if (!ok) process.exitCode = 1;
}

const ROUNDS = 15;
const WRITERS = 32;
const PROCESSES = 4;
const PROCESS_ROUNDS = 5;

/** Dokumente stark unterschiedlicher Länge (rund 60 Byte bis 250 kB), wie ein Dashboard mit mehr oder weniger Kacheln. */
function documents(): string[] {
  return Array.from({ length: WRITERS }, (_, i) => {
    const tiles = Array.from({ length: (i * i * 3) % 1500 }, (_, t) => ({ id: `tile-${i}-${t}`, x: t % 12, y: t, w: 4, h: 3, title: `Kachel ${t} äöü` }));
    return JSON.stringify({ slug: "wochenstart-support", writer: i, tiles, updatedAt: new Date(1_700_000_000_000 + i).toISOString() }, null, 2);
  });
}

function shuffled<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Kindprozess: speichert alle Dokumente mehrfach gleichzeitig auf das Ziel; Exit-Code = Anzahl fehlgeschlagener Saves (max. 100). */
async function worker(target: string): Promise<void> {
  const docs = documents();
  let failed = 0;
  for (let round = 0; round < PROCESS_ROUNDS; round++) {
    const results = await Promise.allSettled(shuffled(docs).map((d) => writeFileAtomic(target, d)));
    for (const r of results) {
      if (r.status === "rejected") {
        failed++;
        if (failed === 1) console.error(`Save fehlgeschlagen: ${String(r.reason)}`);
      }
    }
  }
  process.exitCode = Math.min(failed, 100);
}

function runWorker(target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ["--worker", target]);
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main(): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "atomic-write-check-"));
  try {
    const target = path.join(dir, "wochenstart-support.json");
    const docs = documents();
    const known = new Set(docs);
    const lengths = docs.map((d) => d.length);
    check("Dokumente unterschiedlich lang", new Set(lengths).size > WRITERS / 2, `${Math.min(...lengths)}–${Math.max(...lengths)} Zeichen`);

    let writeErrors = 0;
    let badAfterRound = 0;
    let badWhileWriting = 0;
    let readsWhileWriting = 0;
    let firstBad = "";

    const inspect = (raw: string): boolean => {
      try {
        JSON.parse(raw);
      } catch (e) {
        firstBad ||= `kein JSON: ${(e as Error).message}`;
        return false;
      }
      if (!known.has(raw)) {
        firstBad ||= "parst, entspricht aber keinem geschriebenen Dokument";
        return false;
      }
      return true;
    };

    await writeFileAtomic(target, docs[0]);
    for (let round = 0; round < ROUNDS; round++) {
      let writing = true;
      // Leser während der Saves: was sie zu sehen bekommen, muss ebenfalls ein ganzes Dokument sein
      const reader = (async () => {
        while (writing) {
          const raw = await readFile(target, "utf8").catch(() => null); // Windows: Öffnen kann mitten im Ersetzen kurz scheitern
          if (raw !== null) {
            readsWhileWriting++;
            if (!inspect(raw)) badWhileWriting++;
          }
          await new Promise((resolve) => setTimeout(resolve, 1)); // sonst hält der Leser die Datei praktisch dauerhaft offen
        }
      })();
      const results = await Promise.allSettled(shuffled(docs).map((d) => writeFileAtomic(target, d)));
      writing = false;
      await reader;
      for (const r of results) {
        if (r.status === "rejected") {
          writeErrors++;
          firstBad ||= `Save fehlgeschlagen: ${String(r.reason)}`;
        }
      }
      if (!inspect(await readFile(target, "utf8"))) badAfterRound++;
    }

    const total = ROUNDS * WRITERS;
    check(`${total} gleichzeitige Saves ohne Fehler`, writeErrors === 0, writeErrors ? `${writeErrors} Fehler; ${firstBad}` : `${ROUNDS} Runden × ${WRITERS}`);
    check("nach jeder Runde: Datei parst und ist eines der Dokumente", badAfterRound === 0, badAfterRound ? `${badAfterRound} kaputt; ${firstBad}` : "");
    check("während der Saves gelesen: immer ein ganzes Dokument", badWhileWriting === 0, badWhileWriting ? `${badWhileWriting} von ${readsWhileWriting} kaputt; ${firstBad}` : `${readsWhileWriting} Lesevorgänge`);

    // Mehrere Prozesse auf dasselbe Ziel: hier greift keine Warteschlange, nur der eigene Temp-Name je Save
    let writingProcs = true;
    let badAcross = 0;
    let readsAcross = 0;
    const procReader = (async () => {
      while (writingProcs) {
        const raw = await readFile(target, "utf8").catch(() => null);
        if (raw !== null) {
          readsAcross++;
          if (!inspect(raw)) badAcross++;
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    const codes = await Promise.all(Array.from({ length: PROCESSES }, () => runWorker(target)));
    writingProcs = false;
    await procReader;
    const procFailed = codes.reduce((a, b) => a + b, 0);
    check(`${PROCESSES} Prozesse × ${PROCESS_ROUNDS * WRITERS} Saves ohne Fehler`, procFailed === 0, procFailed ? `Exit-Codes ${codes.join(", ")}` : "");
    check("mehrere Prozesse: währenddessen immer ein ganzes Dokument", badAcross === 0, badAcross ? `${badAcross} von ${readsAcross} kaputt; ${firstBad}` : `${readsAcross} Lesevorgänge`);
    check("mehrere Prozesse: Datei parst und ist eines der Dokumente", inspect(await readFile(target, "utf8")), firstBad);

    const left = (await readdir(dir)).filter((n) => n !== path.basename(target));
    check("keine Temp-Dateien übrig", left.length === 0, left.slice(0, 3).join(", "));

    // Rename scheitert (Ziel ist ein Verzeichnis): Fehler kommt an, Temp-Datei wird entfernt
    const blocked = path.join(dir, "blocked.json");
    await mkdir(blocked);
    let threw = false;
    await writeFileAtomic(blocked, docs[1]).catch(() => {
      threw = true;
    });
    const afterFail = (await readdir(dir)).filter((n) => n.endsWith(".tmp"));
    check("fehlgeschlagener Rename: Fehler wird geworfen", threw);
    check("fehlgeschlagener Rename: Temp-Datei entfernt", afterFail.length === 0, afterFail.join(", "));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const workerTarget = process.argv[2] === "--worker" ? process.argv[3] : undefined;
(workerTarget ? worker(workerTarget) : main()).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
