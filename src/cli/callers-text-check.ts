// SPDX-License-Identifier: MIT
// implements EGR-SPEC-002 (R1)
/**
 * `egr callers <name> --text-check`: the places where the text of an indexed file says `name(` and the graph has no edge
 * for it.
 *
 * `callers` lists what the graph holds. This searches the files themselves for the name, so that a call the index did
 * not link is seen. What it lists is a text match, not a caller: another function of the same name reads the same.
 *
 * ## What is searched
 *
 * The files the parse manifest lists, under each index root, as they are on disk now. A file created since the index,
 * excluded, or of a language egr does not index is not among them.
 *
 * ## What is left out, and what is only counted
 *
 * The search is over the text. The syntax tree is only asked what a match is, and only a certain answer removes it:
 *
 *  - left out: a match in a comment or a string (code inside `${...}` or an f-string is code), the name of a definition
 *    or signature, and a call inside a function the graph already links to the name;
 *  - counted, not listed: a call written on something (`x.name(`, `A::name(`); a call in a file whose own import takes
 *    the name from outside the project (a built-in Node.js module; a Python module no file of the index answers to). A
 *    name from an npm package is listed: egr does not tell a package of the project from one that is not.
 *
 * A file that cannot be classified (no grammar, a parse that throws) lists its matches as they are.
 *
 * Calls under another name (`import { a as b }`), without parentheses, or through a value are not found, nor are Go's
 * `f[int](1)`, TypeScript's `f!()`, type arguments that hold parentheses, and a `(` on the next line.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type Parser from "tree-sitter";

import { collectExtraction } from "../code-graph/extractor.js";
import { extractImportBindings, importBindingsOf, importFamilyOf, type ImportBinding } from "../code-graph/import-bindings.js";
import { buildImportIndex, isImportedFromOutside, isNodeModule, type ImportIndex } from "../code-graph/import-resolve.js";
import { MCP_INDEX_ROOT, type ManifestRun, type ParseManifest } from "../code-graph/parse-manifest.js";
import { parseSource } from "../code-graph/parse-source.js";
import { takenNames } from "../code-graph/reach.js";
import { indexedFileState, indexedSince } from "../code-graph/stale-files.js";
import { callers } from "../code-graph/query.js";
import type { SupportedLanguage } from "../code-graph/types.js";
import type { GraphConnection } from "../graph-db/connection.js";

/** How many matches are listed; the total is always given. */
export const TEXT_MATCH_LIMIT = 20;

export interface TextMatch {
  /** The file as the graph names it. */
  file: string;
  line: number;
  /** The file was changed after the index read it. */
  changedSinceIndex: boolean;
}

export interface TextCheck {
  name: string;
  /** Up to {@link TEXT_MATCH_LIMIT} lines. Text matches, not verified callers. */
  matches: TextMatch[];
  /** How many lines there are in all. */
  total: number;
  notListed: {
    /** Calls written on something: `x.name(`, `A::name(`. */
    onSomething: number;
    /** Calls in a file that imports the name from outside the project. */
    importedFromOutside: number;
    /** Calls in a function that the graph links to another definition of the name than the one asked about. */
    linkedToAnotherDefinition: number;
  };
  searched: {
    files: number;
    changedSinceIndex: number;
    /** Indexed files that are gone. */
    missing: number;
    unreadable: number;
    /** Files with matches that could not be parsed: their lines are listed as they are, comments included. */
    unparsed: number;
    /** Index roots that are not on this machine, so none of their files was searched. */
    rootsNotHere: string[];
  };
}

/** A node in which a name is prose or data: a comment, a string, a regular expression, text between tags. */
const NOT_CODE = /comment|string|heredoc|nowdoc|regex|char_literal|encapsed|^jsx_text$|^text$/;
/** The parent of a definition's or signature's name. */
const DEFINES_NAME = /(?:_declaration|_definition|_signature|_item|_spec|_elem|_function_statement|_function|_function_def)$|^(?:method|singleton_method|function|function_expression)$/;
/** `a::b` as one name: the definition or call it belongs to is further out. */
const QUALIFIED = new Set(["qualified_identifier", "scoped_identifier"]);

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `name(`, also `name?.(` and `name<T>(`, not preceded by more of an identifier. */
function callText(name: string): RegExp {
  return new RegExp(`(?<![\\p{ID_Continue}$])${escape(name)}(?=[ \\t]*(?:\\?\\.)?(?:(?:::)?<[^()\\n;]{0,120}>)?[ \\t]*\\()`, "gu");
}

