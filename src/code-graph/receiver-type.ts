/**
 * What class a call's receiver is, and what the classes of a file are — read from the syntax tree while the file is
 * parsed, because the cross-file resolution only ever sees {@link FileFacts}.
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
 *  - the receiver is `this.f` / `self.f` and the class says what `f` is (field annotation, a dataclass's in the class
 *    body too, constructor parameter property, `this.f = new C()`);
 *  - the receiver is `this` / `self` / `cls` / `super`: the class the method is written in, and not one further out
 *    when the method belongs to an object literal or to a function that is no method.
 *
 * A class NAME is evidence only together with the place it is read from: two functions can each have a class
 * `Client`, and a parameter, a variable, an import inside the function or a type parameter can hide one. The tree
 * says which definition the name means there; the ids do not (a block, or the callback of a test, is not in them). So
 * the name is followed here, outward through the scopes, and what leaves this file is a REFERENCE, never a bare name:
 *
 *  - `#key`             the class of this file with that {@link ClassFact} key;
 *  - `a.C`              what the file's import of `a` leads to;
 *  - `@a|spec|name|C`   the same through exactly this import, where the file imports `a` twice, differently, and for what
 *                       `require` brought in: there the name is `=` (what the module exports as a whole) or `=P` (its
 *                       property `P`);
 *  - `*C`               nothing in the file binds the name.
 *
 * `:` before a reference says the object can also be of a subclass (an annotation, `self`); its absence, that it is
 * exactly that class (a construction). `^` before one says the receiver is what `require` gave, not an object of it. The
 * other answers are {@link DECLARED_UNKNOWN}, {@link NOT_ONE_CLASS}, {@link NAMED_TYPE} and {@link NO_CLASS}.
 *
 * Behind any of these can stand {@link NARROWED} and the references of the classes an `instanceof` or `isinstance`
 * around the call says the object is of (`narrowing.ts`): whether one is the project's is not known in this file.
 *
 * What a class extends can also be {@link OPEN_PARENT} with references after it: an expression no class can be read
 * from (`mk()`, `Mix(Base)`, `Base = declarative_base()`), and the classes it was handed.
 */

import type Parser from "tree-sitter";

import { chain } from "./expressions.js";
import { importBindingsOf, type ImportBinding } from "./import-bindings.js";
import { Narrowings } from "./narrowing.js";
import type { QualifiedClass, QualifiedFunction } from "./tag-query-engine.js";
import type { SupportedLanguage } from "./types.js";

/** The receiver is a variable or field declared here whose class cannot be told: its method is matched by name only. */
export const DECLARED_UNKNOWN = "?";

/**
 * A class name was read, and what it means there is not one class: a parameter, a variable or a type parameter hides
 * it, it is bound twice (`try: from m import C` / `except ImportError: class C`), it is given another value. That says
 * only that the class cannot be told, so the method is still matched by name (0.4), as if no class had been read.
 */
export const NOT_ONE_CLASS = "!";

/** The receiver is typed by something that is not a class (an interface, a type alias, a type parameter). */
export const NAMED_TYPE = "~";

/**
 * `this.x()` where `x` is a field, or `this` an object literal. What a field holds can be any function, also another
 * class's method (`this.save = repo.save.bind(repo)`), so the call goes by the name.
 */
export const NO_CLASS = "{";

/** Separates the parts of an `@` reference. */
export const REF_SEPARATOR = "|";

/** Starts a reference to a class that an expression makes; the classes it is handed follow, {@link ARG_SEPARATOR} apart. */
export const OPEN_PARENT = "$";
export const ARG_SEPARATOR = "\u0001";

/** Stands between what a receiver is declared as and the classes a guard narrows it to, {@link ARG_SEPARATOR} apart. */
export const NARROWED = "\u0002";

/** A method of a {@link ClassFact}: its name when its id is `<module>#<key>.<name>`, else `[name, id]`. */
export type MethodFact = string | [string, string];

/**
 * A class of a file: `[key, what it extends, its methods, methods only some definitions have]`.
 *
 *  - `key` is the class's id path (`Outer.Conf`, `test_x.Client`), which is the prefix of its methods' ids. A second
 *    class of the same path, and one of a scope the path does not show (a callback, a block), has `~<n>` behind it, so
 *    a key that is a plain name is always a class of the module itself;
 *  - what it extends: references in order, {@link NOT_ONE_CLASS} for what cannot be read;
 *  - a name bound to several classes in one scope (`if` / `else`) has an entry of its own, `<key>&`: the methods every
 *    definition has, and in the fourth part those only some have.
 */
export type ClassFact = [string, string[], MethodFact[]] | [string, string[], MethodFact[], string[]];

/** What {@link readClasses} reads of a file. */
export interface ClassReading {
  classes: ClassFact[];
  /**
   * What a name of the module means, where it is not simply the class with that key: `[name, reference]`
   * (`Client = _Client`, a class defined twice, a class and an import under one name).
   */
  classNames: Array<[string, string]>;
  /**
   * What the module gives to another file under a name, where that is not simply its class or function of that name:
   * `[name, reference]` for `module.exports = C` (name `=`), `exports.B = Impl`, `export { Impl as B }`, and, as an
   * {@link OPEN_PARENT}, for a name bound to what a call gives (`Base = declarative_base()`). A CommonJS module has
   * `["?", ""]`; `["*", spec]` says all that `spec` exports is among this module's.
   */
  exportRefs: Array<[string, string]>;
  /**
   * Every name the file exports, whatever it is: a class, a function, a variable, a namespace, a type, an interface, an
   * enum, something passed on from another module (TypeScript, JavaScript). A type taken by such a name from a package
   * may be the project's.
   */
  exports: string[];
  /** The class of the receiver of a call node (`call_expression`, Python `call`) to `callee`. */
  receiverType(call: Parser.SyntaxNode, callee: string): string | undefined;
}

type Family = "python" | "ecmascript";

function familyOf(language: SupportedLanguage): Family | undefined {
  if (language === "python") return "python";
  if (language === "typescript" || language === "tsx" || language === "javascript") return "ecmascript";
  return undefined;
}

/** Whether a dotted name is a class by convention: what a Python callee must be to count as one when it cannot be looked up. */
export function looksLikeClass(name: string): boolean {
  return /(^|\.)_*[A-Z][^.]*$/.test(name);
}

/** The dotted name a reference was written with, for one that leads out of the file (`a.C`, `*C`, `@...`). */
export function nameOfRef(ref: string): string {
  const text = ref.replace(/^[:*]+/, "");
  if (!text.startsWith("@")) return text;
  const [local, , , rest] = text.slice(1).split(REF_SEPARATOR);
  return rest ? `${local}.${rest}` : local!;
}

/** Python's own types that are called like a function: what they give is no object of the project. */
const PYTHON_TYPES = new Set(["str", "bytes", "bytearray", "memoryview", "int", "float", "complex", "bool", "list", "dict", "tuple", "set", "frozenset", "range", "object", "open"]);

/** Wrappers around a type that leave the object what it is, or a class of it: Python's, then TypeScript's and its test libraries'. */
const PYTHON_WRAPPERS = new Set(["Optional", "ClassVar", "Final", "Annotated", "Type", "type"]);
const ECMA_WRAPPERS = new Set(["Readonly", "Partial", "Required", "NonNullable", "Mocked", "MockedObject", "Pick", "Omit", "Awaited", "InstanceType"]);

/** Python: an annotation that says of the object only that it is one. */
const SAYS_NOTHING = new Set(["Any", "object"]);

/** What {@link annotatedClass} gives for Python's `Self`: no name a class can have. */
const SELF_TYPE = "<Self>";

/**
 * The class a type annotation names; `undefined` when it names none or more than one.
 *
 * @param known what a name means when it is one of the language's own type names (`t.Optional` -> `Optional`), and not a
 *              class or import of the file that is called the same
 */
