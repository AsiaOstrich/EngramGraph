// SPDX-License-Identifier: MIT
// implements DEC-152 (DEC-152-L1)
/**
 * `egr diff-impact <git-ref>` — which functions did this change touch, did it reach the signature line or only the
 * body, who calls each one directly, and which of them has no test calling it.
 *
 * ## What it does, in order
 *
 * 1. Asks git which lines differ between `<ref>` and the working tree (`git diff -U0`, the NEW side's line numbers), plus
 *    the untracked files git does not diff.
 * 2. Maps each changed file to the graph: through the parse-health manifest, which records every index root and the files
 *    it read (so a path git prints relative to the repository is found under whichever root indexed it, and under the id
 *    the graph gave it).
 * 3. Reads the functions of those files from the graph — `start_line` and `end_line` — and keeps the ones a changed line
 *    falls in. A change that covers the function's FIRST line is a `signature` change; one that only touches later lines
 *    is a `body` change.
 * 4. Reads the direct callers of each from the CALLS edges (never the file→function containment edge, which is not a
 *    call), and says which callers are test code.
 *
 * 5. For the changed lines in no function, `type-member-users.ts` adds the files that mention the type member they are in
 *    (XSPEC-551). Found by name, in a field of its own.
 *
 * ## What it refuses to guess
 *
 * The graph describes the files as they were when they were indexed. A function range from an older version of a file
 * cannot be matched against the line numbers of a newer one, so a file edited AFTER the index (the same mtime rule as
 * `stale-files.ts`) is not analysed: it is named, with the command that fixes it, and the answer is `incomplete` (exit
 * 1). The same goes for a source file the graph does not hold, a deleted file (its functions are gone from a current
 * graph, so who still calls them is not something this command can read), a file that failed to parse, and a function
 * whose row has no end line. Nothing is dropped silently: a list that looks complete and is not is the failure this
 * command exists to avoid.
 *
 * ## Stated limits (they are in the output too)
 *
 * - "Signature" is the definition's FIRST LINE. A change to a later line of a multi-line parameter list counts as a body
 *   change; a function written on one line has its signature and body on that line, so any change to it is `signature`.
 * - Test code is told from non-test code by file path (`isTestPath`: `*_test.go`, `*.test.*`, `*.spec.*`, `test/`,
 *   `tests/`, `__tests__/` ...) plus `examples/` and `benches/` (a caller there exercises the function too). The graph has
 *   no test marker, so the judgment is a guess from the path and the output says so.
 * - Only DIRECT callers are looked at. A function a test reaches through another function has no test caller here.
 * - In a JavaScript / TypeScript test file the callbacks of `it` / `test` / `describe` and their hooks are functions of the
 *   graph (XSPEC-544), so `it("...", () => add(1, 2))` is a test caller of `add`, and a changed line inside one is a change
 *   to that block, not to "no function". An anonymous block elsewhere (RSpec's `it "..." do`) is not seen.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";

import type { GraphConnection } from "../graph-db/connection.js";
import { cleanGitEnv } from "../code-graph/incremental.js";
import { isTestPath } from "../code-graph/explore.js";
import { realPath, toPosixPath } from "../code-graph/path-utils.js";
import { findTypeMemberUsers, formatTypeMemberUsers, type ChangedSource, type TypeMemberUsers } from "./type-member-users.js";
import { MCP_INDEX_ROOT, type ManifestRun, type ParseManifest } from "../code-graph/parse-manifest.js";
import { attemptNote, incompleteNote, staleNote, type IndexHealth } from "../code-graph/index-health.js";
import { indexedElsewhereNote } from "../code-graph/index-state.js";
import { notIndexedNote } from "../code-graph/not-indexed.js";
import { detectLanguage } from "../code-graph/extractor.js";
import { isLanguageAvailable, labelFor } from "../code-graph/grammar-registry.js";
import { TOOLCHAIN_FIX } from "../../language-support.js";

/** Why a command could not run at all (a bad ref, not a git work tree, a graph that cannot answer). Exit 1, no report. */
export class DiffImpactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiffImpactError";
  }
}

export const TEST_JUDGMENT_NOTE =
  "The test judgment is a guess from the file path (test/, tests/, __tests__/, *_test.*, *.test.*, *.spec.*, test_*.py; examples/ and benches/ " +
  "count too) — the graph has no test marker. Only direct callers are looked at, and a call inside an anonymous callback is not in the graph unless the callback is a block of a JavaScript / TypeScript test file (it, test, describe and their hooks).";