function ancestorOrSelf(node: Parser.SyntaxNode | null, type: RegExp): Parser.SyntaxNode | undefined {
  for (let n = node; n; n = n.parent) if (type.test(n.type)) return n;
  return undefined;
}

/** True for the name a definition or signature declares, which reads `name(` and calls nothing. */
function isDeclaredName(node: Parser.SyntaxNode): boolean {
  let child = node;
  let parent = node.parent;
  while (parent && QUALIFIED.has(parent.type)) {
    child = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  // C and C++ name a function through its declarator
  if (parent.type === "function_declarator") return parent.childForFieldName("declarator")?.id === child.id;
  if (!DEFINES_NAME.test(parent.type)) return false;
  const named = parent.childForFieldName("name");
  // Kotlin gives a function's name no field
  return named ? named.id === child.id : /^function_declaration$/.test(parent.type) && /identifier$/.test(child.type);
}

/** True when what stands before `at` (spaces and comments aside) makes the call one on something. */
function writtenOnSomething(source: string, root: Parser.SyntaxNode, at: number, language: SupportedLanguage): boolean {
  let i = at;
  for (;;) {
    while (i > 0 && /\s/.test(source[i - 1]!)) i--;
    if (i === 0) return false;
    const comment = ancestorOrSelf(root.descendantForIndex(i - 1, i), /comment/);
    if (!comment || comment.startIndex >= i) break;
    i = comment.startIndex;
  }
  const before = source.slice(Math.max(0, i - 3), i);
  if (before.endsWith("...")) return false; // spread: `...name()`
  if (before.endsWith("..")) return language === "dart"; // a cascade there, a range elsewhere
  return before.endsWith(".") || before.endsWith("->") || before.endsWith("::");
}

/** True when the file also declares the name itself, as a variable, a parameter or a definition. */
function declaresItself(root: Parser.SyntaxNode, source: string, name: string): boolean {
  if (takenNames(root, source).has(name)) return true;
  return root.descendantsOfType(["identifier", "shorthand_property_identifier_pattern"]).some((id) => {
    if (id.text !== name) return false;
    const parent = id.parent;
    if (!parent) return false;
    if (isDeclaredName(id) || /parameter|pattern|catch_clause/.test(parent.type)) return true;
    // `join => ...`, `const join = ...`, `join = ...`, `for (join of ...)`
    const field = parent.type === "arrow_function" ? "parameter" : parent.type === "variable_declarator" ? "name" : /assignment|^for_/.test(parent.type) ? "left" : undefined;
    return field !== undefined && parent.childForFieldName(field)?.id === id.id;
  });
}

/**
 * Whether the file's own import says that a bare `name()` at a site is no function of the project. The file is read for
 * it once, however many matches it has.
 */
function outsideImportsOf(index: () => ImportIndex, language: SupportedLanguage, path: string, tree: Parser.Tree, source: string, name: string): (site: Parser.SyntaxNode) => boolean {
  const family = importFamilyOf(language);
  if (family === undefined) return () => false;
  const root = tree.rootNode;
  // each import statement's bindings of the name, with the function it binds in (Python)
  let imports: Array<{ around: Parser.SyntaxNode | undefined; bindings: ImportBinding[] }> | undefined;
  const read = (): NonNullable<typeof imports> => {
    const all =
      family === "python"
        ? root.descendantsOfType(["import_statement", "import_from_statement"]).map((stmt) => ({ around: ancestorOrSelf(stmt, /^function_definition$/), bindings: importBindingsOf(family, stmt) }))
        : [{ around: undefined, bindings: extractImportBindings(language, root) }];
    const starred = all.some((i) => i.bindings.some((b) => b[0] === "*"));
    const mine = all.map((i) => ({ around: i.around, bindings: i.bindings.filter((b) => b[0] === name) })).filter((i) => i.bindings.length > 0);
    return starred || mine.length === 0 || declaresItself(root, source, name) ? [] : mine;
  };
  return (site) => {
    imports ??= read();
    const bindings = imports.filter((i) => !i.around || (i.around.startIndex <= site.startIndex && site.endIndex <= i.around.endIndex)).flatMap((i) => i.bindings);
    if (bindings.length === 0) return false;
    if (family === "python") return isImportedFromOutside(index(), { path, language, bindings } as never, undefined, name);
    return bindings.every((b) => isNodeModule(index(), b[1]));
  };
}

interface IndexedFile {
  abs: string;
  path: string;
  /** Every id the graph knows the file by (two roots can hold it). */
  ids: string[];
  language: SupportedLanguage;
  since: number;
  root: string;
}

function indexedFiles(manifest: ParseManifest | null): { files: IndexedFile[]; rootsNotHere: string[] } {
  const byAbs = new Map<string, IndexedFile>();
  const rootsNotHere: string[] = [];
  for (const [root, run] of Object.entries(manifest?.runs ?? {}) as Array<[string, ManifestRun]>) {
    if (root === MCP_INDEX_ROOT) continue;
    let here = false;
    try {
      here = statSync(root).isDirectory();
    } catch {
      // another machine's manifest, or a directory that has moved
    }
    if (!here) {
      rootsNotHere.push(root);
      continue;
    }
    for (const f of run.files ?? []) {
      const abs = join(root, f.path);
      const id = f.id ?? f.path;
      const have = byAbs.get(abs);
      if (have) have.ids.push(id);
      else byAbs.set(abs, { abs, path: f.path, ids: [id], language: f.language, since: indexedSince(run), root });
    }
  }
  return { files: [...byAbs.values()], rootsNotHere };
}

/**
 * The text check of `name`. `shown` are the ids `callers` listed for this answer; a function the graph links to the
 * name is no missed call whether or not it is among them.
 */
export async function textCheck(conn: GraphConnection, manifest: ParseManifest | null, name: string, shown: ReadonlySet<string>): Promise<TextCheck> {
  // every definition of the name, one call away: not the `--file` / `--depth` list
  const linked = new Set((await callers(conn, name, 1)).map((c) => c.id));
  const { files, rootsNotHere } = indexedFiles(manifest);
  const result: TextCheck = {
    name,
    matches: [],
    total: 0,
    notListed: { onSomething: 0, importedFromOutside: 0, linkedToAnotherDefinition: 0 },
    searched: { files: 0, changedSinceIndex: 0, missing: 0, unreadable: 0, unparsed: 0, rootsNotHere },
  };
  const found: TextMatch[] = [];
  const indexes = new Map<string, ImportIndex>();
  const indexOf = (root: string) => (): ImportIndex => {
    let ix = indexes.get(root);
    if (!ix) {
      const facts = files.filter((f) => f.root === root).map((f) => ({ path: f.path, language: f.language, fnIds: [] }));
      indexes.set(root, (ix = buildImportIndex(facts as never, root)));
    }
    return ix;
  };

  for (const file of files) {
    const state = indexedFileState(file.abs, file.since);
    if (state === "gone") {
      result.searched.missing++;
      continue;
    }
    let source: string;
    try {
      source = readFileSync(file.abs, "utf8");
    } catch {
      result.searched.unreadable++;
      continue;
    }
    result.searched.files++;
    if (state === "changed") result.searched.changedSinceIndex++;
    if (!source.includes(name)) continue;
    const hits = [...source.matchAll(callText(name))].map((m) => m.index); // the text search
    if (hits.length === 0) continue;

    let tree: Parser.Tree | undefined;
    try {
      tree = parseSource(file.language, source);
    } catch {
      tree = undefined; // list the matches as they are
      result.searched.unparsed++;
    }
    // The functions of the file as it is now, so that lines added since the index do not shift the answer.
    const mine = file.ids.filter((id) => [...linked].some((c) => c.startsWith(`${id}#`)));
    // Without a tree nothing is left out: the matches are listed.
    const functions = (tree ? mine : []).flatMap((id) =>
      collectExtraction(source, { filePath: file.path, idPath: id, language: file.language })
        .functionExtents,
    );

    const fromOutside = tree && outsideImportsOf(indexOf(file.root), file.language, file.path, tree, source, name);
    const listed = new Set<number>();
    let at = 0;
    let line = 1;
    for (const hit of hits) {
      for (; at < hit; at++) if (source.charCodeAt(at) === 10) line++;
      let onSomething = false;
      let outside = false;
      if (tree) {
        const node = tree.rootNode.descendantForIndex(hit, hit + name.length);
        const isName = node.startIndex === hit && node.text === name;
        if (!isName && ancestorOrSelf(node, NOT_CODE)) continue; // a comment or a string
        if (isName && isDeclaredName(node)) continue;
        onSomething = writtenOnSomething(source, tree.rootNode, hit, file.language);
        if (!onSomething) outside = fromOutside!(node);
      }
      const around = functions.filter((f) => f.start <= hit && hit < f.end);
      const smallest = Math.min(...around.map((f) => f.end - f.start));
      const inner = around.filter((f) => f.end - f.start === smallest);
      if (inner.length > 0 && inner.every((f) => linked.has(f.id))) {
        if (!inner.some((f) => shown.has(f.id))) result.notListed.linkedToAnotherDefinition++;
        continue;
      }
      if (onSomething) result.notListed.onSomething++;
      else if (outside) result.notListed.importedFromOutside++;
      else listed.add(line);
    }
    for (const l of listed) {
      const match: TextMatch = { file: file.ids[0]!, line: l, changedSinceIndex: false };
      if (state === "changed") match.changedSinceIndex = true; // the changed-since-index mark
      found.push(match);
    }
  }

  found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
  result.total = found.length;
  result.matches = found.slice(0, TEXT_MATCH_LIMIT);
  return result;
}

/** The section `egr callers --text-check` adds after the answer. */
export function formatTextCheck(check: TextCheck): string {
  const { name, matches, total, notListed, searched } = check;
  const lines = [`text check: lines that say "${name}(" and have no link in the graph. Text matches, NOT verified callers (each can be another thing of the same name):`];
  if (searched.files + searched.missing + searched.unreadable + searched.rootsNotHere.length === 0) lines.push("  nothing was searched: this graph has no list of indexed files; run `egr index <dir>` again");
  else if (searched.files === 0) lines.push("  nothing was searched: no indexed file could be read");
  else if (total === 0) lines.push("  no other line to list in the files searched; that does not show that nothing else calls it");
  for (const m of matches) lines.push(`  ${m.file}:${m.line}${m.changedSinceIndex ? "  [changed since index]" : ""}`);
  if (total > matches.length) lines.push(`  ... ${total} lines in all, ${matches.length} shown`);
  if (notListed.onSomething > 0) lines.push(`  not listed: ${notListed.onSomething} call(s) written on something (x.${name}(, A::${name}()`);
  if (notListed.importedFromOutside > 0) lines.push(`  not listed: ${notListed.importedFromOutside} call(s) in files that import "${name}" from outside the project`);
  if (notListed.linkedToAnotherDefinition > 0) lines.push(`  not listed: ${notListed.linkedToAnotherDefinition} call(s) in functions the graph links to another definition of "${name}"`);
  lines.push(`  searched ${searched.files} indexed file(s), ${searched.changedSinceIndex} of them changed since the index. Not found: files added since, not indexed or excluded; calls under another name or without parentheses.`);
  if (searched.missing > 0) lines.push(`  ${searched.missing} indexed file(s) are gone and were not searched`);
  if (searched.unreadable > 0) lines.push(`  ${searched.unreadable} indexed file(s) could not be read and were not searched`);
  if (searched.unparsed > 0) lines.push(`  ${searched.unparsed} file(s) could not be parsed here: their lines are listed as they are, comments, strings and definitions included`);
  for (const root of searched.rootsNotHere) lines.push(`  index root not on this machine, not searched: ${root}`);
  return lines.join("\n");
}
