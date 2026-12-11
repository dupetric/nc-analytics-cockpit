---
name: eazybi-report-builder
description: Reference for how eazyBI's report builder ("Analyze" tab) and its OLAP engine behave - dimension cards, measures card, page filters, result-table menus, data model and evaluation order. Use when building or reviewing the cube engine, the query model or the report editor of this project, which must work the way eazyBI does.
---

# eazyBI report builder: reference

This project replaces eazyBI. Report authors are used to eazyBI and expect the
same concepts and the same handling. This file summarises eazyBI's behaviour
from its public documentation (docs.eazybi.com, checked December 2026). Each
statement is tagged: **[doc]** documented, **[shot]** visible in documentation
screenshots, **[comm]** eazyBI staff in the community, **[inf]** inferred.

Use it as the target behaviour. Where this project already has its own, working
answer (design tokens, wording, security rules in `CLAUDE.md`), the project wins
on *look and rules*; eazyBI wins on *concepts and handling*.

## 1. Layout of the builder

- A horizontal **Dimensions** strip at the top holds every dimension that is not
  used yet, each as a tile with a small chevron. [shot]
- Below it: **Page filters** (older name "Pages") and **Rows** stacked on the
  left, **Columns** to the right, the result (table or chart) under Columns.
  An empty zone reads "Drag here if needed". [doc][shot]
- A dimension gets into Rows, Columns or Page filters by **drag and drop**. No
  zone is the default, and there is **no per-dimension "to rows" button**. [doc]
- A placed card is removed with an "x" that appears on the card. [comm]
- Cards are moved between zones by dragging. [doc for Measures, inf for others]
- The zone header of Rows and of Page filters carries a **Nonempty** toggle. [shot]

## 2. A dimension card placed in Rows or Columns

The card expands **in place** inside its zone (it is not a floating menu).
Top to bottom [shot unless noted]:

1. **Header**: collapse triangle, dimension name. No member count.
2. **"Select individual members"**
   - Chips: the *All* member ("All Customers"), calculated members (each with
     an "edit"/"show" link for its formula), bookmarked members (bookmark icon
     and "x").
   - Selected chips are highlighted. Clicking a chip toggles it; the selection
     is additive (several chips at once). [comm]
   - Links "Define new calculated member" and "Search and bookmark", then a
     search input. Search finds members; a found member is bookmarked and then
     selected like any chip. [doc]
3. **"All hierarchy level members"**, caption "Select all members at level":
   one button per level with its member count (Country 1, State Province 3,
   City 78, Customer Name 2981). The active level is highlighted. Picking a
   level replaces the current selection with all members of that level. [comm]
4. **"Drill into or expand"**: level buttons that drill all currently selected
   members to that level, plus "Expand all" / "Collapse all".
5. **Footer**: a "Page filters" button that uses the dimension as a page filter
   *in addition* (a dimension can be on an axis and a page filter at once). [doc]

More rules:
- Expanding and collapsing single members ("+" / "-") happens in the **result
  table**, not in the card. [doc]
- Deselecting an expanded *All* or calculated member removes only that parent
  row and keeps its children. [comm]
- Member order is the dimension's own order. Authors control it by adding
  bookmarked members one by one, or with a calculated member. [doc]
- There is no "all others" or "remove" control in the card: "Select this" and
  "Remove" live in the table's member menu. [shot]

### Several hierarchies of one dimension
- There is no hierarchy dropdown. Each hierarchy is its own sub-block inside
  sections 2 and 3: the default hierarchy first and unlabelled, then named ones
  ("Weekly"). Picking a member or level from a sub-block switches the card to
  that hierarchy. [shot][inf]
- A dimension uses the **same hierarchy** on an axis and in the page filter. [doc]

### Time dimension
- Default hierarchy Year / Quarter / Month / Day; **Weekly** hierarchy
  Year / Week / Day (ISO weeks). [doc]
- Relative members as ready-made chips: Current month, Previous month, Last 12
  months, Last 30 days, Current year, Previous year; under Weekly: Current
  week, Previous week, Last 4 weeks. They are aggregates over a set of time
  members relative to today. [doc][shot]
- The table's member menu has **Filter time** (between two dates, exact or
  relative such as "30 days ago and today"); the active filter shows as a chip
  in the toolbar. [doc]
- "Time ago" (previous period, month ago, year ago, as value / change /
  change %) is offered under a measure's **Add calculated**. [doc]

## 3. The Measures card

- Measures is a dimension. It sits in **Columns** by default, can be moved to
  Rows or Page filters, and **cannot be removed**: a report needs at least one
  measure. [doc]
