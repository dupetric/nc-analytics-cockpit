"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import type { TimeBoundUnit, TimeBound, TimeFilter } from "@/lib/cube/time";
import { Icon } from "./icons";

const UNITS: readonly TimeBoundUnit[] = ["day", "week", "month", "quarter", "year"];

function formatBoundShort(b: TimeBound | undefined): string {
  if (!b) return "…";
  if (b.kind === "exact") return b.day;
  const sign = b.offset > 0 ? `+${b.offset}` : String(b.offset);
  return `${sign} ${b.unit}`;
}

/**
 * Compact inline "Filter time" editor inside the expanded Time dimension card.
 * Supports quick presets, exact ISO date bounds, and relative bounds (`offset` + `unit`).
 */
export function TimeFilterControl({
  value,
  onApply,
}: {
  value: TimeFilter | undefined;
  /** Applies the time filter (or clears it when `null`). Returns an error message on refusal. */
  onApply: (next: TimeFilter | null) => string | null;
}) {
  const t = useTranslations("reportBuilder.timeFilter");
  const tErr = useTranslations("reportBuilder.errors");
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"exact" | "relative">(
    value?.from?.kind === "relative" || value?.to?.kind === "relative" ? "relative" : "exact",
  );
  const [fromDay, setFromDay] = useState(value?.from?.kind === "exact" ? value.from.day : "");
  const [toDay, setToDay] = useState(value?.to?.kind === "exact" ? value.to.day : "");
  const [fromOffset, setFromOffset] = useState(value?.from?.kind === "relative" ? String(value.from.offset) : "-30");
  const [fromUnit, setFromUnit] = useState<TimeBoundUnit>(value?.from?.kind === "relative" ? value.from.unit : "day");
  const [toOffset, setToOffset] = useState(value?.to?.kind === "relative" ? String(value.to.offset) : "0");
  const [toUnit, setToUnit] = useState<TimeBoundUnit>(value?.to?.kind === "relative" ? value.to.unit : "day");
  const [error, setError] = useState<string | null>(null);

  const active = !!(value?.from || value?.to);

  function unitLabel(unit: TimeBoundUnit): string {
    switch (unit) {
      case "day":
        return t("unitDay");
      case "week":
        return t("unitWeek");
      case "month":
        return t("unitMonth");
      case "quarter":
        return t("unitQuarter");
      case "year":
        return t("unitYear");
      default:
        return unit;
    }
  }

  function applyPreset(next: TimeFilter) {
    setError(null);
    const err = onApply(next);
    if (err) {
      setError(err);
      return;
    }
    if (next.from?.kind === "relative") {
      setMode("relative");
      setFromOffset(String(next.from.offset));
      setFromUnit(next.from.unit);
    }
    if (next.to?.kind === "relative") {
      setToOffset(String(next.to.offset));
      setToUnit(next.to.unit);
    }
    if (next.from?.kind === "exact") {
      setMode("exact");
      setFromDay(next.from.day);
      setToDay(next.to?.kind === "exact" ? next.to.day : "");
    }
  }

  function submit() {
    setError(null);
    if (mode === "exact") {
      const tf: TimeFilter = {};
      if (fromDay.trim()) tf.from = { kind: "exact", day: fromDay.trim() };
      if (toDay.trim()) tf.to = { kind: "exact", day: toDay.trim() };
      if (!tf.from && !tf.to) {
        onApply(null);
        setOpen(false);
        return;
      }
      const err = onApply(tf);
      if (err) setError(err);
      else setOpen(false);
      return;
    }

    const tf: TimeFilter = {};
    if (fromOffset.trim() !== "") {
      const n = Number(fromOffset);
      if (!Number.isInteger(n)) {
        setError(tErr("invalidTimeFilter"));
        return;
      }
      tf.from = { kind: "relative", offset: n, unit: fromUnit };
    }
    if (toOffset.trim() !== "") {
      const n = Number(toOffset);
      if (!Number.isInteger(n)) {
        setError(tErr("invalidTimeFilter"));
        return;
      }
      tf.to = { kind: "relative", offset: n, unit: toUnit };
    }
    if (!tf.from && !tf.to) {
      onApply(null);
      setOpen(false);
      return;
    }
    const err = onApply(tf);
    if (err) setError(err);
    else setOpen(false);
  }

  return (
    <div className="eb-card-section eb-timefilter">
      <div className="eb-timefilter-bar">
        <button
          type="button"
          className={`eb-chip${active ? " all" : ""}`}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        >
          <Icon name="calendar" />
          <span>{t("button")}</span>
          {active && (
            <span className="eb-tile-sum">
              {formatBoundShort(value?.from)} – {formatBoundShort(value?.to)}
            </span>
          )}
        </button>
        {active && (
          <button
            type="button"
            className="eb-link-btn"
            onClick={() => {
              setError(null);
              onApply(null);
            }}
          >
            {t("clear")}
          </button>
        )}
      </div>

      {open && (
        <div className="eb-timefilter-box">
          <div className="eb-chips">
            <button
              type="button"
              className="eb-chip"
              onClick={() =>
                applyPreset({
                  from: { kind: "relative", offset: -7, unit: "day" },
                  to: { kind: "relative", offset: 0, unit: "day" },
                })
              }
            >
              {t("presetLast7")}
            </button>
            <button
              type="button"
              className="eb-chip"
              onClick={() =>
                applyPreset({
                  from: { kind: "relative", offset: -30, unit: "day" },
                  to: { kind: "relative", offset: 0, unit: "day" },
                })
              }
            >
              {t("presetLast30")}
            </button>
            <button
              type="button"
              className="eb-chip"
              onClick={() =>
                applyPreset({
                  from: { kind: "relative", offset: 0, unit: "year" },
                  to: { kind: "relative", offset: 0, unit: "day" },
                })
              }
            >
              {t("presetThisYear")}
            </button>
          </div>

          <div className="eb-seg" role="radiogroup" aria-label={t("title")}>
            <button type="button" role="radio" aria-checked={mode === "exact"} onClick={() => setMode("exact")}>
              {t("exact")}
            </button>
            <button type="button" role="radio" aria-checked={mode === "relative"} onClick={() => setMode("relative")}>
              {t("relative")}
            </button>
          </div>

          {mode === "exact" ? (
            <div className="eb-timefilter-grid">
              <label className="eb-field">
                {t("from")}
                <input type="date" className="eb-input" value={fromDay} onChange={(e) => setFromDay(e.target.value)} />
              </label>
              <label className="eb-field">
                {t("to")}
                <input type="date" className="eb-input" value={toDay} onChange={(e) => setToDay(e.target.value)} />
              </label>
            </div>
          ) : (
            <div className="eb-timefilter-grid">
              <div className="eb-field">
                <span>{t("from")}</span>
                <div className="eb-timefilter-rel">
                  <input
                    type="number"
                    className="eb-input"
                    aria-label={`${t("from")} ${t("offsetLabel")}`}
                    value={fromOffset}
                    onChange={(e) => setFromOffset(e.target.value)}
                  />
                  <select
                    className="eb-input"
                    aria-label={`${t("from")} ${t("unitLabel")}`}
                    value={fromUnit}
                    onChange={(e) => setFromUnit(e.target.value as TimeBoundUnit)}
                  >
                    {UNITS.map((u) => (
                      <option key={u} value={u}>
                        {unitLabel(u)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="eb-field">
                <span>{t("to")}</span>
                <div className="eb-timefilter-rel">
                  <input
                    type="number"
                    className="eb-input"
                    aria-label={`${t("to")} ${t("offsetLabel")}`}
                    value={toOffset}
                    onChange={(e) => setToOffset(e.target.value)}
                  />
                  <select
                    className="eb-input"
                    aria-label={`${t("to")} ${t("unitLabel")}`}
                    value={toUnit}
                    onChange={(e) => setToUnit(e.target.value as TimeBoundUnit)}
                  >
                    {UNITS.map((u) => (
                      <option key={u} value={u}>
                        {unitLabel(u)}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          )}

          {error && (
            <p className="eb-formula-error" role="alert">
              {error}
            </p>
          )}

          <div className="eb-timefilter-actions">
            <button type="button" className="btn small primary" onClick={submit}>
              {t("apply")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
