/**
 * Unified sandboxed expression parser & evaluator for calculated measures (v1 & v2).
 *
 * Sandbox-only by construction: there is NO `eval`, no `Function`, no arbitrary
 * calls, no property access – only numeric literals, measure references,
 * arithmetic (`+ - * /`), comparisons (`= != <> < <= > >=`), logical operators
 * (`and`, `or`, `not`), `if(cond, a, b)` (short-circuit), `isEmpty(x)`,
 * `tuple(expr, Dim="Member" | ALL, ...)`, `prevPeriod(expr)`, `shift(expr, [unit,] offset)`,
 * `parent(expr, Dim)`, `cumulative(expr)`, `movingAvg(expr, n)` and a fixed
 * allowlist of pure math helpers (`abs`, `min`, `max`, `round`, `floor`, `ceil`,
 * `coalesce`, `nonzero`, `clamp`).
 *
 * Enforces formula length (`<= 500`), AST/nesting depth (`<= 16`), dimension
 * validation against `CubeDef`, and compile-time cycle detection across all
 * calculated measures. All errors are German `MdxQueryError`s.
 *
 * PURE module: no `fs`, no `next/*`, importable from client, server and scripts.
 */

import { MdxQueryError } from "./mdx";
import {
  ALL_MEMBER_KEY,
  logicalDimension,
  MEASURES_DIM,
  NONE_MEMBER_KEY,
  resolveLegacyDim,
  type CubeDef,
} from "./schema";
import type { ShiftUnitLevel } from "./time";

export const MAX_EXPR_LEN = 500;
export const MAX_AST_DEPTH = 16;
export const MAX_TUPLE_OVERRIDES = 6;
export const MAX_SHIFT_OFFSET = 3660;
export const MAX_MOVING_AVG_WINDOW = 366;

/** Pure sandboxed math functions allowed in calculated-measure and calculated-member formulas. */
export const CALC_FUNC_NAMES = [
  "abs",
  "min",
  "max",
  "round",
  "floor",
  "ceil",
  "coalesce",
  "nonzero",
  "clamp",
] as const;
export type CalcFuncName = (typeof CALC_FUNC_NAMES)[number];

export const CALC_FUNC_ARITY: Record<CalcFuncName, { min: number; max: number }> = {
  abs: { min: 1, max: 1 },
  min: { min: 2, max: 8 },
  max: { min: 2, max: 8 },
  round: { min: 1, max: 2 },
  floor: { min: 1, max: 1 },
  ceil: { min: 1, max: 1 },
  coalesce: { min: 2, max: 8 },
  nonzero: { min: 1, max: 1 },
  clamp: { min: 3, max: 3 },
};

const SPECIAL_FUNC_NAMES = [
  "if",
  "isEmpty",
  "tuple",
  "prevPeriod",
  "shift",
  "parent",
  "cumulative",
  "movingAvg",
] as const;

const ALL_ALLOWED_FUNCS = [...CALC_FUNC_NAMES, ...SPECIAL_FUNC_NAMES] as const;

const SHIFT_UNITS: ReadonlySet<string> = new Set<ShiftUnitLevel>([
  "Jahr",
  "Quartal",
  "Monat",
  "IsoJahr",
  "IsoWoche",
  "Tag",
]);

function isShiftUnit(s: string): s is ShiftUnitLevel {
  return SHIFT_UNITS.has(s);
}

const CALC_FUNC_SET: ReadonlySet<string> = new Set(CALC_FUNC_NAMES);

export function isCalcFuncName(name: string): name is CalcFuncName {
  return CALC_FUNC_SET.has(name);
}

export type CmpOp = "=" | "!=" | "<" | "<=" | ">" | ">=";
export type LogicOp = "and" | "or";

export interface TupleOverride {
  /** Logical dimension key (e.g. "Prioritaet", "Time", "Queue"). */
  dim: string;
  /** Optional hierarchy key when overridden via a legacy level key (e.g. "Zeit" -> "legacy_week"). */
  hierarchy?: string;
  /** Optional explicit level key (e.g. "Monat", "Jahr"). */
  level?: string;
  /** True when overriding to `ALL` (`__ALL__`). */
  all?: true;
  /** Target member key when `all` is not set. */
  member?: string;
}