- Top: search "Filter measures by name". Then collapsible groups: predefined
  measures (grouped by source), user-defined (calculated) measures, and
  report-specific calculated measures, stored with the report. [doc][shot]
- Measures are chips; a click toggles one. Calculated ones carry "edit".
- Links "Define new calculated measure" and "Define new report specific
  calculated measure". Editor: name, formula with autocomplete, **formatting**
  (integer, decimal, percentage, durations, date formats, custom). [doc]
- The order of the measure columns follows the order of selection and can be
  changed by dragging the column headers. [doc]

## 4. Page filters

- In the builder a page dimension is the same card as on an axis. Above the
  result each page dimension is rendered as a **dropdown** showing the current
  member, by default the *All* member. [shot]
- The dropdown is a tree with +/-, **single select by default**, with a
  "single | multiple" switch; a search box appears from 20 members on. [doc]
- Leaving *All* selected keeps the filter open for readers of the report. [doc]
- Nonempty for page filters cascades left to right. [doc]

## 5. Result table and its menus

- **Toolbar**: Table / Bar / Line / Pie / ... tabs, maximize, undo, redo,
  export, **Hide empty**, **Total** (rows and/or columns), freeze header,
  chips for active filters, "All others" after a Top N. [shot][doc]
- **Member header menu** (row or column member): Drill into (next level),
  Drill into level..., Drill across (another dimension), Select this, Bookmark,
  Remove, Filter time (Time only), Cell formatting. "+" / "-" icons expand and
  collapse a member in place. [doc][shot]
- **Measure header menu**: Drill into (for this measure only), Add calculated,
  Select this, Remove, Order by (asc/desc), Top rows, Bottom rows, Filter rows
  (>, >=, =, <>, <=, <, between, matches, not matches), Cell formatting. [shot]
- **Add calculated**: statistical (average, median, min, max), % of total,
  cumulative sum, linear trend, time ago, empty as 0. Computed over the
  visible rows. [doc]
- **Cell menu**: Drill through (the source records behind the cell), Drill
  into row member / column member, Drill across. [shot]
- **Total**: a bottom row and/or a right column. A total **re-evaluates the
  measure's formula** over the whole set (a ratio stays a ratio); a plain sum
  is the exception, not the rule. [doc]
- **Cell formatting**: rules by range, exact value, top/bottom, heat map;
  first match wins. [doc]

## 6. Data model and evaluation

- A cube has dimensions and measures. A report uses exactly one cube. [doc]
- Every dimension has at least one **hierarchy** with levels; the top level is
  a single **All** member, which is the default member. A member without a
  parent hangs under a "(none)" branch. Members carry properties. [doc]
- Measures are additive and roll up along hierarchies. Distinct counts are
  special measures of their own. [doc]
- **Calculated measures** are formulas over measures and tuples (a measure
  taken at a specific member of some dimension), with arithmetic and
  conditions. A dimension not named in a tuple takes the member of the current
  cell, otherwise its default (All) member. [doc]
- **Calculated members** aggregate a set of members of one hierarchy. [doc]
- The **cell context** is row member(s) x column member(s) x page selection.
  Every cell is evaluated in its context. [doc]
- Several dimensions on one axis are **cross-joined** (all combinations).
  Nonempty reduces the cross join to combinations that have data for the
  selected measures. [doc]
- **Order of evaluation** [doc]:
  1. rows are retrieved under the page selection,
  2. row filters are applied,
  3. measures are calculated (once per combination of multi-selected page
     members),
  4. "Hide empty" is applied.
  Top N, order and "Add calculated" work on the visible rows.
- **Drill through** returns the fact rows behind the cell's tuple. [inf]

## 7. What authors rely on most

1. Cards with "all members at level" and individual picks, with search.
2. Page filters with single/multi select and the All default.
3. Expand/collapse and drill into a level.
4. A measure picker with search, calculated measures with formatting.
5. Time levels, relative periods, a between filter.
6. Order, Top N, Filter rows, Nonempty, Hide empty, Total.
7. Drill across and drill through.
8. Add calculated (% of total, cumulative, previous period, trend).
9. Undo and redo.

Secondary: bookmarks, display names, heat-map formatting, per-measure drill.

## 8. Not to copy

- eazyBI's MDX language and Mondrian are not required. This project keeps its
  validated JSON query and its safe formula language (no `eval`, no free MDX
  execution); what matters is that the same *reports* can be built.
- eazyBI's visual styling. Use this project's design tokens and components.
- Jira-specific dimensions and measures.
