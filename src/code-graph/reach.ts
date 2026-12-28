/**
 * What a call in one file cannot mean in another, however well the names match.
 *
 * {@link resolveFacts} links a call to the one function of the project that carries its name. Three facts of the
 * languages make that match a coincidence, and only those are acted on here:
 *
 *  - the two files are of languages that do not call each other by name;
 *  - the function is a TypeScript / JavaScript binding of its own module (declared inside a function, or at the top of
 *    an ES module and not exported), so no other file has that name for it: `items.push()` is not the
 *    `function push()` one module keeps for itself. {@link privateFunctions} reads which functions are such bindings
 *    while the file is parsed, {@link cannotBeMeant} applies it;
 *  - the function is a method and the call is made on nothing: in TypeScript, JavaScript and Python `join(a, b)` is
 *    never `PathResolver.join`, it is a name the file declares or imports (`node:path`). A file that takes a method off
 *    its object under the same name (`const { join } = paths`) is let alone: {@link takenNames}.
 *
 * Said only where it is certain. A method or a property (`{ run() {} }`, `exports.f = function () {}`) is reachable
 * through its object and is never listed; a top-level function of a script or a CommonJS file is not listed either, and
 * nothing is listed for a file that did not parse cleanly.
 */

import type Parser from "tree-sitter";

import type { FileFacts } from "./extractor.js";
import { importsFromProject, importsModule, type ImportIndex } from "./import-resolve.js";
import { NARROWED, nameOfRef } from "./receiver-type.js";
import type { SupportedLanguage } from "./types.js";

/** Declared inside a function: local to it. */
export const INNER_FUNCTION = 1;
/** Declared at the top of an ES module, and not exported. */
export const UNEXPORTED_FUNCTION = 2;
/** Also read as a value in its file (returned, passed, put in an object), so it can travel under another name. */
export const HANDED_OUT = 4;
/** Its file is no ES module (a script, CommonJS): who gets what it hands out is not said by any import. */
export const NO_MODULE = 8;

/** `[function id, INNER_FUNCTION | UNEXPORTED_FUNCTION, perhaps with HANDED_OUT and NO_MODULE]` */
export type PrivateFunction = [string, number];

/** The part of a parsed definition this reads. */
export interface DefinedFunction {
  id: string;
  name: string;
  node: Parser.SyntaxNode;
}

/** What a function is inside of, when it is local to something. */
const SCOPES = ["function_declaration", "generator_function_declaration", "arrow_function", "function_expression", "function", "generator_function", "method_definition"];
/** Under these a name is reachable through something this does not follow (`export function` in a namespace). */
const NAMESPACES = ["internal_module", "module", "ambient_declaration"];
const GLOBAL_OBJECTS = /^(globalThis|window|global|self)\./;
const COMMONJS_TARGET = /^(module\.exports\b|exports\b)/;

/** Whether one of `outer` holds `node` and is larger than it. */
function inside(node: Parser.SyntaxNode, outer: ReadonlyArray<readonly [number, number]>): boolean {
  return outer.some(([start, end]) => start <= node.startIndex && node.endIndex <= end && (start < node.startIndex || node.endIndex < end));
}

