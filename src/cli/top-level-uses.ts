// SPDX-License-Identifier: MIT
// implements XSPEC-545 (R1)
/**
 * Changed lines that belong to no function, traced to the functions of the same file that use what those lines define
 * (XSPEC-545 R1). JavaScript / TypeScript / TSX only; every other language keeps the old answer ("changed line in no
 * function").
 *
 * `affected-tests` used to give every changed line outside a function the reason `outside-function`, so an edit to an
 * import or a constant made the answer "run everything". Here the line is read as a name: `const LIMIT = 3` defines
 * `LIMIT`, `import { g } from "./b"` defines `g`. The functions of the same file that use the name are then treated as
 * the changed functions, and the caller looks for tests with the rules it already has (same depth, same walk).
 *
 * ## When a name is traced
 *
 * Only when ALL of these hold; each one that fails leaves the line as `outside-function` (when in doubt, block):
 *
 * - The file is read from the work tree, parses without an error node, and has no deleted lines in the changed hunks
 *   (a deleted line is gone from the file: no name can be read from it).
 * - Every changed line is inside a top-level statement of one of two kinds: an `import` with at least one binding, or a
 *   `const` / `let` / `var` declaration whose names are plain identifiers (no destructuring). A comment, a blank line, a
 *   class, a type, `init()`, any other statement are not recognised.
 * - The initializer of a declaration runs no code and defines no function: no call, `new`, `await`, assignment,
 *   update, function, class. `const LIMIT = compute()` is top-level code that runs when the module loads, not a constant.
 * - No name is exported: not by `export const`, `export { X }`, `export default X`, nor by a `module.exports` /
 *   `exports.` statement that mentions it. Another file may import it, and that is not followed.
 * - Every other occurrence of each name sits inside a function of the graph (by line range) and inside a function node
 *   of the syntax tree. An occurrence anywhere else (another top-level initializer, a top-level callback, a class field)
 *   leaves the line blocked: the value flows to code this does not follow.
 * - Every name is used by at least one function.
 *
 * Occurrences are matched by text on identifiers, shorthand properties and type identifiers, so a function with a
 * parameter of the same name counts as a user. That can only add functions (more tests listed, or a reason kept), never
 * drop one.
 */

import { readFileSync } from "node:fs";

import type Parser from "tree-sitter";

import { detectLanguage } from "../code-graph/extractor.js";
import { parserFor } from "../code-graph/grammar-registry.js";
import type { SupportedLanguage } from "../code-graph/types.js";
import type { Definition } from "./diff-impact.js";

const LANGUAGES: ReadonlySet<SupportedLanguage> = new Set<SupportedLanguage>(["javascript", "typescript", "tsx"]);

/** Whether the file is one this module can read (JavaScript, TypeScript, TSX), by its path. */
export function isTraceableFile(path: string): boolean {
  const language = detectLanguage(path);
  return language !== undefined && LANGUAGES.has(language);
}

/** A function of the graph that uses a name the changed lines define. */
export interface UsingFunction {
  id: string;
  name: string;
  file: string;
}

export type OutsideTrace = { traced: true; names: string[]; users: UsingFunction[] } | { traced: false; why: string };

/** Node types that are a function written in place (`function` / `function_expression` differ by grammar version). */
const FUNCTION_NODES: ReadonlySet<string> = new Set([
  "function_declaration",
  "generator_function_declaration",
  "function_expression",
  "function",
  "generator_function",
  "arrow_function",
  "method_definition",
]);

/** Node types that run code or define a function when they sit in an initializer. */
const ACTIVE_NODES: readonly string[] = [
  ...FUNCTION_NODES,
  "class",
  "class_declaration",
  "class_expression",
  "call_expression",
  "new_expression",
  "await_expression",
  "yield_expression",
  "assignment_expression",
  "augmented_assignment_expression",
  "update_expression",
];

/** The node types a name can be used in. `property_identifier` (`obj.LIMIT`, `{ LIMIT: 1 }`) is not a use. */
const USE_NODES: readonly string[] = ["identifier", "shorthand_property_identifier", "type_identifier"];

const DECLARATIONS: ReadonlySet<string> = new Set(["lexical_declaration", "variable_declaration"]);

