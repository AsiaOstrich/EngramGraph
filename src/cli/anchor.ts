// SPDX-License-Identifier: MIT
/**
 * `egr anchor <path>` and `egr anchor --strip <path>` — write what the graph already knows about a definition (who calls
 * it, what it calls) as a comment block directly above it, so a tool that only greps or reads the file sees it without
 * having to ask, and take every block out again byte for byte.
 *
 * ## What is written, and what is not (the graph decides, nothing is invented)
 *
 * One block per definition that has something to say, above the line the graph gives as its start:
 *
 *   in-class:         the class the function sits in, when the id says `<Class>.<name>` AND a Class node of that name exists
 *                     in the file (the id is how the extractor names a method; there is no Class→Function edge to read)
 *   calls:            CALLS edges out of the function            (呼叫, outgoing)
 *   called-by:        CALLS edges into the function              (呼叫, incoming)
 *   file-defines:     DEFINES edges of the file, in the block of the file's FIRST definition   (包含, downward)
 *   file-imports:     IMPORTS edges out of the file, same block                                (匯入, outgoing)
 *   file-imported-by: IMPORTS edges into the file, same block                                  (匯入, incoming)
 *
 * What the graph does NOT hold is not written, and the documentation says so:
 *   - inheritance (繼承): there is no inheritance edge in the schema (CALLS, IMPORTS, DEFINES, IMPLEMENTS, IMPACTS,
 *     SUPERSEDES, RELATES, DECISION_RELATES, REFERENCES) and no `extends` is read at index time. Nothing is guessed from
 *     source text.
 *   - a block above a CLASS: the Class table has no line column, so a class cannot be placed. Only functions are.
 *   - IMPORTS edges are drawn for C/C++ `#include` and shell `source` only (extractor.ts), so for other languages the
 *     two file-imports lines never appear. That is the graph's coverage, not a filter here.
 * A `#test@` block (the anonymous callbacks of `it`/`describe`) is not a definition a person wrote: it gets no block of
 * its own, but a call from one still shows in the `called-by` of the function it tests.
 *
 * ## Why it can be taken out exactly
 *
 * A block is `begin`, 1-6 key lines, `end <hash>`, every line `<indent><comment> ...` and whole lines of their own. The
 * hash is the first 8 hex digits of SHA-256 over the (trimmed) key lines. A line that merely looks like a marker, or a
 * block whose hash or shape is wrong, is not ours and is never removed — a test file that quotes a marker, a user who
 * edited a block. `--strip` reports such lines instead of silently keeping them, because "nothing of ours is left" is
 * what a delivery check wants to know. A verbatim, intact copy of a block IS indistinguishable from ours; that is stated.
 *
 * Bytes are read and written as bytes (a file that is not UTF-8, a BOM, CRLF, a missing final newline and tabs all come
 * back as they were), the end-of-line and indent of a new block are copied from the definition's own line, and before any
 * file is written the same strip is run on the new bytes in memory and must equal the old bytes, or nothing is written.
 *
 * ## What it refuses
 *
 * - A graph that is behind its files, whose last index run did not end well, or that has no manifest: the lines the graph
 *   gives would not be the file's lines. The check is `readIndexHealth` (the one `explore`, `callers` and `diff-impact` use).
 *   Nothing is written; exit status 1.
 * - Writing the files makes the graph "behind" by that same rule (their mtime is newer than the index, and their lines
 *   moved). So a second `egr anchor` needs `egr index <dir> --incremental` in between; it then strips the old blocks,
 *   reads the graph's lines as the lines of the anchored file, and writes the same blocks again.
 * - A definition whose line is inside a string, template literal, heredoc or comment (a comment line there would become
 *   part of it), or whose line does not hold its name, is skipped and listed, never written.
 *
 * ## Writes are all or nothing
 *
 * Every new content is computed first. Writing is in place (mode and ownership kept); a file changed since it was read,
 * a write that fails, or a file that does not read back as written, restores every file already written (bytes and
 * times) and ends with exit status 1 naming them.
 */

import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type Parser from "tree-sitter";

import type { GraphConnection } from "../graph-db/connection.js";
import type { ParseManifest } from "../code-graph/parse-manifest.js";
import { MCP_INDEX_ROOT } from "../code-graph/parse-manifest.js";
import { readIndexHealth, staleNote, attemptNote } from "../code-graph/index-health.js";
import { parseSource } from "../code-graph/parse-source.js";
import { toPosixPath } from "../code-graph/path-utils.js";
import { extractImplementsSpecs } from "../knowledge-graph/linker.js";
import type { SupportedLanguage } from "../code-graph/types.js";
import { escapeControlChars } from "./safe-output.js";
import { SKIP_DIRS } from "./walk.js";

// ── the format ───────────────────────────────────────────────────────────────────────────────────────────────────────

const MARK = "egr:anchor v1";
const KEYS = ["in-class", "calls", "called-by", "file-defines", "file-imports", "file-imported-by"] as const;
type Key = (typeof KEYS)[number];
const MAX_INNER_LINES = KEYS.length;
/** Names listed per line; the rest is a count, so a hub function does not bury the file. */
const MAX_ENTRIES = 8;
/** One name or path, as displayed (longer is cut). */
const MAX_ENTRY_CHARS = 120;

