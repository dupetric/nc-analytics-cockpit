---
name: verify-without-shell
description: Working discipline for changing engine or query code in this project when you cannot run commands - write the checks first, keep behaviour of stored reports stable, and hand over a precise list of what the orchestrator must run. Use for any change to src/lib/cube, the query model or the report builder model.
---

# Verify without a shell

You can read and write files but cannot run anything. Somebody else (the
orchestrator) runs the checks after you finish and sends failures back. Work so
that this loop is short.

## 1. Checks are part of the change

The project has no test framework. It has check scripts under `scripts/` that
run with `tsx` and exit non-zero on the first failure:

- `scripts/engine-check.ts` - engine: aggregation, totals, calcs, filters
- `scripts/olap-check.ts` - hierarchies, levels, time
- `scripts/cube-check.ts` - registry, guard helpers, runner
- `scripts/builder-check.ts` - builder model (`src/components/report/builder/model.ts`)
- `scripts/time-check.ts`, `scripts/table-check.ts`, `scripts/guard-check.ts`

Read the one you touch first and follow its style (small `ok(name, cond)`
helpers, fixed sample data, German or English messages as in the file).

For every behaviour you add or change:
1. Write the check **before** the implementation, with literal expected values
   you worked out by hand from the sample data. Never compute the expectation
   with the code under test.
2. Keep each check small and named after the rule it proves.
3. Cover the edges that break engines: empty result, a single row, members
   without data, null versus 0, division by zero, a dimension on an axis and
   in the page filter at once, two dimensions on one axis, totals of ratios,
   sorting ties, limits.

## 2. Stored reports must not change

Reports store their query as JSON (`spec`) and dashboards embed them.
- Never rename or remove a stored key or change its meaning.
- A new key is optional and absent by default, so an old query parses to the
  same object and serialises to the same text.
- If the query format gets a new version, provide ONE pure upgrade function,
  call it at the single entry point, and add a check that upgrades each kind of
  old query and proves the result table is identical (same rows, same columns,
  same numbers).
- Keep one engine. Do not leave an old and a new code path side by side.

## 3. Trace before you write

- Read every caller of a function before changing its signature (`run.ts`,
  `api.ts`, `resolve.ts`, `drillthrough.ts`, `table.ts`, `CubeView.tsx`,
  the builder `model.ts`, the API routes, the MCP tools, the scripts).
- Types are your compiler: keep them strict, no `any`, no `as` casts to
  silence an error. After the last edit, re-read each changed file once from
  top to bottom for leftover references, unused imports and missing exports.
- Pure modules under `src/lib/cube` stay pure (importable from client, server
  and scripts): no `fs`, no `next/*`, no globals.

## 4. Security and limits stay

- Queries are validated JSON, never evaluated text. No `eval`, no `Function`.
- `cubeScope` (who may see which rows) is applied on the server before the
  engine sees any fact. Do not move filtering to the client.
- Every list a user can grow has a limit in `CUBE_LIMITS`. A new axis, set or
  formula feature needs its limit and a German error message when exceeded.
- Cost must stay bounded: say in a comment how the work grows with the number
  of facts, rows and columns.

## 5. Hand-over

End with a list the orchestrator can run as is:
- which scripts to run, and for new checks the names to look for,
- what to click in the browser, with the URL and the expected result,
- what you could not verify by reading and are unsure about. Say it plainly;
  an honest "unsure" is cheaper than a wrong "done".
