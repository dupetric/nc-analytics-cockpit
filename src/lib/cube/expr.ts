/**
 * Arithmetic expression parser for calculated measures.
 *
 * Sandbox-only by construction: there is NO `eval`, no arbitrary function calls,
 * no member access – only numeric literals, measure references, `+ - * /`,
 * parentheses, unary `+/-` and a small fixed allowlist of pure math helpers
 * (`abs`, `min`, `max`, `round`, `coalesce`, `nonzero`, `clamp`). Any other
 * token is rejected with a German `MdxQueryError`, so a calculated measure can
 * never execute code or reach beyond the cube schema. This parser is also used
 * by the publish guard (it validates names against the cube's measures during
 * parsing).
 */

import { MdxQueryError } from "./mdx";
import type { CubeDef } from "./schema";

/** Pure sandboxed functions allowed in calculated-measure and calculated-member formulas. */
export const CALC_FUNC_NAMES = ["abs", "min", "max", "round", "coalesce", "nonzero", "clamp"] as const;
export type CalcFuncName = (typeof CALC_FUNC_NAMES)[number];

const FUNC_ARITY: Record<CalcFuncName, { min: number; max: number }> = {
  abs: { min: 1, max: 1 },
  min: { min: 2, max: 8 },
  max: { min: 2, max: 8 },
  round: { min: 1, max: 2 },
  coalesce: { min: 2, max: 8 },
  nonzero: { min: 1, max: 1 },
  clamp: { min: 3, max: 3 },
};

export function isCalcFuncName(name: string): name is CalcFuncName {
  return (CALC_FUNC_NAMES as readonly string[]).includes(name);
}

export type ExprNode =
  | { type: "num"; value: number }
  | { type: "ref"; key: string }
  | { type: "neg"; arg: ExprNode }
  | { type: "bin"; op: "+" | "-" | "*" | "/"; left: ExprNode; right: ExprNode }
  | { type: "call"; fn: CalcFuncName; args: ExprNode[] };

const OPS = new Set(["+", "-", "*", "/"]);

/** Splits an expression into tokens; throws on anything that is not arithmetic. */
function tokenize(src: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      tokens.push(buf);
      buf = "";
    }
  };
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      flush();
      i++;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      buf += ch;
      i++;
      continue;
    }
    flush();
    if (/[A-Za-z_]/.test(ch)) {
      let id = "";
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i])) {
        id += src[i];
        i++;
      }
      tokens.push(id);
      continue;
    }
    if (OPS.has(ch) || ch === "(" || ch === ")" || ch === ",") {
      tokens.push(ch);
      i++;
      continue;
    }
    throw new MdxQueryError(`Unzulässiges Zeichen „${ch}“ in der Berechnung.`);
  }
  flush();
  return tokens;
}

class Parser {
  private pos = 0;
  constructor(private tokens: string[], private cube: CubeDef, private expr: string) {}

  private peek(): string | undefined {
    return this.tokens[this.pos];
  }

  private next(): string | undefined {
    return this.tokens[this.pos++];
  }

  /** expr := term (('+' | '-') term)* */
  private parseExpr(): ExprNode {
    let left = this.parseTerm();
    for (;;) {
      const op = this.peek();
      if (op !== "+" && op !== "-") break;
      this.next();
      left = { type: "bin", op, left, right: this.parseTerm() };
    }
    return left;
  }

  /** term := factor (('*' | '/') factor)* */
  private parseTerm(): ExprNode {
    let left = this.parseFactor();
    for (;;) {
      const op = this.peek();
      if (op !== "*" && op !== "/") break;
      this.next();
      left = { type: "bin", op, left, right: this.parseFactor() };
    }
    return left;
  }

  /** factor := ('-' | '+') factor | number | func '(' args ')' | measure | '(' expr ')' */
  private parseFactor(): ExprNode {
    const t = this.next();
    if (t === undefined) throw new MdxQueryError(`Unvollständige Berechnung für „${this.expr}“.`);

    if (t === "-") {
      return { type: "neg", arg: this.parseFactor() };
    }
    if (t === "+") {
      return this.parseFactor();
    }
    if (t === "(") {
      const inner = this.parseExpr();
      const close = this.next();
      if (close !== ")") throw new MdxQueryError("Öffnende Klammer „(“ wird nicht geschlossen.");
      return inner;
    }
    if (t === ")") throw new MdxQueryError("Unerwartete schließende Klammer „)“.");
    if (t === ",") throw new MdxQueryError("Unerwartetes Komma „,“ in der Berechnung.");

    if (/^[0-9.]/.test(t)) {
      const v = Number(t);
      if (!Number.isFinite(v)) throw new MdxQueryError(`Ungültige Zahl „${t}“ in der Berechnung.`);
      return { type: "num", value: v };
    }

    if (/^[A-Za-z_]/.test(t)) {
      if (this.peek() === "(") {
        const lower = t.toLowerCase();
        if (!isCalcFuncName(lower)) {
          throw new MdxQueryError(
            `Unbekannte Funktion „${t}“ in der Berechnung. Erlaubte Funktionen: ${CALC_FUNC_NAMES.join(", ")}.`,
          );
        }
        this.next(); // consume "("
        const args: ExprNode[] = [];
        if (this.peek() !== ")") {
          args.push(this.parseExpr());
          while (this.peek() === ",") {
            this.next();
            args.push(this.parseExpr());
          }
        }
        const close = this.next();
        if (close !== ")") throw new MdxQueryError(`Schließende Klammer „)“ für „${lower}(…)“ fehlt.`);
        const arity = FUNC_ARITY[lower];
        if (args.length < arity.min || args.length > arity.max) {
          const expected = arity.min === arity.max ? `${arity.min}` : `${arity.min}–${arity.max}`;
          throw new MdxQueryError(`Funktion „${lower}“ erwartet ${expected} Argumente (erhalten: ${args.length}).`);
        }
        return { type: "call", fn: lower, args };
      }
      if (!this.cube.measures.some((m) => m.key === t)) {
        throw new MdxQueryError(
          `Unbekanntes Measure „${t}“ in der Berechnung des Cubes „[${this.cube.id}]“. Bekannte Measures: ${this.cube.measures.map((m) => m.key).join(", ")}.`,
        );
      }
      return { type: "ref", key: t };
    }

    throw new MdxQueryError(`Unerwartetes Token „${t}“ in der Berechnung.`);
  }

