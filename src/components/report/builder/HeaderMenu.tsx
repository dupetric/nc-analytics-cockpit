"use client";

import { useState } from "react";
import type { CubeResultColumn } from "@/lib/cube/engine";
import type { CalcFn, CubeQuery, RowFilter, RowFilterOp } from "@/lib/cube/query";
import { hasCalc, ROW_FILTER_CHOICES, rowFilterOf, type HeaderAction } from "./measures";
import type { Member } from "./model";
import { MenuDivider, MenuGroup, MenuItem, Popover } from "./Popover";

/**
 * The menus of the result table: on a measure header, on the header of a calc
 * column ("% of total" …) and on a row member. They only say what was asked for
 * (`HeaderAction`); `applyHeaderAction` turns that into the next query.
 *
 * In a cross table everything applies to the clicked column: the measure together
 * with the member of the column dimension.
 */

export type MenuTarget =
  | { kind: "column"; column: CubeResultColumn; anchor: DOMRect }
  | { kind: "member"; dim: string; dimLabel: string; member: string; memberLabel: string; anchor: DOMRect };

const TOP_CHOICES = [5, 10, 20, 50];
const TIME_AGO: { fn: CalcFn; label: string }[] = [
  { fn: "prev", label: "Previous Period" },
  { fn: "prevChange", label: "Previous Period change" },
  { fn: "prevChangePct", label: "Previous Period change %" },
];

