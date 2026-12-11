/**
 * Sandboxed expression parser & evaluator for calculated dimension members.
 *
 * A calculated member adds a synthetic member to a dimension (e.g. "Dringend"
 * on Prioritaet, or "Differenz" on Team) that is evaluated on rows OR columns
 * for every selected measure. Two declarative forms exist:
 *
 * 1. Aggregate (`members: ["Kritisch", "Hoch"]`): combines the raw facts of the
 *    listed members, so sums, averages, min/max and ratios are exact.
 * 2. Formula (`expr: "[technical] - [basic]"` or `"[Kritisch] / [ALL] * 100"`):
 *    arithmetic (`+ - * /`, parentheses, unary `+/-` and the safe functions of
 *    `expr.ts`) over bracketed member references `[memberKey]` of the SAME
 *    dimension. `[ALL]` (case-insensitive) refers to the dimension's total.
 *
 * PURE module: no `eval`, no code execution, German `MdxQueryError` messages.
 */

import { CALC_FUNC_NAMES, evalCalcFunc, isCalcFuncName, type CalcFuncName } from "./expr";
import { MdxQueryError } from "./mdx";
import type { CubeDimension } from "./schema";

/** Sentinel member reference in formulas for the total across all regular members. */
export const ALL_MEMBER_REF = "ALL";

export type MemberExprNode =
  | { type: "num"; value: number }
  | { type: "member"; key: string }
  | { type: "all" }
  | { type: "neg"; arg: MemberExprNode }
  | { type: "bin"; op: "+" | "-" | "*" | "/"; left: MemberExprNode; right: MemberExprNode }
  | { type: "call"; fn: CalcFuncName; args: MemberExprNode[] };

export interface CalculatedMemberSpec {
  dim: string;
  key: string;
  label: string;
  members?: string[];
  expr?: string;
  unit?: string;
  decimals?: number;
}

type Token =
  | { kind: "num"; raw: string }
  | { kind: "member"; key: string }
  | { kind: "id"; raw: string }
  | { kind: "sym"; raw: string };

const SYMS = new Set(["+", "-", "*", "/", "(", ")", ","]);

const FUNC_ARITY: Record<CalcFuncName, { min: number; max: number }> = {
  abs: { min: 1, max: 1 },
  min: { min: 2, max: 8 },
  max: { min: 2, max: 8 },
  round: { min: 1, max: 2 },
  coalesce: { min: 2, max: 8 },
  nonzero: { min: 1, max: 1 },
  clamp: { min: 3, max: 3 },
};

function tokenizeMemberExpr(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "[") {
      const end = src.indexOf("]", i + 1);
      if (end < 0) throw new MdxQueryError("Öffnende Klammer „[“ für ein Mitglied wird nicht geschlossen.");
      const inner = src.slice(i + 1, end).trim();
      if (!inner) throw new MdxQueryError("Leere Mitglieder-Referenz „[]“ in der Formel.");
      if (inner.includes("[")) throw new MdxQueryError(`Ungültige Mitglieder-Referenz „[${inner}]“.`);
      tokens.push({ kind: "member", key: inner });
      i = end + 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let buf = "";
      while (i < src.length && /[0-9.]/.test(src[i])) {
        buf += src[i++];
      }
      tokens.push({ kind: "num", raw: buf });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i])) {
        id += src[i++];
      }
      tokens.push({ kind: "id", raw: id });
      continue;
    }
    if (SYMS.has(ch)) {
      tokens.push({ kind: "sym", raw: ch });
      i++;
      continue;
    }
    throw new MdxQueryError(`Unzulässiges Zeichen „${ch}“ in der Mitglieder-Formel.`);
  }
  return tokens;
}

