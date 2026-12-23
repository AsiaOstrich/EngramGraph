/**
 * What class a call's receiver is, and what each class of a file extends — read from the syntax tree while the
 * file is parsed, because the cross-file resolution only ever sees {@link FileFacts}.
 *
 * Without it `new Other().shared()` in a file where two classes define `shared` could only be matched by name,
 * and the name index of a file keeps one definition per name (the last one).
 *
 * Only Python, TypeScript and JavaScript are read: they are the languages whose receivers egr records and whose
 * class methods carry the class in their id. What is taken as evidence:
 *
 *  - the receiver is a construction: `new C().x()`, `C().x()` (Python), `(o as C).x()`;
 *  - the receiver is a local variable or parameter whose class is written down: `const o = new C()`, `o = C()`,
 *    `o: C`, `(o: C | null)`, `Optional[C]`;
 *  - the receiver is `this.f` / `self.f` and the class says what `f` is (field annotation, constructor parameter
 *    property, `this.f = new C()`).
 *
 * A name that is written with two different classes, or with something this cannot read and no annotation, gives
 * {@link DECLARED_UNKNOWN}: the class is not guessed.
 */

import type Parser from "tree-sitter";

import type { SupportedLanguage } from "./types.js";

/** The receiver is a variable or field declared here whose class cannot be told. */
export const DECLARED_UNKNOWN = "?";

type Family = "python" | "ecmascript";

function familyOf(language: SupportedLanguage): Family | undefined {
  if (language === "python") return "python";
  if (language === "typescript" || language === "tsx" || language === "javascript") return "ecmascript";
  return undefined;
}

/** A plain name chain (`C`, `ns.C`), else `undefined`. */
function chain(node: Parser.SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === "identifier" || node.type === "type_identifier" || node.type === "property_identifier") return node.text;
  if (node.type === "member_expression" || node.type === "attribute" || node.type === "nested_type_identifier") {
    const text = node.text.replace(/\s+/g, "");
    return /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(text) ? text : undefined;
  }
  return undefined;
}

/** The class a type annotation names; `undefined` when it names none or more than one. */
function annotatedClass(node: Parser.SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case "type_annotation":
    case "type":
      return annotatedClass(node.namedChild(0));
    case "generic_type": {
      // TypeScript `C<T>`; Python `Optional[C]`
      const head = node.childForFieldName("name") ?? node.namedChild(0);
      if (head?.text === "Optional") {
        const arg = node.namedChildren.find((c) => c.type === "type_parameter")?.namedChild(0);
        return annotatedClass(arg);
      }
      return chain(head);
    }
    case "subscript":
      return node.childForFieldName("value")?.text === "Optional" ? annotatedClass(node.childForFieldName("subscript")) : undefined;
    case "union_type":
    case "binary_operator": {
      const parts = node.namedChildren.filter((c) => !isNothing(c));
      return parts.length === 1 ? annotatedClass(parts[0]) : undefined;
    }
    case "string": {
      const text = node.text.slice(1, -1);
      return /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(text) ? text : undefined;
    }
    default:
      return chain(node);
  }
}

function isNothing(node: Parser.SyntaxNode): boolean {
  return node.text === "null" || node.text === "undefined" || node.text === "None";
}

/** Strip the wrappers that do not change what an expression is. */
function unwrap(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let n = node;
  while ((n.type === "parenthesized_expression" || n.type === "non_null_expression" || n.type === "satisfies_expression") && n.namedChild(0)) {
    n = n.namedChild(0)!;
  }
  return n;
}

/** The class an expression constructs or asserts by itself: `new C()`, `C()` (Python), `x as C`. */
function constructedClass(family: Family, expr: Parser.SyntaxNode): string | undefined {
  const n = unwrap(expr);
  if (family === "ecmascript") {
    if (n.type === "new_expression") return chain(n.childForFieldName("constructor"));
    if (n.type === "as_expression") return annotatedClass(n.namedChild(1));
    return undefined;
  }
  if (n.type !== "call") return undefined;
  return chain(n.childForFieldName("function"));
}

/** One write to a name: what the source says is put there. */
interface Write {
  annotation?: Parser.SyntaxNode;
  value?: Parser.SyntaxNode;
  /** A binding whose class cannot be read at all (untyped parameter, loop variable, destructuring). */
  opaque?: true;
}