export interface DiffCaller {
  id: string;
  name: string;
  file: string;
  line: number | null;
  /** Test code by path (see {@link TEST_JUDGMENT_NOTE}). */
  isTest: boolean;
  /** Confidence of the CALLS edge (a call resolved by name alone is lower than one resolved through an import). */
  confidence: number | null;
}

export interface ChangedFunction {
  id: string;
  name: string;
  file: string;
  startLine: number;
  endLine: number;
  /** `signature`: a changed line covers the first line of the definition. `body`: only later lines changed. */
  change: "signature" | "body";
  signatureChanged: boolean;
  bodyChanged: boolean;
  /** An insertion covers the whole definition: the function is new (or its file is). */
  added: boolean;
  /** This function is itself test code, by path. */
  isTest: boolean;
  callers: DiffCaller[];
  /** At least one direct caller is test code. */
  hasTestCaller: boolean;
}

export type NotAnalysedReason = "stale" | "not-in-graph" | "deleted" | "parse-failed" | "unknown-range";

export interface NotAnalysed {
  file: string;
  reason: NotAnalysedReason;
  /** One line: what is wrong and what to run. */
  detail: string;
}

export interface DiffImpactResult {
  ref: string;
  /** `incomplete`: some changed file could not be analysed (see `notAnalysed`); the list above it is what could be. */
  status: "ok" | "incomplete";
  filesChanged: number;
  functions: ChangedFunction[];
  /** Ids of changed functions that are not test code and have no test caller. */
  untestedFunctions: string[];
  /** Changed lines that belong to no function (top-level code, imports, a class body), per file. */
  outsideFunctions: Array<{ file: string; lines: number[][]; deletedAfter?: number[] }>;
  /** Changed files that are not source code egr indexes, named so they are not mistaken for "analysed, nothing found". */
  ignoredFiles: Array<{ file: string; reason: string }>;
  notAnalysed: NotAnalysed[];
  testJudgment: string;
  /**
   * The files that mention a changed type or type member, found by NAME (XSPEC-551): kept apart from `functions`, whose
   * callers come from the graph. `egr diff-impact` always sets it; {@link diffImpact} alone (what `affected-tests` asks)
   * does not, and reads nothing for it.
   */
  typeMemberUsers?: TypeMemberUsers;
  /** Present when the graph's index health has something to say near this answer (blindspots, files newer than the index). */
  indexHealth?: IndexHealth;
}

interface Hunk {
  /** 1-based first line of the new side; with `newCount` 0 it is the line AFTER WHICH lines were deleted. */
  newStart: number;
  newCount: number;
  oldCount: number;
}

interface ChangedFile {
  path: string;
  status: "modified" | "added" | "deleted";
  hunks: Hunk[];
}