  parse(): ExprNode {
    if (this.tokens.length === 0) throw new MdxQueryError("Leere Berechnung.");
    const node = this.parseExpr();
    const rest = this.peek();
    if (rest !== undefined) throw new MdxQueryError(`Unerwartetes Token „${rest}“ in der Berechnung.`);
    return node;
  }
}

/** Evaluates a whitelisted pure math function over already-evaluated nullable arguments. */
export function evalCalcFunc(fn: CalcFuncName, values: (number | null)[]): number | null {
  switch (fn) {
    case "abs":
      return values[0] === null ? null : Math.abs(values[0]);
    case "nonzero":
      return values[0] === null || values[0] === 0 ? null : values[0];
    case "coalesce": {
      for (const v of values) {
        if (v !== null && Number.isFinite(v)) return v;
      }
      return null;
    }
    case "min": {
      if (values.some((v) => v === null)) return null;
      return Math.min(...(values as number[]));
    }
    case "max": {
      if (values.some((v) => v === null)) return null;
      return Math.max(...(values as number[]));
    }
    case "round": {
      const v = values[0];
      if (v === null) return null;
      const d = values.length === 2 ? values[1] : 0;
      if (d === null || !Number.isFinite(d)) return null;
      const clamped = Math.min(6, Math.max(0, Math.trunc(d)));
      const f = 10 ** clamped;
      const out = Math.round(v * f) / f;
      return out === 0 ? 0 : out;
    }
    case "clamp": {
      const [v, lo, hi] = values;
      if (v === null || lo === null || hi === null) return null;
      const low = Math.min(lo, hi);
      const high = Math.max(lo, hi);
      return Math.min(high, Math.max(low, v));
    }
  }
}

/** Parses + validates a calculated-measure expression against the cube's measures. */
export function parseCalcExpr(src: string, cube: CubeDef): ExprNode {
  return new Parser(tokenize(src), cube, src).parse();
}

/** Measure keys referenced by an AST (for dependency/cycle analysis). */
export function calcRefs(node: ExprNode): string[] {
  const out: string[] = [];
  const walk = (n: ExprNode): void => {
    if (n.type === "ref") out.push(n.key);
    else if (n.type === "neg") walk(n.arg);
    else if (n.type === "bin") {
      walk(n.left);
      walk(n.right);
    } else if (n.type === "call") {
      for (const arg of n.args) walk(arg);
    }
  };
  walk(node);
  return out;
}

/**
 * Parses all calculated measures of a cube and checks that they do not depend on
 * each other in a circle. Throws `MdxQueryError` otherwise.
 *
 * It lives here (not in the engine) because two callers need the same answer: the
 * engine before it evaluates anything, and `extendCube` (`query.ts`) when a report
 * adds its own calculated measures – a circle must be rejected at validation
 * time, never found as an endless recursion during evaluation.
 */
export function parseCalculatedMeasures(cube: CubeDef): Map<string, ExprNode> {
  const ast = new Map<string, ExprNode>();
  const deps = new Map<string, string[]>();
  for (const m of cube.measures) {
    if (!m.calculated) continue;
    const node = parseCalcExpr(m.calculated, cube);
    ast.set(m.key, node);
    deps.set(m.key, calcRefs(node));
  }
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (k: string): void => {
    if (done.has(k)) return;
    if (visiting.has(k)) {
      throw new MdxQueryError(`Zirkuläre Abhängigkeit unter den berechneten Measures des Cubes „[${cube.id}]“.`);
    }
    visiting.add(k);
    for (const d of deps.get(k) ?? []) if (deps.has(d)) visit(d);
    visiting.delete(k);
    done.add(k);
  };
  for (const k of deps.keys()) visit(k);
  return ast;
}

/**
 * Evaluates an AST with a row-level resolver for measure values.
 * `raw` is true inside `coalesce(...)` so missing sum measures stay `null` and
 * fall through to the next argument instead of being coerced to `0`.
 * Returns null when any dependency has no data (except `coalesce`); division by zero → null.
 */
export function evalCalcExpr(node: ExprNode, resolve: (key: string, raw?: boolean) => number | null, raw = false): number | null {
  switch (node.type) {
    case "num":
      return node.value;
    case "ref":
      return resolve(node.key, raw);
    case "neg": {
      const v = evalCalcExpr(node.arg, resolve, raw);
      return v === null ? null : v === 0 ? 0 : -v;
    }
    case "bin": {
      const l = evalCalcExpr(node.left, resolve, raw);
      const r = evalCalcExpr(node.right, resolve, raw);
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
          const v = evalCalcExpr(arg, resolve, true);
          if (v !== null && Number.isFinite(v)) return v;
        }
        return null;
      }
      const vals = node.args.map((a) => evalCalcExpr(a, resolve, raw));
      return evalCalcFunc(node.fn, vals);
    }
  }
}
