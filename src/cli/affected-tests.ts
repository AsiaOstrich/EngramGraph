// SPDX-License-Identifier: MIT
// implements XSPEC-541 (R1, R2, R3), XSPEC-545 (R1, R2)
/**
 * `egr affected-tests <git-ref>` — the test files that reach what the working tree changed since `<git-ref>`, and
 * whether that list may stand in for the whole suite.
 *
 * ## What it does, in order
 *
 * 1. Asks `diff-impact` (the same command, the same rules) which functions the change touched. Everything it refuses to
 *    guess stays refused: a file edited after the index, a file the graph does not hold, a deleted one, and so on.
 * 2. For each changed function, walks up the call edges with {@link callerClosure} through up to `--depth` calls
 *    (default {@link DEFAULT_AFFECTED_DEPTH}, which is also the most; a chain longer than that ends in `walk-truncated`), and
 *    keeps the functions in test files. The same functions answer as in `explore`'s `impact` ({@link testsReaching}, default depth 3); this walk
 *    goes level by level so that a deep chain does not enumerate paths, and says when `--depth` cut it short.
 * 3. Groups them by test file: each file says which changed function it reaches, in how many calls, and through which
 *    of its test functions. A changed file that is itself a test file is listed as such.
 * 4. Says whether the list may stand in for the suite (`narrowed`), with EVERY reason it may not.
 *
 * ## When the list may not stand in for the suite (`narrowed: false`)
 *
 * Any one of these, each named in `reasons`:
 * - `untested-function`: a changed function that is not test code, and no test reaches it within the depth.
 * - `non-source-file`: a changed file egr does not index — configuration, dependencies, documents, prompts. What it
 *   changes is not in the call graph, so no list drawn from the call graph covers it. Except (XSPEC-545 R2): a file
 *   that looks like a document (`.md`, `.txt`, an image, `LICENSE` ...), that no test source and no source file of the
 *   program mentions by file name or by its folder's path, and that is not a fixture, a translation, a configuration
 *   or dependency file, a dot-file or a file in a test directory, is no reason (`non-source-mentions.ts` says what is
 *   read, how it is matched and what it cannot see).
 * - `outside-function`: a changed line that belongs to no function (top-level code, an import, a constant). Except
 *   (XSPEC-545 R1, JavaScript / TypeScript / TSX only; every other language keeps this reason): a changed import or
 *   top-level `const` / `let` / `var` whose names are not exported is traced to the functions of the same file that use
 *   them (`top-level-uses.ts`), those count as changed functions, and the line is no reason when every one of them is
 *   reached by a test (or is test code). Top-level code that runs (`init()`, an initializer with a call), an exported
 *   name (`export const`, `export { X }`, `module.exports`), a name no function uses, a use outside every function, a
 *   deleted line and a file that does not parse are not traced: the reason stays. Following another file's use of the
 *   name is not done.
 * - `not-analysed`: a changed source file diff-impact could not analyse (see its `notAnalysed`).
 * - What the call graph does not hold, found from the functions the walk met (the changed ones and every caller found),
 *   see {@link unseenCallReasons}: `ambiguous-call-sites` (the name is carried by several functions, so calls to it from
 *   files that define none of them were skipped at index time), `top-level-call-sites` (a call to the name sits in no
 *   function, so it has no caller node), `walk-truncated` (`--depth` stopped the walk with callers left) and
 *   `call-sites-not-recorded` (the index has no record of what it could not link: run `egr index <dir>` again, with or
 *   without `--incremental`; an index built only through MCP `index_code` needs one CLI run). Found in the
 *   merged pull requests #3359 and #4417 of gin-gonic/gin, where `narrowed: true` listed one test file and a second one failed.
 *
 * A changed function that shares its name with another function of the same file (two classes with a `run` method)
 * counts as reached by no test: the walk asks the call edges by name and file, so the tests it finds cannot be told
 * apart between the two. They are still listed.
 *
 * The graph's own files (the database and the files beside it named after it, and anything under an `.engram`
 * directory, which `egr index` never reads) are not changes to the code. With the default graph location they sit in
 * the work tree, untracked, and would otherwise make every answer `non-source-file`. They are named in
 * `graphFilesIgnored`, not dropped silently.
 *
 * ## Stated limits (in the output too)
 *
 * The call graph does not see a test that reaches the code through an HTTP route, a dynamic import, a mock or reflection,
 * or through an anonymous callback or block outside JavaScript / TypeScript test files (RSpec's `it "..." do`); tests are told by
 * file path. (In a JavaScript / TypeScript test file the callbacks of `it` / `test` / `describe` and their hooks are
 * functions of the graph, XSPEC-544, so a call inside `it("...", () => ...)` has a caller.) A missed test is a
 * bug let through, so even `narrowed: true` is "run these first": the accuracy of this list has not been measured yet
 * (XSPEC-541 R4), and nothing here says the other tests may be skipped.
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import type { GraphConnection } from "../graph-db/connection.js";
import { isTestPath, type ReachingCaller } from "../code-graph/explore.js";
import { callers } from "../code-graph/query.js";
import { CALL_RULES, MCP_INDEX_ROOT } from "../code-graph/parse-manifest.js";
import type { DroppedCalls } from "../code-graph/extractor.js";
import { cleanGitEnv } from "../code-graph/incremental.js";
import { toPosixPath } from "../code-graph/path-utils.js";
import type { ParseManifest } from "../code-graph/parse-manifest.js";
import { attemptNote, incompleteNote, staleNote, type IndexHealth } from "../code-graph/index-health.js";
import { diffImpact, groupDefinitions, locate, type DiffImpactResult } from "./diff-impact.js";
import { clearableNonSourceFiles } from "./non-source-mentions.js";
import { isTraceableFile, traceOutsideLines, type UsingFunction } from "./top-level-uses.js";

/** The most calls `--depth` may ask for: the call walk ({@link testsReaching}, through `callers`) goes no further. */
export const MAX_AFFECTED_DEPTH = 10;

