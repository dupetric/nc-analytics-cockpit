"use client";

import { useState } from "react";
import type { CubeDimension } from "@/lib/cube/schema";
import { Icon } from "./icons";
import type { HierNode } from "./model";

/**
 * The element trees of the "Dimensions" list, as in eazyBI's dimension
 * browser: `DimensionTree` is the members of one dimension grouped by
 * hierarchy (years → months → weeks → days) or the plain member list, and
 * `TimeLevelRow` is one level of the time dimension ("Zeit") with its own
 * tree, its whole-range selection and a shortcut to put the level on the rows.
 *
 * Clicking an element toggles it in the member selection; clicking a branch
 * (a year or a month) selects or removes the whole branch at once.
 */
export function DimensionTree({
  nodes,
  selected,
  onToggleMember,
  onToggleBranch,
}: {
  nodes: HierNode[];
  /** The member selection of the dimension (empty = all). */
  selected: string[];
  onToggleMember: (key: string) => void;
  onToggleBranch: (node: HierNode) => void;
}) {
  return (
    <div className="eb-tree">
      {nodes.map((n) => (
        <TreeRow key={n.key} node={n} depth={0} selected={selected} onToggleMember={onToggleMember} onToggleBranch={onToggleBranch} />
      ))}
    </div>
  );
}

/** How many of the members below a node are in the selection. */
function countSelected(node: HierNode, selected: string[]): { on: number; total: number } {
  if (!node.children?.length) return { on: selected.includes(node.key) ? 1 : 0, total: 1 };
  let on = 0;
  let total = 0;
  for (const c of node.children) {
    const r = countSelected(c, selected);
    on += r.on;
    total += r.total;
  }
  return { on, total };
}

type TreeRowProps = {
  node: HierNode;
  depth: number;
  selected: string[];
  onToggleMember: (key: string) => void;
  onToggleBranch: (node: HierNode) => void;
};

export function TreeRow({ node, depth, selected, onToggleMember, onToggleBranch }: TreeRowProps) {
  const children = node.children ?? [];
  const isBranch = children.length > 0;
  // a top branch with a single child (one year) starts open; everything else closed
  const [open, setOpen] = useState(isBranch && depth === 0 && children.length === 1);
  const { on, total } = countSelected(node, selected);
  const mark = !isBranch && selected.includes(node.key) ? "on" : isBranch && on === total && total > 0 ? "on" : on > 0 ? "some" : "";
  return (
    <div>
      <div className={`eb-tree-row${mark === "on" ? " sel" : ""}`}>
        {isBranch ? (
          <button
            type="button"
            className="eb-tree-caret"
            aria-expanded={open}
            aria-label={open ? `Collapse ${node.label}` : `Expand ${node.label}`}
            title={open ? "Collapse branch" : "Expand branch"}
            onClick={() => setOpen(!open)}
          >
            <Icon name={open ? "caret" : "chevron"} />
          </button>
        ) : (
          <span className="eb-tree-caret blank" aria-hidden="true" />
        )}
        <button
          type="button"
          className="eb-tree-label"
          aria-pressed={isBranch ? mark === "on" : selected.includes(node.key)}
          title={isBranch ? `${mark === "on" ? "Deselect" : "Select"} whole branch: ${node.label}` : undefined}
          onClick={() => (isBranch ? onToggleBranch(node) : onToggleMember(node.key))}
        >
          <i className={`eb-tree-mark${mark ? ` ${mark}` : ""}`} aria-hidden="true">
            {mark === "on" && <Icon name="check" />}
          </i>
          {node.label}
        </button>
        {isBranch && <span className="eb-tree-count">{on}/{total}</span>}
      </div>
      {isBranch && open && (
        <div className="eb-tree-children">
          {children.map((c) => (
            <TreeRow key={c.key} node={c} depth={depth + 1} selected={selected} onToggleMember={onToggleMember} onToggleBranch={onToggleBranch} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One level of the time dimension ("Zeit") in the consolidated levels tree:
 * the caret opens the level's own tree (years → months → weeks → days, or the
 * flat member list), clicking the label selects or deselects the level's whole
 * member range at once, and "→ Zeilen" puts the level on the rows (only while
 * the level is not in a zone yet).
 */
export function TimeLevelRow({
  dim,
  nodes,
  selected,
  inZone,
  open,
  onToggleOpen,
  onToggleAll,
  onToggleMember,
  onToggleBranch,
  onAddToRows,
  action,
}: {
  dim: CubeDimension;
  /** The tree of this level; undefined while the members are being loaded. */
  nodes: HierNode[] | undefined;
  /** The member selection of the level. */
  selected: string[];
  /** The level already sits in rows, columns or page filters. */
  inZone: boolean;
  open: boolean;
  onToggleOpen: () => void;
  onToggleAll: () => void;
  onToggleMember: (key: string) => void;
  onToggleBranch: (node: HierNode) => void;
  onAddToRows: () => void;
  /** Replaces "→ Rows": what the level's button does inside a zone tile (add to this zone, remove from it). */
  action?: React.ReactNode;
}) {
  const total = nodes ? nodes.reduce((n, c) => n + countSelected(c, selected).total, 0) : 0;
  const on = nodes ? nodes.reduce((n, c) => n + countSelected(c, selected).on, 0) : 0;
  const allOn = total > 0 && on === total;
  return (
    <div className="eb-levelrow">
      <div className="eb-levelrow-head">
        <div className={`eb-tree-row${allOn ? " sel" : ""}`}>
          <button
            type="button"
            className="eb-tree-caret"
            aria-expanded={open}
            aria-label={open ? `Collapse ${dim.label}` : `Expand ${dim.label}`}
            title={open ? "Collapse level" : "Expand level"}
            onClick={onToggleOpen}
          >
            <Icon name={open ? "caret" : "chevron"} />
          </button>
          <button
            type="button"
            className="eb-tree-label"
            aria-pressed={allOn}
            title={allOn ? `Deselect all members of “${dim.label}”` : `Select all members of “${dim.label}”`}
            onClick={onToggleAll}
          >
            <i className={`eb-tree-mark${allOn ? " on" : on > 0 ? " some" : ""}`} aria-hidden="true">
              {allOn && <Icon name="check" />}
            </i>
            {dim.label}
          </button>
          {total > 0 && <span className="eb-tree-count">{on}/{total}</span>}
        </div>
        {action ??
          (!inZone && (
            <button type="button" className="eb-level-add" title={`${dim.label} to rows`} onClick={onAddToRows}>
              → Rows
            </button>
          ))}
      </div>
      {open && nodes && (
        <div className="eb-tree eb-leveltree">
          {nodes.map((n) => (
            <TreeRow key={n.key} node={n} depth={0} selected={selected} onToggleMember={onToggleMember} onToggleBranch={onToggleBranch} />
          ))}
        </div>
      )}
    </div>
  );
}