const ECMA_FUNCTION_SCOPES = new Set([
  "program",
  "function_declaration",
  "function_expression",
  "generator_function_declaration",
  "generator_function",
  "arrow_function",
  "method_definition",
]);
// Blocks are not scopes here: the same name given two classes in two blocks of a function is then not told, which
// costs a link, never a wrong one, and listing every block of every file costs time.
const ECMA_SCOPES = new Set([...ECMA_FUNCTION_SCOPES, "for_in_statement", "catch_clause"]);
const PYTHON_SCOPES = new Set([
  "module",
  "function_definition",
  "lambda",
  "class_definition",
  "list_comprehension",
  "set_comprehension",
  "dictionary_comprehension",
  "generator_expression",
]);
const CLASS_NODES = new Set(["class_declaration", "abstract_class_declaration", "class", "class_definition"]);

/** Every node type the reading of a file's bindings looks at, listed in one walk of the tree (one walk per type costs several times that). */
const ECMA_READ = [
  ...new Set([
    ...ECMA_SCOPES,
    ...CLASS_NODES,
    "lexical_declaration",
    "variable_declaration",
    "public_field_definition",
    "field_definition",
    "assignment_expression",
    "augmented_assignment_expression",
  ]),
];
const PYTHON_READ = [
  ...new Set([
    ...PYTHON_SCOPES,
    "global_statement",
    "nonlocal_statement",
    "assignment",
    "for_statement",
    "for_in_clause",
    "as_pattern_target",
    "named_expression",
  ]),
];

/** The names a destructuring pattern binds. A loop, not a recursion: a generated file can nest one very deep. */
function patternNames(pattern: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const names: Parser.SyntaxNode[] = [];
  const stack = [pattern];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") names.push(node);
    else if (node.type === "pair_pattern") {
      const value = node.childForFieldName("value");
      if (value) stack.push(value);
    } else if (node.type !== "member_expression" && node.type !== "attribute" && node.type !== "subscript") {
      for (const child of node.namedChildren) stack.push(child);
    }
  }
  return names;
}

/**
 * The innermost node of some types around another, by byte ranges. Not by `.parent`: tree-sitter finds a parent by
 * walking down from the root, so climbing from every declaration of a deeply nested file costs its depth squared.
 */
class Ranges {
  private readonly nodes: Parser.SyntaxNode[];
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];
  /** index of the node around this one, -1 for none */
  private readonly outer: number[] = [];

  /** @param nodes in document order, an outer node before the ones inside it */
  constructor(nodes: Parser.SyntaxNode[]) {
    this.nodes = nodes;
    const open: number[] = [];
    this.nodes.forEach((n, i) => {
      this.starts.push(n.startIndex);
      this.ends.push(n.endIndex);
      while (open.length > 0 && this.ends[open[open.length - 1]!]! < n.endIndex) open.pop();
      this.outer.push(open.length > 0 ? open[open.length - 1]! : -1);
      open.push(i);
    });
  }

  around(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
    const start = node.startIndex;
    const end = node.endIndex;
    let low = 0;
    let high = this.starts.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.starts[mid]! <= start) low = mid + 1;
      else high = mid;
    }
    for (let i = low - 1; i >= 0; i = this.outer[i]!) {
      if (this.ends[i]! >= end && this.nodes[i]!.id !== node.id) return this.nodes[i]!;
    }
    return null;
  }
}

class Bindings {
  /** scope node id -> name -> writes. A class node's id holds its fields (`this.f` / `self.f`). */
  private readonly scopes = new Map<number, Map<string, Write[]>>();
  private readonly ranges = new Map<ReadonlySet<string>, Ranges>();
  /** A name's writes say the same class at every call, so they are read once. */
  private readonly read = new Map<Write[], string>();
  /** The nodes of {@link ECMA_READ} / {@link PYTHON_READ}, in document order, with their types. */
  private readonly nodes: Array<[string, Parser.SyntaxNode]>;

  constructor(
    private readonly family: Family,
    root: Parser.SyntaxNode,
  ) {
    const found = root.descendantsOfType(family === "python" ? PYTHON_READ : ECMA_READ);
    this.nodes = [root, ...found.filter((n) => n.id !== root.id)].map((n) => [n.type, n]);
    if (family === "ecmascript") this.readEcmascript();
    else this.readPython();
  }

  /** The listed nodes of some types, in document order. */
  private of(...types: string[]): Parser.SyntaxNode[] {
    return this.nodes.filter(([type]) => types.includes(type)).map(([, node]) => node);
  }

  private add(scope: Parser.SyntaxNode, name: string, write: Write): void {
    let names = this.scopes.get(scope.id);
    if (!names) this.scopes.set(scope.id, (names = new Map()));
    const list = names.get(name);
    if (list) list.push(write);
    else names.set(name, [write]);
  }

