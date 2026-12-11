"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import type { HierarchyMemberNode } from "./hierarchyTree";
import { Icon } from "./icons";

const PAGE_SIZE = 30;

/**
 * Paged, keyboard-accessible hierarchy tree for member selection & bookmarking
 * inside a `DimensionCard` or `PageFilterButton`.
 *
 * Caps rendered siblings at `PAGE_SIZE` (30) with an explicit "Show more" button
 * so even dimensions with thousands of members never flood the DOM.
 */
export function HierarchyMemberTree({
  nodes,
  isSelected,
  onSelect,
  isBookmarked,
  onToggleBookmark,
  defaultOpenSingle = true,
  multiple = true,
}: {
  nodes: readonly HierarchyMemberNode[];
  isSelected: (node: HierarchyMemberNode) => boolean;
  onSelect: (node: HierarchyMemberNode) => void;
  /** Optional bookmark check + handler (enabled inside DimensionCard search/bookmark browser). */
  isBookmarked?: (node: HierarchyMemberNode) => boolean;
  onToggleBookmark?: (node: HierarchyMemberNode) => void;
  /** Automatically opens a lone top-level branch (e.g. a single year). */
  defaultOpenSingle?: boolean;
  /** Visual checkbox vs single-select styling. */
  multiple?: boolean;
}) {
  const t = useTranslations("reportBuilder.card");
  const [limit, setLimit] = useState(PAGE_SIZE);

  if (nodes.length === 0) {
    return <p className="eb-muted eb-tree-hint">{t("noMembers")}</p>;
  }

  const visible = nodes.slice(0, limit);
  const remaining = nodes.length - visible.length;

  return (
    <div className="eb-tree">
      {visible.map((node) => (
        <TreeRow
          key={node.id}
          node={node}
          depth={0}
          autoExpand={defaultOpenSingle && (nodes.length === 1 || !node.selectable)}
          isSelected={isSelected}
          onSelect={onSelect}
          isBookmarked={isBookmarked}
          onToggleBookmark={onToggleBookmark}
          multiple={multiple}
        />
      ))}
      {remaining > 0 && (
        <button type="button" className="eb-link-btn eb-tree-more" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
          {t("showMore", { count: remaining })}
        </button>
      )}
    </div>
  );
}

function TreeRow({
  node,
  depth,
  autoExpand,
  isSelected,
  onSelect,
  isBookmarked,
  onToggleBookmark,
  multiple,
}: {
  node: HierarchyMemberNode;
  depth: number;
  autoExpand: boolean;
  isSelected: (node: HierarchyMemberNode) => boolean;
  onSelect: (node: HierarchyMemberNode) => void;
  isBookmarked?: (node: HierarchyMemberNode) => boolean;
  onToggleBookmark?: (node: HierarchyMemberNode) => void;
  multiple: boolean;
}) {
  const t = useTranslations("reportBuilder.card");
  const children = node.children ?? [];
  const isBranch = children.length > 0;
  const [open, setOpen] = useState(isBranch && autoExpand && depth === 0);
  const [childLimit, setChildLimit] = useState(PAGE_SIZE);

  const selected = node.selectable && isSelected(node);
  const bookmarked = node.selectable && isBookmarked ? isBookmarked(node) : false;
  const visibleChildren = open ? children.slice(0, childLimit) : [];
  const remainingChildren = children.length - visibleChildren.length;

  return (
    <div className="eb-tree-node">
      <div className={`eb-tree-row${selected ? " sel" : ""}`}>
        {isBranch ? (
          <button
            type="button"
            className="eb-tree-caret"
            aria-expanded={open}
            aria-label={open ? t("collapse", { name: node.label }) : t("expand", { name: node.label })}
            onClick={() => setOpen((o) => !o)}
          >
            <Icon name={open ? "minus" : "plus"} />
          </button>
        ) : (
          <span className="eb-tree-caret blank" aria-hidden="true" />
        )}

        <button
          type="button"
          className="eb-tree-label"
          aria-pressed={node.selectable ? selected : undefined}
          onClick={() => (node.selectable ? onSelect(node) : setOpen((o) => !o))}
        >
          {node.selectable && multiple && (
            <i className={`eb-tree-mark${selected ? " on" : ""}`} aria-hidden="true">
              {selected && <Icon name="check" />}
            </i>
          )}
          <span className="eb-tree-text">{node.label}</span>
        </button>

        {node.selectable && onToggleBookmark && (
          <button
            type="button"
            className={`eb-tree-bm${bookmarked ? " on" : ""}`}
            aria-pressed={bookmarked}
            aria-label={bookmarked ? t("bookmarkRemove", { name: node.label }) : t("bookmarkAdd", { name: node.label })}
            title={bookmarked ? t("bookmarkRemove", { name: node.label }) : t("bookmarkAdd", { name: node.label })}
            onClick={() => onToggleBookmark(node)}
          >
            <Icon name="bookmark" />
          </button>
        )}
      </div>

      {isBranch && open && (
        <div className="eb-tree-children">
          {visibleChildren.map((child) => (
            <TreeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              autoExpand={false}
              isSelected={isSelected}
              onSelect={onSelect}
              isBookmarked={isBookmarked}
              onToggleBookmark={onToggleBookmark}
              multiple={multiple}
            />
          ))}
          {remainingChildren > 0 && (
            <button
              type="button"
              className="eb-link-btn eb-tree-more"
              onClick={() => setChildLimit((n) => n + PAGE_SIZE)}
            >
              {t("showMore", { count: remainingChildren })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
