"use client";

import { useState } from "react";
import type { CubeResultColumn } from "@/lib/cube/engine";
import { drillLevelsV2 } from "@/lib/cube/hierarchy";
import {
  CALC_FNS_V2,
  MEASURES_DIM,
  type CalcFnV2,
  type CubeQueryV2,
} from "@/lib/cube/query";
import { cubeLogicalDimensions, logicalDimension, type CubeDef } from "@/lib/cube/schema";
import {
  hasCalc,
  ROW_FILTER_CHOICES,
  rowFilterOf,
  type HeaderAction,
  type NumericRowFilterOp,
  type RowFilterV2,
} from "./measures";
import { axisDims, dimSpec, type Member } from "./model";
import { MenuDivider, MenuGroup, MenuItem, Popover } from "./Popover";

/**
 * Result-table header & row-member menus adapted to `CubeQueryV2`.
 * (The full 15c.4 menu overhaul with column-member menus, statistical calcs,
 * conditional cell formatting and `CellMenu` is scheduled for round 15c-2.)
 */

export type MenuTarget =
  | { kind: "column"; column: CubeResultColumn; anchor: DOMRect }
  | {
      kind: "member";
      dim: string;
      dimLabel: string;
      level?: string;
      member: string;
      memberLabel: string;
      anchor: DOMRect;
    };

const TOP_CHOICES = [5, 10, 20, 50];
const TIME_AGO: { fn: CalcFnV2; label: string }[] = [
  { fn: "prev", label: "Previous Period" },
  { fn: "prevChange", label: "Previous Period change" },
  { fn: "prevChangePct", label: "Previous Period change %" },
];

const CALC_FN_V2_SET: ReadonlySet<string> = new Set(CALC_FNS_V2);
function isCalcFnV2(fn: string): fn is CalcFnV2 {
  return CALC_FN_V2_SET.has(fn);
}

function colCoordOf(c: CubeResultColumn): string[] | undefined {
  return c.member !== undefined ? c.member.split("\u0001") : undefined;
}