/**
 * The calls `--depth` defaults to: the most it may be. A list that stops at 3 calls says "no test beyond" about a graph
 * it did not read, so the walk goes as far as it may by default, and `narrowed` is `false` (`walk-truncated`) when the
 * depth cuts it short, which for a chain longer than this is the case whatever `--depth` is.
 */
export const DEFAULT_AFFECTED_DEPTH = MAX_AFFECTED_DEPTH;

export const AFFECTED_TESTS_NOTE =
  "Run these first. The accuracy of this list has not been measured yet: do not skip the other tests on the strength of it. " +
  "The call graph does not see a test that reaches the code through an HTTP route, a dynamic import, a mock or reflection, " +
  "or through an anonymous callback or block outside JavaScript and TypeScript test files (RSpec's it \"...\" do); tests are told by file path.";

/** One changed function a test file reaches. */
export interface AffectedReach {
  function: string;
  functionId: string;
  /** The graph's file of the changed function. */
  functionFile: string;
  /** The fewest calls from a test function of this file to the changed function (`1` = calls it directly). */
  hops: number;
  /** The test functions of this file that reach it in `hops` calls. */
  via: string[];
}

export interface AffectedTestFile {
  /** The test file, as the graph stores it (relative to the directory given to `egr index`). */
  file: string;
  /** This file is itself one of the changed files. */
  changed: boolean;
  /** The changed functions it reaches, fewest calls first. Empty for a changed test file that reaches none. */
  reaches: AffectedReach[];
}

export type NarrowReasonKind =
  | "untested-function"
  | "non-source-file"
  | "outside-function"
  | "not-analysed"
  | "ambiguous-call-sites"
  | "top-level-call-sites"
  | "walk-truncated"
  | "call-sites-not-recorded";

