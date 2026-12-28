// SPDX-License-Identifier: MIT
// implements XSPEC-551 (R1, R2, R3, R4, R5)
/**
 * The files that mention a type, or one member of it, when a change reaches a declaration that is not a function: a
 * property, a field, a constant, an enum value, the header of a class. `egr diff-impact` puts this in its own field
 * (`typeMemberUsers`), next to `functions` and never inside it.
 *
 * ## Why it is a separate field
 *
 * The callers in `functions` come from call edges of the graph. The files here are found BY NAME: the graph holds no
 * "uses this type" relation, so a file that mentions another `Order` is listed too, and a file that reaches a member
 * without ever naming the type is missed. Mixing the two would lower what a caller list can be trusted for.
 *
 * ## What is looked for
 *
 * For every changed line outside a function, the innermost type declaration around it is read from the syntax tree:
 *
 * - a line of a member (property, field, constant, enum value) asks for the files that mention the type name AND the
 *   member name;
 * - a line of the type's own declaration, or one whose member cannot be told, asks for the files that mention the type
 *   name;
 * - a blank line, a comment, a docstring, a line of brackets only and a line of attributes / decorators only ask nothing.
 *
 * It never falls back from a member to "every file that mentions the type": that list is mostly wrong.
 *
 * Lines that are gone are read from the file as it was at the ref, so a deleted or renamed member is asked for by its OLD
 * name. A type that is new, or gone, gets one entry for itself and none per member (the files that mention a member and
 * the type are among the files that mention the type).
 *
 * ## Where it is looked for, and what it costs
 *
 * In the files of the same language family that the index lists, read from disk now, when the question is asked: no graph
 * relation, no column, no work at index time. A change that reaches no type reads no file but the changed ones. Each file
 * is read once, and parsed only when its text holds the names. Only identifiers of the syntax tree count: a name in a
 * comment or a string does not (an expression interpolated in a string does).
 *
 * ## What it refuses to pass off as "nobody uses it"
 *
 * An unsupported language, a file that could not be read, a file whose text holds the names but whose syntax is broken
 * there, and source files of the repository the index does not list are each named in the answer, and `complete` is false.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type Parser from "tree-sitter";

import { detectLanguage } from "../code-graph/extractor.js";
import { isTestPath } from "../code-graph/explore.js";
import { labelFor, parserFor } from "../code-graph/grammar-registry.js";
import { realPath, toPosixPath } from "../code-graph/path-utils.js";
import { MCP_INDEX_ROOT, type ParseManifest } from "../code-graph/parse-manifest.js";
import type { SupportedLanguage } from "../code-graph/types.js";

type Node = Parser.SyntaxNode;

// ---------------------------------------------------------------------------------------------------------------------
// The answer
// ---------------------------------------------------------------------------------------------------------------------

export interface TypeMemberUser {
  /** The file as the graph names it (what `egr callers --file` takes), like `callers[].file`. */
  file: string;
  /** The first line that mentions the member, or the type when `member` is null. */
  line: number;
  /** Test code by path, the same rule as `callers[].isTest`. */
  isTest: boolean;
}

export interface TypeMemberEntry {
  /** The type's own name: what is searched for. */
  type: string;
  /** The name with the types around it (`Outer.Inner`); the same as `type` when it is not nested. */
  typePath: string;
  /** The member, or null for the type itself (its declaration line, or a line whose member cannot be told). */
  member: string | null;
  /** `added` / `removed`: the type or member is not in the file at the ref / not in the file now. */
  change: "changed" | "added" | "removed";
  /** The file that declares it, relative to the repository (as in `outsideFunctions`). */
  file: string;
  /** The changed lines that led here, in the file as it is now. Empty when only deleted lines did. */
  lines: number[][];
  /** The deleted lines that led here, numbered as in the file AT THE REF. Present only when `lines` is empty. */
  oldLines?: number[][];
  /** Every other file that mentions the names. Non-test files first. Never cut. */
  users: TypeMemberUser[];
  /** Files whose text holds the names but whose syntax is broken, so whether they are users could not be told. */
  undetermined?: string[];
}

export type NotTracedReason = "unsupported-language" | "syntax-errors" | "unreadable" | "deleted-function" | "impl-block" | "unnamed-type";

export interface NotTracedLines {
  file: string;
  reason: NotTracedReason;
  /** Lines of the file as it is now. */
  lines?: number[][];
  /** Deleted lines, numbered as in the file at the ref. */
  oldLines?: number[][];
  detail: string;
}

export interface TypeMemberUsers {
  /** How a user is found. Always `name`: nothing here is resolved. */
  match: "name";
  note: string;
  /** False when something below (`notTraced`, `search`, `undetermined`), or a changed file that was not analysed, means a user may be missing for a KNOWN reason. */
  complete: boolean;
  entries: TypeMemberEntry[];
  /** Changed lines no type was looked up for, with why. Not the same as "nobody uses them". */
  notTraced: NotTracedLines[];
  /** Present when files were searched. */
  search?: {
    filesSearched: number;
    /** Files the index lists that could not be read or parsed now. */
    unreadable: Array<{ file: string; reason: string }>;
    /** Source files of these languages in the repository that the index does not list, so they were not searched. */
    notIndexed: { count: number; sample: string[] };
  };
}