function sameCoord(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a?.length && !b?.length) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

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
  query: CubeQueryV2;
  timeAgo: boolean;
  known?: Member[];
  onAction: (action: HeaderAction) => void;
  onDrillThrough?: (dim: string, member: string, memberLabel: string) => void;
  onClose: () => void;
}) {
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
    const spec = dimSpec(query, target.dim);
    const ld = logicalDimension(cube, target.dim);
    const chain = drillLevelsV2(cube, target.dim, spec.hierarchy);
    const curLevel = target.level ?? spec.level;
    const curIdx = curLevel ? chain.findIndex((l) => l.key === curLevel) : -1;
    const finerLevels = curIdx >= 0 ? chain.slice(curIdx + 1) : chain.length > 1 ? chain.slice(1) : [];
    const coarser = curIdx > 0 ? chain[curIdx - 1] : undefined;
    const colDims = axisDims(query, "columns");
    const acrossDims = cubeLogicalDimensions(cube).filter((d) => d.key !== target.dim && !colDims.includes(d.key));
    const currentAlias = query.memberLabels?.[target.dim]?.[target.member];

    return (
      <Popover anchor={target.anchor} onClose={onClose} label={`${target.dimLabel}: ${target.memberLabel}`} className="eb-menu">
        <MenuItem onSelect={() => act({ type: "selectMember", dim: target.dim, member: target.member, level: target.level })}>
          Select this
        </MenuItem>
        {known && (
          <MenuItem onSelect={() => act({ type: "removeMember", dim: target.dim, member: target.member, known, level: target.level })}>
            Remove
          </MenuItem>
        )}
        {ld && (
          <MenuItem onSelect={() => act({ type: "bookmarkMember", dim: target.dim, member: target.member, level: target.level })}>
            Bookmark
          </MenuItem>
        )}
        {(finerLevels.length > 0 || coarser || acrossDims.length > 0) && <MenuDivider />}
        {finerLevels.length === 1 && (
          <MenuItem onSelect={() => act({ type: "drillDown", dim: target.dim, member: target.member, targetLevel: finerLevels[0]!.key })}>
            Drill into {finerLevels[0]!.label}
          </MenuItem>
        )}
        {finerLevels.length > 1 && (
          <MenuGroup label="Drill into level" {...section("drilldown")}>
            {finerLevels.map((lvl) => (
              <MenuItem
                key={lvl.key}
                onSelect={() => act({ type: "drillDown", dim: target.dim, member: target.member, targetLevel: lvl.key })}
              >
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
        {onDrillThrough && target.dim !== MEASURES_DIM && (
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
  const coord = colCoordOf(c);
  const sorted =
    query.sort?.by === key && (!query.sort.colCoord || sameCoord(query.sort.colCoord, coord)) && !query.sort.total
      ? query.sort.dir
      : null;

  const order = (
    <MenuGroup label="Order by" {...section("order")}>
      <MenuItem checked={sorted === "desc"} onSelect={() => act({ type: "order", by: key, colCoord: coord, dir: "desc" })}>
        Descending
      </MenuItem>
      <MenuItem checked={sorted === "asc"} onSelect={() => act({ type: "order", by: key, colCoord: coord, dir: "asc" })}>
        Ascending
      </MenuItem>
      <MenuItem checked={!query.sort} onSelect={() => act({ type: "order", by: key, dir: null })}>
        No ordering
      </MenuItem>
    </MenuGroup>
  );

  const top = query.top && query.top.measure === key && sameCoord(query.top.colCoord, coord) ? query.top : null;
  const topGroup = (dir: "top" | "bottom", label: string) => (
    <MenuGroup label={label} {...section(dir)}>
      {TOP_CHOICES.map((n) => (
        <MenuItem
          key={n}
          checked={top?.dir === dir && top.n === n}
          onSelect={() => act({ type: "top", top: { measure: key, ...(coord ? { colCoord: coord } : {}), n, dir } })}
        >
          {n}
        </MenuItem>
      ))}
      {query.top && <MenuItem onSelect={() => act({ type: "top", top: null })}>Remove top/bottom</MenuItem>}
    </MenuGroup>
  );

  const filterSection = (
    <MenuGroup label="Filter rows" {...section("filter")}>
      <RowFilterForm
        current={rowFilterOf(query, key, coord)}
        unit={c.unit}
        onApply={(f) =>
          act({
            type: "filterRows",
            filter: { target: "measure", measure: key, ...(coord ? { colCoord: coord } : {}), ...f },
          })
        }
        onClear={() => act({ type: "clearRowFilter", measure: key, colCoord: coord })}
      />
    </MenuGroup>
  );

  if (c.calc && c.of) {
    const of = c.of;
    const fn = isCalcFnV2(c.calc) ? c.calc : null;
    return (
      <Popover anchor={target.anchor} onClose={onClose} label={c.label} className="eb-menu">
        {order}
        {topGroup("top", "Top rows")}
        {topGroup("bottom", "Bottom rows")}
        {filterSection}
        {fn && (
          <>
            <MenuDivider />
            <MenuItem onSelect={() => act({ type: "toggleCalc", of, fn })}>Remove</MenuItem>
          </>
        )}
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
          title={timeAgo ? undefined : "Only available when Time sits on rows."}
        >
          {TIME_AGO.map((item) => (
            <MenuItem key={item.fn} checked={hasCalc(query, key, item.fn)} onSelect={() => act({ type: "toggleCalc", of: key, fn: item.fn })}>
              {item.label}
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

function parseNumber(text: string): number | null {
  const t = text.trim().replace(/\s/g, "");
  if (!/^-?(\d+([.,]\d*)?|[.,]\d+)$/.test(t)) return null;
  const n = Number(t.replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

const shown = (v: number | undefined) => (v === undefined ? "" : String(v).replace(".", ","));

function RowFilterForm({
  current,
  unit,
  onApply,
  onClear,
}: {
  current: RowFilterV2 | undefined;
  unit?: string;
  onApply: (f: { op: NumericRowFilterOp; value: number; value2?: number }) => void;
  onClear: () => void;
}) {
  const initialOp: NumericRowFilterOp =
    current && current.op !== "matches" && current.op !== "notMatches" ? current.op : "gt";
  const [op, setOp] = useState<NumericRowFilterOp>(initialOp);
  const [a, setA] = useState(shown(current?.value));
  const [b, setB] = useState(shown(current?.value2));
  const va = parseNumber(a);
  const vb = parseNumber(b);
  const valid = va !== null && (op !== "between" || vb !== null);

  function apply() {
    if (va === null) return;
    if (op !== "between") return onApply({ op, value: va });
    if (vb === null) return;
    onApply({ op, value: Math.min(va, vb), value2: Math.max(va, vb) });
  }

  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    apply();
  };

  return (
    <div className="eb-filterform">
      <div className="eb-filterform-row">
        <select
          className="eb-input"
          value={op}
          aria-label="Comparison"
          onChange={(e) => setOp(e.target.value as NumericRowFilterOp)}
        >
          {ROW_FILTER_CHOICES.map((o) => (
            <option key={o.op} value={o.op}>
              {o.label}
            </option>
          ))}
        </select>
        <input
          className="eb-input"
          inputMode="decimal"
          value={a}
          placeholder={op === "between" ? "from" : "Value"}
          aria-label={op === "between" ? "Lower bound" : "Value"}
          onChange={(e) => setA(e.target.value)}
          onKeyDown={onEnter}
        />
        {op === "between" && (
          <input
            className="eb-input"
            inputMode="decimal"
            value={b}
            placeholder="to"
            aria-label="Upper bound"
            onChange={(e) => setB(e.target.value)}
            onKeyDown={onEnter}
          />
        )}
        {unit && <span className="eb-muted">{unit}</span>}
      </div>
      <div className="eb-filterform-row">
        <button type="button" className="btn small primary" disabled={!valid} onClick={apply}>
          Apply
        </button>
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