export interface NarrowReason {
  kind: NarrowReasonKind;
  file: string;
  /** For `untested-function`: the changed function no test reaches. */
  function?: string;
  detail: string;
}

export interface AffectedTestsResult {
  ref: string;
  depth: number;
  /** `true`: no reason below; the list covers every change the call graph can see. Still "run these first" (see `note`). */
  narrowed: boolean;
  /** Every reason the list may not stand in for the suite. Empty when `narrowed`. */
  reasons: NarrowReason[];
  tests: AffectedTestFile[];
  /** Changed files diff-impact refused because they were edited after the index; the CLI exits 1 for them. */
  stale: string[];
  /** Changed (usually untracked) files that belong to the graph itself, not to the code: not counted as changes. */
  graphFilesIgnored: string[];
  note: string;
  testJudgment: string;
  indexHealth?: IndexHealth;
}

export interface AffectedTestsOptions {
  repoDir?: string;
  codeExts: readonly string[];
  depth?: number;
  /** The graph database file. It and the files beside it named after it are not changes to the code. */
  graphPath?: string;
}

const range = (a: number, b: number): string => (a === b ? `${a}` : `${a}-${b}`);

/**
 * Every reason the list may not stand in for the suite, from diff-impact's answer and the walk. One rule per
 * {@link NarrowReasonKind}, each on its own line so it can be read (and cut) alone.
 */
export function narrowReasons(
  d: DiffImpactResult,
  reached: ReadonlySet<string>,
  sharedName: ReadonlySet<string> = new Set(),
  /** The `outsideFunctions` entries of `d` traced to functions that are all reached (XSPEC-545 R1): no reason for them. */
  clearedOutside: ReadonlySet<DiffImpactResult["outsideFunctions"][number]> = new Set(),
  /** The `ignoredFiles` of `d` that are certain to have nothing to do with a test (XSPEC-545 R2), by path: no reason for them. */
  clearedNonSource: ReadonlySet<string> = new Set(),
): NarrowReason[] {
  const reasons: NarrowReason[] = [];
  const changed = [...new Map(d.functions.map((f) => [f.id, f])).values()]; // two definitions of one id: one reason
  const untestedDetail = (f: DiffImpactResult["functions"][number]): string =>
    sharedName.has(f.id)
      ? `${f.name} (${f.file}:${range(f.startLine, f.endLine)}) changed, and another function in ${f.file} has the same name: the walk goes by name and file, so a test it finds may reach the other one`
      : `${f.name} (${f.file}:${range(f.startLine, f.endLine)}) changed and no test reaches it`;
  for (const f of changed) if (!f.isTest && !reached.has(f.id)) reasons.push({ kind: "untested-function", file: f.file, function: f.name, detail: untestedDetail(f) });
  for (const i of d.ignoredFiles) if (!clearedNonSource.has(i.file)) reasons.push({ kind: "non-source-file", file: i.file, detail: `${i.file} changed and is ${i.reason}; what it changes is not in the call graph` });
  for (const o of d.outsideFunctions) if (!clearedOutside.has(o)) reasons.push({ kind: "outside-function", file: o.file, detail: `${o.file}: changed line(s) in no function (${[...o.lines.map(([a, b]) => `line ${range(a!, b!)}`), ...(o.deletedAfter ?? []).map((n) => `lines deleted after line ${n}`)].join(", ")})` });
  for (const n of d.notAnalysed) reasons.push({ kind: "not-analysed", file: n.file, detail: `${n.file} could not be analysed [${n.reason}]: ${n.detail}` });
  return reasons;
}

/** The changed files that are test files and still exist (a deleted test file has nothing to run). */
function changedTestFiles(d: DiffImpactResult): string[] {
  const files = new Set<string>();
  for (const f of d.functions) if (f.isTest) files.add(f.file);
  for (const o of d.outsideFunctions) if (isTestPath(o.file)) files.add(o.file);
  for (const n of d.notAnalysed) if (n.reason !== "deleted" && isTestPath(n.file)) files.add(n.file);
  return [...files];
}