const BEGIN_RE = /^(\/\/|#) egr:anchor v1 begin$/;
const END_RE = /^(\/\/|#) egr:anchor v1 end ([0-9a-f]{8})$/;
const INNER_RE = new RegExp(`^(//|#) (${KEYS.join("|")}): \\S`);
/** A line that claims to be a marker, valid or not (for the strip report). */
const CLAIMS_MARKER_RE = /^(\/\/|#) egr:anchor v1 (begin|end)\b/;

/**
 * The comment leader of each language, or no entry when a comment line cannot be shown to be safe there.
 * PHP is left out on purpose: a `.php` file is HTML with code islands, and a line placed by its line number cannot be
 * proven to sit inside an island. It is named in the output, not skipped silently.
 */
const COMMENT_LEADER: Partial<Record<SupportedLanguage, "//" | "#">> = {
  typescript: "//",
  tsx: "//",
  javascript: "//",
  csharp: "//",
  go: "//",
  java: "//",
  kotlin: "//",
  rust: "//",
  cpp: "//",
  c: "//",
  dart: "//",
  swift: "//",
  python: "#",
  ruby: "#",
  bash: "#",
};

export type Direction = "both" | "called-by";

// ── bytes ↔ lines ────────────────────────────────────────────────────────────────────────────────────────────────────
// A file is handled as a latin1 "binary string" (one char per byte): splitting, joining and comparing then cannot change a
// byte, which decoding as UTF-8 would for a file that is not valid UTF-8.

interface Line {
  /** The line without its end of line. */
  text: string;
  /** `\n`, `\r\n`, or `` for a last line with none. */
  eol: string;
}

const BOM = "\u00ef\u00bb\u00bf";

function splitLines(s: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) !== 10) continue;
    let end = i;
    let eol = "\n";
    if (end > start && s.charCodeAt(end - 1) === 13) {
      end -= 1;
      eol = "\r\n";
    }
    out.push({ text: s.slice(start, end), eol });
    start = i + 1;
  }
  if (start < s.length) out.push({ text: s.slice(start), eol: "" });
  return out;
}

const joinLines = (lines: readonly Line[]): string => lines.map((l) => l.text + l.eol).join("");

/** A JS string as the bytes it is written as (UTF-8), held as a binary string. */
const bin = (s: string): string => Buffer.from(s, "utf8").toString("latin1");
const unbin = (s: string): string => Buffer.from(s, "latin1").toString("utf8");

const hashOf = (innerTrimmed: readonly string[]): string => createHash("sha256").update(Buffer.from(innerTrimmed.join("\n"), "latin1")).digest("hex").slice(0, 8);

// ── finding blocks ───────────────────────────────────────────────────────────────────────────────────────────────────

interface StripScan {
  /** Per line of the input: is it part of one of our blocks. */
  removed: boolean[];
  blocks: number;
  /** 1-based lines (of the file with the intact blocks taken out) that claim to be a marker and are not part of one. */
  lookalikes: number[];
}

/** Which lines of `lines` belong to an intact block of ours. */
function scanBlocks(lines: readonly Line[]): StripScan {
  const removed = new Array<boolean>(lines.length).fill(false);
  let blocks = 0;
  let i = 0;
  while (i < lines.length) {
    const begin = BEGIN_RE.exec(lines[i]!.text.trim());
    if (!begin) {
      i += 1;
      continue;
    }
    const leader = begin[1]!;
    let ok = false;
    let j = i + 1;
    for (; j < lines.length && j <= i + 1 + MAX_INNER_LINES; j++) {
      const t = lines[j]!.text.trim();
      if (BEGIN_RE.test(t)) break; // a later begin: this one never ended
      const end = END_RE.exec(t);
      if (!end) continue;
      const inner = lines.slice(i + 1, j).map((l) => l.text.trim());
      ok =
        end[1] === leader &&
        inner.length >= 1 &&
        inner.length <= MAX_INNER_LINES &&
        inner.every((l) => INNER_RE.exec(l)?.[1] === leader) &&
        hashOf(inner) === end[2];
      break;
    }
    if (ok) {
      for (let k = i; k <= j; k++) removed[k] = true;
      blocks += 1;
      i = j + 1;
    } else {
      i += 1;
    }
  }
  // Numbered in the file as it is once the blocks are out: that is the file the person is left holding.
  const lookalikes: number[] = [];
  let gone = 0;
  lines.forEach((l, k) => {
    if (removed[k]) gone += 1;
    else if (CLAIMS_MARKER_RE.test(l.text.trim())) lookalikes.push(k + 1 - gone);
  });
  return { removed, blocks, lookalikes };
}

/** `content` (file bytes as a binary string) with every intact block taken out. */
export function stripContent(content: string): { content: string; blocks: number; lookalikes: number[] } {
  const bom = content.startsWith(BOM) ? BOM : "";
  const lines = splitLines(bom ? content.slice(BOM.length) : content);
  const scan = scanBlocks(lines);
  if (scan.blocks === 0) return { content, blocks: 0, lookalikes: scan.lookalikes };
  return { content: bom + joinLines(lines.filter((_, k) => !scan.removed[k])), blocks: scan.blocks, lookalikes: scan.lookalikes };
}

// ── text that comes from the project ─────────────────────────────────────────────────────────────────────────────────

/** Characters that end a line comment somewhere, or change how code reads (Trojan Source). Written out, never dropped. */
const LINE_BREAKERS = /[\n\r\t\u2028\u2029\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\\]/g;

