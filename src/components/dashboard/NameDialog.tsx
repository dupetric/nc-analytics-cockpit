"use client";

import { useState } from "react";

/**
 * A small dialog that asks for one name ("New space", "Rename dashboard").
 * `onSave` returns an error text to show, or null when it worked – then the
 * dialog closes.
 */
export function NameDialog({
  title,
  label,
  initial = "",
  maxLength = 80,
  onClose,
  onSave,
}: {
  title: string;
  label: string;
  initial?: string;
  maxLength?: number;
  onClose: () => void;
  onSave: (name: string) => Promise<string | null>;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    const err = await onSave(name.trim());
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <div className="rp-overlay" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <form className="rp-dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={(e) => void submit(e)}>
        <h3>{title}</h3>
        <label>
          {label}
          <input className="dm-input" value={name} maxLength={maxLength} autoFocus onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} />
        </label>
        {error && (
          <p className="rb-state err" role="alert">
            {error}
          </p>
        )}
        <div className="rp-dialog-actions">
          <button type="button" className="btn small quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn small primary" disabled={busy || !name.trim()}>
            Save
          </button>
        </div>
      </form>
    </div>
  );
}