interface Statement {
  startLine: number;
  endLine: number;
  names: string[];
  /** Nodes that bind the names here (not uses). */
  binders: Parser.SyntaxNode[];
  exported: boolean;
}

const blocked = (why: string): OutsideTrace => ({ traced: false, why });

/** The names a declaration binds, or `undefined` when it is not the plain kind this module reads. */
function declarationNames(decl: Parser.SyntaxNode): { names: string[]; binders: Parser.SyntaxNode[] } | { why: string } {
  const names: string[] = [];
  const binders: Parser.SyntaxNode[] = [];
  for (const d of decl.namedChildren) {
    if (d.type !== "variable_declarator") continue;
    const name = d.childForFieldName("name");
    if (!name || name.type !== "identifier") return { why: "a declaration that is not a plain name (destructuring)" };
    names.push(name.text);
    binders.push(name);
    const value = d.childForFieldName("value");
    if (value && (ACTIVE_NODES.includes(value.type) || value.descendantsOfType([...ACTIVE_NODES]).length > 0)) {
      return { why: `the initializer of ${name.text} runs code or defines a function` };
    }
  }
  return names.length > 0 ? { names, binders } : { why: "a declaration with no name" };
}

/** The names an `import` binds, or a reason it binds none. */
function importNames(stmt: Parser.SyntaxNode): { names: string[]; binders: Parser.SyntaxNode[] } | { why: string } {
  const clause = stmt.namedChildren.find((c) => c.type === "import_clause");
  if (!clause) return { why: "an import with no binding (a side-effect import)" };
  const names: string[] = [];
  const binders: Parser.SyntaxNode[] = [];
  for (const child of clause.namedChildren) {
    if (child.type === "identifier") {
      names.push(child.text);
      binders.push(child);
    } else if (child.type === "namespace_import") {
      for (const id of child.namedChildren.filter((c) => c.type === "identifier")) {
        names.push(id.text);
        binders.push(id);
      }
    } else if (child.type === "named_imports") {
      for (const sp of child.namedChildren) {
        if (sp.type !== "import_specifier") continue;
        const name = sp.childForFieldName("name");
        const alias = sp.childForFieldName("alias");
        const local = alias ?? name;
        if (!local) continue;
        names.push(local.text);
        for (const id of sp.namedChildren) binders.push(id);
      }
    }
  }
  return names.length > 0 ? { names, binders } : { why: "an import with no binding" };
}

/** What one top-level node is, or `undefined` when it is not a statement this module reads (with the reason). */
function readStatement(node: Parser.SyntaxNode): Statement | { why: string } {
  let inner = node;
  let exported = false;
  if (node.type === "export_statement") {
    const decl = node.childForFieldName("declaration");
    if (!decl || !DECLARATIONS.has(decl.type)) return { why: "an export that is not a plain declaration" };
    inner = decl;
    exported = true;
  }
  let read: ReturnType<typeof declarationNames>;
  if (inner.type === "import_statement") read = importNames(inner);
  else if (DECLARATIONS.has(inner.type)) read = declarationNames(inner);
  else return { why: `a ${inner.type} is not an import or a const / let / var declaration` };
  if ("why" in read) return read;
  return { startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1, names: read.names, binders: read.binders, exported };
}

/** The names a file exports without declaring them in an `export const` (`export { X }`, `export default X`, `module.exports`). */
function exportedNames(root: Parser.SyntaxNode): Set<string> {
  const out = new Set<string>();
  const add = (node: Parser.SyntaxNode): void => {
    for (const id of node.descendantsOfType([...USE_NODES])) out.add(id.text);
  };
  for (const node of root.namedChildren) {
    if (node.type === "export_statement") {
      const decl = node.childForFieldName("declaration");
      if (decl && DECLARATIONS.has(decl.type)) {
        for (const d of decl.namedChildren) {
          const name = d.type === "variable_declarator" ? d.childForFieldName("name") : null;
          if (name) add(name);
        }
      } else if (!decl) add(node); // `export { X }`, `export default X`, `export = X`: every name in it is exported
      // `export function f() {}` / `export class K {}` export f / K, not what their bodies use (the use rule covers those)
    } else if (node.type === "expression_statement" && /^\s*(?:module\s*\.\s*)?exports\b/.test(node.text)) {
      add(node);
    }
  }
  return out;
}