/**
 * A name or path from the graph, made safe to put in a line comment: no control character (the terminal rule of
 * safe-output.ts), no line terminator of any language (U+2028 ends a comment in JavaScript), no bidirectional override,
 * no backslash (it continues a comment onto the next line in C). Written the way a person writes it (`\x0a`, `\u2028`).
 */
export function commentSafe(text: string): string {
  // Ours first (it writes the backslash of an escape itself), then the terminal rule, which leaves backslashes alone.
  const base = escapeControlChars(
    text.replace(LINE_BREAKERS, (c) => {
      const n = c.charCodeAt(0);
      return n < 0x100 ? `\\x${n.toString(16).padStart(2, "0")}` : `\\u${n.toString(16).padStart(4, "0")}`;
    }),
  );
  return base.length > MAX_ENTRY_CHARS ? `${base.slice(0, MAX_ENTRY_CHARS - 1)}…` : base;
}

/**
 * The indexer reads every comment for `implements <SPEC-ID>` (extractor.ts: `extractImplementsSpecs`), so a path that
 * holds both words would make our own block create an IMPLEMENTS edge and change the graph. Break the word, using the
 * same function the indexer uses to decide.
 */
function noImplementsEdge(line: string): string {
  if (extractImplementsSpecs(line).length === 0) return line;
  return line
    .replace(/implements/gi, (m) => `${m.slice(0, -1)}\\x${m.charCodeAt(m.length - 1).toString(16)}`)
    .replace(/@spec\b/gi, (m) => `\\x40${m.slice(1)}`);
}

function listLine(key: Key, entries: readonly string[]): string | null {
  if (entries.length === 0) return null;
  const shown = entries.slice(0, MAX_ENTRIES).join(", ");
  const more = entries.length > MAX_ENTRIES ? `, +${entries.length - MAX_ENTRIES} more` : "";
  return noImplementsEdge(`${key}: ${shown}${more}`);
}

// ── what the graph says ──────────────────────────────────────────────────────────────────────────────────────────────

interface FnRow {
  id: string;
  name: string;
  file: string;
  lines: number[];
}

interface Related {
  name: string;
  file: string;
}

interface GraphFacts {
  fns: Map<string, FnRow[]>;
  callsOut: Map<string, Related[]>;
  callsIn: Map<string, Related[]>;
  importsOut: Map<string, string[]>;
  importsIn: Map<string, string[]>;
  classNames: Map<string, Set<string>>;
}

function parseLineList(v: unknown): number[] | null {
  if (typeof v !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(v);
    return Array.isArray(parsed) && parsed.every((n) => typeof n === "number" && Number.isFinite(n)) ? (parsed as number[]) : null;
  } catch {
    return null;
  }
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sortRelated = (list: Related[]): Related[] => list.sort((x, y) => byText(x.file, y.file) || byText(x.name, y.name));

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const l = m.get(k);
  if (l) l.push(v);
  else m.set(k, [v]);
}

function chunks<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function readFacts(conn: GraphConnection, fileIds: readonly string[]): Promise<GraphFacts> {
  const facts: GraphFacts = { fns: new Map(), callsOut: new Map(), callsIn: new Map(), importsOut: new Map(), importsIn: new Map(), classNames: new Map() };
  const seenEdge = new Set<string>();
  for (const files of chunks(fileIds, 200)) {
    let rows: Array<Record<string, unknown>>;
    try {
      rows = await conn.query(`MATCH (f:Function) WHERE f.file IN $files RETURN f.id AS id, f.name AS name, f.file AS file, f.start_line AS startLine, f.definition_lines AS startLines ORDER BY file, startLine, id`, { files });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/(Cannot find property|does not have property) (start_line|definition_lines)/.test(msg)) {
        throw new AnchorError(
          "this graph was indexed by an egr that did not record where each definition starts (Function.definition_lines), and a query does not change the graph; run `egr index <dir>` once, then ask again",
        );
      }
      throw err;
    }
    for (const r of rows) {
      const many = parseLineList(r.startLines);
      const lines = many && many.length > 0 ? many : r.startLine != null ? [Number(r.startLine)] : [];
      push(facts.fns, String(r.file), { id: String(r.id), name: String(r.name), file: String(r.file), lines });
    }
    for (const dir of ["a.file", "b.file"] as const) {
      const edges = await conn.query(
        `MATCH (a:Function)-[c:CALLS]->(b:Function) WHERE ${dir} IN $files
         RETURN a.id AS fromId, a.name AS fromName, a.file AS fromFile, b.id AS toId, b.name AS toName, b.file AS toFile`,
        { files },
      );
      for (const e of edges) {
        const fromId = String(e.fromId);
        const toId = String(e.toId);
        if (fromId === toId || seenEdge.has(`${fromId}\0${toId}`)) continue;
        seenEdge.add(`${fromId}\0${toId}`);
        push(facts.callsOut, fromId, { name: String(e.toName), file: String(e.toFile) });
        push(facts.callsIn, toId, { name: String(e.fromName), file: String(e.fromFile) });
      }
    }
    for (const r of await conn.query(`MATCH (m:Module)-[:IMPORTS]->(n:Module) WHERE m.id IN $files RETURN m.id AS fromId, n.id AS toId`, { files })) push(facts.importsOut, String(r.fromId), String(r.toId));
    for (const r of await conn.query(`MATCH (m:Module)-[:IMPORTS]->(n:Module) WHERE n.id IN $files RETURN m.id AS fromId, n.id AS toId`, { files })) push(facts.importsIn, String(r.toId), String(r.fromId));
    for (const r of await conn.query(`MATCH (c:Class) WHERE c.file IN $files RETURN c.file AS file, c.name AS name`, { files })) {
      const set = facts.classNames.get(String(r.file)) ?? new Set<string>();
      set.add(String(r.name));
      facts.classNames.set(String(r.file), set);
    }
  }
  return facts;
}