/** Ids of the given functions whose name another function of the same file also has (two classes with a `run`). */
async function idsSharingName(conn: GraphConnection, fns: ReadonlyArray<{ id: string; name: string; file: string }>): Promise<Set<string>> {
  const shared = new Set<string>();
  if (fns.length === 0) return shared;
  const rows = await conn.query(`MATCH (f:Function) WHERE f.file IN $files RETURN DISTINCT f.id AS id, f.name AS name, f.file AS file`, { files: [...new Set(fns.map((f) => f.file))] });
  const idsByKey = new Map<string, Set<string>>();
  for (const r of rows) {
    const key = `${String(r.file)}\u0000${String(r.name)}`;
    const ids = idsByKey.get(key) ?? new Set<string>();
    ids.add(String(r.id));
    idsByKey.set(key, ids);
  }
  for (const f of fns) if ((idsByKey.get(`${f.file}\u0000${f.name}`)?.size ?? 0) > 1) shared.add(f.id);
  return shared;
}

/**
 * XSPEC-545 R1: for each changed line outside every function, the functions of the same file that use the name those
 * lines define (see `top-level-uses.ts` for what is traced and what is refused). An entry that is not in the map is not
 * traced and stays `outside-function`.
 */
async function traceOutsideEntries(conn: GraphConnection, manifest: ParseManifest, topReal: string, d: DiffImpactResult): Promise<Map<DiffImpactResult["outsideFunctions"][number], UsingFunction[]>> {
  const traced = new Map<DiffImpactResult["outsideFunctions"][number], UsingFunction[]>();
  for (const o of d.outsideFunctions) {
    if (!isTraceableFile(o.file) || (o.deletedAfter?.length ?? 0) > 0) continue;
    const located = locate(manifest, topReal, o.file);
    if (!located) continue;
    const rows = await conn.query(
      `MATCH (f:Function) WHERE f.file = $file
       RETURN f.id AS id, f.name AS name, f.file AS file, f.start_line AS startLine, f.end_line AS endLine,
              f.definition_lines AS startLines, f.definition_end_lines AS endLines
       ORDER BY file, startLine, id`,
      { file: located.id },
    );
    const { definitionsByFile, unknownByFile } = groupDefinitions(rows);
    if ((unknownByFile.get(located.id)?.length ?? 0) > 0) continue; // a function whose range is not known: nothing can be placed
    const result = traceOutsideLines(located.abs, o.lines, false, definitionsByFile.get(located.id) ?? []);
    if (result.traced) traced.set(o, result.users);
  }
  return traced;
}

/**
 * Whether a changed path (relative to the work tree's top) is one of the graph's own files: the database, a file beside
 * it named after it (`graph.db.wal`, `graph.parse-manifest.json`, `graph.incremental-state.json`), or anything under an
 * `.engram` directory (egr's own, skipped by every index walk).
 */
function graphFileTest(top: string, graphPath: string | undefined): (rel: string) => boolean {
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const topReal = real(top);
  const graph = graphPath === undefined ? undefined : join(real(dirname(resolve(graphPath))), basename(graphPath));
  const stem = graph?.replace(/\.db$/, "");
  return (rel) => {
    if (toPosixPath(rel).split("/").slice(0, -1).includes(".engram")) return true;
    if (graph === undefined || stem === undefined) return false;
    const abs = join(topReal, rel);
    return abs === graph || abs.startsWith(graph + ".") || abs.startsWith(stem + ".") || abs.startsWith(graph + sep);
  };
}

function gitTop(repoDir: string): string {
  const r = spawnSync("git", ["-C", repoDir, "rev-parse", "--show-toplevel"], { encoding: "utf8", env: cleanGitEnv(), stdio: ["ignore", "pipe", "pipe"] });
  return r.status === 0 ? r.stdout.trim() : repoDir;
}

