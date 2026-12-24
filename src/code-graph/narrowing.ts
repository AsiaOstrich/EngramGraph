/**
 * The classes an `instanceof` (TypeScript, JavaScript) or `isinstance` (Python) says a receiver is of, where it says so:
 *
 *  - `if (e instanceof C) { here }`, `else if`, `elif`, `while`, `for (; e instanceof C;)`, and `else` below a negated one;
 *  - `if (!(e instanceof C)) return` and then the rest of the block; `throw`, `raise`, `continue` and `break` likewise, and
 *    Python's `assert isinstance(e, C)`;
 *  - `e instanceof C && here`, `!(e instanceof C) || here`, `e instanceof C ? here : ...`, `here if isinstance(e, C) else ...`.
 *
 * `e` is a variable or a field (`this.f`, `self.f`). Several classes at once (`isinstance(e, (A, B))`, `A | B`, one guard
 * `||` another) are all given; of guards inside each other, the innermost speaks.
 *
 * A guard is only believed where nothing can have changed what it saw: not once `e` has been written again before the call
 * (in a loop, also behind it), and inside a function only when `e` is written at most once and the function is not one that
 * is hoisted above the guard. What is not read, and leaves the call as if there were no guard: a function that is one
 * (`e is C`, `assert()`), a condition kept in a variable, `switch (true)`, `match`.
 *
 * The guards are read once per file and turned into byte ranges, and a call only looks up the ranges it is in: a way up from
 * every call would cost a deeply nested file its depth squared.
 */

import type Parser from "tree-sitter";

import { chain } from "./expressions.js";

type Node = Parser.SyntaxNode;

/** What the reading of a file's bindings answers here (`receiver-type.ts`). */
export interface Names {
  /** What a class name means at a place: a reference, or why there is none. */
  meaning(at: Node, name: string): string;
  /** The scope that binds the variable, or whose `this` / `self` the field is of; `undefined` for a name nothing binds. */
  binding(at: Node, subject: string): number | undefined;
  functionAround(node: Node): Node | null;
}

/** Where a guard holds. */
interface Range {
  start: number;
  end: number;
  /** Where its condition starts: a write behind this is one it has not seen. */
  since: number;
  binding: number;
  /** The function the guard is in. */
  inside: number | undefined;
  /** References to the classes it names, as far as they are any. */
  classes: string[];
}

/** One write to a name. It counts from its end on: `e = e.next()` still calls the old one. */
interface Written {
  start: number;
  end: number;
  binding: number | undefined;
}

/** subject -> the classes a condition says it is of. */
type Said = Map<string, string[]>;

/** So many conditions inside each other are read, and no more. */
const MAX_DEEP = 64;

const BLOCKS = new Set(["statement_block", "program", "switch_case", "switch_default", "block", "module"]);
/** Functions that exist before the line they stand on is reached. */
const HOISTED = new Set(["function_declaration", "generator_function_declaration"]);
const LOOPS = ["for_statement", "for_in_statement", "while_statement", "do_statement"];
const WRITES = {
  ecmascript: ["variable_declarator", "assignment_expression", "augmented_assignment_expression", "update_expression", "for_in_statement"],
  python: ["assignment", "augmented_assignment", "named_expression", "for_statement", "for_in_clause", "as_pattern_target", "case_pattern", "delete_statement"],
};

/** On the left of an assignment: a part of an object, which leaves its variable the object it was (`e.seen = true`). */
const PARTS_OF = new Set(["member_expression", "attribute", "subscript", "subscript_expression"]);

const parts = (node: Node): Node[] => node.namedChildren.filter((c) => c.type !== "comment");

const WRAPPERS = new Set(["parenthesized_expression", "as_expression", "satisfies_expression", "non_null_expression"]);

/** An expression without what TypeScript and parentheses put around it. */
function bare(node: Node): Node {
  let inner: Node | undefined = node;
  while (inner && WRAPPERS.has(inner.type)) inner = parts(inner)[0];
  return inner ?? node;
}

/** The variable or field an expression is, as one text. */
function subjectOf(node: Node): string | undefined {
  if (node.type === "identifier") return node.text;
  const name = node.type === "member_expression" || node.type === "attribute" ? chain(node) : undefined;
  return name !== undefined && /^(this|self)\.[^.]+$/.test(name) ? name : undefined;
}

/** `and` / `or` of a condition, whichever language spells it; `not` for a negation. */
function operatorOf(node: Node): "and" | "or" | "not" | undefined {
  if (node.type === "not_operator") return "not";
  if (node.type !== "binary_expression" && node.type !== "boolean_operator" && node.type !== "unary_expression") return undefined;
  switch (node.childForFieldName("operator")?.text) {
    case "&&":
    case "and":
      return "and";
    case "||":
    case "or":
      return "or";
    case "!":
      return "not";
    default:
      return undefined;
  }
}