export const NAME_MATCH_NOTE =
  "Matched by name, not resolved: a file that mentions another type or member of the same name is listed too, and a file that uses the member without naming the type " +
  "(an inferred type), or through an alias, reflection or a string, is missed. Only files of the same language family that the index lists are searched.";

// ---------------------------------------------------------------------------------------------------------------------
// The languages
// ---------------------------------------------------------------------------------------------------------------------

interface LanguageRules {
  /** Files of one family can name each other's types. */
  family: string;
  /** Node types that declare a type; the name is the `name` field. */
  types: ReadonlySet<string>;
  /** Node types between a type and its members. `parent` is the type of the node above. */
  through: (type: string, parent: string) => boolean;
  /** The member names a node declares; `undefined` when it is not a member, `[]` when it is one with no usable name. */
  members: (node: Node, parent: string) => string[] | undefined;
  /** Node types that are a function of the graph. Inside a type they are members too (for a line the graph did not cover). */
  functions: ReadonlySet<string>;
  /** Comments, attributes, decorators, docstrings: a line made of these asks nothing. */
  ignored: (node: Node, parent: string) => boolean;
  /** Leaf node types that are an identifier. */
  identifiers: ReadonlySet<string>;
}

const set = (...v: string[]): ReadonlySet<string> => new Set(v);
const field = (n: Node, name = "name"): string[] => {
  const t = n.childForFieldName(name)?.text;
  return t ? [t] : [];
};
/** The names of the children of one type (`int a, b` has one declarator per name). */
const childNames = (n: Node, type: string): string[] => n.namedChildren.filter((c) => c.type === type).flatMap((c) => field(c));

/** Go: the name an embedded field or interface gets, which is the name of its type. */
function goTypeName(n: Node | null): string[] {
  if (!n) return [];
  if (n.type === "type_identifier") return [n.text];
  if (n.type === "qualified_type") return field(n);
  if (n.type === "generic_type") return goTypeName(n.childForFieldName("type"));
  return [];
}

/** JavaScript / TypeScript: a member name written as an identifier, or as a string that could have been one. */
function jsName(n: Node | null): string[] {
  if (!n) return [];
  if (n.type === "property_identifier" || n.type === "private_property_identifier") return [n.text];
  if (n.type === "string") {
    const s = n.text.slice(1, -1);
    if (/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(s)) return [s];
  }
  return [];
}

/** Python: the names an assignment binds (`a = b = 1`, `a, b = 1, 2`, `a: int`). */
function pythonNames(n: Node | null): string[] {
  if (n?.type !== "assignment") return [];
  const left = n.childForFieldName("left");
  const names = !left ? [] : left.type === "identifier" ? [left.text] : /^(?:pattern_list|tuple_pattern|list_pattern)$/.test(left.type) ? left.namedChildren.filter((c) => c.type === "identifier").map((c) => c.text) : [];
  return [...names, ...pythonNames(n.childForFieldName("right"))];
}

const TS_THROUGH = set("class_body", "interface_body", "object_type", "enum_body", "type_annotation", "union_type", "intersection_type", "parenthesized_type", "array_type", "readonly_type", "generic_type", "type_arguments");

const ECMASCRIPT: LanguageRules = {
  family: "JavaScript / TypeScript",
  types: set("class_declaration", "abstract_class_declaration", "class", "interface_declaration", "enum_declaration", "type_alias_declaration"),
  through: (t) => TS_THROUGH.has(t),
  members: (n, parent) => {
    switch (n.type) {
      case "field_definition":
        return jsName(n.childForFieldName("property"));
      case "public_field_definition":
      case "property_signature":
      case "method_signature":
      case "abstract_method_signature":
      case "method_definition":
      case "enum_assignment":
        return jsName(n.childForFieldName("name"));
      case "property_identifier":
      case "string":
        return parent === "enum_body" ? jsName(n) : undefined;
      default:
        return undefined;
    }
  },
  functions: set("method_definition", "function_declaration", "generator_function_declaration"),
  ignored: (n) => n.type === "comment" || n.type === "decorator",
  identifiers: set("identifier", "type_identifier", "property_identifier", "private_property_identifier", "shorthand_property_identifier", "shorthand_property_identifier_pattern"),
};