export type ExprNode =
  | { type: "num"; value: number }
  | { type: "ref"; key: string }
  | { type: "neg"; arg: ExprNode }
  | { type: "not"; arg: ExprNode }
  | { type: "bin"; op: "+" | "-" | "*" | "/"; left: ExprNode; right: ExprNode }
  | { type: "cmp"; op: CmpOp; left: ExprNode; right: ExprNode }
  | { type: "logic"; op: LogicOp; left: ExprNode; right: ExprNode }
  | { type: "call"; fn: CalcFuncName; args: ExprNode[] }
  | { type: "if"; cond: ExprNode; thenExpr: ExprNode; elseExpr: ExprNode }
  | { type: "isEmpty"; arg: ExprNode }
  | { type: "tuple"; expr: ExprNode; overrides: TupleOverride[] }
  | { type: "shift"; expr: ExprNode; unit?: ShiftUnitLevel; offset: number }
  | { type: "parent"; expr: ExprNode; dim: string }
  | { type: "cumulative"; expr: ExprNode }
  | { type: "movingAvg"; expr: ExprNode; window: number };

type Token =
  | { kind: "num"; raw: string }
  | { kind: "str"; value: string }
  | { kind: "id"; raw: string }
  | { kind: "op"; raw: string }
  | { kind: "sym"; raw: "(" | ")" | "," };

const SINGLE_OPS = new Set(["+", "-", "*", "/", "=", "<", ">"]);

/** Splits an expression into tokens; rejects any character outside the safe formula syntax. */
function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === undefined) break;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let value = "";
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === "\\") {
          const next = src[i + 1];
          if (next === undefined) break;
          value += next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        value += c;
        i++;
      }
      if (!closed) throw new MdxQueryError("Nicht geschlossene Zeichenkette in der Berechnung.");
      tokens.push({ kind: "str", value });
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
    throw new MdxQueryError(`Unzulässiges Zeichen „${ch}“ in der Berechnung.`);
  }
  return tokens;
}

const KEYWORDS = new Set<string>(["and", "or", "not"]);