const insideFunctionNode = (node: Parser.SyntaxNode): boolean => {
  for (let p = node.parent; p; p = p.parent) if (FUNCTION_NODES.has(p.type)) return true;
  return false;
};

/**
 * Trace the changed lines of one file. `ranges` are the `lines` of an `outsideFunctions` entry (1-based, inclusive),
 * `defs` every function of the file as the graph holds it. Never throws: whatever cannot be read is `traced: false`.
 */
export function traceOutsideLines(absPath: string, ranges: ReadonlyArray<ReadonlyArray<number>>, hasDeletions: boolean, defs: readonly Definition[]): OutsideTrace {
  const language = detectLanguage(absPath);
  if (language === undefined || !LANGUAGES.has(language)) return blocked("only JavaScript and TypeScript files are traced");
  if (hasDeletions) return blocked("lines were deleted, and a deleted line has no name to read");
  if (ranges.length === 0) return blocked("no changed line to read");
  let tree: Parser.Tree;
  try {
    tree = parserFor(language).parse(readFileSync(absPath, "utf8"));
  } catch (err) {
    return blocked(`the file could not be read or parsed (${err instanceof Error ? err.message : String(err)})`);
  }
  const root = tree.rootNode;
  if (root.hasError) return blocked("the file has a syntax error");

  // Which lines are inside a statement this module reads, and the statements the changed lines touch.
  const lineCount = root.endPosition.row + 2;
  const readable = new Uint8Array(lineCount + 1);
  const touched: Statement[] = [];
  const refused: Array<{ startLine: number; endLine: number; why: string }> = [];
  for (const node of root.namedChildren) {
    const s = readStatement(node);
    if ("why" in s) {
      refused.push({ startLine: node.startPosition.row + 1, endLine: node.endPosition.row + 1, why: s.why });
      continue;
    }
    for (let l = s.startLine; l <= s.endLine; l++) readable[l] = 1;
    let hit = false;
    for (const r of ranges) if (r[0]! <= s.endLine && s.startLine <= r[1]!) hit = true;
    if (hit) touched.push(s);
  }
  for (const r of ranges) {
    for (let l = r[0]!; l <= r[1]!; l++) {
      if (readable[l]) continue;
      const why = refused.find((x) => x.startLine <= l && l <= x.endLine)?.why;
      return blocked(`line ${l} is not in an import or a const / let / var declaration${why ? ` (${why})` : ""}`);
    }
  }
  // Two statements can share a line (`const A = 1; init();`): a refused one that a changed line touches blocks too.
  for (const x of refused) {
    if (ranges.some((r) => r[0]! <= x.endLine && x.startLine <= r[1]!)) return blocked(`line ${x.startLine} is not in an import or a const / let / var declaration (${x.why})`);
  }
  if (touched.length === 0) return blocked("no statement to read");

  const names = [...new Set(touched.flatMap((s) => s.names))];
  const exported = exportedNames(root);
  for (const s of touched) if (s.exported) for (const n of s.names) exported.add(n);
  for (const n of names) if (exported.has(n)) return blocked(`${n} is exported: another file may use it, and that is not followed`);

  const binders = new Set(touched.flatMap((s) => s.binders.map((b) => b.id)));
  const users = new Map<string, UsingFunction>();
  const usedBy = new Map<string, number>(names.map((n) => [n, 0]));
  for (const id of root.descendantsOfType([...USE_NODES])) {
    if (!usedBy.has(id.text) || binders.has(id.id)) continue;
    const line = id.startPosition.row + 1;
    const holders = defs.filter((d) => d.startLine <= line && line <= d.endLine);
    if (holders.length === 0 || !insideFunctionNode(id)) return blocked(`${id.text} is also used outside any function (line ${line}): its value flows to code that is not followed`);
    for (const h of holders) users.set(h.id, { id: h.id, name: h.name, file: h.file });
    usedBy.set(id.text, (usedBy.get(id.text) ?? 0) + 1);
  }
  for (const [n, count] of usedBy) if (count === 0) return blocked(`no function uses ${n}`);
  return { traced: true, names, users: [...users.values()] };
}