/** Whether nothing behind a statement is reached from its end: it leaves the block it stands in. */
function leaves(node: Node | null | undefined): boolean {
  switch (node?.type) {
    case "return_statement":
    case "throw_statement":
    case "raise_statement":
      return true;
    case "break_statement":
    case "continue_statement":
      return !node.childForFieldName("label"); // which can be the label of the very statement the guard is in
    case "statement_block":
    case "block":
    case "else_clause":
      return leaves(parts(node).at(-1));
    case "elif_clause":
      return leaves(node.childForFieldName("consequence"));
    case "if_statement": {
      const others = clausesOf(node);
      return others.at(-1)?.type === "else_clause" && leaves(node.childForFieldName("consequence")) && others.every(leaves);
    }
    default:
      return false;
  }
}

const clausesOf = (statement: Node): Node[] => statement.namedChildren.filter((c) => c.type === "elif_clause" || c.type === "else_clause");

export class Narrowings {
  /** subject -> where a guard says what it is, the last guard first. */
  private readonly ranges = new Map<string, Range[]>();
  private written: Map<string, Written[]> | undefined;
  private loops: Node[] | undefined;

  constructor(
    private readonly family: "python" | "ecmascript",
    private readonly root: Node,
    source: string,
    private readonly names: Names,
  ) {
    if (!source.includes(family === "python" ? "isinstance" : "instanceof")) return;
    const read = new Set<number>();
    for (const node of root.descendantsOfType(family === "python" ? "call" : "binary_expression")) if (this.guard(node)) this.climb(node, read);
    for (const list of this.ranges.values()) list.sort((a, b) => b.since - a.since || a.end - b.end);
  }

  /** The classes the receiver `target` is of where it stands, by the innermost guard that holds there. */
  classesOf(target: Node): string[] {
    const subject = this.ranges.size > 0 ? subjectOf(target) : undefined;
    const ranges = subject === undefined ? undefined : this.ranges.get(subject);
    return ranges?.find((range) => this.holds(range, subject!, target))?.classes ?? [];
  }

  // -- where a guard holds -------------------------------------------------------------------------------------------

  private holds(range: Range, subject: string, target: Node): boolean {
    if (target.startIndex < range.start || target.endIndex > range.end) return false;
    if (this.names.binding(target, subject) !== range.binding) return false;
    const writes = this.writesTo(subject).filter((w) => w.binding === range.binding);
    if (writes.some((w) => w.end > range.since && w.end <= target.startIndex)) return false;
    const functions = this.functionsBetween(range, target);
    if (functions.length > 0) {
      // which may run when the guard is long past
      return !subject.includes(".") && !functions.some((f) => HOISTED.has(f.type)) && writes.length <= 1 && writes.every((w) => w.end <= range.since);
    }
    // behind the call, but in a loop that comes back to it
    const again = writes.filter((w) => w.start >= range.start && w.end <= range.end && w.end > target.startIndex);
    return !again.some((w) => this.loopNodes().some((l) => l.startIndex >= range.start && l.endIndex <= range.end && l.startIndex <= target.startIndex && l.endIndex >= w.end));
  }

  /** The functions inside the range that the call is in. */
  private functionsBetween(range: Range, target: Node): Node[] {
    const out: Node[] = [];
    for (let f = this.names.functionAround(target); f && f.id !== range.inside; f = this.names.functionAround(f)) out.push(f);
    return out;
  }

  private loopNodes(): Node[] {
    return (this.loops ??= this.root.descendantsOfType(LOOPS));
  }

  private writesTo(subject: string): Written[] {
    if (!this.written) {
      this.written = new Map();
      for (const node of this.root.descendantsOfType(WRITES[this.family])) {
        const left =
          node.type === "variable_declarator" ? (node.childForFieldName("value") ? node.childForFieldName("name") : null)
          : node.type === "assignment" && !node.childForFieldName("right") ? null
          : (node.childForFieldName("left") ?? node.childForFieldName("name") ?? node.childForFieldName("argument") ?? node);
        // a loop writes its variable before its body, everything else when it is done
        const end = /^for_/.test(node.type) ? left?.endIndex : node.endIndex;
        const stack = left ? [left] : [];
        while (stack.length > 0) {
          const place = stack.pop()!;
          const name = place.type === "shorthand_property_identifier_pattern" ? place.text : subjectOf(place);
          if (name === undefined) {
            if (!PARTS_OF.has(place.type)) stack.push(...place.namedChildren);
          } else {
            const list = this.written.get(name) ?? [];
            list.push({ start: node.startIndex, end: end!, binding: this.names.binding(place, name) });
            this.written.set(name, list);
          }
        }
      }
    }
    return this.written.get(subject) ?? [];
  }

  // -- reading the guards --------------------------------------------------------------------------------------------