const RULES: Partial<Record<SupportedLanguage, LanguageRules>> = {
  javascript: ECMASCRIPT,
  typescript: ECMASCRIPT,
  tsx: ECMASCRIPT,
  python: {
    family: "Python",
    types: set("class_definition"),
    through: (t) => /^(?:block|if_statement|elif_clause|else_clause|try_statement|except_clause|finally_clause|with_statement|decorated_definition)$/.test(t),
    members: (n) => (n.type === "expression_statement" ? pythonNames(n.firstNamedChild) : n.type === "function_definition" ? field(n) : undefined),
    functions: set("function_definition"),
    // A string alone in a block is a docstring; `pass` and `...` only fill an empty body.
    ignored: (n) =>
      n.type === "comment" ||
      n.type === "decorator" ||
      n.type === "pass_statement" ||
      (n.type === "expression_statement" && n.namedChildCount === 1 && /^(?:string|concatenated_string|ellipsis)$/.test(n.firstNamedChild?.type ?? "")),
    identifiers: set("identifier"),
  },
  go: {
    family: "Go",
    types: set("type_spec", "type_alias"),
    through: (t) => /^(?:struct_type|field_declaration_list|interface_type|pointer_type|slice_type|array_type|map_type)$/.test(t),
    members: (n) => {
      if (n.type === "field_declaration") {
        const names = n.childrenForFieldName("name").filter((c) => c.type === "field_identifier").map((c) => c.text);
        return names.length > 0 ? names : goTypeName(n.childForFieldName("type"));
      }
      if (n.type === "method_elem") return field(n);
      if (n.type === "type_elem") return n.namedChildCount === 1 ? goTypeName(n.firstNamedChild) : [];
      return undefined;
    },
    functions: set("function_declaration", "method_declaration"),
    ignored: (n) => n.type === "comment",
    identifiers: set("identifier", "type_identifier", "field_identifier", "package_identifier"),
  },
  java: {
    family: "Java",
    types: set("class_declaration", "interface_declaration", "enum_declaration", "record_declaration", "annotation_type_declaration"),
    through: (t, parent) => /^(?:class_body|interface_body|enum_body|enum_body_declarations|annotation_type_body)$/.test(t) || (t === "formal_parameters" && parent === "record_declaration"),
    members: (n) => {
      switch (n.type) {
        case "field_declaration":
        case "constant_declaration":
          return childNames(n, "variable_declarator");
        case "enum_constant":
        case "annotation_type_element_declaration":
        case "formal_parameter":
        case "method_declaration":
          return field(n);
        default:
          return undefined;
      }
    },
    functions: set("method_declaration", "constructor_declaration", "compact_constructor_declaration"),
    ignored: (n) => /^(?:line_comment|block_comment|marker_annotation|annotation)$/.test(n.type),
    identifiers: set("identifier", "type_identifier"),
  },
  csharp: {
    family: "C#",
    types: set("class_declaration", "struct_declaration", "interface_declaration", "record_declaration", "enum_declaration", "delegate_declaration"),
    through: (t, parent) => /^(?:declaration_list|enum_member_declaration_list|preproc_if|preproc_elif|preproc_else)$/.test(t) || (t === "parameter_list" && parent === "record_declaration"),
    members: (n) => {
      switch (n.type) {
        case "field_declaration":
        case "event_field_declaration":
          return n.namedChildren.filter((c) => c.type === "variable_declaration").flatMap((c) => childNames(c, "variable_declarator"));
        case "property_declaration":
        case "event_declaration":
        case "enum_member_declaration":
        case "parameter":
        case "method_declaration":
          return field(n);
        default:
          return undefined;
      }
    },
    functions: set("method_declaration", "constructor_declaration", "local_function_statement"),
    ignored: (n, parent) =>
      n.type === "comment" ||
      n.type === "attribute_list" ||
      /^preproc_(?:region|endregion|pragma|nullable|line|warning|error|define|undef)$/.test(n.type) ||
      (/^preproc_(?:if|elif)$/.test(parent) && n.parent?.childForFieldName("condition")?.id === n.id),
    identifiers: set("identifier"),
  },
  rust: {
    family: "Rust",
    // `impl Order { const MAX ... }`: the constants in it are members of `Order`; the block is not the type's declaration.
    types: set("struct_item", "enum_item", "union_item", "trait_item", "type_item", "impl_item"),
    through: (t) => /^(?:field_declaration_list|enum_variant_list|declaration_list)$/.test(t),
    members: (n, parent) => {
      switch (n.type) {
        case "field_declaration":
        case "enum_variant":
        case "const_item":
        case "associated_type":
        case "function_item":
        case "function_signature_item":
          return field(n);
        case "type_item": // an associated type; a `type` anywhere else is a type of its own
          return parent === "declaration_list" ? field(n) : undefined;
        default:
          return undefined;
      }
    },
    functions: set("function_item", "function_signature_item"),
    ignored: (n) => /^(?:line_comment|block_comment|attribute_item|inner_attribute_item)$/.test(n.type),
    identifiers: set("identifier", "type_identifier", "field_identifier", "shorthand_field_identifier"),
  },
  php: {
    family: "PHP",
    types: set("class_declaration", "interface_declaration", "trait_declaration", "enum_declaration"),
    through: (t) => t === "declaration_list" || t === "enum_declaration_list",
    members: (n) => {
      switch (n.type) {
        case "property_declaration": // `$total` is written without the `$` where it is used (`$order->total`)
          return n.namedChildren.filter((c) => c.type === "property_element").flatMap((c) => field(c).map((s) => s.replace(/^\$/, "")));
        case "const_declaration":
          return n.namedChildren.filter((c) => c.type === "const_element").flatMap((c) => (c.firstNamedChild?.type === "name" ? [c.firstNamedChild.text] : []));
        case "enum_case":
        case "method_declaration":
          return field(n);
        default:
          return undefined;
      }
    },
    functions: set("method_declaration", "function_definition"),
    ignored: (n) => n.type === "comment" || n.type === "attribute_list",
    identifiers: set("name"),
  },
};

/** The languages a change to a type is traced in, for messages. */
export const TRACED_LANGUAGES = "TypeScript / JavaScript, Python, Go, Java, C#, Rust and PHP";

// ---------------------------------------------------------------------------------------------------------------------
// Reading one version of a changed file
// ---------------------------------------------------------------------------------------------------------------------

interface TypeRead {
  name: string | null;
  path: string;
  /** A Rust `impl` block. */
  impl: boolean;
  parent: TypeRead | null;
  start: number;
  /** The last line of `class Order` itself: a change up to here is a change to the declaration. */
  declEnd: number;
  end: number;
}

