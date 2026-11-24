"use client";

import { useState } from "react";
import { Icon } from "./icons";
import type { HierNode } from "./model";

/**
 * The element tree of an open dimension tile in the "Dimensions" list, as in
 * eazyBI's dimension browser: the members grouped by hierarchy (years → months
 * → weeks), and for a flat dimension the plain member list.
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

function TreeRow({ node, depth, selected, onToggleMember, onToggleBranch }: TreeRowProps) {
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
          <button type="button" className="eb-tree-caret" aria-expanded={open} title={open ? "Zweig schließen" : "Zweig öffnen"} onClick={() => setOpen(!open)}>
            <Icon name={open ? "caret" : "chevron"} />
          </button>
        ) : (
          <span className="eb-tree-caret blank" aria-hidden="true" />
        )}
        <button
          type="button"
          className="eb-tree-label"
          aria-pressed={isBranch ? mark === "on" : selected.includes(node.key)}
          title={isBranch ? `Ganzen Zweig ${mark === "on" ? "aus der Auswahl nehmen" : "auswählen"}: ${node.label}` : undefined}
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