  private declares(scope: Parser.SyntaxNode, name: string): boolean {
    return this.scopes.get(scope.id)?.has(name) ?? false;
  }

  private enclosing(node: Parser.SyntaxNode, types: ReadonlySet<string>): Parser.SyntaxNode | null {
    let ranges = this.ranges.get(types);
    if (!ranges) this.ranges.set(types, (ranges = new Ranges(this.of(...types))));
    return ranges.around(node);
  }

  private readEcmascript(): void {
    // Declarations first: an assignment belongs to the nearest scope that declares the name.
    const declarators = this.of("lexical_declaration", "variable_declaration")
      .flatMap((list) => list.namedChildren.filter((c) => c.type === "variable_declarator").map((d) => [d, list.type === "variable_declaration"] as const));
    for (const [d, isVar] of declarators) {
      const name = d.childForFieldName("name");
      if (!name) continue;
      const scope = this.enclosing(d, isVar ? ECMA_FUNCTION_SCOPES : ECMA_SCOPES);
      if (!scope) continue;
      if (name.type === "identifier") {
        const annotation = d.childForFieldName("type");
        const value = d.childForFieldName("value");
        this.add(scope, name.text, { ...(annotation ? { annotation } : {}), ...(value ? { value } : {}) });
      } else for (const n of patternNames(name)) this.add(scope, n.text, { opaque: true });
    }
    for (const fn of this.of(...ECMA_FUNCTION_SCOPES)) {
      for (const p of fn.childForFieldName("parameters")?.namedChildren ?? []) {
        if (p.type === "identifier") this.add(fn, p.text, { opaque: true });
        else if (p.type === "required_parameter" || p.type === "optional_parameter") {
          const pattern = p.childForFieldName("pattern");
          const annotation = p.childForFieldName("type");
          if (!pattern) continue;
          if (pattern.type !== "identifier") {
            for (const n of patternNames(pattern)) this.add(fn, n.text, { opaque: true });
            continue;
          }
          const write: Write = annotation ? { annotation } : { opaque: true };
          this.add(fn, pattern.text, write);
          // `constructor(private readonly repo: Repo)` also declares the field
          const isProperty = p.children.some((c) => c.type === "accessibility_modifier" || c.type === "readonly" || c.type === "override_modifier");
          const owner = isProperty ? this.enclosing(fn, CLASS_NODES) : null;
          if (owner) this.add(owner, `this.${pattern.text}`, write);
        } else for (const n of patternNames(p)) this.add(fn, n.text, { opaque: true });
      }
    }
    for (const fn of this.of("arrow_function")) {
      const single = fn.childForFieldName("parameter");
      if (single) this.add(fn, single.text, { opaque: true });
    }
    for (const clause of this.of("catch_clause")) {
      const param = clause.childForFieldName("parameter");
      if (param) for (const n of patternNames(param)) this.add(clause, n.text, { opaque: true });
    }
    for (const loop of this.of("for_in_statement")) {
      const left = loop.childForFieldName("left");
      if (left) for (const n of patternNames(left)) this.add(loop, n.text, { opaque: true });
    }
    for (const field of this.of("public_field_definition", "field_definition")) {
      const name = field.childForFieldName("name") ?? field.childForFieldName("property");
      const owner = this.enclosing(field, CLASS_NODES);
      if (!name || !owner) continue;
      const annotation = field.childForFieldName("type");
      const value = field.childForFieldName("value");
      this.add(owner, `this.${name.text}`, { ...(annotation ? { annotation } : {}), ...(value ? { value } : {}) });
    }
    for (const a of this.of("assignment_expression", "augmented_assignment_expression")) {
      const left = a.childForFieldName("left");
      const right = a.childForFieldName("right");
      if (!left || !right) continue;
      if (a.type === "augmented_assignment_expression" && !a.children.some((c) => c.type === "??=" || c.type === "||=" || c.type === "&&=")) continue;
      if (left.type === "identifier") this.assign(a, left.text, { value: right }, ECMA_SCOPES);
      else if (left.type === "member_expression") {
        const owner = left.childForFieldName("object")?.type === "this" ? this.enclosing(a, CLASS_NODES) : null;
        if (owner) this.add(owner, `this.${left.childForFieldName("property")?.text}`, { value: right });
      } else for (const n of patternNames(left)) this.assign(a, n.text, { opaque: true }, ECMA_SCOPES);
    }
  }

  private assign(at: Parser.SyntaxNode, name: string, write: Write, types: ReadonlySet<string>): void {
    for (let scope = this.enclosing(at, types); scope; scope = this.enclosing(scope, types)) {
      if (this.declares(scope, name)) {
        this.add(scope, name, write);
        return;
      }
    }
  }

