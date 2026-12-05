// SPDX-License-Identifier: MIT
// implements XSPEC-544 (R1, R2)
/**
 * The anonymous callbacks of a JavaScript / TypeScript test file, as functions of the call graph.
 *
 * `it("adds", () => { add(1, 2) })` has a function in it that no name is bound to, and the tag queries only capture
 * functions bound to a name, so `add(1, 2)` had no caller and the call was dropped (`extractor.ts` finds no enclosing
 * function). That is what made vitest / jest / mocha tests nearly invisible to `callers`, `explore`'s impact,
 * `diff-impact` and `affected-tests`. Here each such callback becomes a function node of its own (a "test block"), so
 * the calls inside it have a caller.
 *
 * ## What counts as a test block
 *
 * A call to `it` / `test` / `describe` / their hooks (`beforeEach`, `afterEach`, `beforeAll`, `afterAll`, and mocha's
 * `before`, `after`, `context`, `specify`), written bare, with a modifier (`.only`, `.skip`, `.todo`, `.concurrent`,
 * `.sequential`, `.failing`, `.fails`, `.runIf(c)`, `.skipIf(c)`) or as a table (`.each(rows)(title, fn)`, also with a
 * template literal table). Every direct argument of that call that is an arrow function or a function expression is one
 * block. A callback passed by reference (`it("x", runCase)`) is not anonymous and is left to the existing rules.
 * Nested blocks are separate nodes: a call belongs to the innermost block around it (`findEnclosingFunction`, which
 * picks the smallest range), and a named function inside a block keeps its own calls, as before.
 *
 * ## The name
 *
 * `<kind>: <title>` (`it: adds`, `describe: parseConfig`, `beforeEach: <anonymous>@12`), where the title is the first
 * argument when it is a string or a template without substitutions, else `<anonymous>@<line>`. The kind is part of the
 * name on purpose: `describe("parseConfig", ...)` is the commonest title there is, and a node named exactly
 * `parseConfig` would be found by `egr callers parseConfig` as a second definition of that function (the queries
 * match a function by its bare name).
 *
 * ## The id
 *
 * `<file>#test@<line>:<column>` of the callback. Not the title (titles repeat and contain dots, and function ids read
 * their scope from the dots), not only the line (two callbacks can start on one line). A test block is never put in
 * the file's name table, so no call is ever resolved TO one; it only makes calls.
 */

import type Parser from "tree-sitter";

import { lastLineOf } from "./tag-query-engine.js";
import type { QualifiedFunction } from "./tag-query-engine.js";
import type { SupportedLanguage } from "./types.js";

/** The test frameworks' block functions. */
const BLOCK_ROOTS: ReadonlySet<string> = new Set([
  "it",
  "test",
  "describe",
  "beforeEach",
  "afterEach",
  "beforeAll",
  "afterAll",
  // mocha
  "before",
  "after",
  "context",
  "specify",
]);

/** The member names a block function carries between its name and its call: `it.only(...)`, `test.each(rows)(...)`. */
const MODIFIERS: ReadonlySet<string> = new Set(["only", "skip", "todo", "concurrent", "sequential", "failing", "fails", "each", "runIf", "skipIf"]);

/** The grammars whose test files are read: the JavaScript family. */
const LANGUAGES: ReadonlySet<SupportedLanguage> = new Set<SupportedLanguage>(["javascript", "typescript", "tsx"]);

/** Node types of a function written in place (`function_expression` is `function` in older grammars). */
const CALLBACK_TYPES: ReadonlySet<string> = new Set(["arrow_function", "function_expression", "function"]);

/** The longest title kept in a name. */
const MAX_TITLE = 120;

/** Whether the extractor reads this language's test files for blocks. */
export function hasTestBlocks(language: SupportedLanguage): boolean {
  return LANGUAGES.has(language);
}

/**
 * The block function a call's callee names (`it` in `it.only.each(rows)`), or `null` when the callee is anything else
 * (`expect(x).toBe`, `app.get`, `items.each`): the root of the member / call chain must be one of {@link BLOCK_ROOTS}
 * and every member between must be a {@link MODIFIERS} name.
 */
function blockKind(callee: Parser.SyntaxNode): string | null {
  let node: Parser.SyntaxNode | null = callee;
  while (node) {
    if (node.type === "identifier") return BLOCK_ROOTS.has(node.text) ? node.text : null;
    if (node.type === "call_expression") {
      node = node.childForFieldName("function");
    } else if (node.type === "member_expression") {
      const property = node.childForFieldName("property");
      if (!property || !MODIFIERS.has(property.text)) return null;
      node = node.childForFieldName("object");
    } else {
      return null;
    }
  }
  return null;
}

/** The title written as the first argument (a plain string or a template without `${}`), or `null`. */
function titleOf(args: Parser.SyntaxNode): string | null {
  const first = args.namedChild(0);
  if (!first) return null;
  let text: string | null = null;
  if (first.type === "string") text = first.text.slice(1, -1);
  else if (first.type === "template_string" && !first.namedChildren.some((c) => c.type === "template_substitution")) text = first.text.slice(1, -1);
  if (text === null) return null;
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean === "") return null;
  return clean.length > MAX_TITLE ? `${clean.slice(0, MAX_TITLE - 1)}…` : clean;
}

/**
 * The test blocks of one parsed file, as functions. `idPath` is the file's id path (the prefix of every id of the file).
 * Document order.
 */
export function collectTestBlocks(root: Parser.SyntaxNode, idPath: string): QualifiedFunction[] {
  const blocks: QualifiedFunction[] = [];
  for (const call of root.descendantsOfType("call_expression")) {
    const callee = call.childForFieldName("function");
    const args = call.childForFieldName("arguments");
    if (!callee || !args || args.type !== "arguments") continue;
    const kind = blockKind(callee);
    if (kind === null) continue;
    const callbacks = args.namedChildren.filter((a) => CALLBACK_TYPES.has(a.type));
    if (callbacks.length === 0) continue;
    const startLine = call.startPosition.row + 1;
    const title = titleOf(args) ?? `<anonymous>@${startLine}`;
    for (const cb of callbacks) {
      blocks.push({
        id: `${idPath}#test@${cb.startPosition.row + 1}:${cb.startPosition.column + 1}`,
        name: `${kind}: ${title}`,
        startLine,
        endLine: lastLineOf(call),
        node: cb,
        nested: false,
      });
    }
  }
  return blocks;
}
