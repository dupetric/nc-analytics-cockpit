"use client";

import { useState } from "react";
import { Dialog } from "@/components/Dialog";

/**
 * Asks for the name of a report: before the first "Save" of a report that still
 * has the placeholder name, and for "Save as".
 */
export function NameDialog({
  title,
  initial,
  confirm = "Save",
  onSubmit,
  onClose,
}: {
  title: string;
  initial: string;
  /** Label of the confirming button. */
  confirm?: string;
  onSubmit: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(initial);
  const valid = name.trim().length > 0;
  return (
    <Dialog title={title} onClose={onClose} onSubmit={() => valid && onSubmit(name.trim())}>
      <label className="eb-field">
        Report name
        <input className="eb-input" value={name} maxLength={160} data-autofocus onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
      </label>
      <div className="eb-dialog-actions">
        <button type="submit" className="btn small primary" disabled={!valid}>
          {confirm}
        </button>
        <button type="button" className="btn small quiet" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Dialog>
  );
}