function toCmpOp(raw: string): CmpOp | null {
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

class Parser {
  private pos = 0;
  private nesting = 0;

  constructor(
    private tokens: Token[],
    private cube: CubeDef,
    private expr: string,
  ) {}

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): Token | undefined {
    return this.tokens[this.pos++];
  }

  private enter(): void {
    this.nesting++;
    if (this.nesting > MAX_AST_DEPTH) {
      throw new MdxQueryError(`Formel zu tief verschachtelt (maximal ${MAX_AST_DEPTH} Ebenen).`);
    }
  }

  private leave(): void {
    this.nesting--;
  }

  private expectSym(sym: "(" | ")" | ",", errorMsg: string): void {
    const t = this.next();
    if (!t || t.kind !== "sym" || t.raw !== sym) {
      throw new MdxQueryError(errorMsg);
    }
  }

  private isKeyword(t: Token | undefined, kw: string): boolean {
    return t !== undefined && t.kind === "id" && t.raw.toLowerCase() === kw;
  }

  private isOp(t: Token | undefined, op: string): boolean {
    return t !== undefined && t.kind === "op" && t.raw === op;
  }

  private isSym(t: Token | undefined, sym: "(" | ")" | ","): boolean {
    return t !== undefined && t.kind === "sym" && t.raw === sym;
  }

  /** orExpr := andExpr ('or' andExpr)* */
  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.isKeyword(this.peek(), "or")) {
      this.next();
      left = { type: "logic", op: "or", left, right: this.parseAnd() };
    }
    return left;
  }

  /** andExpr := notExpr ('and' notExpr)* */
  private parseAnd(): ExprNode {
    let left = this.parseNot();
    while (this.isKeyword(this.peek(), "and")) {
      this.next();
      left = { type: "logic", op: "and", left, right: this.parseNot() };
    }
    return left;
  }

  /** notExpr := 'not' notExpr | cmpExpr */
  private parseNot(): ExprNode {
    if (this.isKeyword(this.peek(), "not")) {
      this.next();
      this.enter();
      const arg = this.parseNot();
      this.leave();
      return { type: "not", arg };
    }
    return this.parseCompare();
  }

  /** cmpExpr := addExpr ( ('=' | '!=' | '<' | '<=' | '>' | '>=') addExpr )? */
  private parseCompare(): ExprNode {
    const left = this.parseAdd();
    const t = this.peek();
    const op = t && t.kind === "op" ? toCmpOp(t.raw) : null;
    if (op !== null) {
      this.next();
      return { type: "cmp", op, left, right: this.parseAdd() };
    }
    return left;
  }

  /** addExpr := mulExpr (('+' | '-') mulExpr)* */
  private parseAdd(): ExprNode {
    let left = this.parseMul();
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "op" || (t.raw !== "+" && t.raw !== "-")) break;
      this.next();
      const op: "+" | "-" = t.raw === "+" ? "+" : "-";
      left = { type: "bin", op, left, right: this.parseMul() };
    }
    return left;
  }

  /** mulExpr := unaryExpr (('*' | '/') unaryExpr)* */
  private parseMul(): ExprNode {
    let left = this.parseUnary();
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "op" || (t.raw !== "*" && t.raw !== "/")) break;
      this.next();
      const op: "*" | "/" = t.raw === "*" ? "*" : "/";
      left = { type: "bin", op, left, right: this.parseUnary() };
    }
    return left;
  }

  /** unaryExpr := ('-' | '+') unaryExpr | primary */
  private parseUnary(): ExprNode {
    const t = this.peek();
    if (this.isOp(t, "-")) {
      this.next();
      this.enter();
      const arg = this.parseUnary();
      this.leave();
      return { type: "neg", arg };
    }
    if (this.isOp(t, "+")) {
      this.next();
      this.enter();
      const arg = this.parseUnary();
      this.leave();
      return arg;
    }
    return this.parsePrimary();
  }

  /** Parses a constant integer literal (optional leading +/-) for `shift` / `movingAvg`. */
  private parseIntConstant(contextLabel: string): number {
    let sign = 1;
    const t = this.peek();
    if (this.isOp(t, "-")) {
      sign = -1;
      this.next();
    } else if (this.isOp(t, "+")) {
      this.next();
    }
    const numTok = this.next();
    if (!numTok || numTok.kind !== "num") {
      throw new MdxQueryError(`${contextLabel} erwartet eine ganze Zahl.`);
    }
    const v = sign * Number(numTok.raw);
    if (!Number.isInteger(v)) {
      throw new MdxQueryError(`${contextLabel} erwartet eine ganze Zahl (erhalten: „${numTok.raw}“).`);
    }
    return v;
  }

  /** Resolves a dimension or legacy level key referenced in `tuple(...)` or `parent(...)`. */
  private resolveDimRef(
    dimKey: string,
    fnName: string,
  ): { dim: string; hierarchy?: string; level?: string } {
    if (dimKey === MEASURES_DIM) {
      throw new MdxQueryError(`„${MEASURES_DIM}“ kann nicht als Dimension in ${fnName}(…) angegeben werden.`);
    }
    const ld = logicalDimension(this.cube, dimKey);
    if (ld) return { dim: ld.key };
    const legacy = resolveLegacyDim(this.cube, dimKey);
    if (legacy) {
      return {
        dim: legacy.dim.key,
        ...(legacy.hierarchy.key !== legacy.dim.defaultHierarchy ? { hierarchy: legacy.hierarchy.key } : {}),
        level: legacy.level.key,
      };
    }
    throw new MdxQueryError(`Unbekannte Dimension „${dimKey}“ in ${fnName}(…) des Cubes „[${this.cube.id}]“.`);
  }

  private parseTupleCall(): ExprNode {
    this.expectSym("(", "Öffnende Klammer „(“ für „tuple(…)“ fehlt.");
    if (this.isSym(this.peek(), ")")) {
      throw new MdxQueryError("Funktion „tuple“ erwartet mindestens eine Kennzahl und eine Dimension.");
    }
    const expr = this.parseOr();
    const overrides: TupleOverride[] = [];
    while (this.isSym(this.peek(), ",")) {
      this.next();
      const dimTok = this.next();
      if (!dimTok || dimTok.kind !== "id") {
        throw new MdxQueryError("In tuple(…) wird ein Dimensionsname erwartet (z. B. Prioritaet=\"Kritisch\").");
      }
      const resolved = this.resolveDimRef(dimTok.raw, "tuple");
      const eqTok = this.next();
      if (!this.isOp(eqTok, "=")) {
        throw new MdxQueryError(`In tuple(…) fehlt „=“ nach der Dimension „${dimTok.raw}“.`);
      }
      const valTok = this.next();
      if (!valTok) {
        throw new MdxQueryError(`In tuple(…) fehlt der Wert für „${dimTok.raw}“.`);
      }
      if (valTok.kind === "id") {
        const up = valTok.raw.toUpperCase();
        if (up === "ALL") {
          overrides.push({ dim: resolved.dim, all: true });
        } else if (up === "NONE") {
          overrides.push({
            dim: resolved.dim,
            ...(resolved.hierarchy ? { hierarchy: resolved.hierarchy } : {}),
            ...(resolved.level ? { level: resolved.level } : {}),
            member: NONE_MEMBER_KEY,
          });
        } else {
          throw new MdxQueryError(
            `In tuple(…) muss der Mitgliedswert „${valTok.raw}“ in Anführungszeichen stehen oder ALL sein.`,
          );
        }
      } else if (valTok.kind === "str") {
        if (valTok.value === ALL_MEMBER_KEY) {
          overrides.push({ dim: resolved.dim, all: true });
        } else if (valTok.value.length === 0) {
          throw new MdxQueryError(`Leerer Mitgliedswert für „${dimTok.raw}“ in tuple(…).`);
        } else {
          overrides.push({
            dim: resolved.dim,
            ...(resolved.hierarchy ? { hierarchy: resolved.hierarchy } : {}),
            ...(resolved.level ? { level: resolved.level } : {}),
            member: valTok.value,
          });
        }
      } else {
        throw new MdxQueryError(
          `In tuple(…) muss der Mitgliedswert für „${dimTok.raw}“ eine Zeichenkette oder ALL sein.`,
        );
      }
    }
    this.expectSym(")", "Schließende Klammer „)“ für „tuple(…)“ fehlt.");
    if (overrides.length < 1 || overrides.length > MAX_TUPLE_OVERRIDES) {
      throw new MdxQueryError(
        `Funktion „tuple“ erwartet 1–${MAX_TUPLE_OVERRIDES} Dimensionspaare (erhalten: ${overrides.length}).`,
      );
    }
    return { type: "tuple", expr, overrides };
  }

  private parseShiftCall(): ExprNode {
    this.expectSym("(", "Öffnende Klammer „(“ für „shift(…)“ fehlt.");
    const expr = this.parseOr();
    this.expectSym(",", "Funktion „shift“ erwartet 2–3 Argumente (Kennzahl, [Ebene,] Versatz).");
    let unit: ShiftUnitLevel | undefined;
    const second = this.peek();
    if (second && second.kind === "str") {
      this.next();
      if (!isShiftUnit(second.value)) {
        throw new MdxQueryError(
          `Unbekannte Zeitebene „${second.value}“ in shift(…). Erlaubt: Jahr, Quartal, Monat, IsoJahr, IsoWoche, Tag.`,
        );
      }
      unit = second.value;
      this.expectSym(",", "Funktion „shift“ erwartet nach der Ebene einen ganzzahligen Versatz.");
    }
    const offset = this.parseIntConstant("Funktion „shift“");
    if (Math.abs(offset) > MAX_SHIFT_OFFSET) {
      throw new MdxQueryError(`Zeitversatz in shift(…) muss zwischen -${MAX_SHIFT_OFFSET} und ${MAX_SHIFT_OFFSET} liegen.`);
    }
    this.expectSym(")", "Schließende Klammer „)“ für „shift(…)“ fehlt.");
    return unit ? { type: "shift", expr, unit, offset } : { type: "shift", expr, offset };
  }

  private parseParentCall(): ExprNode {
    this.expectSym("(", "Öffnende Klammer „(“ für „parent(…)“ fehlt.");
    const expr = this.parseOr();
    this.expectSym(",", "Funktion „parent“ erwartet 2 Argumente (Kennzahl, Dimension).");
    const dimTok = this.next();
    if (!dimTok || (dimTok.kind !== "id" && dimTok.kind !== "str")) {
      throw new MdxQueryError("Funktion „parent“ erwartet einen Dimensionsnamen als zweites Argument.");
    }
    const rawDim = dimTok.kind === "id" ? dimTok.raw : dimTok.value;
    const resolved = this.resolveDimRef(rawDim, "parent");
    this.expectSym(")", "Schließende Klammer „)“ für „parent(…)“ fehlt.");
    return { type: "parent", expr, dim: resolved.dim };
  }

  private parseMovingAvgCall(): ExprNode {
    this.expectSym("(", "Öffnende Klammer „(“ für „movingAvg(…)“ fehlt.");
    const expr = this.parseOr();
    this.expectSym(",", "Funktion „movingAvg“ erwartet 2 Argumente (Kennzahl, Fenstergröße).");
    const window = this.parseIntConstant("Funktion „movingAvg“");
    if (window < 1 || window > MAX_MOVING_AVG_WINDOW) {
      throw new MdxQueryError(
        `Fenstergröße in movingAvg(…) muss zwischen 1 und ${MAX_MOVING_AVG_WINDOW} liegen (erhalten: ${window}).`,
      );
    }
    this.expectSym(")", "Schließende Klammer „)“ für „movingAvg(…)“ fehlt.");
    return { type: "movingAvg", expr, window };
  }

  /** primary := '(' orExpr ')' | number | func '(' args ')' | measure */
  private parsePrimary(): ExprNode {
    const t = this.next();
    if (!t) throw new MdxQueryError(`Unvollständige Berechnung für „${this.expr}“.`);

    if (t.kind === "sym") {
      if (t.raw === "(") {
        this.enter();
        const inner = this.parseOr();
        this.leave();
        const close = this.next();
        if (!close || close.kind !== "sym" || close.raw !== ")") {
          throw new MdxQueryError("Öffnende Klammer „(“ wird nicht geschlossen.");
        }
        return inner;
      }
      if (t.raw === ")") throw new MdxQueryError("Unerwartete schließende Klammer „)“.");
      throw new MdxQueryError("Unerwartetes Komma „,“ in der Berechnung.");
    }

    if (t.kind === "num") {
      const v = Number(t.raw);
      if (!Number.isFinite(v)) throw new MdxQueryError(`Ungültige Zahl „${t.raw}“ in der Berechnung.`);
      return { type: "num", value: v };
    }

    if (t.kind === "str") {
      throw new MdxQueryError("Zeichenketten sind nur als Argumente in tuple(…), shift(…) oder parent(…) erlaubt.");
    }

    if (t.kind === "id") {
      if (this.isSym(this.peek(), "(")) {
        const lower = t.raw.toLowerCase();
        this.enter();
        try {
          if (lower === "if") {
            this.expectSym("(", "Öffnende Klammer „(“ für „if(…)“ fehlt.");
            const cond = this.parseOr();
            this.expectSym(",", "Funktion „if“ erwartet 3 Argumente (Bedingung, Dann, Sonst).");
            const thenExpr = this.parseOr();
            this.expectSym(",", "Funktion „if“ erwartet 3 Argumente (Bedingung, Dann, Sonst).");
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
          if (lower === "tuple") return this.parseTupleCall();
          if (lower === "prevperiod") {
            this.expectSym("(", "Öffnende Klammer „(“ für „prevPeriod(…)“ fehlt.");
            const expr = this.parseOr();
            this.expectSym(")", "Schließende Klammer „)“ für „prevPeriod(…)“ fehlt.");
            return { type: "shift", expr, offset: -1 };
          }
          if (lower === "shift") return this.parseShiftCall();
          if (lower === "parent") return this.parseParentCall();
          if (lower === "cumulative") {
            this.expectSym("(", "Öffnende Klammer „(“ für „cumulative(…)“ fehlt.");
            const expr = this.parseOr();
            this.expectSym(")", "Schließende Klammer „)“ für „cumulative(…)“ fehlt.");
            return { type: "cumulative", expr };
          }
          if (lower === "movingavg") return this.parseMovingAvgCall();

          if (!isCalcFuncName(lower)) {
            throw new MdxQueryError(
              `Unbekannte Funktion „${t.raw}“ in der Berechnung. Erlaubte Funktionen: ${ALL_ALLOWED_FUNCS.join(", ")}.`,
            );
          }
          this.next(); // consume "("
          const args: ExprNode[] = [];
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

      if (KEYWORDS.has(t.raw.toLowerCase())) {
        throw new MdxQueryError(`Unerwartetes Schlüsselwort „${t.raw}“ in der Berechnung.`);
      }
      if (!this.cube.measures.some((m) => m.key === t.raw)) {
        throw new MdxQueryError(
          `Unbekanntes Measure „${t.raw}“ in der Berechnung des Cubes „[${this.cube.id}]“. Bekannte Measures: ${this.cube.measures.map((m) => m.key).join(", ")}.`,
        );
      }
      return { type: "ref", key: t.raw };
    }

    throw new MdxQueryError(`Unerwartetes Token „${t.raw}“ in der Berechnung.`);
  }

  parse(): ExprNode {
    if (this.tokens.length === 0) throw new MdxQueryError("Leere Berechnung.");
    const node = this.parseOr();
    const rest = this.peek();
    if (rest !== undefined) {
      const label = rest.kind === "str" ? `"${rest.value}"` : rest.raw;
      throw new MdxQueryError(`Unerwartetes Token „${label}“ in der Berechnung.`);
    }
    if (astDepth(node) > MAX_AST_DEPTH) {
      throw new MdxQueryError(`Formel zu tief verschachtelt (maximal ${MAX_AST_DEPTH} Ebenen).`);
    }
    return node;
  }
}

/** Computes the maximum depth of an `ExprNode` AST. */
export function astDepth(node: ExprNode): number {
  switch (node.type) {
    case "num":
    case "ref":
      return 1;
    case "neg":
    case "not":
    case "isEmpty":
      return 1 + astDepth(node.arg);
    case "bin":
    case "cmp":
    case "logic":
      return 1 + Math.max(astDepth(node.left), astDepth(node.right));
    case "call":
      return 1 + (node.args.length ? Math.max(...node.args.map(astDepth)) : 0);
    case "if":
      return 1 + Math.max(astDepth(node.cond), astDepth(node.thenExpr), astDepth(node.elseExpr));
    case "tuple":
    case "shift":
    case "parent":
    case "cumulative":
    case "movingAvg":
      return 1 + astDepth(node.expr);
  }
}

/** True when an AST contains a `cumulative(...)` or `movingAvg(...)` series node. */
export function exprUsesSeries(node: ExprNode): boolean {
  switch (node.type) {
    case "num":
    case "ref":
      return false;
    case "cumulative":
    case "movingAvg":
      return true;
    case "neg":
    case "not":
    case "isEmpty":
      return exprUsesSeries(node.arg);
    case "bin":
    case "cmp":
    case "logic":
      return exprUsesSeries(node.left) || exprUsesSeries(node.right);
    case "call":
      return node.args.some(exprUsesSeries);
    case "if":
      return exprUsesSeries(node.cond) || exprUsesSeries(node.thenExpr) || exprUsesSeries(node.elseExpr);
    case "tuple":
    case "shift":
    case "parent":
      return exprUsesSeries(node.expr);
  }
}

/** Deterministic string signature of an AST (used for memoizing sub-expressions like `cumulative(expr)`). */
export function exprSignature(node: ExprNode): string {
  switch (node.type) {
    case "num":
      return `N:${node.value}`;
    case "ref":
      return `R:${node.key}`;
    case "neg":
      return `(-${exprSignature(node.arg)})`;
    case "not":
      return `(!${exprSignature(node.arg)})`;
    case "bin":
      return `(${exprSignature(node.left)}${node.op}${exprSignature(node.right)})`;
    case "cmp":
      return `(${exprSignature(node.left)}${node.op}${exprSignature(node.right)})`;
    case "logic":
      return `(${exprSignature(node.left)} ${node.op} ${exprSignature(node.right)})`;
    case "call":
      return `${node.fn}(${node.args.map(exprSignature).join(",")})`;
    case "if":
      return `if(${exprSignature(node.cond)},${exprSignature(node.thenExpr)},${exprSignature(node.elseExpr)})`;
    case "isEmpty":
      return `isEmpty(${exprSignature(node.arg)})`;
    case "tuple":
      return `tuple(${exprSignature(node.expr)},${node.overrides.map((o) => `${o.dim}:${o.level ?? ""}=${o.all ? "*" : (o.member ?? "")}`).join(",")})`;
    case "shift":
      return `shift(${exprSignature(node.expr)},${node.unit ?? ""},${node.offset})`;
    case "parent":
      return `parent(${exprSignature(node.expr)},${node.dim})`;
    case "cumulative":
      return `cum(${exprSignature(node.expr)})`;
    case "movingAvg":
      return `mavg(${exprSignature(node.expr)},${node.window})`;
  }
}

/** Evaluates a whitelisted pure math function over already-evaluated nullable arguments. */
export function evalCalcFunc(fn: CalcFuncName, values: (number | null)[]): number | null {
  switch (fn) {
    case "abs": {
      const v = values[0];
      if (v === null || v === undefined) return null;
      const out = Math.abs(v);
      return out === 0 ? 0 : out;
    }
    case "nonzero": {
      const v = values[0];
      return v === null || v === undefined || v === 0 ? null : v;
    }
    case "coalesce": {
      for (const v of values) {
        if (v !== null && Number.isFinite(v)) return v;
      }
      return null;
    }
    case "min": {
      const nums: number[] = [];
      for (const v of values) {
        if (v === null) return null;
        nums.push(v);
      }
      return Math.min(...nums);
    }
    case "max": {
      const nums: number[] = [];
      for (const v of values) {
        if (v === null) return null;
        nums.push(v);
      }
      return Math.max(...nums);
    }
    case "round": {
      const v = values[0];
      if (v === null || v === undefined) return null;
      const d = values.length === 2 ? values[1] : 0;
      if (d === null || d === undefined || !Number.isFinite(d)) return null;
      const clamped = Math.min(6, Math.max(0, Math.trunc(d)));
      const f = 10 ** clamped;
      const out = Math.round(v * f) / f;
      return out === 0 ? 0 : out;
    }
    case "floor": {
      const v = values[0];
      if (v === null || v === undefined) return null;
      const out = Math.floor(v);
      return out === 0 ? 0 : out;
    }
    case "ceil": {
      const v = values[0];
      if (v === null || v === undefined) return null;
      const out = Math.ceil(v);
      return out === 0 ? 0 : out;
    }
    case "clamp": {
      const v = values[0];
      const lo = values[1];
      const hi = values[2];
      if (v === null || v === undefined || lo === null || lo === undefined || hi === null || hi === undefined) {
        return null;
      }
      const low = Math.min(lo, hi);
      const high = Math.max(lo, hi);
      return Math.min(high, Math.max(low, v));
    }
  }
}

/** Parses + validates a calculated-measure expression against the cube's measures and dimensions. */
export function parseCalcExpr(src: string, cube: CubeDef): ExprNode {
  if (src.length > MAX_EXPR_LEN) {
    throw new MdxQueryError(`Formel zu lang (maximal ${MAX_EXPR_LEN} Zeichen).`);
  }
  return new Parser(tokenize(src), cube, src).parse();
}

/** Measure keys referenced by an AST (for dependency/cycle analysis). */
export function calcRefs(node: ExprNode): string[] {
  const out: string[] = [];
  const walk = (n: ExprNode): void => {
    switch (n.type) {
      case "num":
        return;
      case "ref":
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
        for (const arg of n.args) walk(arg);
        return;
      case "if":
        walk(n.cond);
        walk(n.thenExpr);
        walk(n.elseExpr);
        return;
      case "tuple":
      case "shift":
      case "parent":
      case "cumulative":
      case "movingAvg":
        walk(n.expr);
        return;
    }
  };
  walk(node);
  return out;
}

/**
 * Parses all calculated measures of a cube and checks that they do not depend on
 * each other in a circle. Throws `MdxQueryError` otherwise.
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

/** Optional rich evaluation hooks for v2 context-aware functions (`tuple`, `shift`, `parent`, `cumulative`, `movingAvg`). */
export interface ExprEvalHooks {
  evalTuple?: (expr: ExprNode, overrides: readonly TupleOverride[], raw: boolean) => number | null;
  evalShift?: (expr: ExprNode, unit: ShiftUnitLevel | undefined, offset: number, raw: boolean) => number | null;
  evalParent?: (expr: ExprNode, dim: string, raw: boolean) => number | null;
  evalCumulative?: (expr: ExprNode, raw: boolean) => number | null;
  evalMovingAvg?: (expr: ExprNode, window: number, raw: boolean) => number | null;
  /** Runs `fn` in an isolated condition scope so missing-sum coercions inside `if` conditions do not poison the result. */
  inCondition?: <T>(fn: () => T) => T;
}

function evalCondition(
  node: ExprNode,
  resolve: (key: string, raw?: boolean) => number | null,
  hooks?: ExprEvalHooks,
): boolean {
  switch (node.type) {
    case "not":
      return !evalCondition(node.arg, resolve, hooks);
    case "logic":
      if (node.op === "and") {
        return evalCondition(node.left, resolve, hooks) && evalCondition(node.right, resolve, hooks);
      }
      return evalCondition(node.left, resolve, hooks) || evalCondition(node.right, resolve, hooks);
    case "isEmpty": {
      const v = evalCalcExpr(node.arg, resolve, true, hooks);
      return v === null;
    }
    case "cmp": {
      const l = evalCalcExpr(node.left, resolve, false, hooks);
      const r = evalCalcExpr(node.right, resolve, false, hooks);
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
      const v = evalCalcExpr(node, resolve, false, hooks);
      return v !== null && v !== 0;
    }
  }
}

/**
 * Evaluates an AST with a cell-level resolver for measure values and optional v2 context hooks.
 * `raw` is true inside `coalesce(...)` and `isEmpty(...)` so missing sum measures stay `null`
 * instead of being coerced to `0`. `if(...)`, `and`, `or` short-circuit. Division by zero -> `null`.
 */
export function evalCalcExpr(
  node: ExprNode,
  resolve: (key: string, raw?: boolean) => number | null,
  raw = false,
  hooks?: ExprEvalHooks,
): number | null {
  switch (node.type) {
    case "num":
      return node.value;
    case "ref":
      return resolve(node.key, raw);
    case "neg": {
      const v = evalCalcExpr(node.arg, resolve, raw, hooks);
      return v === null ? null : v === 0 ? 0 : -v;
    }
    case "not":
    case "cmp":
    case "logic":
    case "isEmpty":
      return evalCondition(node, resolve, hooks) ? 1 : 0;
    case "if": {
      const ok = hooks?.inCondition
        ? hooks.inCondition(() => evalCondition(node.cond, resolve, hooks))
        : evalCondition(node.cond, resolve, hooks);
      return ok
        ? evalCalcExpr(node.thenExpr, resolve, raw, hooks)
        : evalCalcExpr(node.elseExpr, resolve, raw, hooks);
    }
    case "bin": {
      const l = evalCalcExpr(node.left, resolve, raw, hooks);
      const r = evalCalcExpr(node.right, resolve, raw, hooks);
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
          const v = evalCalcExpr(arg, resolve, true, hooks);
          if (v !== null && Number.isFinite(v)) return v;
        }
        return null;
      }
      const vals = node.args.map((a) => evalCalcExpr(a, resolve, raw, hooks));
      return evalCalcFunc(node.fn, vals);
    }
    case "tuple":
      return hooks?.evalTuple ? hooks.evalTuple(node.expr, node.overrides, raw) : null;
    case "shift":
      return hooks?.evalShift ? hooks.evalShift(node.expr, node.unit, node.offset, raw) : null;
    case "parent":
      return hooks?.evalParent ? hooks.evalParent(node.expr, node.dim, raw) : null;
    case "cumulative":
      return hooks?.evalCumulative ? hooks.evalCumulative(node.expr, raw) : null;
    case "movingAvg":
      return hooks?.evalMovingAvg ? hooks.evalMovingAvg(node.expr, node.window, raw) : null;
  }
}