/** The inner (key) lines of the block of one definition. `firstOfFile` carries the file's own lines. */
function innerLines(fn: FnRow, facts: GraphFacts, direction: Direction, firstOfFile: boolean): string[] {
  const entry = (r: Related): string => (r.file === fn.file ? commentSafe(r.name) : `${commentSafe(r.name)} (${commentSafe(r.file)})`);
  const out: Array<string | null> = [];
  if (direction === "both") {
    // `<file>#<Class>.<name>`: the class is the part before the last dot, and counts only when the file has that Class node.
    const rest = fn.id.startsWith(`${fn.file}#`) ? fn.id.slice(fn.file.length + 1) : "";
    const parts = rest.split(".");
    const cls = parts.length >= 2 ? parts[parts.length - 2]! : undefined;
    if (cls && facts.classNames.get(fn.file)?.has(cls)) out.push(listLine("in-class", [commentSafe(cls)]));
    out.push(listLine("calls", sortRelated([...(facts.callsOut.get(fn.id) ?? [])]).map(entry)));
  }
  out.push(listLine("called-by", sortRelated([...(facts.callsIn.get(fn.id) ?? [])]).map(entry)));
  if (direction === "both" && firstOfFile) {
    const defines = [...new Set((facts.fns.get(fn.file) ?? []).filter((f) => !isTestBlock(f.id)).map((f) => f.name))].sort(byText).map(commentSafe);
    out.push(listLine("file-defines", defines));
    out.push(listLine("file-imports", [...(facts.importsOut.get(fn.file) ?? [])].sort(byText).map(commentSafe)));
    out.push(listLine("file-imported-by", [...(facts.importsIn.get(fn.file) ?? [])].sort(byText).map(commentSafe)));
  }
  return out.filter((l): l is string => l !== null);
}

const isTestBlock = (id: string): boolean => /#test@\d+:\d+$/.test(id);

/** The whole block, as binary lines with the leader and without indent and end of line. */
function blockLines(leader: string, inner: readonly string[]): string[] {
  const body = inner.map((l) => bin(`${leader} ${l}`));
  return [bin(`${leader} ${MARK} begin`), ...body, bin(`${leader} ${MARK} end `) + hashOf(body.map((l) => l.trim()))];
}

// ── safe places ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Node types inside which the start of a line is text, not code: a comment line put there would become part of the
 * string, the template, the heredoc, the regex or the macro. `template_string`/`template_substitution` and not `template`:
 * a C++ `template <class T>` is code.
 */
const NOT_CODE_TYPE = /string|template_string|template_substitution|template_literal|heredoc|comment|regex|preproc_def|preproc_function_def/i;

/** Between the tags of a JSX element a line is text to be shown, unless it is inside a `{...}` or a tag. */
const JSX_CHILDREN_TYPE = /^(jsx_element|jsx_fragment|jsx_text)$/;

/** True when the first column of 0-based `row` is strictly inside a node that is not code. */
function insideNonCode(root: Parser.SyntaxNode, row: number): boolean {
  let node: Parser.SyntaxNode | null = root.descendantForPosition({ row, column: 0 });
  let innermost = true;
  while (node) {
    const startsBefore = node.startPosition.row < row;
    const endsAfter = node.endPosition.row > row || (node.endPosition.row === row && node.endPosition.column > 0);
    if (startsBefore && endsAfter) {
      if (NOT_CODE_TYPE.test(node.type)) return true;
      if (innermost && JSX_CHILDREN_TYPE.test(node.type)) return true;
      innermost = false;
    }
    node = node.parent;
  }
  return false;
}