function annotatedClass(node: Parser.SyntaxNode | null | undefined, known: (name: string) => string | undefined): string | undefined {
  if (!node) return undefined;
  const wrapped = (head: string | undefined, inside: Parser.SyntaxNode[]): { cls: string | undefined } | undefined => {
    const wrapper = head === undefined ? undefined : known(head);
    if (wrapper === undefined) return undefined;
    if (wrapper === "Union") return { cls: oneOf(inside, known) };
    if (PYTHON_WRAPPERS.has(wrapper)) return { cls: annotatedClass(inside[0], known) };
    // `Readonly<string[]>`: around no class, it is a type of the language like any other
    if (!ECMA_WRAPPERS.has(wrapper)) return undefined;
    // `InstanceType<typeof C>`: an object of the class; `typeof C` anywhere else is the class itself
    const of = wrapper === "InstanceType" && inside[0]?.type === "type_query" ? chain(inside[0].namedChild(0)) : annotatedClass(inside[0], known);
    return { cls: of ?? head };
  };
  const named = (name: string | undefined): string | undefined => {
    const own = name === undefined ? undefined : known(name);
    if (own === "Self") return SELF_TYPE;
    return own !== undefined && SAYS_NOTHING.has(own) ? undefined : name;
  };
  switch (node.type) {
    case "type_annotation":
    case "type":
      return annotatedClass(node.namedChild(0), known);
    case "generic_type": {
      // TypeScript `C<T>`, `Readonly<C>`; Python `Optional[C]`
      const head = chain(node.childForFieldName("name") ?? node.namedChild(0));
      const inside = (node.childForFieldName("type_arguments") ?? node.namedChildren.find((c) => c.type === "type_parameter"))?.namedChildren ?? [];
      const of = wrapped(head, inside);
      return of ? of.cls : head;
    }
    case "subscript": // Python `typing.Optional[C]`, `type[C]`
      return wrapped(chain(node.childForFieldName("value")), node.namedChildren.slice(1))?.cls;
    case "union_type":
    case "binary_operator":
      return oneOf(node.namedChildren, known);
    case "string": {
      const text = node.text.slice(1, -1);
      return /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(text) ? named(text) : undefined;
    }
    default:
      return named(chain(node));
  }
}

/** The class an object of one of several types has, when only one of them can be a class of the project. */
function oneOf(types: Parser.SyntaxNode[], known: (name: string) => string | undefined): string | undefined {
  const some = types.filter((t) => !isNothing(t));
  const classes = some.filter((t) => t.type !== "predefined_type" && !PYTHON_TYPES.has(t.text));
  // `str | bytes`: any of them says it, no class of the project
  return classes.length > 1 ? undefined : annotatedClass(classes[0] ?? some[0], known);
}

function isNothing(node: Parser.SyntaxNode): boolean {
  return node.text === "null" || node.text === "undefined" || node.text === "None";
}

/** `require("s")` and `require("s").P`, as the module and name of an import binding: `[s, "="]`, `[s, "=P"]`. */
function requiredOf(node: Parser.SyntaxNode | null | undefined): [spec: string, name: string] | undefined {
  if (!node) return undefined;
  let call = unwrap(node);
  let property = "";
  if (call.type === "member_expression") {
    property = call.childForFieldName("property")?.text ?? "";
    const object = call.childForFieldName("object");
    if (!object) return undefined;
    call = unwrap(object);
  }
  if (call.type !== "call_expression" || call.childForFieldName("function")?.text !== "require") return undefined;
  const args = call.childForFieldName("arguments")?.namedChildren ?? [];
  const spec = args.length === 1 && args[0]!.type === "string" ? args[0]!.text.slice(1, -1) : "";
  return spec === "" || spec.includes(REF_SEPARATOR) ? undefined : [spec, `=${property}`];
}

/** The reference for a `require` that no name of the file holds (`extends require("./base")`). */
function requiredRef([spec, name]: [string, string]): string {
  const local = spec.split("/").at(-1)!.replace(/[^\w$]/g, "") || "required";
  return `@${[local, spec, name, ""].join(REF_SEPARATOR)}`;
}

/** The names `const { a, b: c } = require(...)` takes, by the id of the node that binds each. */
function takenNames(pattern: Parser.SyntaxNode): Map<number, string> {
  const out = new Map<number, string>();
  for (const part of pattern.type === "object_pattern" ? pattern.namedChildren : []) {
    if (part.type === "shorthand_property_identifier_pattern") out.set(part.id, part.text);
    else if (part.type === "pair_pattern") {
      const key = part.childForFieldName("key");
      const value = part.childForFieldName("value");
      if (key?.type === "property_identifier" && value?.type === "identifier") out.set(value.id, key.text);
    }
  }
  return out;
}

/** Strip the wrappers that do not change what an expression is. */
function unwrap(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let n = node;
  while ((n.type === "parenthesized_expression" || n.type === "non_null_expression" || n.type === "satisfies_expression") && n.namedChild(0)) {
    n = n.namedChild(0)!;
  }
  return n;
}

/** `this.run = this.run.bind(this)`: `run` stays the method it was, so this makes no field of it. */
function isOwnBind(left: Parser.SyntaxNode, right: Parser.SyntaxNode): boolean {
  const bind = right.type === "call_expression" ? right.childForFieldName("function") : null;
  const bound = bind?.type === "member_expression" && bind.childForFieldName("property")?.text === "bind" ? bind.childForFieldName("object") : null;
  return bound?.type === "member_expression" && bound.childForFieldName("object")?.type === "this" && left.childForFieldName("object")?.type === "this" && bound.childForFieldName("property")?.text === left.childForFieldName("property")?.text;
}

/** One write to a name: what the source says is put there. */
interface Write {
  annotation?: Parser.SyntaxNode;
  value?: Parser.SyntaxNode;
  /** The scope the annotation is read in, where it is not the one it stands in (a Python parameter's is outside the function). */
  annotationScope?: Parser.SyntaxNode;
  /** Python: the type parameters of the function (`def f[T](x: T)`), which the annotation sees as well. */
  typeParameters?: ReadonlySet<string>;
  /** The value comes from a caller, so what is written here is not all there is (a parameter). */
  given?: true;
  /** A binding whose class cannot be read at all (untyped parameter, loop variable, destructuring, a function). */
  opaque?: true;
  /** A class definition. */
  cls?: Parser.SyntaxNode;
  imported?: ImportBinding;
  /**
   * The value is what `require` gives. Not {@link imported}: the name is read through the module only where this is all
   * that is ever written to it, and is the variable it looks like otherwise.
   */
  required?: ImportBinding;
  /** TypeScript: names a type only (interface, alias, type parameter). `value` is then the alias's target. */
  type?: true;
  /** Merges with a class of the same name instead of replacing it (interface, namespace). */
  aside?: true;
  /** Python `self` / `cls` as the parameter of this function. */
  selfOf?: Parser.SyntaxNode;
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
const CLASS_NODES = new Set(["class_declaration", "abstract_class_declaration", "class", "class_definition"]);
// Blocks are not listed here, there are many: only one that declares a class, a `let` or a `const` is a scope
// ({@link Bindings.blockScope}). A class is a scope for its type parameters and, inside it, its own name.
const ECMA_SCOPES = new Set([...ECMA_FUNCTION_SCOPES, "for_in_statement", "catch_clause", "class_declaration", "abstract_class_declaration", "class"]);
/** What decides what `this` is: everything but an arrow function. */
const THIS_SCOPES = new Set(["program", "function_declaration", "function_expression", "generator_function_declaration", "generator_function", "method_definition", "public_field_definition", "field_definition", "class_static_block"]);
const PYTHON_FUNCTION_SCOPES = new Set(["module", "function_definition", "lambda"]);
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

/** Every node type the reading of a file's bindings looks at, listed in one walk of the tree (one walk per type costs several times that). */
const ECMA_READ = [
  ...new Set([
    ...ECMA_SCOPES,
    ...THIS_SCOPES,
    ...CLASS_NODES,
    "import_statement",
    "export_statement",
    "lexical_declaration",
    "variable_declaration",
    "assignment_expression",
    "augmented_assignment_expression",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "internal_module",
    "import_alias",
  ]),
];
const PYTHON_READ = [
  ...new Set([
    ...PYTHON_SCOPES,
    "import_statement",
    "import_from_statement",
    "global_statement",
    "nonlocal_statement",
    "assignment",
    "for_statement",
    "for_in_clause",
    "as_pattern_target",
    "case_pattern",
    "named_expression",
    "type_alias_statement",
  ]),
];

/** What the left side of an assignment can be that binds no name: `X["k"] = v`, `(X as any).k = v`. The names in it are read. */
const PLACES = new Set(["member_expression", "attribute", "subscript", "subscript_expression"]);

/** The names a destructuring pattern binds. A loop, not a recursion: a generated file can nest one very deep. */
function patternNames(pattern: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const names: Parser.SyntaxNode[] = [];
  if (pattern.type === "parenthesized_expression" || pattern.type === "as_expression") return names;
  const stack = [pattern];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "identifier" || node.type === "shorthand_property_identifier_pattern") names.push(node);
    else if (node.type === "pair_pattern") {
      const value = node.childForFieldName("value");
      if (value) stack.push(value);
    } else if (!PLACES.has(node.type)) {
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
  /** node id -> its index */
  private readonly at = new Map<number, number>();

  /** @param nodes in document order, an outer node before the ones inside it */
  constructor(nodes: Parser.SyntaxNode[]) {
    this.nodes = nodes;
    const open: number[] = [];
    this.nodes.forEach((n, i) => {
      this.at.set(n.id, i);
      this.starts.push(n.startIndex);
      this.ends.push(n.endIndex);
      while (open.length > 0 && this.ends[open[open.length - 1]!]! < n.endIndex) open.pop();
      this.outer.push(open.length > 0 ? open[open.length - 1]! : -1);
      open.push(i);
    });
  }

  around(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
    // One of the nodes itself: what was open when it was met. Byte ranges cannot say it, because a file that is one
    // definition and nothing else has a root with the very range of that definition, and each would be around the other.
    const own = this.at.get(node.id);
    if (own !== undefined) return this.nodes[this.outer[own]!] ?? null;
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
      if (this.ends[i]! >= end) return this.nodes[i]!;
    }
    return null;
  }
}

