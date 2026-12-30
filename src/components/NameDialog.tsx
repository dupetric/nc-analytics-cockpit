"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Dialog } from "@/components/Dialog";

/**
 * A workspace dialog that asks for one name ("New space", "Rename cube").
 * `onSave` returns an error text to show, or null when it worked – then the
 * dialog closes.
 */
export function NameDialog({
  title,
  label,
  initial = "",
  maxLength = 80,
  submitLabel,
  onClose,
  onSave,
}: {
  title: string;
  label: string;
  initial?: string;
  maxLength?: number;
  submitLabel?: string;
  onClose: () => void;
  onSave: (name: string) => Promise<string | null>;
}) {
  const [name, setName] = useState(initial);
  const t = useTranslations("common");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!name.trim() || busy) return;
    setBusy(true);
    const err = await onSave(name.trim());
    setBusy(false);
    if (err) setError(err);
    else onClose();
  }

  return (
    <Dialog title={title} onClose={() => !busy && onClose()} onSubmit={submit}>
      <label className="eb-field">
        {label}
        <input className="dm-input" value={name} maxLength={maxLength} data-autofocus onFocus={(e) => e.target.select()} onChange={(e) => setName(e.target.value)} />
      </label>
      {error && <p className="rb-state err" role="alert">{error}</p>}
      <div className="rp-dialog-actions">
        <button type="button" className="btn small quiet" disabled={busy} onClick={onClose}>{t("cancel")}</button>
        <button type="submit" className="btn small primary" disabled={busy || !name.trim()}>
          {busy ? t("loading") : submitLabel ?? t("save")}
        </button>
      </div>
    </Dialog>
  );
}