/** A comment that is about the line below it and stops working when another comment comes between the two. */
const NEXT_LINE_DIRECTIVE = /^\s*(\/\/|\/\*|#)\s*(eslint-disable-next-line|oxlint-disable-next-line|tslint:disable-next-line|stylelint-disable-next-line|@ts-ignore|@ts-expect-error|prettier-ignore|biome-ignore|deno-lint-ignore|istanbul ignore next|c8 ignore next|v8 ignore next)\b/;

/** The row a block for the definition on `row` goes above: that row, or the first of the directives right above it. */
function blockRow(base: readonly Line[], row: number): number {
  let at = row;
  while (at > 0 && NEXT_LINE_DIRECTIVE.test(base[at - 1]!.text)) at -= 1;
  return at;
}

// ── planning one file ────────────────────────────────────────────────────────────────────────────────────────────────

export type SkipReason = "unsupported-language" | "test-blocks" | "parse-failed" | "symlink" | "not-a-file" | "unreadable" | "no-grammar" | "not-placed" | "unsafe-position";

export interface Skipped {
  file: string;
  /** The definition, when it is one definition and not the whole file that was skipped. */
  definition?: string;
  reason: SkipReason;
  detail: string;
}

interface FilePlan {
  abs: string;
  file: string;
  original: Buffer;
  next: Buffer;
  /** Intact blocks taken out of the file as it was. */
  blocksBefore: number;
  /** Blocks in `next`. */
  blocksAfter: number;
  /** Bytes of the file without any block of ours. */
  baseBytes: number;
  /** Bytes the blocks add, per direction (what the same placement would add in the other mode is `bytesCalledByOnly`). */
  bytesBoth: number;
  bytesCalledByOnly: number;
  definitions: number;
  atime: Date;
  mtime: Date;
  skipped: Skipped[];
}

interface Target {
  abs: string;
  id: string;
  language: SupportedLanguage;
  failed: boolean;
}

/** How many window lines after the graph's line may hold the name (a decorator, a multi-line signature). */
const NAME_WINDOW = 8;

function planFile(t: Target, facts: GraphFacts, direction: Direction): FilePlan | Skipped {
  const file = t.id;
  const skip = (reason: SkipReason, detail: string): Skipped => ({ file, reason, detail });
  const leader = COMMENT_LEADER[t.language];
  if (!leader) return skip("unsupported-language", `${t.language}: no comment line is known to be safe here (PHP is HTML with code islands); the file is left as it is`);
  // The anonymous callbacks of `it` / `describe` / hooks are nodes named by their position (`<file>#test@<line>:<col>`, and
  // `<anonymous>@<line>` in the name): a block above any function of the file would move them, and indexing again would
  // give the graph other ids. The file is left as it is rather than make the graph differ by more than its line numbers.
  if ((facts.fns.get(t.id) ?? []).some((f) => isTestBlock(f.id))) {
    return skip("test-blocks", "it holds test callbacks (it, describe, hooks), whose graph ids are their line and column: a block above a function would rename them on the next index; the file is left as it is");
  }
  if (t.failed) return skip("parse-failed", "failed to parse when it was indexed, so the graph holds nothing for it (see `egr blindspots`)");
  let st;
  try {
    st = lstatSync(t.abs);
  } catch (err) {
    return skip("unreadable", (err as Error).message);
  }
  if (st.isSymbolicLink()) return skip("symlink", "a symbolic link is not written through");
  if (!st.isFile()) return skip("not-a-file", "not a regular file");
  let original: Buffer;
  try {
    original = readFileSync(t.abs);
  } catch (err) {
    return skip("unreadable", (err as Error).message);
  }

  const raw = original.toString("latin1");
  const bom = raw.startsWith(BOM) ? BOM : "";
  const current = splitLines(bom ? raw.slice(BOM.length) : raw);
  const scan = scanBlocks(current);
  // The graph's lines are the lines of the file as it was indexed, which is the file as it is now (the freshness check
  // said so): with our blocks in it when it was indexed anchored. Map them onto the file without blocks.
  const removedBefore: number[] = [];
  let run = 0;
  current.forEach((_, k) => {
    removedBefore.push(run);
    if (scan.removed[k]) run += 1;
  });
  const base = current.filter((_, k) => !scan.removed[k]);
  const baseText = bom + joinLines(base);

  const skipped: Skipped[] = [];
  const placements: Array<{ row: number; fn: FnRow }> = [];
  const defs = (facts.fns.get(t.id) ?? []).filter((f) => !isTestBlock(f.id));
  for (const fn of defs) {
    for (const line of fn.lines) {
      const k = line - 1;
      if (k < 0 || k >= current.length || scan.removed[k]) {
        skipped.push({ file, definition: fn.name, reason: "not-placed", detail: `the graph puts it at line ${line}, which this file does not have as code` });
        continue;
      }
      const row = k - removedBefore[k]!;
      const window = base.slice(row, row + NAME_WINDOW).map((l) => unbin(l.text));
      if (!window.some((l) => l.includes(fn.name))) {
        skipped.push({ file, definition: fn.name, reason: "not-placed", detail: `line ${line} does not hold the name (the graph and the file disagree)` });
        continue;
      }
      placements.push({ row, fn });
    }
  }
  placements.sort((a, b) => a.row - b.row || byText(a.fn.id, b.fn.id));

  let tree: Parser.Tree | null = null;
  if (placements.length > 0) {
    try {
      tree = parseSource(t.language, unbin(baseText));
    } catch (err) {
      return skip("no-grammar", (err as Error).message);
    }
  }

  let fileLinesPlaced = false;
  const insertions = new Map<number, Line[]>();
  let bytesBoth = 0;
  let bytesCalledByOnly = 0;
  let definitions = 0;
  let blocksAfter = 0;
  const seen = new Set<string>();
  for (const { row, fn } of placements) {
    const key = `${row}\0${fn.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const at = blockRow(base, row);
    if (tree && (insideNonCode(tree.rootNode, row) || insideNonCode(tree.rootNode, at))) {
      skipped.push({ file, definition: fn.name, reason: "unsafe-position", detail: "its line starts inside a string, template, heredoc, comment, macro or the text of a JSX element, where a comment line would become part of it" });
      continue;
    }
    const first = !fileLinesPlaced;
    fileLinesPlaced = true;
    const own = base[row]!;
    const indent = /^[ \t]*/.exec(own.text)![0];
    const eol = own.eol || base[row - 1]?.eol || base[row + 1]?.eol || "\n";
    const sizeOf = (inner: string[]): number => (inner.length === 0 ? 0 : blockLines(leader, inner).reduce((n, l) => n + indent.length + l.length + eol.length, 0));
    bytesBoth += sizeOf(innerLines(fn, facts, "both", first));
    bytesCalledByOnly += sizeOf(innerLines(fn, facts, "called-by", first));
    const inner = innerLines(fn, facts, direction, first);
    if (inner.length === 0) continue;
    const lines = blockLines(leader, inner).map((l) => ({ text: indent + l, eol }));
    const list = insertions.get(at) ?? [];
    list.push(...lines);
    insertions.set(at, list);
    definitions += 1;
    blocksAfter += 1;
  }

  const out: Line[] = [];
  base.forEach((l, row) => {
    const add = insertions.get(row);
    if (add) out.push(...add);
    out.push(l);
  });
  const nextText = bom + joinLines(out);
  const next = nextText === raw ? original : Buffer.from(nextText, "latin1");

  // The check that makes the claim: what we are about to write, stripped, is the file without blocks.
  if (stripContent(nextText).content !== baseText) {
    return skip("not-placed", "internal check failed: stripping the new content did not give the file back, so nothing is written for it");
  }
  return { abs: t.abs, file, original, next, blocksBefore: scan.blocks, blocksAfter, baseBytes: baseText.length, bytesBoth, bytesCalledByOnly, definitions, atime: st.atime, mtime: st.mtime, skipped };
}

// ── writing, all or nothing ──────────────────────────────────────────────────────────────────────────────────────────

export class AnchorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnchorError";
  }
}

interface WriteItem {
  abs: string;
  label: string;
  original: Buffer;
  next: Buffer;
  atime: Date;
  mtime: Date;
}

/**
 * Write every item in place, read each back, and on the first failure put back every file already touched (bytes and
 * times). Throws {@link AnchorError} naming what failed, what was restored, and what could not be restored.
 */
function writeAll(items: readonly WriteItem[]): void {
  const touched: WriteItem[] = [];
  const restore = (): { restored: string[]; notRestored: string[] } => {
    const restored: string[] = [];
    const notRestored: string[] = [];
    for (const it of touched) {
      try {
        // A file whose write never started (or failed before changing anything) is as it was: not "put back", not at risk.
        if (readFileSync(it.abs).equals(it.original)) continue;
        writeFileSync(it.abs, it.original);
        utimesSync(it.abs, it.atime, it.mtime);
        restored.push(it.label);
      } catch {
        notRestored.push(it.label);
      }
    }
    return { restored, notRestored };
  };
  for (const it of items) {
    try {
      // Changed since it was read: the plan is about other bytes.
      if (!readFileSync(it.abs).equals(it.original)) throw new Error("the file changed while egr was working");
      touched.push(it);
      writeFileSync(it.abs, it.next);
      if (!readFileSync(it.abs).equals(it.next)) throw new Error("the file does not read back as written");
    } catch (err) {
      const { restored, notRestored } = restore();
      throw new AnchorError(
        `could not write ${it.label}: ${err instanceof Error ? err.message : String(err)}. ` +
          `${restored.length} file(s) put back as they were${restored.length ? ` (${restored.join(", ")})` : ""}` +
          (notRestored.length ? `; COULD NOT put back: ${notRestored.join(", ")} — check them with git or a backup` : "") +
          "; the rest were not touched",
      );
    }
  }
}

// ── `egr anchor <path>` ──────────────────────────────────────────────────────────────────────────────────────────────

export interface AnchorOptions {
  path: string;
  /** The parse-health manifest beside the graph. */
  manifestPath: string;
  manifest: ParseManifest | null;
  direction?: Direction;
  dryRun?: boolean;
}

export interface AnchorResult {
  status: "ok";
  dryRun: boolean;
  target: string;
  direction: Direction;
  filesInGraph: number;
  filesChanged: number;
  /** Blocks in the files after this run (every block of every file that was planned). */
  blocks: number;
  /** Blocks of an earlier run taken out (and written again where the graph still has something to say). */
  blocksReplaced: number;
  definitions: number;
  /** Bytes of the files without any block. */
  sourceBytes: number;
  /** What the blocks of the chosen direction add, over the files without blocks. */
  bytesAdded: number;
  /** What the same placement adds with every relation, and with `called-by` only: the two numbers a threshold is chosen from. */
  bytesAddedBoth: number;
  bytesAddedCalledByOnly: number;
  skipped: Skipped[];
  notices: string[];
}

interface Located {
  abs: string;
  id: string;
  language: SupportedLanguage;
  failed: boolean;
  rootLen: number;
}

function filesUnder(manifest: ParseManifest, targetReal: string): Located[] {
  const found = new Map<string, Located>();
  for (const [root, run] of Object.entries(manifest.runs ?? {})) {
    if (root === MCP_INDEX_ROOT) continue;
    let rootReal: string;
    try {
      rootReal = realpathSync(root);
    } catch {
      continue; // another machine's root
    }
    for (const f of run.files ?? []) {
      const abs = join(rootReal, f.path);
      if (abs !== targetReal && !abs.startsWith(targetReal.endsWith(sep) ? targetReal : targetReal + sep)) continue;
      const prev = found.get(abs);
      // A nested root is the more specific owner of the file.
      if (!prev || rootReal.length > prev.rootLen) found.set(abs, { abs, id: toPosixPath(f.id ?? f.path), language: f.language, failed: f.failed !== undefined, rootLen: rootReal.length });
    }
  }
  return [...found.values()].sort((a, b) => byText(a.abs, b.abs));
}

const quoteIfSpaced = (p: string): string => (/\s/.test(p) ? `"${p}"` : p);

/** Why the graph cannot be trusted for these lines, or null. One list, from the health every query already reads. */
function refusal(manifest: ParseManifest | null, manifestPath: string): string | null {
  if (!manifest || Object.keys(manifest.runs ?? {}).length === 0) {
    return "this graph has no parse-health manifest beside it, so there is no way to tell whether it is current or which files it holds; run `egr index <dir>` first";
  }
  const h = readIndexHealth(manifestPath, []);
  if (h?.unavailable) return `the index health of this graph cannot be read (${h.unavailable}), so it cannot be shown to be current; run \`egr index <dir>\` again`;
  const reasons: string[] = [];
  if (h?.staleFiles) reasons.push(staleNote(h));
  if (h?.lastIndexAttempts?.length) reasons.push(attemptNote(h));
  if (reasons.length === 0) return null;
  return `the graph is not current, so the lines it gives are not the lines of the files:\n${reasons.join("\n")}`;
}

/**
 * `egr anchor <path>`. Reads the graph, writes the files (unless `dryRun`), and answers what it did and what it left out.
 * Throws {@link AnchorError} when it must not write at all (graph behind, no files, a write that failed and was undone).
 */
export async function cmdAnchor(conn: GraphConnection, opts: AnchorOptions): Promise<AnchorResult> {
  const direction = opts.direction ?? "both";
  const refuse = refusal(opts.manifest, opts.manifestPath);
  if (refuse) throw new AnchorError(`anchor refused — ${refuse}\nrun \`egr index <dir> --incremental\`, then \`egr anchor\` again. Nothing was written.`);

  let targetReal: string;
  try {
    targetReal = realpathSync(resolve(opts.path));
  } catch {
    throw new AnchorError(`${opts.path} does not exist`);
  }
  const located = filesUnder(opts.manifest!, targetReal);
  if (located.length === 0) {
    throw new AnchorError(`no indexed file under ${opts.path}: the graph lists none there (a file created after the last index is not in it; run \`egr index ${quoteIfSpaced(opts.path)} --incremental\`)`);
  }

  const facts = await readFacts(conn, located.map((l) => l.id));
  const plans: FilePlan[] = [];
  const skipped: Skipped[] = [];
  for (const l of located) {
    const p = planFile({ abs: l.abs, id: l.id, language: l.language, failed: l.failed }, facts, direction);
    if ("reason" in p) skipped.push(p);
    else {
      plans.push(p);
      skipped.push(...p.skipped);
    }
  }

  const changed = plans.filter((p) => !p.next.equals(p.original));
  if (!opts.dryRun) writeAll(changed.map((p) => ({ abs: p.abs, label: p.file, original: p.original, next: p.next, atime: p.atime, mtime: p.mtime })));

  const sum = (f: (p: FilePlan) => number): number => plans.reduce((n, p) => n + f(p), 0);
  const notices: string[] = [];
  if (changed.length > 0 && !opts.dryRun) {
    notices.push(`${changed.length} file(s) changed, so the graph is now behind them (and its line numbers moved): run \`egr index <dir> --incremental\` before the next \`egr anchor\`, \`diff-impact\` or \`affected-tests\``);
  }
  const health = readIndexHealth(opts.manifestPath, []);
  if (health?.skippedLanguages?.length) {
    notices.push(`files in ${health.skippedLanguages.map((s) => `${s.label} (${s.files})`).join(", ")} are not in the graph (no grammar on the machine that indexed), so they have no block`);
  }
  notices.push("files created after the last index are not in the graph and have no block");
  return {
    status: "ok",
    dryRun: opts.dryRun === true,
    target: opts.path,
    direction,
    filesInGraph: located.length,
    filesChanged: changed.length,
    blocks: sum((p) => p.blocksAfter),
    blocksReplaced: sum((p) => p.blocksBefore),
    definitions: sum((p) => p.definitions),
    sourceBytes: sum((p) => p.baseBytes),
    bytesAdded: direction === "both" ? sum((p) => p.bytesBoth) : sum((p) => p.bytesCalledByOnly),
    bytesAddedBoth: sum((p) => p.bytesBoth),
    bytesAddedCalledByOnly: sum((p) => p.bytesCalledByOnly),
    skipped,
    notices,
  };
}

const MAX_LISTED = 40;

export function formatAnchor(r: AnchorResult): string {
  const lines = [
    `anchor${r.dryRun ? " (dry run: nothing written)" : ""}: ${r.blocks} block(s) for ${r.definitions} definition(s) in ${r.filesChanged} changed file(s) of ${r.filesInGraph} under ${r.target} (direction: ${r.direction})`,
    `  bytes: source ${r.sourceBytes}, blocks add ${r.bytesAdded} (${r.sourceBytes > 0 ? ((100 * r.bytesAdded) / r.sourceBytes).toFixed(1) : "0.0"}%); both directions would add ${r.bytesAddedBoth}, called-by only ${r.bytesAddedCalledByOnly}`,
  ];
  if (r.blocksReplaced > 0) lines.push(`  ${r.blocksReplaced} block(s) of an earlier run were taken out first`);
  if (r.skipped.length > 0) {
    lines.push(`  left alone: ${r.skipped.length}`);
    for (const s of r.skipped.slice(0, MAX_LISTED)) lines.push(`    ${s.file}${s.definition ? ` ${s.definition}` : ""} [${s.reason}]: ${s.detail}`);
    if (r.skipped.length > MAX_LISTED) lines.push(`    … ${r.skipped.length - MAX_LISTED} more (see --json)`);
  }
  for (const n of r.notices) lines.push(`  note: ${n}`);
  return lines.join("\n");
}

// ── `egr anchor --strip <path>` ──────────────────────────────────────────────────────────────────────────────────────

export interface StripResult {
  status: "ok";
  dryRun: boolean;
  target: string;
  filesScanned: number;
  filesChanged: number;
  blocksRemoved: number;
  bytesRemoved: number;
  /** Lines that claim to be a marker and were NOT removed (not an intact block), per file. They are what a delivery check looks for. */
  lookalikes: Array<{ file: string; line: number }>;
  skipped: Skipped[];
}

function listCandidates(target: string, codeExts: readonly string[]): { files: string[]; skipped: Skipped[] } {
  const files: string[] = [];
  const skipped: Skipped[] = [];
  const visit = (p: string): void => {
    let st;
    try {
      st = lstatSync(p);
    } catch (err) {
      skipped.push({ file: p, reason: "unreadable", detail: (err as Error).message });
      return;
    }
    if (st.isSymbolicLink()) {
      skipped.push({ file: p, reason: "symlink", detail: "a symbolic link is not followed" });
      return;
    }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(basename(p))) return;
      let names: string[];
      try {
        names = readdirSync(p).sort(byText);
      } catch (err) {
        skipped.push({ file: p, reason: "unreadable", detail: (err as Error).message });
        return;
      }
      for (const n of names) visit(join(p, n));
      return;
    }
    if (!st.isFile()) return;
    const lower = p.toLowerCase();
    if (codeExts.some((e) => lower.endsWith(e)) || !/\.[^./\\]+$/.test(basename(p))) files.push(p);
  };
  visit(target);
  return { files, skipped };
}