function runGit(top: string, args: string[]): string {
  const r = spawnSync("git", ["--literal-pathspecs", "-C", top, "-c", "core.quotepath=false", ...args], {
    encoding: "utf8",
    env: { ...cleanGitEnv(), GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024 * 1024,
  });
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") throw new DiffImpactError("git could not be run (git not found); diff-impact reads the changed lines from git");
  if (r.error) throw new DiffImpactError(`git ${args[0]} did not finish: ${r.error.message}`);
  if (r.status !== 0) {
    const detail = (r.stderr ?? "").trim().split("\n")[0] ?? "";
    throw new DiffImpactError(`git ${args[0]} failed: ${detail || `exit status ${String(r.status)}`}`);
  }
  return r.stdout;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The hunks of one file's `git diff -U0` output. A hunk header without a count means a count of 1. */
export function parseHunks(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const line of patch.split("\n")) {
    const m = HUNK_HEADER.exec(line);
    if (!m) continue;
    hunks.push({ newStart: Number(m[3]), newCount: m[4] === undefined ? 1 : Number(m[4]), oldCount: m[2] === undefined ? 1 : Number(m[2]) });
  }
  return hunks;
}

/** What git says differs between `ref` and the working tree, one entry per file (renames are a delete and an add). */
function changedFiles(top: string, ref: string, isSource: (path: string) => boolean): ChangedFile[] {
  const names = runGit(top, ["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", ref, "--"]).split("\0");
  const files: ChangedFile[] = [];
  // -z: `<status>\0<path>\0` pairs.
  for (let i = 0; i + 1 < names.length; i += 2) {
    const code = names[i]!;
    const path = names[i + 1]!;
    if (code === "") continue;
    const status = code.startsWith("D") ? "deleted" : code.startsWith("A") ? "added" : "modified";
    let hunks: Hunk[] = [];
    // Only a source file that still exists has lines to match; the rest is named without reading a patch.
    if (status !== "deleted" && isSource(path)) {
      const patch = runGit(top, ["diff", "-U0", "--no-ext-diff", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", ref, "--", path]);
      hunks = parseHunks(patch);
    }
    files.push({ path, status, hunks });
  }
  // Files git does not diff: untracked and not ignored. A new file is entirely new.
  for (const path of runGit(top, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")) {
    if (path === "") continue;
    let hunks: Hunk[] = [];
    if (isSource(path)) {
      try {
        const text = readFileSync(join(top, path), "utf8");
        const count = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
        if (count > 0) hunks = [{ newStart: 1, newCount: count, oldCount: 0 }];
      } catch {
        /* unreadable: the file is named below as changed, without lines */
      }
    }
    files.push({ path, status: "added", hunks });
  }
  return files;
}

export interface Located {
  root: string;
  run: ManifestRun;
  /** The id the graph gave the file (`Function.file`, `Module.id`). */
  id: string;
  failed: boolean;
  abs: string;
}

/** Where a changed file sits in the index: under which root, and the id the graph knows it by. `null` = no run lists it. */
export function locate(manifest: ParseManifest, topReal: string, relPath: string): Located | null {
  const abs = join(topReal, relPath);
  const roots = Object.entries(manifest.runs ?? {})
    .filter(([root]) => root !== MCP_INDEX_ROOT)
    .map(([root, run]) => {
      let real = root;
      try {
        real = realPath(root);
      } catch {
        /* a root that is not on this machine cannot contain the file */
      }
      return { root, real, run };
    })
    // The deepest root first: a nested root is the more specific owner of the file.
    .sort((a, b) => b.real.length - a.real.length);
  for (const { root, real, run } of roots) {
    if (!abs.startsWith(real.endsWith(sep) ? real : real + sep)) continue;
    const rel = toPosixPath(abs.slice(real.length + 1));
    const entry = (run.files ?? []).find((f) => toPosixPath(f.path) === rel);
    if (entry) return { root, run, id: toPosixPath(entry.id ?? entry.path), failed: entry.failed !== undefined, abs };
  }
  return null;
}

const quoteIfSpaced = (p: string): string => (/\s/.test(p) ? `"${p}"` : p);

export interface Definition {
  id: string;
  name: string;
  file: string;
  startLine: number;
  endLine: number;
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

/** Is `file` examples or benchmark code — a caller there exercises the function, as a test does (DEC-152 F4)? */
function isExerciseCode(file: string): boolean {
  return toPosixPath(file)
    .split("/")
    .slice(0, -1)
    .some((seg) => ["examples", "example", "benches", "benchmarks"].includes(seg.toLowerCase()));
}

/**
 * The rows `MATCH (f:Function) ... RETURN f.id, f.name, f.file, f.start_line, f.end_line, f.definition_lines,
 * f.definition_end_lines` as definitions per graph file id, and the names per file whose range is not known (no end
 * line, or lists that do not line up): a guessed range would be a fabricated one. One id with several definitions (an
 * overload) gives one entry per definition.
 */
export function groupDefinitions(rows: ReadonlyArray<Record<string, unknown>>): { definitionsByFile: Map<string, Definition[]>; unknownByFile: Map<string, string[]> } {
  const definitionsByFile = new Map<string, Definition[]>();
  const unknownByFile = new Map<string, string[]>();
  for (const r of rows) {
    const file = String(r.file);
    const id = String(r.id);
    const name = String(r.name);
    const starts = parseLineList(r.startLines);
    const ends = parseLineList(r.endLines);
    const defs: Definition[] = [];
    if (starts && ends && starts.length === ends.length && starts.length > 1) {
      starts.forEach((s, i) => defs.push({ id, name, file, startLine: s, endLine: ends[i]! }));
    } else if (r.startLine != null && r.endLine != null && !starts) {
      defs.push({ id, name, file, startLine: Number(r.startLine), endLine: Number(r.endLine) });
    } else {
      // No end line (a row an older egr wrote and the file was not parsed again since, or one a SCIP overlay filled in), or
      // a list that does not line up: the range is not known, and a guessed range would be a fabricated one.
      const list = unknownByFile.get(file) ?? [];
      list.push(name);
      unknownByFile.set(file, list);
      continue;
    }
    const list = definitionsByFile.get(file) ?? [];
    list.push(...defs);
    definitionsByFile.set(file, list);
  }
  return { definitionsByFile, unknownByFile };
}

export interface DiffImpactOptions {
  /** The directory whose repository is compared (default: the current directory). */
  repoDir?: string;
  /** The extensions egr indexes (`CODE_EXTS`): a changed file outside this list is named as ignored. */
  codeExts: readonly string[];
}

/**
 * The answer to `egr diff-impact <ref>`.
 *
 * Throws {@link DiffImpactError} for what makes an answer impossible (a ref git does not know, not a git work tree, a
 * graph written before `end_line` existed, no parse-health manifest to map files with). Everything else — a file that
 * cannot be judged — comes back inside the result, with `status: "incomplete"`.
 */
export async function diffImpact(conn: GraphConnection, manifest: ParseManifest | null, ref: string, opts: DiffImpactOptions): Promise<DiffImpactResult> {
  return (await matchChanges(conn, manifest, ref, opts)).result;
}

/**
 * {@link diffImpact} plus `typeMemberUsers`: for the changed lines in no function, the files that mention the type member
 * they are in (XSPEC-551). Everything else in the answer is the same object `diffImpact` gives.
 */
export async function diffImpactWithTypeMembers(conn: GraphConnection, manifest: ParseManifest | null, ref: string, opts: DiffImpactOptions): Promise<DiffImpactResult> {
  const { result, top, sources } = await matchChanges(conn, manifest, ref, opts);
  const typeMemberUsers = findTypeMemberUsers(manifest!, {
    top,
    files: sources,
    readOld: (path) => runGit(top, ["cat-file", "blob", `${ref}:${path}`]),
    listSources: () =>
      runGit(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])
        .split("\0")
        .filter((p) => opts.codeExts.some((e) => p.endsWith(e)) && !p.endsWith(".d.ts")),
    isTest: (file) => isTestPath(file) || isExerciseCode(file),
  });
  // The types of a changed file that was not analysed were not looked up at all: that is not "nobody uses them".
  if (result.notAnalysed.length > 0) typeMemberUsers.complete = false;
  return { ...result, typeMemberUsers };
}

/** The answer of {@link diffImpact}, and the changed files it matched with the graph (what the type members are read from). */
async function matchChanges(conn: GraphConnection, manifest: ParseManifest | null, ref: string, opts: DiffImpactOptions): Promise<{ result: DiffImpactResult; top: string; sources: ChangedSource[] }> {
  if (ref === "" || ref.startsWith("-")) throw new DiffImpactError(`diff-impact needs a git ref (got "${ref}")`);
  const repoDir = opts.repoDir ?? process.cwd();

  let top: string;
  try {
    top = runGit(repoDir, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    throw new DiffImpactError(`${repoDir} is not inside a git work tree, so there is no ref to compare with`);
  }
  try {
    runGit(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw new DiffImpactError(`git does not know "${ref}" as a commit in ${top}; give a branch, tag or commit to compare the working tree with`);
  }
  if (!manifest || Object.keys(manifest.runs ?? {}).length === 0) {
    throw new DiffImpactError("this graph has no parse-health manifest beside it, so changed files cannot be matched to what was indexed; run `egr index <dir>` first");
  }
  const topReal = realPath(top);

  // A source file is one egr indexes by extension, or one an index run lists (an extension-less script it recognised by its
  // shebang): the manifest is the authority on what was read, the extension list only on what would be.
  const isSource = (p: string): boolean =>
    (opts.codeExts.some((e) => p.endsWith(e)) && !p.endsWith(".d.ts")) || locate(manifest, topReal, p) !== null;
  const files = changedFiles(top, ref, isSource);

  const notAnalysed: NotAnalysed[] = [];
  const ignoredFiles: Array<{ file: string; reason: string }> = [];
  const toMatch: Array<{ file: ChangedFile; located: Located }> = [];
  for (const f of files) {
    if (!isSource(f.path)) {
      ignoredFiles.push({ file: f.path, reason: `not a source file egr indexes (${extname(f.path) || "no extension"})` });
      continue;
    }
    if (f.status === "deleted") {
      notAnalysed.push({
        file: f.path,
        reason: "deleted",
        detail: `deleted since ${ref}: a current graph no longer holds its functions, so who still calls them is not answered here — check the callers of what it defined with \`egr callers\` on an index of ${ref}`,
      });
      continue;
    }
    const located = locate(manifest, topReal, f.path);
    if (!located) {
      // A language this installation has no grammar for is the likeliest reason a source file is in no index run, and
      // the fix is not an index run: said first, with the language, when that is what the extension says.
      const language = detectLanguage(f.path);
      const missingGrammar = language !== undefined && !isLanguageAvailable(language);
      notAnalysed.push({
        file: f.path,
        reason: "not-in-graph",
        detail: missingGrammar
          ? `a ${labelFor(language)} file, and this installation has no ${labelFor(language)} grammar, so no index run can hold it: ${TOOLCHAIN_FIX}, then \`egr index <dir>\` (see \`egr doctor\`)`
          : "no index run lists this file (new since the index, excluded, an unsupported language, or outside every indexed root); run `egr index <dir> --incremental` on the directory that holds it",
      });
      continue;
    }
    if (located.failed) {
      notAnalysed.push({ file: f.path, reason: "parse-failed", detail: "failed to parse when it was indexed, so the graph holds nothing for it (see `egr blindspots`)" });
      continue;
    }
    const since = Date.parse(located.run.startedAt ?? located.run.indexedAt);
    let mtime = 0;
    try {
      mtime = statSync(located.abs).mtimeMs;
    } catch {
      /* cannot look: not judged stale */
    }
    if (Number.isFinite(since) && mtime > since) {
      notAnalysed.push({
        file: f.path,
        reason: "stale",
        detail: `edited after the graph was indexed, so its function ranges are not its current lines; run \`egr index ${quoteIfSpaced(located.root)} --incremental\` and ask again`,
      });
      continue;
    }
    toMatch.push({ file: f, located });
  }

  // Functions of the files to match. A graph written before `end_line` has no such column and a read-only open does not
  // migrate it: say so, do not answer from rows that cannot be placed.
  const ids = [...new Set(toMatch.map((m) => m.located.id))];
  let rows: Array<Record<string, unknown>> = [];
  if (ids.length > 0) {
    try {
      rows = await conn.query(
        `MATCH (f:Function) WHERE f.file IN $files
         RETURN f.id AS id, f.name AS name, f.file AS file, f.start_line AS startLine, f.end_line AS endLine,
                f.definition_lines AS startLines, f.definition_end_lines AS endLines
         ORDER BY file, startLine, id`,
        { files: ids },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/(Cannot find property|does not have property) (end_line|definition_end_lines)/.test(msg)) {
        throw new DiffImpactError(
          "this graph was indexed by an egr that did not record where a function ends (Function.end_line), and a query does not change the graph; " +
            "run `egr index <dir>` once (it adds the columns and fills them for the files it reads; --clean is not needed and would drop the other roots of a shared graph), then ask again",
        );
      }
      throw err;
    }
  }

  const { definitionsByFile, unknownByFile } = groupDefinitions(rows);

  const functions: ChangedFunction[] = [];
  const outsideFunctions: DiffImpactResult["outsideFunctions"] = [];
  const sources: ChangedSource[] = [];
  const hits: Array<{ def: Definition; signature: boolean; body: boolean; added: boolean }> = [];
  for (const { file, located } of toMatch) {
    const defs = definitionsByFile.get(located.id) ?? [];
    const unknown = unknownByFile.get(located.id);
    if (unknown && unknown.length > 0) {
      notAnalysed.push({
        file: file.path,
        reason: "unknown-range",
        detail: `${unknown.length} function(s) have no recorded end line (${unknown.slice(0, 3).join(", ")}${unknown.length > 3 ? ", …" : ""}), so a changed line cannot be matched to them; run \`egr index ${quoteIfSpaced(located.root)}\` again (a function a SCIP overlay added carries no end line)`,
      });
    }
    const outside: number[][] = [];
    const deletedAfter: number[] = [];
    for (const h of file.hunks) {
      const lo = h.newStart;
      const hi = h.newCount > 0 ? h.newStart + h.newCount - 1 : h.newStart; // a deletion has no new line: its position is `newStart`
      let covered = false;
      for (const d of defs) {
        let signature = false;
        let body = false;
        if (h.newCount > 0) {
          signature = lo <= d.startLine && d.startLine <= hi;
          body = d.endLine > d.startLine && lo <= d.endLine && hi >= d.startLine + 1;
        } else {
          // Lines were deleted between line `newStart` and the next one: inside the function when the first line stays and
          // the last one is still after the gap.
          body = d.startLine <= h.newStart && h.newStart < d.endLine;
        }
        if (!signature && !body) continue;
        covered = true;
        const added = h.oldCount === 0 && h.newCount > 0 && lo <= d.startLine && hi >= d.endLine;
        hits.push({ def: d, signature, body, added });
      }
      if (h.newCount > 0) {
        // The part of the hunk no definition holds.
        let cursor = lo;
        const spans = defs.filter((d) => d.endLine >= lo && d.startLine <= hi).sort((a, b) => a.startLine - b.startLine);
        for (const d of spans) {
          if (d.startLine > cursor) outside.push([cursor, Math.min(d.startLine - 1, hi)]);
          cursor = Math.max(cursor, d.endLine + 1);
        }
        if (cursor <= hi) outside.push([cursor, hi]);
      } else if (!covered) {
        deletedAfter.push(h.newStart);
      }
    }
    const lines = mergeRanges(outside);
    sources.push({ path: file.path, abs: located.abs, status: file.status, hunks: file.hunks, outside: lines, functions: defs });
    if (outside.length > 0 || deletedAfter.length > 0) {
      outsideFunctions.push({
        file: file.path,
        lines,
        ...(deletedAfter.length > 0 ? { deletedAfter } : {}),
      });
    }
  }

  // Merge the hits of one definition (several hunks can land in the same function) and attach the callers.
  const byDef = new Map<string, { def: Definition; signature: boolean; body: boolean; added: boolean }>();
  for (const h of hits) {
    const key = `${h.def.id}\u0000${h.def.startLine}`;
    const cur = byDef.get(key);
    if (cur) {
      cur.signature ||= h.signature;
      cur.body ||= h.body;
      cur.added ||= h.added;
    } else byDef.set(key, { ...h });
  }
  const merged = [...byDef.values()].sort((a, b) => (a.def.file < b.def.file ? -1 : a.def.file > b.def.file ? 1 : a.def.startLine - b.def.startLine));

  const callersById = new Map<string, DiffCaller[]>();
  const changedIds = [...new Set(merged.map((m) => m.def.id))];
  if (changedIds.length > 0) {
    const edges = await conn.query(
      `MATCH (c:Function)-[r:CALLS]->(f:Function)
       WHERE f.id IN $ids AND c.id <> f.id
       RETURN f.id AS target, c.id AS id, c.name AS name, c.file AS file, c.start_line AS line, r.confidence AS confidence
       ORDER BY file, line, id`,
      { ids: changedIds },
    );
    for (const e of edges) {
      const file = String(e.file);
      const list = callersById.get(String(e.target)) ?? [];
      list.push({
        id: String(e.id),
        name: String(e.name),
        file,
        line: e.line == null ? null : Number(e.line),
        isTest: isTestPath(file) || isExerciseCode(file),
        confidence: e.confidence == null ? null : Number(e.confidence),
      });
      callersById.set(String(e.target), list);
    }
  }

  for (const m of merged) {
    const callers = callersById.get(m.def.id) ?? [];
    functions.push({
      id: m.def.id,
      name: m.def.name,
      file: m.def.file,
      startLine: m.def.startLine,
      endLine: m.def.endLine,
      change: m.signature ? "signature" : "body",
      signatureChanged: m.signature,
      bodyChanged: m.body,
      added: m.added,
      isTest: isTestPath(m.def.file),
      callers,
      hasTestCaller: callers.some((c) => c.isTest),
    });
  }
  // `file` above is the graph id of the file; the git path is what a reader types. They are the same string for a single
  // root; with root-qualified ids the graph id is what `egr callers --file` takes, so it is what is reported.
  const untested = [...new Set(functions.filter((f) => !f.isTest && !f.hasTestCaller).map((f) => f.id))];

  const result: DiffImpactResult = {
    ref,
    status: notAnalysed.length > 0 ? "incomplete" : "ok",
    filesChanged: files.length,
    functions,
    untestedFunctions: untested,
    outsideFunctions,
    ignoredFiles,
    notAnalysed,
    testJudgment: TEST_JUDGMENT_NOTE,
  };
  return { result, top: topReal, sources };
}

/** Sorted, with touching and overlapping ranges joined. */
function mergeRanges(ranges: number[][]): number[][] {
  const sorted = ranges.map((r) => [...r]).sort((a, b) => a[0]! - b[0]!);
  const out: number[][] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0]! <= last[1]! + 1) last[1] = Math.max(last[1]!, r[1]!);
    else out.push(r);
  }
  return out;
}

const range = (a: number, b: number): string => (a === b ? `${a}` : `${a}-${b}`);

/** The report as text for a person (the CLI prints it; `--json` prints the result as is). */
export function formatDiffImpact(r: DiffImpactResult): string {
  const lines: string[] = [];
  const fileCount = new Set(r.functions.map((f) => f.file)).size;
  lines.push(
    `diff-impact vs ${r.ref} (working tree): ${r.functions.length} changed function(s) in ${fileCount} file(s); ${r.filesChanged} file(s) differ in all` +
      (r.status === "incomplete" ? ` — INCOMPLETE: ${r.notAnalysed.length} file(s) could not be analysed (listed below)` : ""),
  );
  let currentFile = "";
  for (const f of r.functions) {
    if (f.file !== currentFile) {
      lines.push("", f.file);
      currentFile = f.file;
    }
    const what = f.added
      ? "new function"
      : f.signatureChanged
        ? f.bodyChanged
          ? "signature line changed (and the body)"
          : "signature line changed"
        : "body only";
    lines.push(`  ${f.name} (${f.file}:${range(f.startLine, f.endLine)})  ${what}${f.isTest ? "  [this is test code]" : ""}`);
    if (f.callers.length === 0) lines.push("    direct callers: (none in the graph)");
    else {
      lines.push(`    direct callers (${f.callers.length}):`);
      for (const c of f.callers) lines.push(`      ${c.name} (${c.file}${c.line == null ? "" : `:${c.line}`})${c.isTest ? " [test]" : ""}`);
    }
  }
  if (r.functions.length > 0) {
    const names = r.untestedFunctions.map((id) => r.functions.find((f) => f.id === id)!.name);
    lines.push(
      "",
      r.untestedFunctions.length === 0
        ? "no test caller: (none — every changed function has a test among its direct callers, or is test code)"
        : `no test caller: ${names.join(", ")}`,
    );
  }
  if (r.outsideFunctions.length > 0) {
    lines.push("", "changed lines in no function:");
    for (const o of r.outsideFunctions) {
      const parts = [
        ...(o.lines.length > 0 ? [`line${o.lines.length === 1 && o.lines[0]![0] === o.lines[0]![1] ? "" : "s"} ${o.lines.map(([a, b]) => range(a!, b!)).join(", ")}`] : []),
        ...(o.deletedAfter ? [`lines deleted after line ${o.deletedAfter.join(", ")}`] : []),
      ];
      lines.push(`  ${o.file}: ${parts.join("; ")}`);
    }
  }
  if (r.typeMemberUsers) lines.push(...formatTypeMemberUsers(r.typeMemberUsers, r.ref));
  if (r.notAnalysed.length > 0) {
    lines.push("", "NOT analysed (the list above does not cover these):");
    for (const n of r.notAnalysed) lines.push(`  ${n.file} [${n.reason}] ${n.detail}`);
  }
  if (r.ignoredFiles.length > 0) {
    const shown = r.ignoredFiles.slice(0, 10);
    lines.push("", `not source code, not analysed (${r.ignoredFiles.length}):`);
    for (const i of shown) lines.push(`  ${i.file} — ${i.reason}`);
    if (r.ignoredFiles.length > shown.length) lines.push(`  … and ${r.ignoredFiles.length - shown.length} more (--json lists them all)`);
  }
  const h = r.indexHealth;
  if (h?.unavailable) lines.push("", `⚠ index health unknown: the parse-health manifest could not be read (${h.unavailable}) — this result is unannotated, not verified`);
  else if (h) {
    if (h.staleFiles) lines.push("", staleNote(h));
    if (h.lastIndexAttempts?.length) lines.push(attemptNote(h));
    if (h.notIndexed) lines.push("", notIndexedNote(h.notIndexed));
    if (h.indexedElsewhere) lines.push("", indexedElsewhereNote(h.indexedElsewhere));
    if (h.possiblyIncomplete) lines.push(incompleteNote(h));
  }
  lines.push("", "Signature = the first line of the definition; a change to a later line of a multi-line parameter list counts as body.", r.testJudgment);
  return lines.join("\n");
}
