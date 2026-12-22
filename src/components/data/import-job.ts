import type { MappingData } from "@/lib/cube/mapping-data";
import type { SyncJobRecord } from "@/lib/sync/queue";

export type JobStatus = Pick<
  SyncJobRecord,
  "id" | "status" | "createdAt" | "attempts" | "maxAttempts" | "runAfter" | "lastError"
>;
type Status = { job: JobStatus } & Partial<Pick<MappingData, "source" | "preview">>;

export function jobLabel(job: JobStatus, english = false) {
  const prefix = "#" + job.id + " · ";
  if (job.status === "running") return prefix + (english ? "Importing…" : "Import läuft …");
  if (job.attempts) {
    const time = new Date(job.runAfter).toLocaleTimeString("de-DE", {
      timeZone: "Europe/Berlin",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    return prefix + (english ? "Retry at " : "Nächster Versuch um ") + time;
  }
  if (Date.now() - Date.parse(job.createdAt) > 60000)
    return prefix + (english ? "Still queued. Check the worker." : "Wartet länger als eine Minute. Worker prüfen.");
  return prefix + (english ? "Queued" : "In Warteschlange");
}

function pause(signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, 2000);
    signal.addEventListener("abort", done, { once: true });
  });
}

// Leaving the page stops observation only. The worker keeps the durable job.
export async function followImport(
  cubeId: string,
  signal: AbortSignal,
  progress: (job: JobStatus) => void,
  preview = false,
): Promise<Status> {
  const res = await fetch("/api/data/cubes/" + encodeURIComponent(cubeId) + "/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ async: true }),
    signal,
  });
  const queued = await res.json().catch(() => null);
  if (res.status !== 202 || !Number.isSafeInteger(queued?.jobId))
    throw new Error(
      queued?.error ?? (preview ? "Import could not be queued." : "Import konnte nicht eingereiht werden."),
    );
  const params = new URLSearchParams({ jobId: String(queued.jobId) });
  if (preview) params.set("cubeId", cubeId);
  window.dispatchEvent(new Event("cockpit:sync"));
  let failures = 0;
  while (!signal.aborted) {
    let state: Status;
    try {
      const response = await fetch("/api/data/sync-runs?" + params, { cache: "no-store", signal });
      if (!response.ok) throw new Error();
      state = await response.json();
      if (state.job.id !== queued.jobId) throw new Error();
      failures = 0;
    } catch {
      if (++failures >= 3)
        throw new Error(
          "#" +
            queued.jobId +
            " · " +
            (preview ? "Status unavailable. Check Sync history." : "Status nicht verfügbar. Sync-Verlauf prüfen."),
        );
      if (!signal.aborted) await pause(signal);
      continue;
    }
    if (signal.aborted) break;
    const job = state.job;
    if (job.status !== "queued" && job.status !== "running") {
      window.dispatchEvent(new Event("cockpit:sync"));
      if (job.status === "succeeded") return state;
      throw new Error(job.lastError ?? (preview ? "Import failed." : "Import fehlgeschlagen."));
    }
    progress(job);
    await pause(signal);
  }
  throw new DOMException("Aborted", "AbortError");
}