/**
 * `egr anchor --strip <path>`: take out every intact block of ours under `path` (a file or a directory). Needs no graph.
 * `codeExts` are the extensions egr indexes; an extension-less file is looked at too (a shell script has none).
 */
export function cmdAnchorStrip(opts: { path: string; codeExts: readonly string[]; dryRun?: boolean }): StripResult {
  let targetReal: string;
  try {
    targetReal = realpathSync(resolve(opts.path));
  } catch {
    throw new AnchorError(`${opts.path} does not exist`);
  }
  const { files, skipped } = listCandidates(targetReal, opts.codeExts);
  const items: WriteItem[] = [];
  const lookalikes: StripResult["lookalikes"] = [];
  let blocksRemoved = 0;
  let bytesRemoved = 0;
  let scanned = 0;
  for (const abs of files) {
    let original: Buffer;
    let st;
    try {
      original = readFileSync(abs);
      st = statSync(abs);
    } catch (err) {
      skipped.push({ file: abs, reason: "unreadable", detail: (err as Error).message });
      continue;
    }
    scanned += 1;
    if (!original.includes("egr:anchor")) continue;
    const r = stripContent(original.toString("latin1"));
    const label = toPosixPath(abs.startsWith(targetReal + sep) ? abs.slice(targetReal.length + 1) : abs);
    for (const line of r.lookalikes) lookalikes.push({ file: label, line });
    if (r.blocks === 0) continue;
    const next = Buffer.from(r.content, "latin1");
    blocksRemoved += r.blocks;
    bytesRemoved += original.length - next.length;
    items.push({ abs, label, original, next, atime: st.atime, mtime: st.mtime });
  }
  if (!opts.dryRun) writeAll(items);
  return { status: "ok", dryRun: opts.dryRun === true, target: opts.path, filesScanned: scanned, filesChanged: items.length, blocksRemoved, bytesRemoved, lookalikes, skipped };
}

export function formatStrip(r: StripResult): string {
  const lines = [`strip${r.dryRun ? " (dry run: nothing written)" : ""}: ${r.blocksRemoved} block(s) removed from ${r.filesChanged} file(s) of ${r.filesScanned} scanned under ${r.target} (${r.bytesRemoved} bytes)`];
  if (r.lookalikes.length > 0) {
    lines.push(`  ${r.lookalikes.length} line(s) look like a marker but are not an intact block of ours, so they were NOT removed:`);
    for (const l of r.lookalikes.slice(0, MAX_LISTED)) lines.push(`    ${l.file}:${l.line}`);
    if (r.lookalikes.length > MAX_LISTED) lines.push(`    … ${r.lookalikes.length - MAX_LISTED} more (see --json)`);
  }
  if (r.skipped.length > 0) {
    lines.push(`  not looked at: ${r.skipped.length}`);
    for (const s of r.skipped.slice(0, MAX_LISTED)) lines.push(`    ${s.file} [${s.reason}]: ${s.detail}`);
  }
  return lines.join("\n");
}
