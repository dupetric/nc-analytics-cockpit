/**
 * Sandboxed expression parser & evaluator for calculated dimension members.
 *
 * A calculated member adds a synthetic member to a dimension (e.g. "Dringend"
 * on Prioritaet, or "Differenz" on Team) that is evaluated on rows, columns OR
 * page filters for every selected measure. Two declarative forms exist:
 *
 * 1. Aggregate (`members: ["Kritisch", "Hoch"]`): combines the raw facts of the
 *    listed members, so sums, averages, min/max, distinctCount and ratios are exact.
 * 2. Formula (`expr: "[technical] - [basic]"` or `"[Kritisch] / [ALL] * 100"`):
 *    arithmetic (`+ - * /`), comparisons (`= != <> < <= > >=`), logic
 *    (`and`, `or`, `not`), `if(cond, a, b)`, `isEmpty(x)`, parentheses, unary
 *    `+/-` and the safe math allowlist of `expr.ts` over bracketed member
 *    references `[memberKey]` of the SAME dimension. `[ALL]` refers to the
 *    dimension's total.
 *
 * Enforces formula length (`<= 500`), AST/nesting depth (`<= 16`), unknown
 * member checks (for fixed member lists) and cycle detection.
 *
 * PURE module: no `eval`, no code execution, German `MdxQueryError` messages.
 */

import {
  CALC_FUNC_ARITY,
  CALC_FUNC_NAMES,
  evalCalcFunc,
  isCalcFuncName,
  MAX_AST_DEPTH,
  MAX_EXPR_LEN,
  type CalcFuncName,
  type CmpOp,
  type LogicOp,
} from "./expr";
import { MdxQueryError } from "./mdx";

/** Sentinel member reference in formulas for the total across all regular members. */
export const ALL_MEMBER_REF = "ALL";

/** Minimal dimension/hierarchy shape required for compiling calculated members (satisfied by `CubeDimension`). */
export interface MemberDimLike {
  key: string;
  label: string;
  members?: string[];
}

export type MemberExprNode =
  | { type: "num"; value: number }
  | { type: "member"; key: string }
  | { type: "all" }
  | { type: "neg"; arg: MemberExprNode }
  | { type: "not"; arg: MemberExprNode }
  | { type: "bin"; op: "+" | "-" | "*" | "/"; left: MemberExprNode; right: MemberExprNode }
  | { type: "cmp"; op: CmpOp; left: MemberExprNode; right: MemberExprNode }
  | { type: "logic"; op: LogicOp; left: MemberExprNode; right: MemberExprNode }
  | { type: "call"; fn: CalcFuncName; args: MemberExprNode[] }
  | { type: "if"; cond: MemberExprNode; thenExpr: MemberExprNode; elseExpr: MemberExprNode }
  | { type: "isEmpty"; arg: MemberExprNode };

export interface CalculatedMemberSpec {
  dim: string;
  hierarchy?: string;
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
  | { kind: "op"; raw: string }
  | { kind: "sym"; raw: "(" | ")" | "," };

const SINGLE_OPS = new Set(["+", "-", "*", "/", "=", "<", ">"]);
const KEYWORDS = new Set<string>(["and", "or", "not"]);
const ALL_MEMBER_FUNCS = [...CALC_FUNC_NAMES, "if", "isEmpty"] as const;

function toMemberCmpOp(raw: string): CmpOp | null {
  switch (raw) {
    case "=":
    case "!=":
    case "<":
    case "<=":
    case ">":
    case ">=":
      return raw;
    default:
      return null;
  }
}

function tokenizeMemberExpr(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === undefined) break;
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
      while (i < src.length && /[0-9.]/.test(src[i] ?? "")) {
        buf += src[i++];
      }
      tokens.push({ kind: "num", raw: buf });
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i] ?? "")) {
        id += src[i++];
      }
      tokens.push({ kind: "id", raw: id });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "!=" || two === "<>" || two === "<=" || two === ">=") {
      tokens.push({ kind: "op", raw: two === "<>" ? "!=" : two });
      i += 2;
      continue;
    }
    if (SINGLE_OPS.has(ch)) {
      tokens.push({ kind: "op", raw: ch });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === ",") {
      tokens.push({ kind: "sym", raw: ch });
      i++;
      continue;
    }
    throw new MdxQueryError(`Unzulässiges Zeichen „${ch}“ in der Mitglieder-Formel.`);
  }
  return tokens;
}