export function privateFunctions(root: Parser.SyntaxNode, functions: readonly DefinedFunction[]): PrivateFunction[] {
  if (functions.length === 0 || root.hasError) return [];
  const exported = new Set<string>();
  let esModule = false;

  for (const statement of root.namedChildren) {
    if (statement.type === "import_statement") esModule = true;
    if (statement.type !== "export_statement") continue;
    esModule = true;
    if (statement.childForFieldName("source")) continue;
    const declaration = statement.childForFieldName("declaration");
    if (declaration) {
      const name = declaration.childForFieldName("name");
      if (name) exported.add(name.text);
      for (const d of declaration.namedChildren) {
        const of = d.type === "variable_declarator" ? d.childForFieldName("name") : null;
        if (of) exported.add(of.text);
      }
    }
    // `export default f`, `export = f`
    for (const child of statement.namedChildren) {
      if (child.type === "identifier") exported.add(child.text);
      if (child.type !== "export_clause") continue;
      // `export { a as b }` exports the binding `a`
      for (const specifier of child.namedChildren) {
        const local = specifier.childForFieldName("name");
        if (local) exported.add(local.text);
      }
    }
  }

  // one typed search, run in the parser: walking the tree node by node from here is many times slower
  const names = new Set(functions.map((f) => f.name));
  const scopes: Array<[number, number]> = [];
  const namespaces: Array<[number, number]> = [];
  const global = new Set<string>();
  let commonjs = false;
  /** How often a name is written somewhere else than where it is declared or called: then it is read as a value. */
  const uses = new Map<string, number>();
  const count = (node: Parser.SyntaxNode | null, by: number): void => {
    if (!node || (node.type !== "identifier" && node.type !== "shorthand_property_identifier")) return;
    const name = node.text;
    if (names.has(name)) uses.set(name, (uses.get(name) ?? 0) + by);
  };
  for (const node of root.descendantsOfType([...SCOPES, ...NAMESPACES, "assignment_expression", "call_expression", "variable_declarator", "export_specifier", "identifier", "shorthand_property_identifier"])) {
    const type = node.type;
    if (type === "identifier" || type === "shorthand_property_identifier") count(node, 1);
    else if (type === "call_expression") count(node.childForFieldName("function"), -1);
    else if (type === "variable_declarator") count(node.childForFieldName("name"), -1);
    else if (type === "export_specifier") {
      // neither side of `export { a as b }` is a use
      count(node.childForFieldName("name"), -1);
      count(node.childForFieldName("alias"), -1);
    } else if (type === "assignment_expression") {
      const left = node.childForFieldName("left")?.text ?? "";
      if (COMMONJS_TARGET.test(left)) commonjs = true;
      // `globalThis.f = f` gives the function to every file
      const right = node.childForFieldName("right");
      if (GLOBAL_OBJECTS.test(left) && right?.type === "identifier") global.add(right.text);
    } else if (NAMESPACES.includes(type)) namespaces.push([node.startIndex, node.endIndex]);
    else {
      scopes.push([node.startIndex, node.endIndex]);
      count(node.childForFieldName("name"), -1);
    }
  }

  // one id can stand for several definitions: every one of them has to be such a binding
  const kinds = new Map<string, { name: string; kind: number }>();
  for (const fn of functions) {
    // a method is a property of its object; every other definition the tag query takes is a binding
    const binding = fn.node.type !== "method_definition" && !global.has(fn.name) && !inside(fn.node, namespaces);
    const kind = !binding ? 0 : inside(fn.node, scopes) ? INNER_FUNCTION : esModule && !commonjs && !exported.has(fn.name) ? UNEXPORTED_FUNCTION : 0;
    const before = kinds.get(fn.id);
    if (!before) kinds.set(fn.id, { name: fn.name, kind });
    else if (before.kind !== kind) before.kind = before.kind && kind ? Math.min(before.kind, kind) : 0;
  }
  const module = esModule && !commonjs ? 0 : NO_MODULE;
  return [...kinds].flatMap(([id, { name, kind }]): PrivateFunction[] => (kind === 0 ? [] : [[id, kind | module | ((uses.get(name) ?? 0) > 0 ? HANDED_OUT : 0)]]));
}