  private readPython(): void {
    // `global x` / `nonlocal x`: a write to `x` in that function is a write to the outer one.
    const outer = new Map<number, Set<string>>();
    for (const s of this.of("global_statement", "nonlocal_statement")) {
      const scope = this.enclosing(s, PYTHON_SCOPES);
      if (!scope) continue;
      const names = outer.get(scope.id) ?? new Set<string>();
      for (const n of s.namedChildren) names.add(n.text);
      outer.set(scope.id, names);
    }
    const late: Array<{ at: Parser.SyntaxNode; name: string; write: Write }> = [];
    const bind = (at: Parser.SyntaxNode, name: string, write: Write): void => {
      const scope = this.enclosing(at, PYTHON_SCOPES);
      if (!scope) return;
      if (outer.get(scope.id)?.has(name)) late.push({ at: scope, name, write });
      else this.add(scope, name, write);
    };
    for (const fn of this.of("function_definition", "lambda")) {
      for (const p of fn.childForFieldName("parameters")?.namedChildren ?? []) {
        const annotation = p.childForFieldName("type");
        const name = p.type === "identifier" ? p : (p.childForFieldName("name") ?? p.namedChild(0));
        if (!name) continue;
        const write: Write = annotation && name.type === "identifier" ? { annotation } : { opaque: true };
        for (const n of patternNames(name)) this.add(fn, n.text, write);
      }
    }
    for (const a of this.of("assignment")) {
      const left = a.childForFieldName("left");
      if (!left) continue;
      const annotation = a.childForFieldName("type");
      const value = a.childForFieldName("right");
      const write: Write = { ...(annotation ? { annotation } : {}), ...(value ? { value } : {}) };
      if (left.type === "identifier") bind(a, left.text, write);
      else if (left.type === "attribute") {
        const object = left.childForFieldName("object");
        const owner = object?.text === "self" ? this.enclosing(a, CLASS_NODES) : null;
        if (owner) this.add(owner, `self.${left.childForFieldName("attribute")?.text}`, write);
      } else for (const n of patternNames(left)) bind(a, n.text, { opaque: true });
    }
    for (const loop of this.of("for_statement", "for_in_clause")) {
      const left = loop.childForFieldName("left");
      if (!left) continue;
      for (const n of patternNames(left)) bind(left, n.text, { opaque: true });
    }
    for (const target of this.of("as_pattern_target")) {
      for (const n of patternNames(target)) bind(target, n.text, { opaque: true });
    }
    for (const e of this.of("named_expression")) {
      const name = e.childForFieldName("name");
      const value = e.childForFieldName("value");
      if (name && value) bind(e, name.text, { value });
    }
    for (const w of late) this.assign(w.at, w.name, w.write, PYTHON_SCOPES);
  }

  /** The class of `name` as seen from `at`: a class name, {@link DECLARED_UNKNOWN}, or `undefined` when nothing here declares it. */
  classOf(at: Parser.SyntaxNode, name: string, depth = 0): string | undefined {
    const types = this.family === "python" ? PYTHON_SCOPES : ECMA_SCOPES;
    let writes: Write[] | undefined;
    if (name.startsWith("this.") || name.startsWith("self.")) {
      const owner = this.enclosing(at, CLASS_NODES);
      writes = owner ? this.scopes.get(owner.id)?.get(name) : undefined;
    } else {
      for (let scope = this.enclosing(at, types); scope && !writes; scope = this.enclosing(scope, types)) {
        // a class body's names are not visible by bare name inside its methods
        if (scope.type === "class_definition") continue;
        writes = this.scopes.get(scope.id)?.get(name);
      }
    }
    if (!writes) return undefined;
    let answer = this.read.get(writes);
    if (answer === undefined) {
      this.read.set(writes, DECLARED_UNKNOWN); // `a = b; b = a` ends here
      this.read.set(writes, (answer = this.classFrom(writes, depth)));
    }
    return answer;
  }

