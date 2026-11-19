/**
 * Arithmetic expression parser for calculated measures.
 *
 * Sandbox-only by construction: there is NO `eval`, no function calls, no
 * member access – only numeric literals, measure references, `+ - * /`,
 * parentheses and unary minus. Any other token is rejected with a German
 * `MdxQueryError`, so a calculated measure can never execute code or reach
 * beyond the cube schema. This parser is also used by the publish guard
 * (it validates names against the cube's measures during parsing).
 */

import { MdxQueryError } from "./mdx";
import type { CubeDef } from "./schema";

export type ExprNode =
  | { type: "num"; value: number }
  | { type: "ref"; key: string }
  | { type: "neg"; arg: ExprNode }
  | { type: "bin"; op: "+" | "-" | "*" | "/"; left: ExprNode; right: ExprNode };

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
    if (OPS.has(ch) || ch === "(" || ch === ")") {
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

  /** factor := '-' factor | number | measure | '(' expr ')' */
  private parseFactor(): ExprNode {
    const t = this.next();
    if (t === undefined) throw new MdxQueryError(`Unvollständige Berechnung für „${this.expr}“.`);

    if (t === "-") {
      return { type: "neg", arg: this.parseFactor() };
    }
    if (t === "(") {
      const inner = this.parseExpr();
      const close = this.next();
      if (close !== ")") throw new MdxQueryError("Öffnende Klammer „(“ wird nicht geschlossen.");
      return inner;
    }
    if (t === ")") throw new MdxQueryError("Unerwartete schließende Klammer „)“.");

    if (/^[0-9.]/.test(t)) {
      const v = Number(t);
      if (!Number.isFinite(v)) throw new MdxQueryError(`Ungültige Zahl „${t}“ in der Berechnung.`);
      return { type: "num", value: v };
    }

    if (/^[A-Za-z_]/.test(t)) {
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
    }
  };
  walk(node);
  return out;
}

/**
 * Evaluates an AST with a row-level resolver for measure values.
 * Returns null when any dependency has no data; division by zero → null.
 */
export function evalCalcExpr(node: ExprNode, resolve: (key: string) => number | null): number | null {
  switch (node.type) {
    case "num":
      return node.value;
    case "ref":
      return resolve(node.key);
    case "neg": {
      const v = evalCalcExpr(node.arg, resolve);
      return v === null ? null : -v;
    }
    case "bin": {
      const l = evalCalcExpr(node.left, resolve);
      const r = evalCalcExpr(node.right, resolve);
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
  }
  return null;
}