/** Tests that call the function themselves first, then by file and name (what `explore`'s impact lists do). */
function testOrder(a: ReachingCaller, b: ReachingCaller): number {
  return Number(b.hops === 1) - Number(a.hops === 1) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

const WALK_CHUNK = 200;

/**
 * Every function that reaches `target` through up to `depth` calls, each with the fewest calls it takes — and whether
 * the walk stopped with callers still unread (`truncated`: a function `depth` calls away has a caller that is not in
 * the answer).
 *
 * The first call is asked as `explore`'s impact asks it (by name and file, so the same functions answer); the rest is
 * a level-by-level walk over the call edges by id, one query per level, so asking for 10 calls does not enumerate
 * paths. The target itself is never its own caller.
 */
export async function callerClosure(conn: GraphConnection, target: { id: string; name: string; file: string }, depth: number): Promise<{ callers: ReachingCaller[]; truncated: boolean }> {
  const hopsOf = new Map<string, ReachingCaller>();
  let frontier: string[] = [];
  for (const c of await callers(conn, target.name, 1, target.file)) {
    if (c.id === target.id || hopsOf.has(c.id)) continue;
    hopsOf.set(c.id, { ...c, hops: 1 });
    frontier.push(c.id);
  }
  const next = async (ids: string[]): Promise<Array<{ id: string; name: string; file: string }>> => {
    const found: Array<{ id: string; name: string; file: string }> = [];
    for (let i = 0; i < ids.length; i += WALK_CHUNK) {
      const rows = await conn.query(`MATCH (c:Function)-[:CALLS]->(f:Function) WHERE f.id IN $ids RETURN DISTINCT c.id AS id, c.name AS name, c.file AS file`, { ids: ids.slice(i, i + WALK_CHUNK) });
      for (const r of rows) found.push({ id: String(r.id), name: String(r.name), file: String(r.file) });
    }
    return found;
  };
  for (let d = 2; d <= depth && frontier.length > 0; d++) {
    const level: string[] = [];
    for (const c of await next(frontier)) {
      if (c.id === target.id || hopsOf.has(c.id)) continue;
      hopsOf.set(c.id, { ...c, hops: d });
      level.push(c.id);
    }
    frontier = level;
  }
  // The functions `depth` calls away: does anything call them that the walk did not take?
  const truncated = frontier.length > 0 && (await next(frontier)).some((c) => c.id !== target.id && !hopsOf.has(c.id));
  return { callers: [...hopsOf.values()], truncated };
}

/** What the index recorded of the call sites it could not draw an edge for: per name, or `null` when some root has no record. */
export function recordedDrops(manifest: ParseManifest | null): { drops: Map<string, Required<DroppedCalls[string]>>; unrecorded: string[] } {
  const drops = new Map<string, Required<DroppedCalls[string]>>();
  const unrecorded: string[] = [];
  const sections = Object.entries(manifest?.runs ?? {}).filter(([root]) => root !== MCP_INDEX_ROOT);
  if (sections.length === 0) unrecorded.push("(no index root)");
  for (const [root, run] of sections) {
    const rec: DroppedCalls | undefined = run.droppedCalls;
    if (!rec) {
      unrecorded.push(root);
      continue;
    }
    for (const [name, n] of Object.entries(rec)) {
      const cur = drops.get(name) ?? { ambiguous: 0, topLevel: 0, linked: 0 };
      cur.ambiguous += n.ambiguous ?? 0;
      cur.topLevel += n.topLevel ?? 0;
      cur.linked += n.linked ?? 0;
      drops.set(name, cur);
    }
  }
  return { drops, unrecorded };
}

/**
 * The line `egr callers` adds when the graph holds call sites of the name that lead to no function: the callers behind
 * them are not in its list. Empty when there is none, or when a root was indexed by older call rules, whose record also
 * counts calls that have an edge (the command warns about such a graph).
 */
export function unlinkedCallsNote(manifest: ParseManifest | null, name: string): string {
  if (Object.entries(manifest?.runs ?? {}).some(([root, run]) => root !== MCP_INDEX_ROOT && (run.callRules ?? 0) < CALL_RULES)) return "";
  const n = recordedDrops(manifest).drops.get(name);
  const count = n ? n.ambiguous - n.linked + n.topLevel : 0;
  if (count === 0) return "";
  return `⚠ ${count} more call site(s) of the name "${name}" were not linked to a function, so their callers are not listed; search the source for the name to find them.`;
}

/**
 * The reasons that come from what the call graph does NOT hold, found from the functions the walk saw (the changed ones
 * and every caller within `depth`):
 *
 * - `ambiguous-call-sites` / `top-level-call-sites`: a function the walk saw has a name that the index could not link
 *   some call sites to — several functions carry it (so each call was skipped as ambiguous), or the call sits in no
 *   function (a package-level initializer, module-level code). The callers behind those sites, and the tests that
 *   reach them, are not in the walk. The name is matched, not the function: the index does not say which one a skipped
 *   call meant, so it blocks for every function of that name (more fallbacks, never a missed test).
 * - `walk-truncated`: `--depth` stopped the walk while a function `depth` calls away still had callers.
 * - `call-sites-not-recorded`: an index root has no record of what it could not link (written by an older egr, or no
 *   manifest section), so none of the above can be told: run `egr index` again.
 */
export async function unseenCallReasons(
  conn: GraphConnection,
  manifest: ParseManifest | null,
  seen: ReadonlyArray<{ id: string; name: string; file: string }>,
  truncated: ReadonlyArray<{ id: string; name: string; file: string }>,
  depth: number,
): Promise<NarrowReason[]> {
  const reasons: NarrowReason[] = [];
  const { drops, unrecorded } = recordedDrops(manifest);
  for (const root of unrecorded) {
    reasons.push({ kind: "call-sites-not-recorded", file: root, detail: `${root}: the index has no record of the call sites it could not link (written by an older egr, or no record at all), so the callers the walk cannot see are unknown; run \`egr index <dir>\` again (with or without --incremental; an index built only through the MCP \`index_code\` tool needs one run of the CLI)` });
  }
  const flagged = seen.filter((f) => drops.has(f.name));
  const lineOf = new Map<string, number>();
  for (let i = 0; i < flagged.length; i += WALK_CHUNK) {
    const rows = await conn.query(`MATCH (f:Function) WHERE f.id IN $ids RETURN f.id AS id, f.start_line AS line`, { ids: flagged.slice(i, i + WALK_CHUNK).map((f) => f.id) });
    for (const r of rows) if (r.line !== null && r.line !== undefined) lineOf.set(String(r.id), Number(r.line));
  }
  const where = (f: { id: string; name: string; file: string }): string => `${f.name} (${f.file}${lineOf.has(f.id) ? `:${lineOf.get(f.id)}` : ""})`;
  for (const f of flagged.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const n = drops.get(f.name)!;
    if (n.ambiguous > 0) {
      reasons.push({ kind: "ambiguous-call-sites", file: f.file, function: f.name, detail: `${where(f)} is on the walk, and ${n.ambiguous} call site(s) of the name \`${f.name}\` were not linked because several functions carry it: the callers behind them, and their tests, are not listed` });
    }
    if (n.topLevel > 0) {
      reasons.push({ kind: "top-level-call-sites", file: f.file, function: f.name, detail: `${where(f)} is on the walk, and ${n.topLevel} call(s) to the name \`${f.name}\` sit outside every function (a package-level initializer, module-level code), which have no caller in the graph: what runs them, and its tests, are not listed` });
    }
  }
  for (const f of truncated) {
    reasons.push({ kind: "walk-truncated", file: f.file, function: f.name, detail: `the walk up from ${f.name} (${f.file}) stopped at --depth ${depth} while functions ${depth} call(s) away still have callers: the tests behind them are not listed (${
        depth >= MAX_AFFECTED_DEPTH ? `--depth ${MAX_AFFECTED_DEPTH} is the most it takes, so only the whole suite covers a chain this long` : "a larger --depth reads further"
      })` });
  }
  return reasons;
}

/**
 * The answer to `egr affected-tests <ref>`. Throws what {@link diffImpact} throws (a ref git does not know, not a git
 * work tree, no manifest, a graph without end lines); a depth outside 1..{@link MAX_AFFECTED_DEPTH} is the caller's
 * usage error and is refused here too.
 */
export async function affectedTests(conn: GraphConnection, manifest: ParseManifest | null, ref: string, opts: AffectedTestsOptions): Promise<AffectedTestsResult> {
  const depth = opts.depth ?? DEFAULT_AFFECTED_DEPTH;
  if (!Number.isInteger(depth) || depth < 1 || depth > MAX_AFFECTED_DEPTH) throw new Error(`--depth must be an integer from 1 to ${MAX_AFFECTED_DEPTH} (got ${String(depth)})`);
  const all = await diffImpact(conn, manifest, ref, { repoDir: opts.repoDir, codeExts: opts.codeExts });
  // diff-impact succeeded, so the directory is inside a git work tree.
  const isGraphFile = graphFileTest(gitTop(opts.repoDir ?? process.cwd()), opts.graphPath);
  const graphFilesIgnored = all.ignoredFiles.filter((i) => isGraphFile(i.file)).map((i) => i.file);
  const d: DiffImpactResult = { ...all, ignoredFiles: all.ignoredFiles.filter((i) => !isGraphFile(i.file)) };

  const byFile = new Map<string, AffectedTestFile>();
  const fileEntry = (file: string): AffectedTestFile => {
    let e = byFile.get(file);
    if (!e) byFile.set(file, (e = { file, changed: false, reaches: [] }));
    return e;
  };
  for (const file of changedTestFiles(d)) fileEntry(file).changed = true;

  // XSPEC-545 R1: a changed line outside every function that defines a name (an import, a top-level const) makes the
  // functions of the same file that use the name changed functions too, so the same walk finds their tests.
  const traced = manifest ? await traceOutsideEntries(conn, manifest, realpathSync(gitTop(opts.repoDir ?? process.cwd())), d) : new Map<DiffImpactResult["outsideFunctions"][number], UsingFunction[]>();
  // The walk, once per changed function (two definitions of one id share their callers).
  const changedById = new Map<string, { id: string; name: string; file: string }>(d.functions.map((f) => [f.id, f]));
  for (const users of traced.values()) for (const u of users) if (!changedById.has(u.id)) changedById.set(u.id, u);
  const changed = [...changedById.values()];
  const reach = new Map<string, ReachingCaller[]>();
  // What the walk saw, for the "the graph cannot see the rest" rules below: the changed functions and every caller found.
  const seen = new Map<string, { id: string; name: string; file: string }>(changed.map((f) => [f.id, f]));
  const truncated: Array<{ id: string; name: string; file: string }> = [];
  for (const f of changed) {
    const w = await callerClosure(conn, { id: f.id, name: f.name, file: f.file }, depth);
    for (const c of w.callers) seen.set(c.id, c);
    if (w.truncated) truncated.push(f);
    reach.set(f.id, w.callers.filter((c) => isTestPath(c.file)).sort(testOrder));
  }
  const sharedName = await idsSharingName(conn, changed);
  const reached = new Set([...reach].filter(([id, found]) => found.length > 0 && !sharedName.has(id)).map(([id]) => id));
  for (const f of changed) {
    const tests = reach.get(f.id) ?? [];
    const perFile = new Map<string, AffectedReach>();
    for (const t of tests) {
      const cur = perFile.get(t.file);
      if (!cur || t.hops < cur.hops) perFile.set(t.file, { function: f.name, functionId: f.id, functionFile: f.file, hops: t.hops, via: [t.name] });
      else if (t.hops === cur.hops && !cur.via.includes(t.name)) cur.via.push(t.name);
    }
    for (const [file, r] of perFile) fileEntry(file).reaches.push(r);
  }

  const tests = [...byFile.values()]
    .map((t) => ({ ...t, reaches: [...t.reaches].sort((a, b) => a.hops - b.hops || (a.function < b.function ? -1 : a.function > b.function ? 1 : 0)) }))
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  // A traced entry is no reason when every function that uses its names is test code or has a test that reaches it.
  const clearedOutside = new Set([...traced].filter(([, users]) => users.every((u) => isTestPath(u.file) || reached.has(u.id))).map(([o]) => o));
  // XSPEC-545 R2: a changed non-source file that no test source or program source mentions (and is not a fixture, translation, configuration ...) is no reason.
  const clearedNonSource = clearableNonSourceFiles(gitTop(opts.repoDir ?? process.cwd()), d.ignoredFiles.map((i) => i.file), opts.codeExts);
  const reasons = narrowReasons(d, reached, sharedName, clearedOutside, clearedNonSource);
  reasons.push(...(await unseenCallReasons(conn, manifest, [...seen.values()], truncated, depth)));
  return {
    ref,
    depth,
    narrowed: reasons.length === 0,
    reasons,
    tests,
    stale: d.notAnalysed.filter((n) => n.reason === "stale").map((n) => n.file),
    graphFilesIgnored,
    note: AFFECTED_TESTS_NOTE,
    testJudgment: "Test files are told by path (test/, tests/, __tests__/, *_test.*, *.test.*, *.spec.*, test_*.py ...); the graph has no test marker.",
  };
}

/** The report as text for a person (the CLI prints it; `--json` prints the result as is). */
export function formatAffectedTests(r: AffectedTestsResult): string {
  const lines: string[] = [];
  lines.push(`affected-tests vs ${r.ref} (working tree), tests within ${r.depth} call(s) of a changed function: ${r.tests.length} test file(s)`);
  if (r.tests.length === 0) lines.push("  (none)");
  for (const t of r.tests) {
    lines.push(`  ${t.file}${t.changed ? "  [changed in this diff]" : ""}`);
    for (const x of t.reaches) lines.push(`    reaches ${x.function} (${x.functionFile}) in ${x.hops} call(s) via ${x.via.join(", ")}`);
  }
  lines.push("");
  if (r.narrowed) lines.push("narrowed: true — every change the call graph can see is reached by a listed test");
  else {
    lines.push(`narrowed: false — run the whole suite (${r.reasons.length} reason(s)):`);
    for (const x of r.reasons) lines.push(`  - ${x.detail}`);
  }
  if (r.graphFilesIgnored.length > 0) lines.push("", `not counted as changes: ${r.graphFilesIgnored.length} file(s) of the graph itself (${r.graphFilesIgnored.slice(0, 3).join(", ")}${r.graphFilesIgnored.length > 3 ? ", …" : ""})`);
  const h = r.indexHealth;
  if (h?.unavailable) lines.push("", `⚠ index health unknown: the parse-health manifest could not be read (${h.unavailable}) — this result is unannotated, not verified`);
  else if (h) {
    if (h.staleFiles) lines.push("", staleNote(h));
    if (h.lastIndexAttempts?.length) lines.push(attemptNote(h));
    if (h.possiblyIncomplete) lines.push(incompleteNote(h));
  }
  lines.push("", r.note, r.testJudgment);
  return lines.join("\n");
}

/**
 * `--list`: the test files one per line when the list may stand in for the suite; `ALL` alone when it may not (a CI
 * script compares stdout with `ALL`). The reasons are for stderr.
 */
export function formatAffectedTestsList(r: AffectedTestsResult): string {
  return r.narrowed ? r.tests.map((t) => t.file).join("\n") : "ALL";
}