interface MemberRead {
  names: string[];
  type: TypeRead;
  parent: MemberRead | null;
  start: number;
  /** The line its name is on. */
  declEnd: number;
  end: number;
}

interface FunctionRead {
  name: string;
  typePath: string | null;
  start: number;
  end: number;
}

interface FileRead {
  hasError: boolean;
  types: TypeRead[];
  members: MemberRead[];
  functions: FunctionRead[];
  /** Line → it holds something other than comments, attributes and brackets. */
  code: Uint8Array;
  /** Line → the innermost types on it, and the innermost members. */
  typesAt: Array<TypeRead[] | undefined>;
  membersAt: Array<MemberRead[] | undefined>;
}

const firstLine = (n: Node): number => n.startPosition.row + 1;
/** A node that ends at column 0 ends on the line before. */
const lastLine = (n: Node): number => Math.max(firstLine(n), n.endPosition.row + (n.endPosition.column > 0 ? 1 : 0));

function typeNameOf(n: Node): string | null {
  if (n.type === "impl_item") {
    let t = n.childForFieldName("type");
    while (t && t.type !== "type_identifier") t = t.childForFieldName(t.type === "scoped_type_identifier" ? "name" : "type");
    return t?.text ?? null;
  }
  const own = n.childForFieldName("name")?.text;
  if (own) return own;
  // `const Order = class { ... }`
  const p = n.parent;
  return p?.type === "variable_declarator" && p.childForFieldName("name")?.type === "identifier" ? p.childForFieldName("name")!.text : null;
}

/** Put `item` on each of its lines in place of the items it is nested in (items come parents first). */
function paint<T extends { start: number; end: number; parent: T | null }>(at: Array<T[] | undefined>, item: T): void {
  const outer = new Set<T>();
  for (let p = item.parent; p; p = p.parent) outer.add(p);
  for (let l = item.start; l <= item.end; l++) at[l] = [...(at[l] ?? []).filter((x) => !outer.has(x)), item];
}