/** The module specifiers a TypeScript / JavaScript source asks for by `require("x")` or `import("x")`. */
export function loadedModules(source: string): string[] {
  return [...new Set([...source.matchAll(/\b(?:require|import)\s*\(\s*(["'`])([^"'`$\n]+)\1/g)].map((m) => m[2]!))];
}

/**
 * The names a TypeScript / JavaScript or Python file takes off an object and keeps: `const { join } = paths`,
 * `function f({ join }) {}`, `const join = paths.join`, `join = paths.join`, `join = getattr(paths, "join")`. A bare call of such a name can be a
 * method.
 * Plain assignments are read from the text, so a comment can add a name: that only keeps a link that would else be dropped.
 */
export function takenNames(root: Parser.SyntaxNode, source: string): Set<string> {
  const names = new Set<string>();
  for (const node of root.descendantsOfType(["shorthand_property_identifier_pattern", "variable_declarator"])) {
    if (node.type !== "variable_declarator") {
      names.add(node.text);
      continue;
    }
    const name = node.childForFieldName("name")?.text;
    const value = node.childForFieldName("value");
    const property = value?.childForFieldName("property") ?? value?.childForFieldName("index");
    if (name !== undefined && property?.text.replace(/^["']|["']$/g, "") === name) names.add(name);
  }
  // the type of the variable and a line break after `=` may stand between; bounded, so a minified line stays cheap
  const assigned = /(?<![\w$.])([A-Za-z_$][\w$]*)[ \t]*(?::[^=\n;,]{1,120})?:?=\s*[^\s=;,][^\n=;,]{0,200}(?:\.|\[\s*["'])([A-Za-z_$][\w$]*)(?:["']\s*\])?(?![\w$(.[])/g;
  for (const m of source.matchAll(assigned)) if (m[1] === m[2]) names.add(m[1]!);
  // Python: `clean = getattr(cls, "clean", None)`
  for (const m of source.matchAll(/([A-Za-z_]\w*)[ \t]*=[ \t]*getattr\([^\n]*?,\s*["']([A-Za-z_]\w*)["']/g)) if (m[1] === m[2]) names.add(m[1]!);
  return names;
}

/**
 * Languages in which a method is only called on something: no bare call reaches it, not even inside its class. In Java, C#
 * or Kotlin one does (`ready()` of a parent class), so this has to hold as well when the classes of those are read too.
 */
export const METHODS_NEED_RECEIVER: ReadonlySet<SupportedLanguage> = new Set<SupportedLanguage>(["typescript", "tsx", "javascript", "python"]);

/** Languages that call each other by name; every other language only calls itself. */
const FAMILY: Partial<Record<SupportedLanguage, string>> = {
  typescript: "ecmascript",
  tsx: "ecmascript",
  javascript: "ecmascript",
  java: "jvm",
  kotlin: "jvm",
  // one C ABI: headers, `extern "C"`, cgo, Swift's bridging header
  c: "native",
  cpp: "native",
  swift: "native",
  rust: "native",
  go: "native",
};
/** What another language loads as a library and calls on the handle it gets (`lib.f()`, `addon.f()`). */
export const LOADABLE: ReadonlySet<SupportedLanguage> = new Set<SupportedLanguage>(["c", "cpp", "rust", "go"]);

/** True when the class read for a Python receiver (`receiver-type.ts`) is one of ctypes' loaded libraries, or its `cdll.LoadLibrary`. */
export function isLoadedLibrary(receiverType: string | undefined): boolean {
  if (receiverType === undefined) return false;
  return /(?:^|\.)(?:CDLL|PyDLL|WinDLL|OleDLL|LoadLibrary)$/.test(nameOfRef(receiverType.split(NARROWED)[0]!));
}

/**
 * True when `from`'s call of `callee` cannot be the function `id` of the other file `target`, the only one of the
 * project with that name.
 *
 * A call on a receiver to a function private to its module stays where the file imports that module: the receiver can be
 * something the module gave out. A bare call needs the module too, and the function handed out as a value in it
 * (`export const api = { f }` + `const { f } = api`).
 *
 * A bare call to a method (`isMethod`) stays only where the file took the name off an object, or imports it from a module
 * of the project, which can have done so (`export const { join } = new Paths()`; `from turtle import *`).
 */
export function cannotBeMeant(ix: ImportIndex, from: FileFacts, target: FileFacts, id: string, callee: string, receiver: string | undefined, flags: number, isMethod: boolean): boolean {
  if ((FAMILY[from.language] ?? from.language) !== (FAMILY[target.language] ?? target.language)) {
    return !(LOADABLE.has(target.language) && (receiver !== undefined || (from.bindings ?? []).some((b) => b[0] === callee)));
  }
  if (isMethod && receiver === undefined && METHODS_NEED_RECEIVER.has(from.language)) return !(from.taken ?? []).includes(callee) && !importsFromProject(ix, from, target, callee);
  if ((flags & (INNER_FUNCTION | UNEXPORTED_FUNCTION)) === 0) return false;
  if (receiver === undefined) return (flags & HANDED_OUT) === 0 || !importsModule(ix, from, target);
  if ((flags & HANDED_OUT) !== 0 && (flags & NO_MODULE) !== 0) return false;
  return !importsModule(ix, from, target);
}