class MemberExprParser {
  private pos = 0;
  constructor(
    private tokens: Token[],
    private dim: CubeDimension,
    private knownCalcKeys: Set<string>,
    private src: string,
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  private parseExpr(): MemberExprNode {
    let left = this.parseTerm();
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "sym" || (t.raw !== "+" && t.raw !== "-")) break;
      this.next();
      left = { type: "bin", op: t.raw, left, right: this.parseTerm() };
    }
    return left;
  }

  private parseTerm(): MemberExprNode {
    let left = this.parseFactor();
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "sym" || (t.raw !== "*" && t.raw !== "/")) break;
      this.next();
      left = { type: "bin", op: t.raw, left, right: this.parseFactor() };
    }
    return left;
  }

  private parseFactor(): MemberExprNode {
    const t = this.next();
    if (!t) throw new MdxQueryError(`Unvollständige Mitglieder-Formel „${this.src}“.`);

    if (t.kind === "sym") {
      if (t.raw === "-") return { type: "neg", arg: this.parseFactor() };
      if (t.raw === "+") return this.parseFactor();
      if (t.raw === "(") {
        const inner = this.parseExpr();
        const close = this.next();
        if (!close || close.kind !== "sym" || close.raw !== ")") {
          throw new MdxQueryError("Öffnende Klammer „(“ wird nicht geschlossen.");
        }
        return inner;
      }
      if (t.raw === ")") throw new MdxQueryError("Unerwartete schließende Klammer „)“.");
      throw new MdxQueryError(`Unerwartetes Token „${t.raw}“ in der Mitglieder-Formel.`);
    }

    if (t.kind === "num") {
      const v = Number(t.raw);
      if (!Number.isFinite(v)) throw new MdxQueryError(`Ungültige Zahl „${t.raw}“ in der Mitglieder-Formel.`);
      return { type: "num", value: v };
    }

    if (t.kind === "member") {
      if (t.key.toUpperCase() === ALL_MEMBER_REF) return { type: "all" };
      if (this.dim.members && !this.dim.members.includes(t.key) && !this.knownCalcKeys.has(t.key)) {
        throw new MdxQueryError(`Unbekanntes Mitglied „[${this.dim.key}].[${t.key}]“ in der Formel.`);
      }
      return { type: "member", key: t.key };
    }

    // identifier: either a whitelisted function call or `[ALL]` shorthand
    const nextTok = this.peek();
    if (nextTok && nextTok.kind === "sym" && nextTok.raw === "(") {
      const lower = t.raw.toLowerCase();
      if (!isCalcFuncName(lower)) {
        throw new MdxQueryError(
          `Unbekannte Funktion „${t.raw}“ in der Mitglieder-Formel. Erlaubte Funktionen: ${CALC_FUNC_NAMES.join(", ")}.`,
        );
      }
      this.next(); // consume "("
      const args: MemberExprNode[] = [];
      const afterOpen = this.peek();
      if (!afterOpen || afterOpen.kind !== "sym" || afterOpen.raw !== ")") {
        args.push(this.parseExpr());
        let sep = this.peek();
        while (sep && sep.kind === "sym" && sep.raw === ",") {
          this.next();
          args.push(this.parseExpr());
          sep = this.peek();
        }
      }
      const close = this.next();
      if (!close || close.kind !== "sym" || close.raw !== ")") {
        throw new MdxQueryError(`Schließende Klammer „)“ für „${lower}(…)“ fehlt.`);
      }
      const arity = FUNC_ARITY[lower];
      if (args.length < arity.min || args.length > arity.max) {
        const expected = arity.min === arity.max ? `${arity.min}` : `${arity.min}–${arity.max}`;
        throw new MdxQueryError(`Funktion „${lower}“ erwartet ${expected} Argumente (erhalten: ${args.length}).`);
      }
      return { type: "call", fn: lower, args };
    }

    if (t.raw.toUpperCase() === ALL_MEMBER_REF) return { type: "all" };
    throw new MdxQueryError(`Mitglieder müssen in eckigen Klammern stehen, z. B. „[${t.raw}]“.`);
  }

  parse(): MemberExprNode {
    if (this.tokens.length === 0) throw new MdxQueryError("Leere Mitglieder-Formel.");
    const node = this.parseExpr();
    const rest = this.peek();
    if (rest) {
      const text = rest.kind === "member" ? `[${rest.key}]` : rest.raw;
      throw new MdxQueryError(`Unerwartetes Token „${text}“ in der Mitglieder-Formel.`);
    }
    return node;
  }
}

/** Parses one calculated-member formula against `dim` and the keys of sibling calculated members. */
export function parseMemberExpr(src: string, dim: CubeDimension, knownCalcKeys: Set<string> = new Set()): MemberExprNode {
  return new MemberExprParser(tokenizeMemberExpr(src), dim, knownCalcKeys, src).parse();
}

/** All member keys referenced by a parsed member expression (excluding `[ALL]`). */
export function memberExprRefs(node: MemberExprNode): string[] {
  const out: string[] = [];
  const walk = (n: MemberExprNode): void => {
    if (n.type === "member") out.push(n.key);
    else if (n.type === "neg") walk(n.arg);
    else if (n.type === "bin") {
      walk(n.left);
      walk(n.right);
    } else if (n.type === "call") {
      for (const a of n.args) walk(a);
    }
  };
  walk(node);
  return out;
}

export interface CompiledCalculatedMembers {
  /** Parsed formula AST per calculated member key (formula mode). */
  exprs: Map<string, MemberExprNode>;
  /** Expanded leaf member set per calculated member key (aggregate mode). */
  aggregates: Map<string, Set<string>>;
}

/**
 * Validates and compiles all calculated members of ONE dimension:
 * - rejects duplicates and collisions with fixed schema members,
 * - requires exactly one of `members` (aggregate) or `expr` (formula),
 * - rejects unknown member refs (when `dim.members` is fixed) and any cycle.
 * Throws `MdxQueryError` with a German message on error.
 */