export function HeaderMenu({
  target,
  query,
  timeAgo,
  known,
  onAction,
  onClose,
}: {
  target: MenuTarget;
  query: CubeQuery;
  /** The last row dimension is a time dimension: "previous period" means something. */
  timeAgo: boolean;
  /** Members of the clicked row dimension; undefined when "Remove" cannot be offered. */
  known?: Member[];
  onAction: (action: HeaderAction) => void;
  onClose: () => void;
}) {
  // one section open at a time; "ago" is a section inside "calc"
  const [open, setOpen] = useState<string | null>(null);
  const section = (name: string) => {
    const isOpen = open === name || (name === "calc" && open === "ago");
    return { open: isOpen, onToggle: () => setOpen(isOpen ? null : name) };
  };
  const act = (action: HeaderAction) => {
    onAction(action);
    onClose();
  };

  if (target.kind === "member") {
    return (
      <Popover anchor={target.anchor} onClose={onClose} label={`${target.dimLabel}: ${target.memberLabel}`} className="eb-menu">
        <MenuItem onSelect={() => act({ type: "selectMember", dim: target.dim, member: target.member })}>Select this</MenuItem>
        {known && <MenuItem onSelect={() => act({ type: "removeMember", dim: target.dim, member: target.member, known })}>Remove</MenuItem>}
      </Popover>
    );
  }

  const c = target.column;
  const sorted = query.sort?.by === c.measure && (query.sort.member === undefined || query.sort.member === c.member) ? query.sort.dir : null;
  const order = (
    <MenuGroup label="Order by" {...section("order")}>
      <MenuItem checked={sorted === "desc"} onSelect={() => act({ type: "order", by: c.measure, member: c.member, dir: "desc" })}>
        Descending
      </MenuItem>
      <MenuItem checked={sorted === "asc"} onSelect={() => act({ type: "order", by: c.measure, member: c.member, dir: "asc" })}>
        Ascending
      </MenuItem>
      <MenuItem checked={!query.sort} onSelect={() => act({ type: "order", by: c.measure, dir: null })}>
        No ordering
      </MenuItem>
    </MenuGroup>
  );

  // a calc column: it can be ordered by and removed, nothing else
  if (c.calc && c.of) {
    const of = c.of;
    const fn = c.calc;
    return (
      <Popover anchor={target.anchor} onClose={onClose} label={c.label} className="eb-menu">
        {order}
        <MenuItem onSelect={() => act({ type: "toggleCalc", of, fn })}>Remove</MenuItem>
      </Popover>
    );
  }

  const key = c.measure;
  const top = query.top && query.top.measure === key && query.top.member === c.member ? query.top : null;
  const topGroup = (dir: "top" | "bottom", label: string) => (
    <MenuGroup label={label} {...section(dir)}>
      {TOP_CHOICES.map((n) => (
        <MenuItem key={n} checked={top?.dir === dir && top.n === n} onSelect={() => act({ type: "top", top: { measure: key, ...(c.member !== undefined ? { member: c.member } : {}), n, dir } })}>
          {n}
        </MenuItem>
      ))}
      {query.top && <MenuItem onSelect={() => act({ type: "top", top: null })}>Remove top/bottom</MenuItem>}
    </MenuGroup>
  );

  return (
    <Popover anchor={target.anchor} onClose={onClose} label={c.label} className="eb-menu">
      <MenuGroup label="Add calculated" {...section("calc")}>
        <MenuItem checked={hasCalc(query, key, "pctOfTotal")} onSelect={() => act({ type: "toggleCalc", of: key, fn: "pctOfTotal" })}>
          % of total
        </MenuItem>
        <MenuItem checked={hasCalc(query, key, "cumulative")} onSelect={() => act({ type: "toggleCalc", of: key, fn: "cumulative" })}>
          Cumulative sum
        </MenuItem>
        <MenuGroup
          label="Time ago"
          open={open === "ago"}
          onToggle={() => setOpen(open === "ago" ? "calc" : "ago")}
          disabled={!timeAgo}
          title={timeAgo ? undefined : "Only possible when the last row dimension is a time dimension (e.g. calendar week)."}
        >
          {TIME_AGO.map((t) => (
            <MenuItem key={t.fn} checked={hasCalc(query, key, t.fn)} onSelect={() => act({ type: "toggleCalc", of: key, fn: t.fn })}>
              {t.label}
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuGroup>
      <MenuItem onSelect={() => act({ type: "selectMeasure", key })}>Select this</MenuItem>
      <MenuItem onSelect={() => act({ type: "removeMeasure", key })}>Remove</MenuItem>
      <MenuDivider />
      {order}
      {topGroup("top", "Top rows")}
      {topGroup("bottom", "Bottom rows")}
      <MenuGroup label="Filter rows" {...section("filter")}>
        <RowFilterForm
          current={rowFilterOf(query, key, c.member)}
          unit={c.unit}
          onApply={(f) => act({ type: "filterRows", filter: { measure: key, ...(c.member !== undefined ? { member: c.member } : {}), ...f } })}
          onClear={() => act({ type: "clearRowFilter", measure: key, member: c.member })}
        />
      </MenuGroup>
    </Popover>
  );
}

/** German and English decimal notation both read as a number; anything else is not one. */
function parseNumber(text: string): number | null {
  const t = text.trim().replace(/\s/g, "");
  if (!/^-?(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return null;
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

const shown = (v: number | undefined) => (v === undefined ? "" : String(v).replace(".", ","));

/** "Filter rows": keep the rows whose value of this column passes the comparison. */
function RowFilterForm({
  current,
  unit,
  onApply,
  onClear,
}: {
  current: RowFilter | undefined;
  unit?: string;
  onApply: (f: Pick<RowFilter, "op" | "value" | "value2">) => void;
  onClear: () => void;
}) {
  const [op, setOp] = useState<RowFilterOp>(current?.op ?? "gt");
  const [a, setA] = useState(shown(current?.value));
  const [b, setB] = useState(shown(current?.value2));
  const va = parseNumber(a);
  const vb = parseNumber(b);
  const valid = va !== null && (op !== "between" || vb !== null);

  function apply() {
    if (va === null) return;
    if (op !== "between") return onApply({ op, value: va });
    if (vb === null) return;
    // the smaller bound first, whatever order they were typed in
    onApply({ op, value: Math.min(va, vb), value2: Math.max(va, vb) });
  }

  // not a <form>: the menu may sit inside one, and Enter must only apply the filter
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    apply();
  };

  return (
    <div className="eb-filterform">
      <div className="eb-filterform-row">
        <select className="eb-input" value={op} aria-label="Comparison" onChange={(e) => setOp(e.target.value as RowFilterOp)}>
          {ROW_FILTER_CHOICES.map((o) => (
            <option key={o.op} value={o.op}>
              {o.label}
            </option>
          ))}
        </select>
        <input className="eb-input" inputMode="decimal" value={a} placeholder={op === "between" ? "from" : "Value"} aria-label={op === "between" ? "Lower bound" : "Value"} onChange={(e) => setA(e.target.value)} onKeyDown={onEnter} />
        {op === "between" && <input className="eb-input" inputMode="decimal" value={b} placeholder="to" aria-label="Upper bound" onChange={(e) => setB(e.target.value)} onKeyDown={onEnter} />}
        {unit && <span className="eb-muted">{unit}</span>}
      </div>
      <div className="eb-filterform-row">
        <button type="button" className="btn small primary" disabled={!valid} onClick={apply}>
          Apply
        </button>
        {/* with a filter on this column: removes it; otherwise empties the fields */}
        <button
          type="button"
          className="btn small ghost"
          onClick={() => {
            if (current) return onClear();
            setA("");
            setB("");
          }}
        >
          Clear
        </button>
      </div>
    </div>
  );
}