  private classFrom(writes: Write[], depth: number): string {
    const classes = new Set<string>();
    let annotated = false;
    let unread = false;
    for (const w of writes) {
      if (w.opaque) return DECLARED_UNKNOWN;
      const written = w.annotation ? annotatedClass(w.annotation) : undefined;
      if (w.annotation) {
        if (written === undefined) return DECLARED_UNKNOWN;
        annotated = true;
      }
      const value = w.value ? unwrap(w.value) : undefined;
      let built = value ? constructedClass(this.family, value) : undefined;
      // Python cannot tell `C()` from `make()` by shape: under an annotation only a capitalised callee counts
      if (built !== undefined && this.family === "python" && written !== undefined && !/(^|\.)_*[A-Z]/.test(built)) built = undefined;
      if (built !== undefined) classes.add(built);
      else if (written !== undefined) classes.add(written);
      else if (value && !isNothing(value)) {
        const via = value.type === "identifier" && depth < 3 ? this.classOf(value, value.text, depth + 1) : undefined;
        if (via !== undefined && via !== DECLARED_UNKNOWN) classes.add(via);
        else unread = true;
      }
    }
    // an annotation says what the unread writes must be; without one they could be anything
    if (classes.size !== 1 || (unread && !annotated)) return DECLARED_UNKNOWN;
    return [...classes][0]!;
  }
}

/**
 * A reader for one parsed file: the class of the receiver of a call node (`call_expression`, Python `call`).
 * The tree is only walked for bindings when a call asks about a variable.
 */
export function receiverTypeReader(
  language: SupportedLanguage,
  root: Parser.SyntaxNode,
): (call: Parser.SyntaxNode) => string | undefined {
  const family = familyOf(language);
  if (!family) return () => undefined;
  let bindings: Bindings | undefined;
  return (call) => {
    // down from the call, not up from the name: `.parent` walks the tree from its root
    const object = call.childForFieldName("function")?.childForFieldName("object");
    if (!object) return undefined;
    const target = unwrap(object);
    const built = constructedClass(family, target);
    if (built !== undefined) return built;
    const isName = target.type === "identifier";
    const field =
      (target.type === "member_expression" && target.childForFieldName("object")?.type === "this") ||
      (target.type === "attribute" && target.childForFieldName("object")?.text === "self");
    if (!isName && !field) return undefined;
    if (isName && (target.text === "self" || target.text === "cls")) return undefined;
    bindings ??= new Bindings(family, root);
    return bindings.classOf(target, target.text);
  };
}

/** A class of a file that extends something, or whose methods its ids do not name (see {@link classHeritage}). */
export interface ClassNodeInfo {
  name: string;
  /** What it extends, as written, in order. */
  parents: string[];
  /** The class node, for the caller to find its methods. */
  node: Parser.SyntaxNode;
  /** True for a TypeScript `abstract class`, which the tag query does not capture as a class. */
  abstract: boolean;
}

/** Every class of the file that extends something, plus every abstract class. */
export function classHeritage(language: SupportedLanguage, root: Parser.SyntaxNode, source: string): ClassNodeInfo[] {
  const family = familyOf(language);
  // most files declare no parent at all, and reading the text is far cheaper than walking the tree
  if (!family || !(family === "python" ? /\bclass[^\n:]*\(/ : /\b(extends|abstract)\b/).test(source)) return [];
  const types = family === "python" ? ["class_definition"] : ["class_declaration", "abstract_class_declaration", "class"];
  const out: ClassNodeInfo[] = [];
  for (const node of root.descendantsOfType(types)) {
    const name = node.childForFieldName("name")?.text;
    if (!name) continue;
    const parents: string[] = [];
    if (family === "python") {
      for (const base of node.childForFieldName("superclasses")?.namedChildren ?? []) {
        if (base.type === "keyword_argument") continue;
        const parent = chain(base.type === "subscript" ? base.childForFieldName("value") : base);
        if (parent) parents.push(parent);
      }
    } else {
      const heritage = node.namedChildren.find((c) => c.type === "class_heritage");
      // TypeScript wraps the expression in `extends_clause`; JavaScript does not
      const clause = heritage?.namedChildren.find((c) => c.type === "extends_clause");
      const parent = chain(clause ? clause.childForFieldName("value") : heritage?.namedChild(0));
      if (parent) parents.push(parent);
    }
    const abstract = node.type === "abstract_class_declaration";
    if (parents.length > 0 || abstract) out.push({ name, parents, node, abstract });
  }
  return out;
}

/** The name a TypeScript / JavaScript file exports as its default (`export default class C`, `export default C`). */
export function defaultExportName(language: SupportedLanguage, root: Parser.SyntaxNode, source: string): string | undefined {
  if (familyOf(language) !== "ecmascript" || !/\bexport\s+default\b/.test(source)) return undefined;
  for (const node of root.namedChildren) {
    if (node.type !== "export_statement" || !node.children.some((c) => c.type === "default")) continue;
    const declared = node.childForFieldName("declaration")?.childForFieldName("name");
    const value = node.childForFieldName("value");
    return declared?.text ?? (value?.type === "identifier" ? value.text : undefined);
  }
  return undefined;
}