/** Maximum depth of a `MemberExprNode` AST. */
export function memberAstDepth(node: MemberExprNode): number {
  switch (node.type) {
    case "num":
    case "member":
    case "all":
      return 1;
    case "neg":
    case "not":
    case "isEmpty":
      return 1 + memberAstDepth(node.arg);
    case "bin":
    case "cmp":
    case "logic":
      return 1 + Math.max(memberAstDepth(node.left), memberAstDepth(node.right));
    case "call":
      return 1 + (node.args.length ? Math.max(...node.args.map(memberAstDepth)) : 0);
    case "if":
      return 1 + Math.max(memberAstDepth(node.cond), memberAstDepth(node.thenExpr), memberAstDepth(node.elseExpr));
  }
}

class MemberExprParser {
  private pos = 0;
  private nesting = 0;

  constructor(
    private tokens: Token[],
    private dim: MemberDimLike,
    private knownCalcKeys: Set<string>,
    private src: string,
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  private enter(): void {
    this.nesting++;
    if (this.nesting > MAX_AST_DEPTH) {
      throw new MdxQueryError(`Mitglieder-Formel zu tief verschachtelt (maximal ${MAX_AST_DEPTH} Ebenen).`);
    }
  }

  private leave(): void {
    this.nesting--;
  }

  private isKeyword(t: Token | undefined, kw: string): boolean {
    return t !== undefined && t.kind === "id" && t.raw.toLowerCase() === kw;
  }

  private isSym(t: Token | undefined, sym: "(" | ")" | ","): boolean {
    return t !== undefined && t.kind === "sym" && t.raw === sym;
  }

  private expectSym(sym: "(" | ")" | ",", msg: string): void {
    const t = this.next();
    if (!t || t.kind !== "sym" || t.raw !== sym) throw new MdxQueryError(msg);
  }

  private parseOr(): MemberExprNode {
    let left = this.parseAnd();
    while (this.isKeyword(this.peek(), "or")) {
      this.next();
      left = { type: "logic", op: "or", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): MemberExprNode {
    let left = this.parseNot();
    while (this.isKeyword(this.peek(), "and")) {
      this.next();
      left = { type: "logic", op: "and", left, right: this.parseNot() };
    }
    return left;
  }

  private parseNot(): MemberExprNode {
    if (this.isKeyword(this.peek(), "not")) {
      this.next();
      this.enter();
      const arg = this.parseNot();
      this.leave();
      return { type: "not", arg };
    }
    return this.parseCompare();
  }

  private parseCompare(): MemberExprNode {
    const left = this.parseExpr();
    const t = this.peek();
    const op = t && t.kind === "op" ? toMemberCmpOp(t.raw) : null;
    if (op !== null) {
      this.next();
      return { type: "cmp", op, left, right: this.parseExpr() };
    }
    return left;
  }

  private parseExpr(): MemberExprNode {
    let left = this.parseTerm();
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "op" || (t.raw !== "+" && t.raw !== "-")) break;
      this.next();
      const op: "+" | "-" = t.raw === "+" ? "+" : "-";
      left = { type: "bin", op, left, right: this.parseTerm() };
    }
    return left;
  }

  private parseTerm(): MemberExprNode {
    let left = this.parseFactor();
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "op" || (t.raw !== "*" && t.raw !== "/")) break;
      this.next();
      const op: "*" | "/" = t.raw === "*" ? "*" : "/";
      left = { type: "bin", op, left, right: this.parseFactor() };
    }
    return left;
  }

  private parseFactor(): MemberExprNode {
    const t = this.next();
    if (!t) throw new MdxQueryError(`Unvollständige Mitglieder-Formel „${this.src}“.`);

    if (t.kind === "op") {
      if (t.raw === "-") {
        this.enter();
        const arg = this.parseFactor();
        this.leave();
        return { type: "neg", arg };
      }
      if (t.raw === "+") {
        this.enter();
        const arg = this.parseFactor();
        this.leave();
        return arg;
      }
      throw new MdxQueryError(`Unerwartetes Token „${t.raw}“ in der Mitglieder-Formel.`);
    }

    if (t.kind === "sym") {
      if (t.raw === "(") {
        this.enter();
        const inner = this.parseOr();
        this.leave();
        this.expectSym(")", "Öffnende Klammer „(“ wird nicht geschlossen.");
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
    if (this.isSym(this.peek(), "(")) {
      const lower = t.raw.toLowerCase();
      this.enter();
      try {
        if (lower === "if") {
          this.expectSym("(", "Öffnende Klammer „(“ für „if(…)“ fehlt.");
          const cond = this.parseOr();
          this.expectSym(",", "Funktion „if“ erwartet 3 Argumente.");
          const thenExpr = this.parseOr();
          this.expectSym(",", "Funktion „if“ erwartet 3 Argumente.");
          const elseExpr = this.parseOr();
          this.expectSym(")", "Schließende Klammer „)“ für „if(…)“ fehlt.");
          return { type: "if", cond, thenExpr, elseExpr };
        }
        if (lower === "isempty") {
          this.expectSym("(", "Öffnende Klammer „(“ für „isEmpty(…)“ fehlt.");
          const arg = this.parseOr();
          this.expectSym(")", "Schließende Klammer „)“ für „isEmpty(…)“ fehlt.");
          return { type: "isEmpty", arg };
        }
        if (!isCalcFuncName(lower)) {
          throw new MdxQueryError(
            `Unbekannte Funktion „${t.raw}“ in der Mitglieder-Formel. Erlaubte Funktionen: ${ALL_MEMBER_FUNCS.join(", ")}.`,
          );
        }
        this.next(); // consume "("
        const args: MemberExprNode[] = [];
        if (!this.isSym(this.peek(), ")")) {
          args.push(this.parseOr());
          while (this.isSym(this.peek(), ",")) {
            this.next();
            args.push(this.parseOr());
          }
        }
        this.expectSym(")", `Schließende Klammer „)“ für „${lower}(…)“ fehlt.`);
        const arity = CALC_FUNC_ARITY[lower];
        if (args.length < arity.min || args.length > arity.max) {
          const expected = arity.min === arity.max ? `${arity.min}` : `${arity.min}–${arity.max}`;
          throw new MdxQueryError(`Funktion „${lower}“ erwartet ${expected} Argumente (erhalten: ${args.length}).`);
        }
        return { type: "call", fn: lower, args };
      } finally {
        this.leave();
      }
    }

    if (t.raw.toUpperCase() === ALL_MEMBER_REF) return { type: "all" };
    if (KEYWORDS.has(t.raw.toLowerCase())) {
      throw new MdxQueryError(`Unerwartetes Schlüsselwort „${t.raw}“ in der Mitglieder-Formel.`);
    }
    throw new MdxQueryError(`Mitglieder müssen in eckigen Klammern stehen, z. B. „[${t.raw}]“.`);
  }

  parse(): MemberExprNode {
    if (this.tokens.length === 0) throw new MdxQueryError("Leere Mitglieder-Formel.");
    const node = this.parseOr();
    const rest = this.peek();
    if (rest) {
      const text = rest.kind === "member" ? `[${rest.key}]` : rest.raw;
      throw new MdxQueryError(`Unerwartetes Token „${text}“ in der Mitglieder-Formel.`);
    }
    if (memberAstDepth(node) > MAX_AST_DEPTH) {
      throw new MdxQueryError(`Mitglieder-Formel zu tief verschachtelt (maximal ${MAX_AST_DEPTH} Ebenen).`);
    }
    return node;
  }
}

/** Parses one calculated-member formula against `dim` and the keys of sibling calculated members. */
export function parseMemberExpr(
  src: string,
  dim: MemberDimLike,
  knownCalcKeys: Set<string> = new Set(),
): MemberExprNode {
  if (src.length > MAX_EXPR_LEN) {
    throw new MdxQueryError(`Mitglieder-Formel zu lang (maximal ${MAX_EXPR_LEN} Zeichen).`);
  }
  return new MemberExprParser(tokenizeMemberExpr(src), dim, knownCalcKeys, src).parse();
}

/** All member keys referenced by a parsed member expression (excluding `[ALL]`). */
export function memberExprRefs(node: MemberExprNode): string[] {
  const out: string[] = [];
  const walk = (n: MemberExprNode): void => {
    switch (n.type) {
      case "num":
      case "all":
        return;
      case "member":
        out.push(n.key);
        return;
      case "neg":
      case "not":
      case "isEmpty":
        walk(n.arg);
        return;
      case "bin":
      case "cmp":
      case "logic":
        walk(n.left);
        walk(n.right);
        return;
      case "call":
        for (const a of n.args) walk(a);
        return;
      case "if":
        walk(n.cond);
        walk(n.thenExpr);
        walk(n.elseExpr);
        return;
    }
  };
  walk(node);
  return out;
}

/** True when a parsed member expression references `[ALL]`. */
export function memberExprHasAll(node: MemberExprNode): boolean {
  switch (node.type) {
    case "all":
      return true;
    case "num":
    case "member":
      return false;
    case "neg":
    case "not":
    case "isEmpty":
      return memberExprHasAll(node.arg);
    case "bin":
    case "cmp":
    case "logic":
      return memberExprHasAll(node.left) || memberExprHasAll(node.right);
    case "call":
      return node.args.some(memberExprHasAll);
    case "if":
      return memberExprHasAll(node.cond) || memberExprHasAll(node.thenExpr) || memberExprHasAll(node.elseExpr);
  }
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
  dim: MemberDimLike,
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
    const item = byKey.get(k);
    const set = new Set<string>();
    for (const m of item?.members ?? []) {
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

function evalMemberCondition(
  node: MemberExprNode,
  resolveMember: (key: string, raw?: boolean) => number | null,
  resolveAll: (raw?: boolean) => number | null,
): boolean {
  switch (node.type) {
    case "not":
      return !evalMemberCondition(node.arg, resolveMember, resolveAll);
    case "logic":
      if (node.op === "and") {
        return (
          evalMemberCondition(node.left, resolveMember, resolveAll) &&
          evalMemberCondition(node.right, resolveMember, resolveAll)
        );
      }
      return (
        evalMemberCondition(node.left, resolveMember, resolveAll) ||
        evalMemberCondition(node.right, resolveMember, resolveAll)
      );
    case "isEmpty":
      return evalMemberExpr(node.arg, resolveMember, resolveAll, true) === null;
    case "cmp": {
      const l = evalMemberExpr(node.left, resolveMember, resolveAll, false);
      const r = evalMemberExpr(node.right, resolveMember, resolveAll, false);
      if (l === null || r === null) return false;
      switch (node.op) {
        case "=":
          return l === r;
        case "!=":
          return l !== r;
        case "<":
          return l < r;
        case "<=":
          return l <= r;
        case ">":
          return l > r;
        case ">=":
          return l >= r;
      }
    }
    default: {
      const v = evalMemberExpr(node, resolveMember, resolveAll, false);
      return v !== null && v !== 0;
    }
  }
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
    case "not":
    case "cmp":
    case "logic":
    case "isEmpty":
      return evalMemberCondition(node, resolveMember, resolveAll) ? 1 : 0;
    case "if":
      return evalMemberCondition(node.cond, resolveMember, resolveAll)
        ? evalMemberExpr(node.thenExpr, resolveMember, resolveAll, raw)
        : evalMemberExpr(node.elseExpr, resolveMember, resolveAll, raw);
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