/** The names of a Python definition's type parameters (`class C[T, *U]`, `def f[T: Bound]`). */
function typeParameters(definition: Parser.SyntaxNode): Set<string> {
  const list = definition.childForFieldName("type_parameters")?.namedChildren ?? [];
  return new Set(list.flatMap((t) => t.descendantsOfType("identifier")[0]?.text ?? []));
}

type ClassNode = Parser.SyntaxNode;

class Bindings {
  /** scope node id -> name -> writes. A class node's id also holds its fields (`this.f` / `self.f`). */
  private readonly scopes = new Map<number, Map<string, Write[]>>();
  private readonly ranges = new Map<ReadonlySet<string>, Ranges>();
  /** A name's writes say the same class at every call, so they are read once. */
  private readonly read = new Map<Write[], string>();
  /** The nodes of {@link ECMA_READ} / {@link PYTHON_READ}, in document order, with their types. */
  private readonly nodes: Array<[string, Parser.SyntaxNode]>;
  /** Node id -> a block that is a scope after all, see {@link blockScope}. */
  private readonly blocks = new Map<number, Parser.SyntaxNode>();
  /** TypeScript / JavaScript: a member of a class body -> the class. */
  private readonly memberOf = new Map<number, ClassNode>();
  /** The names the file imports twice, differently: a reference to one has to say which import. */
  private readonly importedTwice = new Set<string>();
  readonly classes: ClassNode[];
  /** `<key>&` -> the classes a name of that kind stands for, filled when one is met. */
  private readonly merged = new Map<string, ClassNode[]>();
  private keys = new Map<number, string>();
  private facts = new Map<number, ClassFact>();

  constructor(
    private readonly family: Family,
    private readonly root: Parser.SyntaxNode,
    private readonly source: string,
    private readonly module: string,
    private readonly functions: readonly QualifiedFunction[],
  ) {
    const found = root.descendantsOfType(family === "python" ? PYTHON_READ : ECMA_READ);
    this.nodes = [root, ...found.filter((n) => n.id !== root.id)].map((n) => [n.type, n]);
    this.classes = this.of(...CLASS_NODES);
    if (family === "ecmascript") this.readEcmascript();
    else this.readPython();
  }

  private get scopeTypes(): ReadonlySet<string> {
    return this.family === "python" ? PYTHON_SCOPES : ECMA_SCOPES;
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
    if (!ranges) {
      let nodes = this.of(...types);
      if (types === ECMA_SCOPES && this.blocks.size > 0) nodes = [...nodes, ...this.blocks.values()].sort((a, b) => a.startIndex - b.startIndex || b.endIndex - a.endIndex);
      this.ranges.set(types, (ranges = new Ranges(nodes)));
    }
    return ranges.around(node);
  }

  private readImports(bindings: ImportBinding[], bind: (local: string, write: Write) => void, seen: Map<string, ImportBinding>): void {
    for (const b of bindings) {
      if (b[0] === "*") continue;
      // `from .live import Live` below `if __name__ == "__main__":` in live.py itself: the class is the file's own
      if (b[0] === b[2] && this.family === "python" && b[1] === `.${/([^/]+)\.py$/.exec(this.module)?.[1]}`) continue;
      const before = seen.get(b[0]);
      if (!before) seen.set(b[0], b);
      else if (before[1] !== b[1] || before[2] !== b[2]) this.importedTwice.add(b[0]);
      bind(b[0], { imported: b });
    }
  }

  // -- TypeScript / JavaScript ---------------------------------------------------------------------------------------

  /**
   * The scope a class, `let`, `const` or function declaration belongs to when it stands in a plain block: that block,
   * which becomes a scope. `null` when it stands in the body of a function, or of the module.
   */
  private blockScope(declaration: Parser.SyntaxNode): Parser.SyntaxNode | null {
    let block = declaration.parent;
    if (block?.type === "export_statement" || block?.type === "ambient_declaration") block = block.parent;
    // the cases of a `switch` share one scope
    if (block?.type === "switch_case" || block?.type === "switch_default") block = block.parent;
    if (!block || block.type === "program") return null;
    const fn = this.enclosing(declaration, ECMA_FUNCTION_SCOPES);
    if (fn && fn.childForFieldName("body")?.id === block.id) return null;
    this.blocks.set(block.id, block);
    return block;
  }