  /** `e instanceof C`, `isinstance(e, C)`, `isinstance(e, (C, D))`: the subject, and the references of the classes. */
  private guard(node: Node): { subject: string; classes: string[] } | undefined {
    let object: Node | null | undefined;
    let named: Node | null | undefined;
    if (node.type === "binary_expression") {
      if (node.childForFieldName("operator")?.text !== "instanceof") return undefined;
      object = node.childForFieldName("left");
      named = node.childForFieldName("right");
    } else if (node.childForFieldName("function")?.text === "isinstance" && this.names.binding(node, "isinstance") === undefined) {
      const args = node.childForFieldName("arguments");
      [object, named] = args && parts(args).length === 2 ? parts(args) : [];
    }
    if (!object || !named) return undefined;
    const subject = subjectOf(bare(object));
    if (subject === undefined) return undefined;
    const classes: string[] = [];
    const stack = [bare(named)];
    while (stack.length > 0) {
      const one = stack.pop()!;
      const name = chain(one);
      if (name !== undefined) {
        const ref = this.names.meaning(node, name);
        if (!/^[?!~{$^]/.test(ref)) classes.push(ref);
      } else if (one.type === "tuple" || one.type === "binary_operator") stack.push(...one.namedChildren);
    }
    return { subject, classes };
  }

  /** What is known when a condition is true, or when it is false. */
  private said(condition: Node, truth: boolean, deep = 0): Said {
    const node = bare(condition);
    if (deep > MAX_DEEP) return new Map();
    const operator = operatorOf(node);
    if (operator === undefined) {
      const guard = truth ? this.guard(node) : undefined;
      return new Map(guard ? [[guard.subject, guard.classes]] : []);
    }
    if (operator === "not") return this.said(node.childForFieldName("argument")!, !truth, deep + 1);
    const left = this.said(node.childForFieldName("left")!, truth, deep + 1);
    const right = this.said(node.childForFieldName("right")!, truth, deep + 1);
    // both sides hold, and the right one was asked last; or one of them does, and only what both speak of is known
    if ((operator === "and") === truth) return new Map([...left, ...right]);
    return new Map([...left].flatMap(([subject, classes]): Array<[string, string[]]> => (right.has(subject) ? [[subject, [...classes, ...right.get(subject)!]]] : [])));
  }

  private add(said: Said, condition: Node, start: number, end: number, since = condition.startIndex): void {
    for (const [subject, classes] of said) {
      const binding = this.names.binding(condition, subject);
      if (binding === undefined) continue;
      const list = this.ranges.get(subject) ?? [];
      list.push({ start, end, since, binding, inside: this.names.functionAround(condition)?.id, classes });
      this.ranges.set(subject, list);
    }
  }

  /** From a guard to the whole condition it is part of, then to what that one decides. */
  private climb(guard: Node, read: Set<number>): void {
    let node = guard;
    for (let steps = 0; steps < MAX_DEEP; steps++) {
      const around = node.parent;
      if (!around || read.has(around.id)) return;
      const operator = operatorOf(around);
      if (operator === undefined && around.type !== "parenthesized_expression") return this.decides(node, around);
      read.add(around.id);
      const right = operator === "and" || operator === "or" ? around.childForFieldName("right")! : undefined;
      if (right && right.id !== node.id) this.add(this.said(node, operator === "and"), node, right.startIndex, right.endIndex);
      node = around;
    }
  }

  private decides(condition: Node, around: Node): void {
    const holds = (truth: boolean, where: Node | null | undefined): void => {
      if (where) this.add(this.said(condition, truth), condition, where.startIndex, where.endIndex);
    };
    /** The rest of the block the statement stands in. */
    const afterwards = (truth: boolean): void => {
      const block = around.parent;
      if (block && BLOCKS.has(block.type)) this.add(this.said(condition, truth), condition, around.endIndex, block.endIndex);
    };
    const isCondition = around.childForFieldName("condition")?.id === condition.id;
    switch (around.type) {
      case "if_statement": {
        if (!isCondition) return;
        const clauses = clausesOf(around);
        const consequence = around.childForFieldName("consequence");
        holds(true, consequence);
        for (const clause of clauses) holds(false, clause);
        if (leaves(consequence)) afterwards(false);
        else if (clauses.length === 1 && clauses[0]!.type === "else_clause" && leaves(clauses[0])) afterwards(true);
        return;
      }
      case "elif_clause": {
        if (!isCondition) return;
        holds(true, around.childForFieldName("consequence"));
        const clauses = around.parent ? clausesOf(around.parent) : [];
        for (const clause of clauses) if (clause.startIndex > around.startIndex) holds(false, clause);
        return;
      }
      case "ternary_expression":
        if (!isCondition) return;
        holds(true, around.childForFieldName("consequence"));
        holds(false, around.childForFieldName("alternative"));
        return;
      case "conditional_expression": {
        const [value, asked, other] = parts(around);
        if (asked?.id !== condition.id) return;
        holds(true, value);
        holds(false, other);
        return;
      }
      case "while_statement":
        if (isCondition) holds(true, around.childForFieldName("body"));
        return;
      case "for_statement": {
        // the step stands before the body, and the condition is asked again behind it
        const body = around.childForFieldName("body");
        if (isCondition && body) this.add(this.said(condition, true), condition, body.startIndex, body.endIndex, body.startIndex);
        return;
      }
      case "assert_statement":
        if (parts(around)[0]?.id === condition.id) afterwards(true);
        return;
    }
  }
}