/** What one version of a file declares, line by line. Throws when the parser does. */
function readFile(source: string, language: SupportedLanguage, rules: LanguageRules): FileRead {
  const root = parserFor(language).parse(source).rootNode;
  const rows = source.split("\n");
  const out: FileRead = { hasError: root.hasError, types: [], members: [], functions: [], code: new Uint8Array(rows.length + 2), typesAt: [], membersAt: [] };
  const mark = (n: Node): void => {
    for (let l = firstLine(n); l <= lastLine(n); l++) if ((rows[l - 1] ?? "").trim() !== "") out.code[l] = 1;
  };
  interface Visit {
    node: Node;
    parent: string;
    type: TypeRead | null;
    member: MemberRead | null;
    /** Still between a type and its members. */
    open: boolean;
  }
  const stack: Visit[] = [{ node: root, parent: "", type: null, member: null, open: false }];
  while (stack.length > 0) {
    const v = stack.pop()!;
    const n = v.node;
    if (rules.ignored(n, v.parent)) continue;
    if (n.childCount === 0 || /string|template|heredoc/.test(n.type)) {
      // An anonymous leaf's type is its text. Brackets and separators alone are not a change to anything.
      if (n.endIndex > n.startIndex && (n.isNamed || !/^(?:[{}()[\];,]+|#\w+)$/.test(n.type))) mark(n);
    }
    let { type, member, open } = v;
    const names = open ? rules.members(n, v.parent) : undefined;
    // `isNamed`: the keyword `class` is a leaf whose type is "class" too.
    const isFunction = n.isNamed && rules.functions.has(n.type);
    if (names !== undefined && type) {
      member = { names, type, parent: member, start: firstLine(n), declEnd: lastLine(n.childForFieldName("name") ?? n.child(0) ?? n), end: lastLine(n) };
      out.members.push(member);
      paint(out.membersAt, member);
      open = !isFunction;
    } else if (n.isNamed && rules.types.has(n.type)) {
      const name = typeNameOf(n);
      const path = [...(type ? [type.path] : []), name ?? "(unnamed)"].join(".");
      type = { name, path, impl: n.type === "impl_item", parent: type, start: firstLine(n), declEnd: lastLine(n.childForFieldName("name") ?? n.child(0) ?? n), end: lastLine(n) };
      out.types.push(type);
      paint(out.typesAt, type);
      member = null;
      open = true;
    } else if (open && !rules.through(n.type, v.parent)) open = false;
    if (isFunction) out.functions.push({ name: n.childForFieldName("name")?.text ?? "(unnamed)", typePath: v.type?.path ?? null, start: firstLine(n), end: lastLine(n) });
    // Reversed, so that the stack pops them in source order (a type before the types after it, parents before children).
    for (let i = n.childCount - 1; i >= 0; i--) {
      const c = n.child(i);
      if (c) stack.push({ node: c, parent: n.type, type, member, open });
    }
  }
  return out;
}

/** What a set of changed lines of one version of a file reaches. */
interface Reached {
  /** key → the type, the member (null = the type itself) and the lines. */
  entries: Map<string, { type: TypeRead; member: string | null; lines: number[] }>;
  implLines: number[];
  unnamedLines: number[];
  /** A line that is neither blank nor comment nor brackets, in a type or not. */
  anyCode: boolean;
}

const keyOf = (path: string, member: string | null): string => `${path}\u0000${member ?? ""}`;

/** `nested: { deep: number }` on one line declares `nested`; only on a line of its own is `deep` what the line declares. */
function declaredOn(m: MemberRead, line: number): MemberRead {
  let found = m;
  for (let p = m.parent; p; p = p.parent) if (p.start <= line && line <= p.declEnd) found = p;
  return found;
}

function reach(read: FileRead, lines: Iterable<number>): Reached {
  const out: Reached = { entries: new Map(), implLines: [], unnamedLines: [], anyCode: false };
  const add = (type: TypeRead, member: string | null, line: number): void => {
    if (type.name === null) {
      out.unnamedLines.push(line);
      return;
    }
    if (type.impl && member === null) {
      out.implLines.push(line);
      return;
    }
    const key = keyOf(type.path, member);
    const e = out.entries.get(key);
    if (e) e.lines.push(line);
    else out.entries.set(key, { type, member, lines: [line] });
  };
  for (const l of lines) {
    if (!read.code[l]) continue;
    out.anyCode = true;
    const owners = read.typesAt[l];
    if (!owners) continue;
    // A type written on one line inside another puts both declarations on the line.
    const declared = new Set<TypeRead>();
    for (const o of owners) for (let t: TypeRead | null = o; t; t = t.parent) if (t.start <= l && l <= t.declEnd) declared.add(t);
    for (const t of declared) add(t, null, l);
    for (const t of owners) {
      if (declared.has(t)) continue;
      const members = new Set((read.membersAt[l] ?? []).filter((m) => m.type === t).map((m) => declaredOn(m, l)));
      if (members.size === 0) add(t, null, l);
      for (const m of members) {
        if (m.names.length === 0) add(t, null, l);
        for (const name of m.names) add(t, name, l);
      }
    }
  }
  return out;
}

const toRanges = (lines: readonly number[]): number[][] => {
  const out: number[][] = [];
  for (const l of [...new Set(lines)].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && last[1] === l - 1) last[1] = l;
    else out.push([l, l]);
  }
  return out;
};

const expand = (ranges: ReadonlyArray<readonly number[]>): number[] => ranges.flatMap(([a, b]) => Array.from({ length: b! - a! + 1 }, (_, i) => a! + i));

// ---------------------------------------------------------------------------------------------------------------------
// From the changed files to the names to look for
// ---------------------------------------------------------------------------------------------------------------------

/** A changed file `diff-impact` could match with the graph, with what it worked out about it. */
export interface ChangedSource {
  /** Relative to the repository. */
  path: string;
  abs: string;
  status: "modified" | "added" | "deleted";
  hunks: ReadonlyArray<{ newStart: number; newCount: number; oldCount: number }>;
  /** The changed lines that are in no function (`outsideFunctions[].lines`). */
  outside: ReadonlyArray<readonly number[]>;
  /** The functions of the file, as the graph holds them. */
  functions: ReadonlyArray<{ startLine: number; endLine: number }>;
}

/**
 * The deleted lines that may have been outside a function, numbered as in the OLD file. `git diff -U0` gives the new
 * side's line numbers; the old ones follow from how much the hunks before added and removed. A hunk strictly inside a
 * function that is still there replaced lines of that function, and is left out.
 */
export function deletedLines(f: Pick<ChangedSource, "hunks" | "functions">): number[][] {
  const out: number[][] = [];
  let shift = 0;
  for (const h of f.hunks) {
    const oldStart = (h.newCount > 0 ? h.newStart : h.newStart + 1) - shift;
    shift += h.newCount - h.oldCount;
    if (h.oldCount === 0) continue;
    const inside = f.functions.some((d) =>
      h.newCount > 0 ? d.startLine < h.newStart && h.newStart + h.newCount - 1 <= d.endLine : d.startLine <= h.newStart && h.newStart < d.endLine,
    );
    if (!inside) out.push([oldStart, oldStart + h.oldCount - 1]);
  }
  return out;
}

interface Wanted {
  entry: TypeMemberEntry;
  family: string;
  declaredIn: string;
}

/** The types and members one changed file's lines reach, and the lines that could not be looked up. */
function wantedOf(f: ChangedSource, language: SupportedLanguage | undefined, readOld: (path: string) => string): { wanted: Wanted[]; notTraced: NotTracedLines[] } {
  const notTraced: NotTracedLines[] = [];
  const wanted: Wanted[] = [];
  const gone = deletedLines(f);
  if (f.outside.length === 0 && gone.length === 0) return { wanted, notTraced };
  const where = (lines: ReadonlyArray<readonly number[]>, oldLines: ReadonlyArray<readonly number[]>): Pick<NotTracedLines, "lines" | "oldLines"> => ({
    ...(lines.length > 0 ? { lines: lines.map((r) => [...r]) } : {}),
    ...(oldLines.length > 0 ? { oldLines: oldLines.map((r) => [...r]) } : {}),
  });
  const rules = language && RULES[language];
  if (!language || !rules) {
    // Only lines the report above calls "in no function" are left unexplained by it.
    const deletedOutside = deletedLines({ hunks: f.hunks.filter((h) => h.newCount === 0), functions: f.functions }).length > 0;
    if (f.outside.length === 0 && !deletedOutside) return { wanted, notTraced };
    notTraced.push({
      file: f.path,
      reason: "unsupported-language",
      ...where(f.outside, f.outside.length === 0 ? gone : []),
      detail: `${language ? labelFor(language) : "this language"} is not supported for this yet (supported: ${TRACED_LANGUAGES}), so who uses a type declared here was not looked for`,
    });
    return { wanted, notTraced };
  }

  let now: FileRead;
  let before: FileRead | null = null;
  try {
    now = readFile(readFileSync(f.abs, "utf8"), language, rules);
  } catch (err) {
    notTraced.push({ file: f.path, reason: "unreadable", ...where(f.outside, gone), detail: `the file could not be read or parsed (${message(err)}), so who uses a type declared here was not looked for` });
    return { wanted, notTraced };
  }
  if (gone.length > 0) {
    try {
      before = readFile(readOld(f.path), language, rules);
    } catch (err) {
      notTraced.push({ file: f.path, reason: "unreadable", ...where([], gone), detail: `the version at the ref could not be read or parsed (${message(err)}), so a type member deleted on these lines is not known` });
    }
  }

  const reachedNow = reach(now, expand(f.outside));
  const goneLines = expand(gone);
  const inFunction = before ? before.functions : [];
  const reachedBefore = before ? reach(before, goneLines.filter((l) => !inFunction.some((d) => d.start <= l && l <= d.end))) : null;

  if ((now.hasError && reachedNow.anyCode) || (before?.hasError && reachedBefore?.anyCode)) {
    notTraced.push({ file: f.path, reason: "syntax-errors", ...where(f.outside, reachedBefore?.anyCode ? gone : []), detail: "the file has syntax the parser could not read, so a type or member on these lines may be missing from the list" });
  }
  // A method deleted from a type is not a member this looks up (its users are callers), and the graph no longer holds it.
  const stillThere = new Set(now.functions.map((d) => keyOf(d.typePath ?? "", d.name)));
  const deletedFunctions = inFunction.filter((d) => d.typePath !== null && !stillThere.has(keyOf(d.typePath, d.name)) && gone.some(([a, b]) => a! <= d.start && d.start <= b!));
  if (deletedFunctions.length > 0) {
    const names = [...new Set(deletedFunctions.map((d) => `${d.typePath}.${d.name}`))];
    notTraced.push({
      file: f.path,
      reason: "deleted-function",
      oldLines: toRanges(deletedFunctions.flatMap((d) => expand([[d.start, d.end]]))),
      detail: `deleted or renamed method(s): ${names.slice(0, 5).join(", ")}${names.length > 5 ? `, … (${names.length} in all)` : ""}; a current graph no longer holds them, so who still calls them was not looked for`,
    });
  }
  const implNow = reachedNow.implLines;
  const implBefore = reachedBefore?.implLines ?? [];
  if (implNow.length + implBefore.length > 0) {
    notTraced.push({ file: f.path, reason: "impl-block", ...where(toRanges(implNow), implNow.length === 0 ? toRanges(implBefore) : []), detail: "the header of an impl block is not the declaration of a type, so who uses the type was not looked for" });
  }
  const unnamedBefore = reachedBefore?.unnamedLines ?? [];
  if (reachedNow.unnamedLines.length + unnamedBefore.length > 0) {
    notTraced.push({ file: f.path, reason: "unnamed-type", ...where(toRanges(reachedNow.unnamedLines), reachedNow.unnamedLines.length === 0 ? toRanges(unnamedBefore) : []), detail: "a type with no name cannot be looked for by name" });
  }

  // Added or removed? From the two versions when the old one was read; otherwise the change only inserted lines, and a
  // thing that is new is one whose every line was inserted.
  const inserted = new Set(expand(f.hunks.filter((h) => h.newCount > 0).map((h) => [h.newStart, h.newStart + h.newCount - 1])));
  const allInserted = (x: { start: number; end: number }): boolean => {
    for (let l = x.start; l <= x.end; l++) if (!inserted.has(l)) return false;
    return true;
  };
  const declares = (read: FileRead, path: string, member: string | null): Array<{ start: number; end: number }> =>
    member === null ? read.types.filter((t) => t.path === path && !t.impl) : read.members.filter((m) => m.type.path === path && m.names.includes(member));
  const changeOf = (path: string, member: string | null): TypeMemberEntry["change"] => {
    const here = declares(now, path, member);
    if (here.length === 0) return "removed";
    if (f.status === "added") return "added";
    if (before) return declares(before, path, member).length === 0 ? "added" : "changed";
    return gone.length === 0 && here.every(allInserted) ? "added" : "changed";
  };

  const keys = new Set([...reachedNow.entries.keys(), ...(reachedBefore?.entries.keys() ?? [])]);
  const entries = new Map<string, TypeMemberEntry>();
  for (const key of keys) {
    const n = reachedNow.entries.get(key);
    const o = reachedBefore?.entries.get(key);
    const { type, member } = (n ?? o)!;
    entries.set(key, {
      type: type.name!,
      typePath: type.path,
      member,
      change: changeOf(type.path, member),
      file: f.path,
      lines: toRanges(n?.lines ?? []),
      ...(n ? {} : { oldLines: toRanges(o!.lines) }),
      users: [],
    });
  }
  for (const e of entries.values()) {
    // A type that is new or gone answers for its members: whoever mentions a member and the type mentions the type.
    const whole = e.member === null ? undefined : entries.get(keyOf(e.typePath, null));
    if (whole && whole.change !== "changed") continue;
    wanted.push({ entry: e, family: rules.family, declaredIn: f.abs });
  }
  return { wanted, notTraced };
}

const message = (err: unknown): string => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return "it is gone from disk";
  return (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 200);
};

// ---------------------------------------------------------------------------------------------------------------------
// Looking for the names
// ---------------------------------------------------------------------------------------------------------------------

const WORD = /[\p{L}\p{N}_]/u;

/** The offsets where `name` stands as a word of its own in the text (comments and strings included). */
function* wordOffsets(source: string, name: string): Generator<number> {
  for (let i = source.indexOf(name); i >= 0; i = source.indexOf(name, i + 1)) {
    if (i > 0 && WORD.test(source[i - 1]!) && WORD.test(name[0]!)) continue;
    const next = source[i + name.length];
    if (next !== undefined && WORD.test(next)) continue;
    yield i;
  }
}

/** One indexed file, read once; parsed the first time a name in its text has to be told from a comment or a string. */
class Candidate {
  private root: Node | null = null;
  private readonly lines = new Map<string, number>();
  constructor(
    private readonly source: string,
    private readonly language: SupportedLanguage,
    private readonly identifiers: ReadonlySet<string>,
  ) {}

  holds(name: string): boolean {
    return !wordOffsets(this.source, name).next().done;
  }

  get hasError(): boolean {
    return this.tree().hasError;
  }

  private tree(): Node {
    return (this.root ??= parserFor(this.language).parse(this.source).rootNode);
  }

  /** The line of the first identifier that is `name`, or 0. */
  lineOf(name: string): number {
    let line = this.lines.get(name);
    if (line === undefined) {
      line = 0;
      for (const i of wordOffsets(this.source, name)) {
        const n = this.tree().descendantForIndex(i, i + name.length - 1);
        if (!this.identifiers.has(n.type) || n.text !== name) continue;
        line = firstLine(n);
        break;
      }
      this.lines.set(name, line);
    }
    return line;
  }
}

interface IndexedFile {
  abs: string;
  id: string;
  language: SupportedLanguage;
}

/** Every file the index lists, once each, with the path it has on disk. */
function indexedFiles(manifest: ParseManifest): IndexedFile[] {
  const byPath = new Map<string, IndexedFile>();
  for (const [root, run] of Object.entries(manifest.runs ?? {})) {
    if (root === MCP_INDEX_ROOT) continue;
    let real = root;
    try {
      real = realPath(root);
    } catch {
      /* the root is not on this machine: its files are then reported as unreadable, one by one */
    }
    for (const f of run.files ?? []) {
      const abs = join(real, f.path);
      if (!byPath.has(abs)) byPath.set(abs, { abs, id: toPosixPath(f.id ?? f.path), language: f.language });
    }
  }
  return [...byPath.values()];
}

export interface TypeMemberContext {
  /** The repository's directory, with symlinks resolved. */
  top: string;
  files: readonly ChangedSource[];
  /** The text of a file at the ref. Throws when git cannot give it. */
  readOld: (path: string) => string;
  /** The source files git knows in the work tree (tracked, and untracked but not ignored), relative to `top`. */
  listSources: () => string[];
  /** Is a caller in this file counted as test code (the rule `callers[].isTest` uses)? */
  isTest?: (file: string) => boolean;
}

const MAX_NOT_INDEXED_SAMPLE = 20;

/** The files that mention each type or member the change reached. Never throws for a file: what cannot be read is named. */
export function findTypeMemberUsers(manifest: ParseManifest, ctx: TypeMemberContext): TypeMemberUsers {
  const result: TypeMemberUsers = { match: "name", note: NAME_MATCH_NOTE, complete: true, entries: [], notTraced: [] };
  if (ctx.files.every((f) => f.outside.length === 0 && deletedLines(f).length === 0)) return result;
  const indexed = indexedFiles(manifest);
  const languageByPath = new Map(indexed.map((f) => [f.abs, f.language]));
  const wanted: Wanted[] = [];
  for (const f of ctx.files) {
    const r = wantedOf(f, languageByPath.get(f.abs) ?? detectLanguage(f.path), ctx.readOld);
    wanted.push(...r.wanted);
    result.notTraced.push(...r.notTraced);
  }
  result.entries = wanted.map((w) => w.entry).sort((a, b) => compare(a.file, b.file) || (a.lines[0]?.[0] ?? a.oldLines![0]![0]!) - (b.lines[0]?.[0] ?? b.oldLines![0]![0]!) || compare(a.typePath, b.typePath) || compare(a.member ?? "", b.member ?? ""));
  if (wanted.length > 0) search(result, wanted, indexed, ctx);
  result.complete =
    result.notTraced.length === 0 && result.entries.every((e) => !e.undetermined) && (result.search === undefined || (result.search.unreadable.length === 0 && result.search.notIndexed.count === 0));
  return result;
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function search(result: TypeMemberUsers, wanted: readonly Wanted[], indexed: readonly IndexedFile[], ctx: TypeMemberContext): void {
  const isTest = ctx.isTest ?? isTestPath;
  const unreadable: Array<{ file: string; reason: string }> = [];
  let filesSearched = 0;
  // By family, then by type name: most files do not mention the type, and are done after one look.
  const byFamily = new Map<string, Map<string, Wanted[]>>();
  for (const w of wanted) {
    const byType = byFamily.get(w.family) ?? new Map<string, Wanted[]>();
    byFamily.set(w.family, byType);
    byType.set(w.entry.type, [...(byType.get(w.entry.type) ?? []), w]);
  }
  for (const f of indexed) {
    const rules = RULES[f.language];
    const byType = rules && byFamily.get(rules.family);
    if (!rules || !byType || [...byType.values()].every((ws) => ws.every((w) => w.declaredIn === f.abs))) continue;
    try {
      const candidate = new Candidate(readFileSync(f.abs, "utf8"), f.language, rules.identifiers);
      for (const [type, ws] of byType) {
        if (!candidate.holds(type)) continue;
        for (const w of ws) {
          const { member } = w.entry;
          if (w.declaredIn === f.abs || (member !== null && !candidate.holds(member))) continue;
          const typeLine = candidate.lineOf(type);
          const line = member === null ? typeLine : candidate.lineOf(member);
          if (typeLine > 0 && line > 0) w.entry.users.push({ file: f.id, line, isTest: isTest(f.id) });
          else if (candidate.hasError) (w.entry.undetermined ??= []).push(f.id);
        }
      }
      filesSearched += 1;
    } catch (err) {
      unreadable.push({ file: f.id, reason: message(err) });
    }
  }
  for (const w of wanted) {
    w.entry.users.sort((a, b) => Number(a.isTest) - Number(b.isTest) || compare(a.file, b.file));
    w.entry.undetermined?.sort();
  }
  const listed = new Set(indexed.map((f) => f.abs));
  const missing = ctx
    .listSources()
    .filter((p) => {
      const language = detectLanguage(p);
      const rules = language && RULES[language];
      const abs = join(ctx.top, p);
      return rules !== undefined && byFamily.has(rules.family) && !listed.has(abs) && existsSync(abs);
    })
    .sort();
  result.search = { filesSearched, unreadable, notIndexed: { count: missing.length, sample: missing.slice(0, MAX_NOT_INDEXED_SAMPLE) } };
}

// ---------------------------------------------------------------------------------------------------------------------
// As text
// ---------------------------------------------------------------------------------------------------------------------

/** How many users of one member the text lists; `--json` has them all. */
export const MAX_USERS_SHOWN = 20;

const rangesText = (ranges: ReadonlyArray<readonly number[]>): string => ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");

/** The section of the text report, as lines. Empty when no changed line had anything to do with a type. */
export function formatTypeMemberUsers(r: TypeMemberUsers, ref: string): string[] {
  const out: string[] = [];
  if (r.entries.length > 0) {
    out.push("", "changed type members, and the files that mention them (matched BY NAME, not by the graph):");
    for (const e of r.entries) {
      const at = e.lines.length > 0 ? `${e.file}:${rangesText(e.lines)}` : `${e.file}, line(s) ${rangesText(e.oldLines ?? [])} at ${ref}`;
      const what = e.change === "changed" ? "" : `  ${e.change}`;
      out.push(`  ${e.member === null ? `${e.typePath} (${at})  the type itself` : `${e.typePath}.${e.member} (${at})`}${what}`);
      const names = e.member === null ? e.type : `${e.type} and ${e.member}`;
      if (e.users.length === 0) out.push(`    no other file searched mentions ${names}`);
      else {
        out.push(`    mentioned in ${e.users.length} other file(s) (${names}):`);
        for (const u of e.users.slice(0, MAX_USERS_SHOWN)) out.push(`      ${u.file}:${u.line}${u.isTest ? " [test]" : ""}`);
        if (e.users.length > MAX_USERS_SHOWN) out.push(`      … and ${e.users.length - MAX_USERS_SHOWN} more (--json lists them all)`);
      }
      if (e.undetermined) out.push(`    ⚠ could not be told for ${e.undetermined.length} file(s) that hold the name(s) and have broken syntax: ${some(e.undetermined)}`);
    }
  }
  if (r.notTraced.length > 0) {
    out.push("", "type members NOT looked up (this does not mean nothing uses them):");
    for (const n of r.notTraced) {
      const at = [...(n.lines ? [`line(s) ${rangesText(n.lines)}`] : []), ...(n.oldLines ? [`deleted line(s) ${rangesText(n.oldLines)} at ${ref}`] : [])].join("; ");
      out.push(`  ${n.file}${at ? `: ${at}` : ""} [${n.reason}] ${n.detail}`);
    }
  }
  const s = r.search;
  if (s && s.unreadable.length > 0) out.push("", `⚠ ${s.unreadable.length} indexed file(s) could not be searched, so a user there is missing above: ${some(s.unreadable.map((u) => `${u.file} — ${u.reason}`))}`);
  if (s && s.notIndexed.count > 0) {
    out.push("", `⚠ ${s.notIndexed.count} source file(s) of the repository are not in the index and were not searched (new since the index, or excluded from it): ${some(s.notIndexed.sample, s.notIndexed.count)}; run \`egr index <dir> --incremental\``);
  }
  if (r.entries.length > 0) out.push("", r.note);
  return out;
}

const some = (items: readonly string[], total = items.length): string => `${items.slice(0, 3).join(", ")}${total > 3 ? ", …" : ""}`;