  private readEcmascript(): void {
    const imports = new Map<string, ImportBinding>();
    for (const node of this.of("import_statement")) {
      this.readImports(importBindingsOf("ecmascript", node), (local, write) => this.add(this.root, local, write), imports);
      const required = node.namedChildren.find((c) => c.type === "import_require_clause")?.namedChild(0);
      if (required) this.add(this.root, required.text, { opaque: true });
    }
    const names = new Set(imports.keys());
    for (const cls of this.classes) {
      const name = cls.childForFieldName("name")?.text;
      if (name !== undefined) names.add(name);
      for (const member of cls.childForFieldName("body")?.namedChildren ?? []) this.memberOf.set(member.id, cls);
    }

    // Which blocks are scopes has to be known before anything is put in a scope.
    const lists = this.of("lexical_declaration", "variable_declaration").map((list) => {
      const isVar = list.type === "variable_declaration";
      if (!isVar) this.blockScope(list);
      return { isVar, declarators: list.namedChildren.filter((c) => c.type === "variable_declarator").map((d) => ({ d, name: d.childForFieldName("name") })) };
    });
    const declared = this.classes.filter((c) => c.type !== "class");
    for (const cls of declared) this.blockScope(cls);
    const functions = this.functions.filter((fn) => fn.node.type === "function_declaration" || fn.node.type === "generator_function_declaration");
    for (const fn of functions) if (names.has(fn.name)) this.blockScope(fn.node);

    for (const cls of this.classes) {
      const name = cls.childForFieldName("name")?.text;
      if (name === undefined) continue;
      this.add(cls, name, { cls });
      const scope = cls.type === "class" ? null : this.enclosing(cls, ECMA_SCOPES);
      if (scope) this.add(scope, name, { cls });
    }
    for (const fn of functions) {
      const scope = this.enclosing(fn.node, ECMA_SCOPES);
      if (scope) this.add(scope, fn.name, { opaque: true });
    }
    for (const node of this.of("interface_declaration", "type_alias_declaration", "enum_declaration", "internal_module", "import_alias")) {
      const name = node.childForFieldName("name") ?? node.namedChild(0);
      const scope = this.enclosing(node, ECMA_SCOPES);
      if (!name || !scope) continue;
      const write: Write =
        node.type === "interface_declaration" ? { type: true, aside: true }
        : node.type === "type_alias_declaration" ? { type: true, ...(node.childForFieldName("value") ? { annotation: node.childForFieldName("value")! } : {}) }
        : { opaque: true, ...(node.type === "internal_module" ? { aside: true } : {}) };
      this.add(scope, name.text, write);
    }
    for (const node of [...this.of(...ECMA_FUNCTION_SCOPES), ...this.classes]) {
      if (node.type === "program") continue;
      for (const p of node.childForFieldName("type_parameters")?.namedChildren ?? []) {
        const name = p.childForFieldName("name");
        const constraint = p.childForFieldName("constraint")?.namedChild(0);
        if (name) this.add(node, name.text, { type: true, ...(constraint ? { annotation: constraint } : {}) });
      }
    }

    // Declarations first: an assignment belongs to the nearest scope that declares the name.
    for (const { isVar, declarators } of lists) {
      for (const { d, name } of declarators) {
        if (!name) continue;
        const scope = this.enclosing(d, isVar ? ECMA_FUNCTION_SCOPES : ECMA_SCOPES);
        if (!scope) continue;
        const value = d.childForFieldName("value");
        const required = requiredOf(value);
        if (name.type === "identifier") {
          const annotation = d.childForFieldName("type");
          this.add(scope, name.text, { ...(annotation ? { annotation } : {}), ...(value ? { value } : {}), ...(required ? { required: [name.text, ...required] } : {}) });
          continue;
        }
        const taken = required?.[1] === "=" ? takenNames(name) : new Map<number, string>();
        for (const n of patternNames(name)) {
          const key = taken.get(n.id);
          this.add(scope, n.text, { opaque: true, ...(key !== undefined ? { required: [n.text, required![0], `=${key}`] } : {}) });
        }
      }
    }
    for (const fn of this.of(...ECMA_FUNCTION_SCOPES)) {
      for (const p of fn.childForFieldName("parameters")?.namedChildren ?? []) {
        if (p.type === "identifier") this.add(fn, p.text, { opaque: true });
        else if (p.type === "required_parameter" || p.type === "optional_parameter") {
          const pattern = p.childForFieldName("pattern");
          const annotation = p.childForFieldName("type");
          if (!pattern) continue;
          if (pattern.type !== "identifier" && pattern.type !== "this") {
            for (const n of patternNames(pattern)) this.add(fn, n.text, { opaque: true });
            continue;
          }
          const write: Write = annotation ? { annotation, given: true } : { opaque: true };
          this.add(fn, pattern.text, write);
          // `constructor(private readonly repo: Repo)` also declares the field
          const isProperty = p.children.some((c) => c.type === "accessibility_modifier" || c.type === "readonly" || c.type === "override_modifier");
          const owner = isProperty ? this.memberOf.get(fn.id) : undefined;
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
      const owner = this.memberOf.get(field.id);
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
        if (isOwnBind(left, unwrap(right))) continue;
        const owner = left.childForFieldName("object")?.type === "this" ? this.thisClass(a) : undefined;
        if (typeof owner === "object") this.add(owner, `this.${left.childForFieldName("property")?.text}`, { value: right });
      } else for (const n of patternNames(left)) this.assign(a, n.text, { opaque: true }, ECMA_SCOPES);
    }
  }

  /** The class `this` is an object of at `at`; {@link NO_CLASS} in an object literal's method, `undefined` where nothing says. */
  private thisClass(at: Parser.SyntaxNode): ClassNode | typeof NO_CLASS | undefined {
    for (let scope = this.enclosing(at, THIS_SCOPES); scope; scope = this.enclosing(scope, THIS_SCOPES)) {
      const owner = this.memberOf.get(scope.id);
      if (owner) return owner;
      if (scope.type === "method_definition") return NO_CLASS;
      // `function () { this.x() }.bind(this)`: the `this` of the code around it
      if (scope.type !== "function_expression" || !/^\s*\)?\s*\.bind\(\s*this\b/.test(this.source.slice(scope.endIndex, scope.endIndex + 40))) return undefined;
    }
    return undefined;
  }

  private assign(at: Parser.SyntaxNode, name: string, write: Write, types: ReadonlySet<string>): void {
    for (let scope = this.enclosing(at, types); scope; scope = this.enclosing(scope, types)) {
      if (this.declares(scope, name)) {
        this.add(scope, name, write);
        return;
      }
    }
  }

  // -- Python --------------------------------------------------------------------------------------------------------

  private readPython(): void {
    // `global x` / `nonlocal x`: a write to `x` in that function is a write to the outer one.
    const outer = new Map<number, Map<string, "global" | "nonlocal">>();
    for (const s of this.of("global_statement", "nonlocal_statement")) {
      const scope = this.enclosing(s, PYTHON_SCOPES);
      if (!scope) continue;
      const names = outer.get(scope.id) ?? new Map<string, "global" | "nonlocal">();
      for (const n of s.namedChildren) names.set(n.text, s.type === "global_statement" ? "global" : "nonlocal");
      outer.set(scope.id, names);
    }
    const late: Array<{ at: Parser.SyntaxNode; name: string; write: Write }> = [];
    const bind = (at: Parser.SyntaxNode, name: string, write: Write): void => {
      const scope = this.enclosing(at, PYTHON_SCOPES);
      if (!scope) return;
      const elsewhere = outer.get(scope.id)?.get(name);
      if (elsewhere === "global") this.add(this.root, name, write);
      else if (elsewhere) late.push({ at: scope, name, write });
      else this.add(scope, name, write);
    };
    const imports = new Map<string, ImportBinding>();
    for (const node of this.of("import_statement", "import_from_statement")) {
      this.readImports(importBindingsOf("python", node), (local, write) => bind(node, local, write), imports);
    }
    for (const cls of this.classes) {
      const name = cls.childForFieldName("name")?.text;
      if (name !== undefined) bind(cls, name, { cls });
      for (const t of typeParameters(cls)) this.add(cls, t, { opaque: true });
    }
    for (const fn of this.functions) if (fn.node.type === "function_definition") bind(fn.node, fn.name, { opaque: true });
    for (const fn of this.of("function_definition", "lambda")) {
      const around = this.enclosing(fn, PYTHON_SCOPES) ?? undefined;
      const generic = fn.type === "function_definition" ? typeParameters(fn) : new Set<string>();
      for (const p of fn.childForFieldName("parameters")?.namedChildren ?? []) {
        const annotation = p.childForFieldName("type");
        const name = p.type === "identifier" ? p : (p.childForFieldName("name") ?? p.namedChild(0));
        if (!name) continue;
        // an annotation and a default are read outside the function, so in the class body for a method
        const write: Write =
          annotation && name.type === "identifier" ? { annotation, given: true, ...(around ? { annotationScope: around } : {}), ...(generic.size > 0 ? { typeParameters: generic } : {}) }
          : (name.text === "self" || name.text === "cls") && around?.type === "class_definition" ? { opaque: true, selfOf: around }
          : { opaque: true };
        for (const n of patternNames(name)) this.add(fn, n.text, write);
      }
    }
    for (const a of this.of("assignment")) {
      const left = a.childForFieldName("left");
      if (!left) continue;
      const annotation = a.childForFieldName("type");
      const value = a.childForFieldName("right");
      const write: Write = { ...(annotation ? { annotation } : {}), ...(value ? { value } : {}) };
      if (left.type === "identifier") {
        bind(a, left.text, write);
        // `repo: Repo` in a class body (a dataclass) says what `self.repo` is
        const owner = annotation ? this.enclosing(a, PYTHON_SCOPES) : null;
        if (owner?.type === "class_definition") this.add(owner, `self.${left.text}`, write);
      } else if (left.type === "attribute") {
        const owner = left.childForFieldName("object")?.text === "self" ? this.selfClass(a, "self") : undefined;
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
    for (const pattern of this.of("case_pattern")) {
      const inner = pattern.namedChild(0);
      const name = inner?.type === "dotted_name" && inner.namedChildCount === 1 ? inner.namedChild(0) : inner?.type === "as_pattern" || inner?.type === "splat_pattern" ? inner.namedChildren.at(-1) : null;
      if (name?.type === "identifier") bind(pattern, name.text, { opaque: true });
    }
    for (const alias of this.of("type_alias_statement")) {
      const name = alias.namedChild(0)?.text;
      if (name !== undefined) bind(alias, name, { opaque: true });
    }
    for (const e of this.of("named_expression")) {
      const name = e.childForFieldName("name");
      const value = e.childForFieldName("value");
      if (name && value) bind(e, name.text, { value });
    }
    for (const w of late) this.assign(w.at, w.name, w.write, PYTHON_SCOPES);
  }

  /** The class whose method has `name` (`self`, `cls`) as the parameter that is in force at `at`. */
  private selfClass(at: Parser.SyntaxNode, name: string): ClassNode | undefined {
    const writes = this.find(this.enclosing(at, PYTHON_SCOPES), name)?.writes;
    return writes?.length === 1 ? writes[0]!.selfOf : undefined;
  }

  // -- what a name means ---------------------------------------------------------------------------------------------

  /**
   * The nearest scope from `scope` outward that binds `name`, and what it binds it to. `types` reads the names a
   * TypeScript annotation sees: a variable does not hide a type there, nor a type a variable.
   */
  private find(scope: Parser.SyntaxNode | null, name: string, types = false): { scope: Parser.SyntaxNode; writes: Write[] } | undefined {
    const first = scope;
    // No way outward has more steps than the file has nodes: one that does goes in circles, and the file is then
    // reported as failed instead of keeping `egr index` busy for ever.
    let steps = this.nodes.length + this.blocks.size;
    for (; scope; scope = this.enclosing(scope, this.scopeTypes)) {
      if (steps-- < 0) throw new Error(`the scopes around "${name}" do not end`);
      // a class body's names are read in the body itself, not inside its methods
      if (this.family === "python" && scope.type === "class_definition" && scope !== first) continue;
      let writes = this.scopes.get(scope.id)?.get(name);
      if (writes && this.family === "ecmascript") {
        const seen = writes.filter((w) => w.cls || w.imported || (types ? w.type || w.aside : !w.type));
        if (seen.length === 0) continue;
        if (seen.length < writes.length) writes = seen;
      }
      if (writes) return { scope, writes };
    }
    return undefined;
  }

  /** What a dotted name that stands for a class means, read from `scope`: a reference, or why there is none. */
  private meaning(scope: Parser.SyntaxNode | null, dotted: string, types = false, depth = 0): string {
    const [head, ...rest] = dotted.split(".") as [string, ...string[]];
    if (head === "this" || head === "self" || (head === "cls" && rest.length > 0)) return DECLARED_UNKNOWN;
    const found = this.find(scope, head, types);
    if (!found) return `*${dotted}`;
    const ref = this.meant(found.writes, head, depth);
    if (ref === DECLARED_UNKNOWN || ref === NAMED_TYPE) return this.hides(found.scope, head) ? NOT_ONE_CLASS : ref;
    if (rest.length === 0 || ref === NOT_ONE_CLASS) return ref;
    if (!ref.startsWith("#")) return ref.startsWith("@") ? `${ref}${ref.endsWith(REF_SEPARATOR) ? "" : "."}${rest.join(".")}` : `${ref}.${rest.join(".")}`;
    // `Outer.Conf`: a name of the class body
    const cls = found.writes.find((w) => w.cls)?.cls;
    return cls && this.scopes.get(cls.id)?.has(rest[0]!) && this.family === "python" ? this.meaning(cls, rest.join("."), types, depth) : DECLARED_UNKNOWN;
  }

  /** Whether a binding of `name` in `scope` hides a class: one further out, or one brought in by an import. */
  private hides(scope: Parser.SyntaxNode, name: string): boolean {
    const further = this.find(this.enclosing(scope, this.scopeTypes), name) ?? this.find(this.enclosing(scope, this.scopeTypes), name, true);
    if (!further) return false;
    return further.writes.some((w) => w.cls || (w.imported && looksLikeClass(name))) || this.hides(further.scope, name);
  }

  /** What the writes of one scope make of a name that is used as a class. */
  private meant(writes: Write[], name: string, depth: number): string {
    if (writes.length === 1 && writes[0]!.required) return `@${writes[0]!.required.join(REF_SEPARATOR)}${REF_SEPARATOR}`;
    // `C = None` (after a failed import) is not what a use of `C` finds; an interface or namespace merges with a class
    let live = writes.filter((w) => !w.aside && !(w.value && !w.annotation && isNothing(w.value)));
    if (live.length === 0) return writes.some((w) => w.type) ? NAMED_TYPE : DECLARED_UNKNOWN;
    const last = live.at(-1)!;
    // `class X(X)` over an import (or an earlier class) of that name: the name is the new class from there on
    if (last.cls && live.length > 1 && this.extendsName(last.cls, name)) live = [last];
    if (live.every((w) => w.cls)) return `#${this.keyOf(live.map((w) => w.cls!))}`;
    if (live.every((w) => w.imported)) {
      const [first, ...others] = live.map((w) => w.imported!);
      if (others.some((b) => b[1] !== first![1] || b[2] !== first![2])) return NOT_ONE_CLASS;
      return this.importedTwice.has(name) ? `@${first!.join(REF_SEPARATOR)}${REF_SEPARATOR}` : name;
    }
    if (live.some((w) => w.cls || w.imported)) return NOT_ONE_CLASS;
    if (live.length > 1 || depth > 3) return DECLARED_UNKNOWN;
    // another name of a class: `type R = Repo`, `<T extends Repo>`, `Client = _Client`, `const C = class { ... }`
    if (last.type) {
      const scope = last.annotation ? this.enclosing(last.annotation, this.scopeTypes) : null;
      const target = annotatedClass(last.annotation, (n) => this.ownTypeName(scope, n));
      if (target === undefined || target === name) return NAMED_TYPE;
      const ref = this.meaning(scope, target, true, depth + 1);
      return ref === DECLARED_UNKNOWN ? NAMED_TYPE : ref;
    }
    const value = last.value && !last.annotation && !last.opaque ? unwrap(last.value) : undefined;
    if (value && CLASS_NODES.has(value.type)) return `#${this.keyOf([value])}`;
    const target = value ? chain(value) : undefined;
    if (value === undefined || target === undefined || target === name) return DECLARED_UNKNOWN;
    const ref = this.meaning(this.enclosing(value, this.scopeTypes), target, false, depth + 1);
    return ref.startsWith("*") ? DECLARED_UNKNOWN : ref;
  }

  private extendsName(cls: ClassNode, name: string): boolean {
    return this.parentNodes(cls).some((p) => chain(p) === name);
  }

  // -- what class an object has --------------------------------------------------------------------------------------

  /** `:` before a reference: a subclass's object is meant as well. Other answers stay what they are. */
  private static orSubclass(ref: string): string {
    return /^[?!~{:]/.test(ref) ? ref : `:${ref}`;
  }

  /** What a type name read from `scope` means when it is not the file's: see {@link annotatedClass}. */
  private ownTypeName(scope: Parser.SyntaxNode | null, name: string): string | undefined {
    const [head, ...rest] = name.split(".") as [string, ...string[]];
    if (rest.length > 1) return undefined;
    const writes = this.find(scope, head, this.family === "ecmascript")?.writes;
    const from = writes?.length === 1 ? writes[0]!.imported : undefined;
    if (this.family === "ecmascript") {
      const own = rest[0] ?? head;
      if (!ECMA_WRAPPERS.has(own) || (rest.length > 0 && head !== "jest" && head !== "vi")) return undefined;
      return !writes || (from && !from[1].startsWith(".")) ? own : undefined;
    }
    if (from && (from[1] === "typing" || from[1] === "typing_extensions")) return from[2] === "" ? rest[0] : rest.length === 0 ? from[2] : undefined;
    // a star import can have brought it, or it is the language's (`object`, `type`)
    return !writes && rest.length === 0 ? head : undefined;
  }

  private annotated(w: Write): string {
    const scope = w.annotationScope ?? this.enclosing(w.annotation!, this.scopeTypes);
    const name = annotatedClass(w.annotation, (n) => this.ownTypeName(scope, n));
    if (name === undefined) return DECLARED_UNKNOWN;
    if (name === SELF_TYPE) {
      for (let around = scope; around; around = this.enclosing(around, PYTHON_SCOPES)) if (around.type === "class_definition") return `:#${this.keyOf([around])}`;
      return DECLARED_UNKNOWN;
    }
    if (w.typeParameters?.has(name)) return this.find(w.annotationScope ?? null, name)?.writes.some((o) => o.cls || o.imported) ? NOT_ONE_CLASS : NAMED_TYPE;
    return Bindings.orSubclass(this.meaning(scope, name, this.family === "ecmascript"));
  }

  /** The class of the object an expression gives: a construction, a cast, another variable. */
  objectOf(expression: Parser.SyntaxNode, depth = 0): string | undefined {
    const n = unwrap(expression);
    if (n.type === "identifier") return this.ofVariable(n, n.text, depth);
    if (this.family === "ecmascript") {
      if (n.type === "new_expression") {
        const name = chain(n.childForFieldName("constructor"));
        return name === undefined ? undefined : this.meaning(this.enclosing(n, ECMA_SCOPES), name);
      }
      if (n.type === "as_expression") return n.namedChild(1) ? this.annotated({ annotation: n.namedChild(1)! }) : undefined;
      if (n.type === "this") return this.own(n);
      if (n.type === "member_expression" && n.childForFieldName("object")?.type === "this") return this.ofField(n, `this.${n.childForFieldName("property")?.text}`, depth);
      return undefined;
    }
    if (n.type === "attribute" && n.childForFieldName("object")?.text === "self") return this.ofField(n, `self.${n.childForFieldName("attribute")?.text}`, depth);
    if (n.type !== "call") return undefined;
    const name = chain(n.childForFieldName("function"));
    if (name === undefined) return undefined;
    if (name === "cls") return this.own(n, name);
    const ref = this.meaning(this.enclosing(n, PYTHON_SCOPES), name);
    // a function of Python (`next`, `getattr`) can give anything
    return ref.startsWith("*") && !looksLikeClass(name) && !PYTHON_TYPES.has(name) ? DECLARED_UNKNOWN : ref;
  }

  /** What the guards of the file say of the receivers below them; see `narrowing.ts`. */
  narrowings(): Narrowings {
    const functions = this.family === "python" ? PYTHON_FUNCTION_SCOPES : ECMA_FUNCTION_SCOPES;
    return new Narrowings(this.family, this.root, this.source, {
      meaning: (at, name) => this.meaning(this.enclosing(at, this.scopeTypes), name),
      binding: (at, subject) => (subject.includes(".") ? this.enclosing(at, this.family === "python" ? functions : THIS_SCOPES) : this.find(this.enclosing(at, this.scopeTypes), subject)?.scope)?.id,
      functionAround: (node) => this.enclosing(node, functions),
    });
  }

  /** The class `this` / `self` / `cls` is an object of. */
  own(at: Parser.SyntaxNode, name = "this"): string | undefined {
    const owner = this.family === "ecmascript" ? this.thisClass(at) : this.selfClass(at, name);
    if (typeof owner === "object") return `:#${this.keyOf([owner])}`;
    return owner;
  }

  /** The class `super` starts above: the one the code is written in, or the one `super(C, self)` names. */
  superOf(call: Parser.SyntaxNode): string | undefined {
    if (this.family === "ecmascript") {
      const owner = this.thisClass(call);
      return typeof owner === "object" ? `#${this.keyOf([owner])}` : NOT_ONE_CLASS;
    }
    const named = call.childForFieldName("function")?.childForFieldName("object")?.childForFieldName("arguments")?.namedChild(0);
    const name = named?.type === "identifier" || named?.type === "attribute" ? chain(named) : undefined;
    if (name !== undefined && name !== "self.__class__" && name !== "cls") return this.meaning(this.enclosing(call, PYTHON_SCOPES), name);
    for (let scope = this.enclosing(call, PYTHON_SCOPES); scope; scope = this.enclosing(scope, PYTHON_SCOPES)) {
      if (scope.type === "class_definition") return `#${this.keyOf([scope])}`;
    }
    return undefined;
  }

  private ofField(at: Parser.SyntaxNode, name: string, depth: number): string | undefined {
    const owner = this.family === "ecmascript" ? this.thisClass(at) : this.selfClass(at, "self");
    if (owner === NO_CLASS) {
      // the object literal's own field, whatever the class around it has under that name
      const around = this.enclosing(at, CLASS_NODES);
      return around && this.declares(around, name) ? NOT_ONE_CLASS : DECLARED_UNKNOWN;
    }
    const writes = owner ? this.scopes.get(owner.id)?.get(name) : undefined;
    return writes ? this.fromWrites(writes, depth) : undefined;
  }

  /** The class of the variable `name` as seen from `at`; `undefined` when nothing here declares it, or an import does. */
  ofVariable(at: Parser.SyntaxNode, name: string, depth = 0): string | undefined {
    const found = this.find(this.enclosing(at, this.scopeTypes), name);
    if (!found) return undefined;
    const { scope, writes } = found;
    if (writes.some((w) => w.selfOf)) return this.own(at, name) ?? DECLARED_UNKNOWN;
    // `const C = require("./c")` + `C.x()`: what the module gave, a class itself or a module
    if (writes.length === 1 && writes[0]!.required) return `^${this.meant(writes, name, 0)}`;
    if (writes.some((w) => w.cls || w.imported)) {
      // `C.x()`: the class itself. A plain import is left to the import resolution, which also knows modules.
      const ref = this.meant(writes, name, 0);
      return ref === name ? undefined : ref;
    }
    const answer = this.fromWrites(writes, depth);
    return answer === DECLARED_UNKNOWN && this.hides(scope, name) ? NOT_ONE_CLASS : answer;
  }

  private fromWrites(writes: Write[], depth: number): string {
    let answer = this.read.get(writes);
    if (answer === undefined) {
      this.read.set(writes, DECLARED_UNKNOWN); // `a = b; b = a` ends here
      this.read.set(writes, (answer = this.classFrom(writes, depth)));
    }
    return answer;
  }

  private classFrom(writes: Write[], depth: number): string {
    if (writes.some((w) => w.opaque)) return DECLARED_UNKNOWN;
    const values: string[] = [];
    const annotations = new Set<string>();
    let given = false;
    for (const w of writes) {
      if (w.given) given = true;
      const written = w.annotation ? this.annotated(w) : undefined;
      if (written !== undefined) annotations.add(written);
      const value = w.value ? unwrap(w.value) : undefined;
      if (!value || isNothing(value)) continue;
      let built = CLASS_NODES.has(value.type) ? `#${this.keyOf([value])}` : depth < 4 ? this.objectOf(value, depth + 1) : undefined;
      // Python cannot tell `C()` from `make()` by shape: under an annotation only a capitalised callee counts
      if (built !== undefined && this.family === "python" && written !== undefined && !built.includes("#") && !looksLikeClass(nameOfRef(built))) built = undefined;
      values.push(built ?? DECLARED_UNKNOWN);
    }
    const classes = new Set(values);
    const only = classes.size === 1 ? values[0]! : DECLARED_UNKNOWN;
    if (annotations.size === 0) return values.length === 0 ? DECLARED_UNKNOWN : classes.has(NOT_ONE_CLASS) ? NOT_ONE_CLASS : only;
    // Every write constructs one class: that one. Otherwise the annotation says what all of them have to be.
    if (!given && only !== DECLARED_UNKNOWN && only !== NOT_ONE_CLASS && !only.startsWith(":")) return only;
    return annotations.size === 1 ? [...annotations][0]! : DECLARED_UNKNOWN;
  }

  /** `this.x()` / `self.x()` where the class has no method `x` but a field or a class attribute of that name. */
  isField(cls: ClassNode, name: string): boolean {
    const names = this.scopes.get(cls.id);
    return names !== undefined && (names.has(`this.${name}`) || names.has(`self.${name}`) || (this.family === "python" && names.has(name)));
  }

  ownClass(at: Parser.SyntaxNode, name: string): ClassNode | undefined {
    const owner = this.family === "ecmascript" ? this.thisClass(at) : this.selfClass(at, name);
    return typeof owner === "object" ? owner : undefined;
  }

  // -- the classes themselves ----------------------------------------------------------------------------------------

  private parentNodes(cls: ClassNode): Parser.SyntaxNode[] {
    if (this.family === "python") {
      return (cls.childForFieldName("superclasses")?.namedChildren ?? [])
        .filter((base) => base.type !== "keyword_argument" && base.type !== "comment")
        .map((base) => (base.type === "subscript" ? (base.childForFieldName("value") ?? base) : base));
    }
    const heritage = cls.namedChildren.find((c) => c.type === "class_heritage");
    if (!heritage) return [];
    // TypeScript wraps the expression in `extends_clause`; JavaScript does not
    const clause = heritage.namedChildren.find((c) => c.type === "extends_clause");
    const parent = clause ? clause.childForFieldName("value") : heritage.namedChildren.find((c) => c.type !== "implements_clause");
    return parent ? [parent] : [];
  }

  /** Give every class its key and read what it extends and which methods it has. */
  readClasses(pathOf: (cls: ClassNode) => { path: string; captured: boolean }): ClassFact[] {
    const byStart = new Map<number, QualifiedFunction>();
    const byOwner = new Map<number, QualifiedFunction[]>();
    for (const fn of this.functions) {
      byStart.set(fn.node.startIndex, fn);
      if (fn.owner) byOwner.set(fn.owner.id, [...(byOwner.get(fn.owner.id) ?? []), fn]);
    }
    const taken = new Map<string, number>();
    const methods = new Map<number, MethodFact[]>();
    for (const cls of this.classes) {
      const { path, captured } = pathOf(cls);
      const n = taken.get(path) ?? 0;
      taken.set(path, n + 1);
      const name = cls.childForFieldName("name")?.text;
      // the class a name of the module stands for, and only that one, has the plain name as its key
      const isModules = path === name && this.scopes.get(this.root.id)?.get(name)?.some((w) => w.cls?.id === cls.id);
      this.keys.set(cls.id, n === 0 && (isModules || path.includes(".")) ? path : `${path}~${n}`);
      const own = this.family === "python" ? (byOwner.get(cls.id) ?? []) : (cls.childForFieldName("body")?.namedChildren ?? []).filter((m) => m.type === "method_definition").flatMap((m) => byStart.get(m.startIndex) ?? []);
      const facts = new Map<string, MethodFact>();
      const key = this.keys.get(cls.id)!;
      for (const fn of own) facts.set(fn.name, captured && fn.id === `${this.module}#${key}.${fn.name}` ? fn.name : [fn.name, fn.id]);
      methods.set(cls.id, [...facts.values()]);
    }
    for (const cls of this.classes) this.facts.set(cls.id, [this.keys.get(cls.id)!, [], methods.get(cls.id)!]);
    for (const cls of this.classes) {
      const scope = this.enclosing(cls, this.scopeTypes);
      const parents = this.facts.get(cls.id)![1];
      for (const node of this.parentNodes(cls)) {
        const required = this.family === "ecmascript" ? requiredOf(node) : undefined;
        if (required) {
          parents.push(requiredRef(required));
          continue;
        }
        const name = chain(node);
        if (name === undefined) {
          parents.push(this.openRef(node, scope));
          continue;
        }
        let ref = this.meaning(scope, name);
        if (ref === `#${this.keys.get(cls.id)}`) ref = this.previous(scope, name, cls);
        // a name that is bound, but to no class that can be read
        if (ref === DECLARED_UNKNOWN) ref = this.boundByCall(scope, name) ?? OPEN_PARENT;
        parents.push(ref === NAMED_TYPE ? NOT_ONE_CLASS : ref);
      }
    }
    if (this.family === "python") for (const cls of this.classes) this.addMethodAliases(cls);
    return this.classes.map((cls) => this.facts.get(cls.id)!);
  }

  /** `visit_AsyncFor = visit_For`, `check = Other.check` in a Python class body: the class has that method under this name too. */
  private addMethodAliases(cls: ClassNode): void {
    const methods = this.facts.get(cls.id)![2];
    const nameOf = (m: MethodFact): string => (typeof m === "string" ? m : m[0]);
    for (const [name, writes] of this.scopes.get(cls.id) ?? []) {
      const target = writes.length === 1 && !name.includes(".") && writes[0]!.value ? chain(unwrap(writes[0]!.value)) : undefined;
      if (target === undefined || methods.some((m) => nameOf(m) === name)) continue;
      const dot = target.lastIndexOf(".");
      const ref = dot < 0 ? `#${this.keys.get(cls.id)}` : this.meaning(cls, target.slice(0, dot));
      const owner = this.classes.map((c) => this.facts.get(c.id)!).find((f) => ref === `#${f[0]}`);
      const method = owner?.[2].find((m) => nameOf(m) === target.slice(dot + 1));
      if (owner && method !== undefined) methods.push([name, typeof method === "string" ? `${this.module}#${owner[0]}.${method}` : method[1]]);
    }
  }

  /** `class X(X)`: what `X` was before this class. */
  private previous(scope: Parser.SyntaxNode | null, name: string, cls: ClassNode): string {
    const found = this.find(scope, name);
    const before = found?.writes.filter((w) => w.cls?.id !== cls.id) ?? [];
    if (before.length > 0) return this.meant(before, name, 0);
    // a Python class body still sees the module's name until it binds its own
    return this.family === "python" && found && scope ? this.meaning(this.enclosing(found.scope, PYTHON_SCOPES), name) : NOT_ONE_CLASS;
  }

  /** The key a name has that is bound to these classes: the class's own, or that of an entry for all of them. */
  private keyOf(classes: ClassNode[]): string {
    const distinct = [...new Map(classes.map((c) => [c.id, c])).values()];
    const first = this.keys.get(distinct[0]!.id) ?? "";
    if (distinct.length === 1) return first;
    const key = `${first}&`;
    this.merged.set(key, distinct);
    return key;
  }

  /** The entries for names that are bound to several classes, as far as such names were read. */
  mergedClasses(): ClassFact[] {
    const nameOf = (m: MethodFact): string => (typeof m === "string" ? m : m[0]);
    return [...this.merged].map(([key, classes]): ClassFact => {
      const facts = classes.map((c) => this.facts.get(c.id)!);
      const idOf = (f: ClassFact, m: MethodFact): string => (typeof m === "string" ? `${this.module}#${f[0]}.${m}` : m[1]);
      const ids = facts.map((f) => new Set(f[2].map((m) => idOf(f, m))));
      const sure = facts[0]![2].filter((m) => ids.every((s) => s.has(idOf(facts[0]!, m)))).map((m): MethodFact => [nameOf(m), idOf(facts[0]!, m)]);
      const known = new Set(sure.map(nameOf));
      const some = [...new Set(facts.flatMap((f) => f[2].map(nameOf)))].filter((m) => !known.has(m));
      const parents = facts.every((f) => f[1].join() === facts[0]![1].join()) ? facts[0]![1] : [NOT_ONE_CLASS];
      return some.length > 0 ? [key, parents, sure, some] : [key, parents, sure];
    });
  }

  /** An expression that makes a class no one can read: what it is handed may still be what the class extends. */
  private openRef(expression: Parser.SyntaxNode, scope: Parser.SyntaxNode | null): string {
    return `${OPEN_PARENT}${this.handed(expression, scope, 0).join(ARG_SEPARATOR)}`;
  }

  /** The references among a call's arguments, and among those of the calls in them (`Mix(Other(Base))`). */
  private handed(expression: Parser.SyntaxNode, scope: Parser.SyntaxNode | null, depth: number): string[] {
    const call = unwrap(expression);
    if ((call.type !== "call" && call.type !== "call_expression") || depth > 4) return [];
    let args = call.childForFieldName("arguments")?.namedChildren ?? [];
    // `with_metaclass(Meta, Base)`: the class is no subclass of its metaclass
    if (/(^|\.)with_metaclass$/.test(call.childForFieldName("function")?.text ?? "")) args = args.slice(1);
    return args.flatMap((arg) => {
      const required = this.family === "ecmascript" ? requiredOf(arg) : undefined;
      if (required) return [requiredRef(required)];
      const name = chain(arg);
      if (name === undefined) return this.handed(arg, scope, depth + 1);
      const ref = this.meaning(scope, name);
      return /^[?!~{]/.test(ref) ? [] : [ref];
    });
  }

  /** {@link openRef} of `name`, when all it is ever given is what a call returns; else `undefined`. */
  private boundByCall(scope: Parser.SyntaxNode | null, name: string): string | undefined {
    const found = this.find(scope, name);
    const values = found?.writes.map((w) => (w.value && !w.required ? unwrap(w.value) : undefined)) ?? [];
    if (values.length === 0 || !values.every((v) => v?.type === "call" || v?.type === "call_expression")) return undefined;
    return values.length === 1 ? this.openRef(values[0]!, this.enclosing(values[0]!, this.scopeTypes)) : OPEN_PARENT;
  }

  /** What a value that is exported stands for; `undefined` when it is nothing a class can be read from. */
  private givenBy(value: Parser.SyntaxNode, scope: Parser.SyntaxNode | null): string | undefined {
    const node = unwrap(value);
    const required = requiredOf(node);
    if (required) return requiredRef(required);
    if (CLASS_NODES.has(node.type)) return `#${this.keyOf([node])}`;
    if (node.type === "call_expression") return this.openRef(node, scope);
    const name = chain(node);
    return name === undefined ? undefined : this.givenName(name, scope);
  }

  private givenName(name: string, scope: Parser.SyntaxNode | null): string | undefined {
    const ref = this.meaning(scope, name);
    if (ref === DECLARED_UNKNOWN) return this.boundByCall(scope, name);
    return /^[?~*]/.test(ref) ? undefined : ref;
  }

  /** See {@link ClassReading.exports}. Also what a namespace exports: `import { N } from "@org/core"` asks for `N.C` as well. */
  exportedNames(): string[] {
    const out = new Set<string>();
    for (const statement of this.of("export_statement")) {
      let declaration = statement.childForFieldName("declaration");
      if (declaration?.type === "ambient_declaration") declaration = declaration.namedChild(0);
      if (declaration?.type === "lexical_declaration" || declaration?.type === "variable_declaration") {
        for (const d of declaration.namedChildren) {
          const name = d.type === "variable_declarator" ? d.childForFieldName("name") : null;
          if (name) for (const n of patternNames(name)) out.add(n.text);
        }
      } else if (declaration) {
        const name = declaration.childForFieldName("name") ?? (declaration.type === "import_alias" ? declaration.namedChild(0) : null);
        if (name) out.add(name.text);
      }
      const value = statement.childForFieldName("value");
      if (value?.type === "identifier") out.add(value.text);
      for (const child of statement.namedChildren) {
        if (child.type === "namespace_export") out.add(child.namedChild(0)?.text ?? "");
        else if (child.type === "export_clause") {
          for (const specifier of child.namedChildren) {
            const name = specifier.childForFieldName("alias") ?? specifier.childForFieldName("name");
            if (name) out.add(name.text);
          }
        }
      }
    }
    for (const { name } of this.assignedExports()) out.add(name);
    for (const none of ["", "=", "default"]) out.delete(none);
    return [...out];
  }

  /**
   * What a CommonJS module assigns to its exports: `exports.B = Impl`, `module.exports = C` (name `=`), and after that one
   * the properties of an object literal (`{ A, B: Impl, load() {} }`). No `value` where there is nothing to read.
   */
  private *assignedExports(): Iterable<{ name: string; value?: Parser.SyntaxNode; scope: Parser.SyntaxNode | null }> {
    for (const assignment of this.of("assignment_expression")) {
      const left = assignment.childForFieldName("left");
      if (left?.type !== "member_expression") continue;
      const object = left.childForFieldName("object")!.text;
      const property = left.childForFieldName("property")?.text ?? "";
      const name = object === "module" && property === "exports" ? "=" : object === "exports" || object === "module.exports" ? property : undefined;
      if (name === undefined) continue;
      const scope = this.enclosing(assignment, ECMA_SCOPES);
      // a variable or parameter called so is not the module's
      if (this.find(scope, object.split(".")[0]!)) continue;
      let value = assignment.childForFieldName("right");
      while (value?.type === "assignment_expression") value = value.childForFieldName("right"); // `exports = module.exports = C`
      if (name !== "=" || value?.type !== "object") {
        yield { name, ...(value ? { value } : {}), scope };
        continue;
      }
      yield { name, scope };
      for (const part of value.namedChildren) {
        if (part.type === "shorthand_property_identifier") yield { name: part.text, value: part, scope };
        else {
          const key = part.childForFieldName(part.type === "pair" ? "key" : "name");
          const of = part.type === "pair" ? part.childForFieldName("value") : null;
          if (key?.type === "property_identifier") yield { name: key.text, ...(of ? { value: of } : {}), scope };
        }
      }
    }
  }

  /** See {@link ClassReading.exportRefs}. */
  exportRefs(): Array<[string, string]> {
    if (this.family === "python") {
      // every name of a module can be imported; a class is extended under a name that looks like one
      return [...(this.scopes.get(this.root.id)?.keys() ?? [])].flatMap((name): Array<[string, string]> => {
        const ref = looksLikeClass(name) ? this.boundByCall(this.root, name) : undefined;
        return ref === undefined ? [] : [[name, ref]];
      });
    }
    const out = new Map<string, string>();
    const give = (name: string, ref: string | undefined): void => {
      if (ref === undefined) return;
      const before = out.get(name);
      out.set(name, before === undefined || before === ref ? ref : NOT_ONE_CLASS);
    };
    const stars: Array<[string, string]> = [];
    let commonjs = false;
    for (const { name, value, scope } of this.assignedExports()) {
      commonjs = true;
      if (value) give(name, value.type === "shorthand_property_identifier" ? this.givenName(value.text, scope) : this.givenBy(value, scope));
    }
    for (const statement of this.root.namedChildren) {
      // what `export * from` compiles to
      if (statement.type === "expression_statement") {
        const call = statement.namedChild(0);
        if (call?.type !== "call_expression" || !/(^|\.)__exportStar$/.test(call.childForFieldName("function")?.text ?? "")) continue;
        const required = requiredOf(call.childForFieldName("arguments")?.namedChildren[0]);
        if (required) stars.push(["*", required[0]]);
      } else if (statement.type === "export_statement" && !statement.childForFieldName("source")) this.esmExports(statement, give);
    }
    return [...(commonjs ? [["?", ""] as [string, string]] : []), ...out, ...stars];
  }

  private esmExports(statement: Parser.SyntaxNode, give: (name: string, ref: string | undefined) => void): void {
    // an `import` / `export` module has its own classes and imports under their names without being told
    const own = (exported: string, local: string): void => {
      const ref = this.givenName(local, this.root);
      if (ref !== `#${exported}` && ref !== exported) give(exported, ref);
    };
    const clause = statement.namedChildren.find((c) => c.type === "export_clause");
    for (const specifier of clause?.namedChildren ?? []) {
      const local = specifier.childForFieldName("name");
      if (specifier.type !== "export_specifier" || !local) continue;
      own((specifier.childForFieldName("alias") ?? local).text, local.text);
    }
    const declaration = statement.childForFieldName("declaration");
    if (declaration?.type === "lexical_declaration") {
      for (const d of declaration.namedChildren) {
        const name = d.childForFieldName("name");
        if (d.type === "variable_declarator" && name?.type === "identifier" && d.childForFieldName("value")) own(name.text, name.text);
      }
    }
    if (statement.children.some((c) => c.type === "default")) {
      const value = statement.childForFieldName("value");
      if (value?.type === "identifier") own("default", value.text);
      else if (value && CLASS_NODES.has(value.type)) give("default", `#${this.keyOf([value])}`);
    }
  }

  /** The names of the module that mean a class and are not simply its key. */
  moduleClassNames(): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const [name, writes] of this.scopes.get(this.root.id) ?? []) {
      if (writes.some((w) => w.required)) continue; // the module has it from another one; it gives it only by exporting it
      const said = writes.some((w) => w.cls);
      const alias = !said && !writes.some((w) => w.type || w.opaque) && (writes.some((w) => w.imported) ? writes.length > 1 : writes.some((w) => w.value && CLASS_NODES.has(unwrap(w.value).type)) || (looksLikeClass(name) && writes.length === 1));
      if (!said && !alias) continue;
      const ref = this.meant(writes, name, 0);
      if (ref === `#${name}` || ref === name || ref === DECLARED_UNKNOWN || ref === NAMED_TYPE) continue;
      out.push([name, ref]);
    }
    return out;
  }
}

const NOTHING: ClassReading = { classes: [], classNames: [], exportRefs: [], exports: [], receiverType: () => undefined };

/** What {@link readClasses} is given of a file: its tree and the definitions the tag query found in it. */
export interface ClassSource {
  language: SupportedLanguage;
  root: Parser.SyntaxNode;
  source: string;
  /** The id prefix of the file's functions, before the `#`. */
  module: string;
  functions: readonly QualifiedFunction[];
  classes: readonly QualifiedClass[];
  /** The id path of a node that is no definition of its own (`Outer.method`), `""` at the top of the file. */
  scopePath(node: Parser.SyntaxNode): string;
}

/** Read the classes of a parsed file, and give a reader for the receivers of its calls. */
export function readClasses(file: ClassSource): ClassReading {
  const family = familyOf(file.language);
  if (!family) return NOTHING;
  const bindings = new Bindings(family, file.root, file.source, file.module, file.functions);
  const paths = new Map(file.classes.map((c) => [c.node.id, c.path]));
  const classes = bindings.readClasses((cls) => {
    const path = paths.get(cls.id);
    if (path !== undefined) return { path, captured: true };
    const outer = file.scopePath(cls);
    const name = cls.childForFieldName("name")?.text ?? `(${cls.startPosition.row + 1}:${cls.startPosition.column + 1})`;
    return { path: outer === "" ? name : `${outer}.${name}`, captured: false };
  });
  const classNames = bindings.moduleClassNames();
  const exportRefs = bindings.exportRefs();
  const exports = family === "ecmascript" ? bindings.exportedNames() : [];
  const narrowings = bindings.narrowings();
  const methodsOf = new Map(classes.map((c) => [c[0], new Set(c[2].map((m) => (typeof m === "string" ? m : m[0])))]));
  return {
    // read it after the receivers: a call can be the first to use a name that has several classes
    get classes() {
      return [...classes, ...bindings.mergedClasses()];
    },
    classNames,
    exportRefs,
    exports,
    receiverType(call, callee) {
      // down from the call, not up from the name: `.parent` walks the tree from its root
      const object = call.childForFieldName("function")?.childForFieldName("object");
      if (!object) return undefined;
      const target = unwrap(object);
      if (target.type === "super" || (target.type === "call" && target.childForFieldName("function")?.text === "super")) return bindings.superOf(call);
      const isOwn = target.type === "this" || (family === "python" && target.type === "identifier" && (target.text === "self" || target.text === "cls"));
      const type = bindings.objectOf(target);
      if (isOwn && type?.startsWith(":#") && !methodsOf.get(type.slice(2))?.has(callee)) {
        const cls = bindings.ownClass(target, target.text);
        if (cls && bindings.isField(cls, callee)) return NO_CLASS;
      }
      // what goes by the method's name anyway needs no guard to
      if (type === undefined || /^[?!~{^]/.test(type)) return type;
      const classesHere = narrowings.classesOf(target);
      return classesHere.length > 0 ? `${type}${NARROWED}${classesHere.join(ARG_SEPARATOR)}` : type;
    },
  };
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
