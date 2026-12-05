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
 * 2. For each changed function, walks up the call edges with {@link testsReaching} — the walk `explore`'s `impact`
 *    uses — through up to `--depth` calls (default {@link IMPACT_TEST_DEPTH}), and keeps the functions in test files.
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
import { IMPACT_TEST_DEPTH, isTestPath, testsReaching, type ReachingCaller } from "../code-graph/explore.js";
import { cleanGitEnv } from "../code-graph/incremental.js";
import { toPosixPath } from "../code-graph/path-utils.js";
import type { ParseManifest } from "../code-graph/parse-manifest.js";
import { attemptNote, staleNote, type IndexHealth } from "../code-graph/index-health.js";
import { diffImpact, groupDefinitions, locate, type DiffImpactResult } from "./diff-impact.js";
import { clearableNonSourceFiles } from "./non-source-mentions.js";
import { isTraceableFile, traceOutsideLines, type UsingFunction } from "./top-level-uses.js";

/** The most calls `--depth` may ask for: the call walk ({@link testsReaching}, through `callers`) goes no further. */
export const MAX_AFFECTED_DEPTH = 10;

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

export type NarrowReasonKind = "untested-function" | "non-source-file" | "outside-function" | "not-analysed";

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

/**
 * The answer to `egr affected-tests <ref>`. Throws what {@link diffImpact} throws (a ref git does not know, not a git
 * work tree, no manifest, a graph without end lines); a depth outside 1..{@link MAX_AFFECTED_DEPTH} is the caller's
 * usage error and is refused here too.
 */
export async function affectedTests(conn: GraphConnection, manifest: ParseManifest | null, ref: string, opts: AffectedTestsOptions): Promise<AffectedTestsResult> {
  const depth = opts.depth ?? IMPACT_TEST_DEPTH;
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
  for (const f of changed) reach.set(f.id, (await testsReaching(conn, { id: f.id, name: f.name, file: f.file }, depth)).tests);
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
    if (h.possiblyIncomplete) lines.push(`⚠ possibly incomplete: ${h.blindspotsTotal ?? h.blindspots?.length ?? 0} file(s) near this result parsed partially/failed (see \`egr blindspots\`)`);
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