export function compileDimensionCalculatedMembers(
  dim: CubeDimension,
  items: readonly CalculatedMemberSpec[],
): CompiledCalculatedMembers {
  const calcKeys = new Set<string>();
  const byKey = new Map<string, CalculatedMemberSpec>();
  for (const item of items) {
    if (calcKeys.has(item.key)) {
      throw new MdxQueryError(`Der Schlüssel „${item.key}“ eines berechneten Mitglieds ist in „${dim.label}“ doppelt vergeben.`);
    }
    if (dim.members?.includes(item.key)) {
      throw new MdxQueryError(`Der Schlüssel „${item.key}“ ist bereits ein Mitglied der Dimension „${dim.label}“.`);
    }
    const hasMembers = (item.members?.length ?? 0) > 0;
    const hasExpr = !!item.expr?.trim();
    if (hasMembers === hasExpr) {
      throw new MdxQueryError(
        `Das berechnete Mitglied „${item.label}“ braucht entweder eine Mitglieder-Auswahl oder eine Formel (nicht beides).`,
      );
    }
    calcKeys.add(item.key);
    byKey.set(item.key, item);
  }

  const exprs = new Map<string, MemberExprNode>();
  const deps = new Map<string, string[]>();

  for (const item of items) {
    if (item.expr) {
      const node = parseMemberExpr(item.expr, dim, calcKeys);
      exprs.set(item.key, node);
      deps.set(item.key, memberExprRefs(node));
    } else if (item.members) {
      for (const m of item.members) {
        if (dim.members && !dim.members.includes(m) && !calcKeys.has(m)) {
          throw new MdxQueryError(`Unbekanntes Mitglied „[${dim.key}].[${m}]“ im berechneten Mitglied „${item.label}“.`);
        }
        // An aggregate member can only nest other aggregate members, not formula members
        if (calcKeys.has(m) && byKey.get(m)?.expr) {
          throw new MdxQueryError(
            `Das Aggregat-Mitglied „${item.label}“ kann kein Formel-Mitglied („${m}“) einschließen.`,
          );
        }
      }
      deps.set(item.key, [...item.members]);
    }
  }

  // Cycle detection across both aggregate and formula calculated members
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (k: string): void => {
    if (done.has(k)) return;
    if (visiting.has(k)) {
      throw new MdxQueryError(`Zirkuläre Abhängigkeit unter den berechneten Mitgliedern der Dimension „${dim.label}“.`);
    }
    visiting.add(k);
    for (const d of deps.get(k) ?? []) {
      if (calcKeys.has(d)) visit(d);
    }
    visiting.delete(k);
    done.add(k);
  };
  for (const k of calcKeys) visit(k);

  // Expand aggregate members to their flat set of base member keys
  const aggregates = new Map<string, Set<string>>();
  const expand = (k: string): Set<string> => {
    const hit = aggregates.get(k);
    if (hit) return hit;
    const item = byKey.get(k)!;
    const set = new Set<string>();
    for (const m of item.members ?? []) {
      if (calcKeys.has(m)) {
        for (const leaf of expand(m)) set.add(leaf);
      } else {
        set.add(m);
      }
    }
    aggregates.set(k, set);
    return set;
  };
  for (const item of items) {
    if (item.members) expand(item.key);
  }

  return { exprs, aggregates };
}

/**
 * Evaluates a member formula AST.
 * `resolveMember(key)` returns the cell value for that member (or null if empty).
 * `resolveAll()` returns the dimension's total across all regular members.
 */
export function evalMemberExpr(
  node: MemberExprNode,
  resolveMember: (key: string, raw?: boolean) => number | null,
  resolveAll: (raw?: boolean) => number | null,
  raw = false,
): number | null {
  switch (node.type) {
    case "num":
      return node.value;
    case "member":
      return resolveMember(node.key, raw);
    case "all":
      return resolveAll(raw);
    case "neg": {
      const v = evalMemberExpr(node.arg, resolveMember, resolveAll, raw);
      return v === null ? null : v === 0 ? 0 : -v;
    }
    case "bin": {
      const l = evalMemberExpr(node.left, resolveMember, resolveAll, raw);
      const r = evalMemberExpr(node.right, resolveMember, resolveAll, raw);
      if (l === null || r === null) return null;
      switch (node.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? null : l / r;
      }
    }
    case "call": {
      if (node.fn === "coalesce") {
        for (const arg of node.args) {
          const v = evalMemberExpr(arg, resolveMember, resolveAll, true);
          if (v !== null && Number.isFinite(v)) return v;
        }
        return null;
      }
      const vals = node.args.map((a) => evalMemberExpr(a, resolveMember, resolveAll, raw));
      return evalCalcFunc(node.fn, vals);
    }
  }
}
