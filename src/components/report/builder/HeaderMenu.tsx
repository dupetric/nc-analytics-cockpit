"use client";

import { useState } from "react";
import type { CubeResultColumn } from "@/lib/cube/engine";
import { drillLevels, prevDrillLevel } from "@/lib/cube/hierarchy";
import type { CalcFn, CubeQuery, RowFilter, RowFilterOp } from "@/lib/cube/query";
import type { CubeDef } from "@/lib/cube/schema";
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
  cube,
  query,
  timeAgo,
  known,
  onAction,
  onDrillThrough,
  onClose,
}: {
  target: MenuTarget;
  cube: CubeDef;
  query: CubeQuery;
  /** The last row dimension is a time dimension: "previous period" means something. */
  timeAgo: boolean;
  /** Members of the clicked row dimension; undefined when "Remove" cannot be offered. */
  known?: Member[];
  onAction: (action: HeaderAction) => void;
  /** Opens drill-through for the clicked row member. */
  onDrillThrough?: (dim: string, member: string, memberLabel: string) => void;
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
    const chain = drillLevels(cube, target.dim);
    const curIdx = chain.findIndex((l) => l.key === target.dim);
    const finerLevels = curIdx >= 0 ? chain.slice(curIdx + 1) : [];
    const coarser = prevDrillLevel(cube, target.dim);
    const acrossDims = cube.dimensions.filter((d) => d.key !== target.dim && !query.columns.includes(d.key));
    const currentAlias = query.memberLabels?.[target.dim]?.[target.member];

    return (
      <Popover anchor={target.anchor} onClose={onClose} label={`${target.dimLabel}: ${target.memberLabel}`} className="eb-menu">
        <MenuItem onSelect={() => act({ type: "selectMember", dim: target.dim, member: target.member })}>Select this</MenuItem>
        {known && <MenuItem onSelect={() => act({ type: "removeMember", dim: target.dim, member: target.member, known })}>Remove</MenuItem>}
        {(finerLevels.length > 0 || coarser || acrossDims.length > 0) && <MenuDivider />}
        {finerLevels.length === 1 && (
          <MenuItem onSelect={() => act({ type: "drillDown", dim: target.dim, member: target.member, targetLevel: finerLevels[0].key })}>
            Drill into {finerLevels[0].label}
          </MenuItem>
        )}
        {finerLevels.length > 1 && (
          <MenuGroup label="Drill into level" {...section("drilldown")}>
            {finerLevels.map((lvl) => (
              <MenuItem key={lvl.key} onSelect={() => act({ type: "drillDown", dim: target.dim, member: target.member, targetLevel: lvl.key })}>
                {lvl.label}
              </MenuItem>
            ))}
          </MenuGroup>
        )}
        {coarser && (
          <MenuItem onSelect={() => act({ type: "drillUp", dim: target.dim, targetLevel: coarser.key })}>
            Drill up to {coarser.label}
          </MenuItem>
        )}
        {acrossDims.length > 0 && (
          <MenuGroup label="Drill across" {...section("across")}>
            {acrossDims.map((d) => (
              <MenuItem key={d.key} onSelect={() => act({ type: "drillAcross", dim: target.dim, member: target.member, targetDim: d.key })}>
                {d.label}
              </MenuItem>
            ))}
          </MenuGroup>
        )}
        {onDrillThrough && (
          <MenuItem
            onSelect={() => {
              onDrillThrough(target.dim, target.member, target.memberLabel);
              onClose();
            }}
          >
            Drill through (source rows)
          </MenuItem>
        )}
        <MenuDivider />
        <MenuGroup label="Rename label" {...section("rename")}>
          <RenameMemberForm
            current={currentAlias ?? target.memberLabel}
            hasCustom={currentAlias !== undefined}
            onApply={(label) => act({ type: "renameMember", dim: target.dim, member: target.member, label })}
            onReset={() => act({ type: "renameMember", dim: target.dim, member: target.member, label: null })}
          />
        </MenuGroup>
      </Popover>
    );
  }

  const c = target.column;
  const key = c.measure;
  const sorted = query.sort?.by === key && (query.sort.member === undefined || query.sort.member === c.member) && !query.sort.total ? query.sort.dir : null;
  const order = (
    <MenuGroup label="Order by" {...section("order")}>
      <MenuItem checked={sorted === "desc"} onSelect={() => act({ type: "order", by: key, member: c.member, dir: "desc" })}>
        Descending
      </MenuItem>
      <MenuItem checked={sorted === "asc"} onSelect={() => act({ type: "order", by: key, member: c.member, dir: "asc" })}>
        Ascending
      </MenuItem>
      <MenuItem checked={!query.sort} onSelect={() => act({ type: "order", by: key, dir: null })}>
        No ordering
      </MenuItem>
    </MenuGroup>
  );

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

  const filterSection = (
    <MenuGroup label="Filter rows" {...section("filter")}>
      <RowFilterForm
        current={rowFilterOf(query, key, c.member)}
        unit={c.unit}
        onApply={(f) => act({ type: "filterRows", filter: { measure: key, ...(c.member !== undefined ? { member: c.member } : {}), ...f } })}
        onClear={() => act({ type: "clearRowFilter", measure: key, member: c.member })}
      />
    </MenuGroup>
  );

  // a calc column: can be ordered, filtered, top/bottom ranked and removed
  if (c.calc && c.of) {
    const of = c.of;
    const fn = c.calc;
    return (
      <Popover anchor={target.anchor} onClose={onClose} label={c.label} className="eb-menu">
        {order}
        {topGroup("top", "Top rows")}
        {topGroup("bottom", "Bottom rows")}
        {filterSection}
        <MenuDivider />
        <MenuItem onSelect={() => act({ type: "toggleCalc", of, fn })}>Remove</MenuItem>
      </Popover>
    );
  }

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
      {filterSection}
    </Popover>
  );
}

function RenameMemberForm({
  current,
  hasCustom,
  onApply,
  onReset,
}: {
  current: string;
  hasCustom: boolean;
  onApply: (label: string) => void;
  onReset: () => void;
}) {
  const [text, setText] = useState(current);
  const valid = text.trim().length > 0;
  const commit = () => {
    if (valid) onApply(text.trim());
  };
  return (
    <div className="eb-filterform">
      <div className="eb-filterform-row">
        <input
          className="eb-input eb-rename-input"
          value={text}
          maxLength={80}
          placeholder="Display label"
          aria-label="Member display label"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
          }}
        />
      </div>
      <div className="eb-filterform-row">
        <button type="button" className="btn small primary" disabled={!valid} onClick={commit}>
          Apply
        </button>
        {hasCustom && (
          <button type="button" className="btn small" onClick={onReset}>
            Reset
          </button>
        )}
      </div>
    </div>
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
          className="btn small"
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
