import type { SchemaDriftPolicy } from "@/lib/source-types";

/**
 * Pure Schema-Drift Guard for Source Refreshes & Scheduled Syncs.
 *
 * Compares the previously stored column list against the incoming schema from a
 * refresh and enforces the configured `SchemaDriftPolicy`:
 *   - `"evolve"` (default): allow all additions and removals automatically.
 *   - `"warn"`:   allow the refresh, but surface a structured warning if columns changed.
 *   - `"strict"`: abort the refresh (`allowed: false`) if any previously present column
 *                 disappeared (breaking change for existing Cube mappings & SQL views),
 *                 leaving the live Bronze/Silver tables untouched.
 */

export interface SchemaDriftEvaluation {
  policy: SchemaDriftPolicy;
  added: string[];
  removed: string[];
  hasChanges: boolean;
  allowed: boolean;
  warning: string | null;
  blockReason: string | null;
}

export function normalizeSchemaDriftPolicy(value: unknown): SchemaDriftPolicy {
  if (value === "warn" || value === "strict" || value === "evolve") return value;
  return "evolve";
}

export function evaluateSchemaDrift(
  previousColumns: readonly string[],
  nextColumns: readonly string[],
  policyInput?: SchemaDriftPolicy,
): SchemaDriftEvaluation {
  const policy = normalizeSchemaDriftPolicy(policyInput);
  const before = new Set(previousColumns);
  const after = new Set(nextColumns);

  const added = nextColumns.filter((c) => !before.has(c));
  const removed = previousColumns.filter((c) => !after.has(c));
  const hasChanges = added.length > 0 || removed.length > 0;

  if (policy === "strict" && removed.length > 0) {
    const preview = removed.slice(0, 6).join(", ");
    const suffix = removed.length > 6 ? ` (+${removed.length - 6})` : "";
    return {
      policy,
      added,
      removed,
      hasChanges,
      allowed: false,
      warning: null,
      blockReason: `Schema-Drift blockiert (Strict-Modus): ${removed.length} erwartete Spalte(n) fehlen (${preview}${suffix}). Bestehende Daten bleiben unverändert.`,
    };
  }

  let warning: string | null = null;
  if (policy === "warn" && hasChanges) {
    const parts: string[] = [];
    if (added.length > 0) parts.push(`+${added.length} neu (${added.slice(0, 4).join(", ")})`);
    if (removed.length > 0) parts.push(`-${removed.length} entfernt (${removed.slice(0, 4).join(", ")})`);
    warning = `Schema-Änderung erkannt: ${parts.join("; ")}.`;
  } else if (policy === "strict" && added.length > 0) {
    warning = `Neue Spalten erkannt (+${added.length}: ${added.slice(0, 4).join(", ")}).`;
  }

  return {
    policy,
    added,
    removed,
    hasChanges,
    allowed: true,
    warning,
    blockReason: null,
  };
}
