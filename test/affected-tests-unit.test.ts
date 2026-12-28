// SPDX-License-Identifier: MIT
// implements XSPEC-541 (R1, R2, R3)
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import type { ParseManifest } from "../src/code-graph/parse-manifest.js";
import type { DiffImpactResult } from "../src/cli/diff-impact.js";
import {
  DEFAULT_AFFECTED_DEPTH,
  affectedTests,
  formatAffectedTests,
  formatAffectedTestsList,
  narrowReasons,
  AFFECTED_TESTS_NOTE,
  type AffectedTestsResult,
} from "../src/cli/affected-tests.js";

/**
 * The parts of `egr affected-tests` (XSPEC-541) in this process: the `--list` form, the text report, the rules that
 * make `narrowed` false, and the whole answer over a real graph and a real git repository. The CLI tests
 * (`affected-tests.test.ts`) drive the built command as a child process; these read back the same outputs from the
 * functions it is built from.
 */

const base = (over: Partial<AffectedTestsResult> = {}): AffectedTestsResult => ({
  ref: "HEAD",
  depth: 3,
  narrowed: true,
  reasons: [],
  tests: [],
  stale: [],
  graphFilesIgnored: [],
  note: AFFECTED_TESTS_NOTE,
  testJudgment: "Test files are told by path.",
  ...over,
});

const reachA = { function: "g", functionId: "src/b.ts#g", functionFile: "src/b.ts", hops: 2, via: ["testF", "testF2"] };

describe("formatAffectedTestsList (--list)", () => {
  it("prints the test file paths, one per line, when narrowed", () => {
    const r = base({ tests: [{ file: "a.test.ts", changed: false, reaches: [reachA] }, { file: "c.test.ts", changed: true, reaches: [] }] });
    expect(formatAffectedTestsList(r)).toBe("a.test.ts\nc.test.ts");
  });

  it("prints exactly ALL when not narrowed, even with test files found", () => {
    const r = base({ narrowed: false, tests: [{ file: "a.test.ts", changed: false, reaches: [reachA] }] });
    expect(formatAffectedTestsList(r)).toBe("ALL");
  });

  it("prints nothing when nothing changed", () => {
    expect(formatAffectedTestsList(base())).toBe("");
  });
});

describe("formatAffectedTests (the text report)", () => {
  it("lists each test file with what it reaches, says narrowed: true, and ends with the not-measured note", () => {
    const t = formatAffectedTests(base({ tests: [{ file: "a.test.ts", changed: false, reaches: [reachA] }, { file: "c.test.ts", changed: true, reaches: [] }] }));
    expect(t.split("\n")[0]).toBe("affected-tests vs HEAD (working tree), tests within 3 call(s) of a changed function: 2 test file(s)");
    expect(t).toContain("  a.test.ts\n    reaches g (src/b.ts) in 2 call(s) via testF, testF2");
    expect(t).toContain("  c.test.ts  [changed in this diff]");
    expect(t).toContain("narrowed: true — every change the call graph can see is reached by a listed test");
    expect(t).toContain("The accuracy of this list has not been measured yet: do not skip the other tests on the strength of it.");
    expect(t).not.toContain("narrowed: false");
  });

  it("with nothing found says (none); when not narrowed lists every reason; names the graph's own files", () => {
    const t = formatAffectedTests(
      base({
        narrowed: false,
        reasons: [
          { kind: "non-source-file", file: "package.json", detail: "package.json changed and is not source" },
          { kind: "outside-function", file: "src/b.ts", detail: "src/b.ts: changed line(s) in no function (line 9)" },
        ],
        graphFilesIgnored: [".engram/a.db", ".engram/b.json", ".engram/c.json", ".engram/d.json"],
      }),
    );
    expect(t).toContain("0 test file(s)\n  (none)");
    expect(t).toContain("narrowed: false — run the whole suite (2 reason(s)):\n  - package.json changed and is not source\n  - src/b.ts: changed line(s) in no function (line 9)");
    expect(t).toContain("not counted as changes: 4 file(s) of the graph itself (.engram/a.db, .engram/b.json, .engram/c.json, …)");
  });

  it("carries the index-health lines: unreadable manifest, files behind the index, a failed last run, blindspots", () => {
    const unavailable = formatAffectedTests(base({ indexHealth: { filesIndexed: 0, partial: 0, failed: 0, unavailable: "bad json" } }));
    expect(unavailable).toContain("⚠ index health unknown: the parse-health manifest could not be read (bad json)");
    const behind = formatAffectedTests(
      base({
        indexHealth: {
          filesIndexed: 3,
          partial: 1,
          failed: 0,
          staleFiles: 1,
          staleSample: ["src/x.ts"],
          possiblyIncomplete: true,
          blindspots: ["src/y.ts"],
          blindspotsTotal: 1,
          lastIndexAttempts: [{ root: "/r", outcome: "failed", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z", error: "boom", fix: "run `egr index /r`" }],
        },
      }),
    );
    expect(behind).toContain("⚠ index is behind: 1 file(s) changed since this graph was indexed (src/x.ts)");
    expect(behind).toContain("⚠ the last index run of /r (started 2026-01-01T00:00:00Z) failed: boom — run `egr index /r`");
    expect(behind).toContain("⚠ possibly incomplete: 1 file(s) near this result parsed partially/failed");
  });
});

describe("narrowReasons (when the list may not stand in for the suite)", () => {
  const fn = (over: Partial<DiffImpactResult["functions"][number]>): DiffImpactResult["functions"][number] => ({
    id: "src/b.ts#g",
    name: "g",
    file: "src/b.ts",
    startLine: 1,
    endLine: 3,
    change: "body",
    signatureChanged: false,
    bodyChanged: true,
    added: false,
    isTest: false,
    callers: [],
    hasTestCaller: false,
    ...over,
  });
  const diff = (over: Partial<DiffImpactResult> = {}): DiffImpactResult => ({
    ref: "HEAD",
    status: "ok",
    filesChanged: 1,
    functions: [],
    untestedFunctions: [],
    outsideFunctions: [],
    ignoredFiles: [],
    notAnalysed: [],
    testJudgment: "",
    ...over,
  });

  it("gives no reason when every changed non-test function is reached and nothing else changed", () => {
    expect(narrowReasons(diff({ functions: [fn({}), fn({ id: "t#x", name: "x", file: "a.test.ts", isTest: true })] }), new Set(["src/b.ts#g"]))).toEqual([]);
  });

  it("names a changed function no test reaches once, even with two definitions of one id; test code is never a reason", () => {
    const r = narrowReasons(diff({ functions: [fn({}), fn({ startLine: 7, endLine: 9 }), fn({ id: "t#x", name: "x", file: "a.test.ts", isTest: true })] }), new Set());
    expect(r.map((x) => [x.kind, x.file, x.function])).toEqual([["untested-function", "src/b.ts", "g"]]);
    expect(r[0]!.detail).toMatch(/^g \(src\/b\.ts:\d+-\d+\) changed and no test reaches it$/);
  });

  it("says why a function that shares its name in its file is not counted as reached", () => {
    const r = narrowReasons(diff({ functions: [fn({ id: "src/m.ts#B.run", name: "run", file: "src/m.ts", startLine: 8, endLine: 8 })] }), new Set(), new Set(["src/m.ts#B.run"]));
    expect(r.map((x) => x.detail)).toEqual(["run (src/m.ts:8) changed, and another function in src/m.ts has the same name: the walk goes by name and file, so a test it finds may reach the other one"]);
  });

  it("names every non-source file, every line in no function (deleted lines too), and every file not analysed", () => {
    const r = narrowReasons(
      diff({
        ignoredFiles: [{ file: "package.json", reason: "not a source file egr indexes (.json)" }],
        outsideFunctions: [{ file: "src/b.ts", lines: [[9, 9], [12, 14]], deletedAfter: [20] }],
        notAnalysed: [{ file: "src/d.ts", reason: "deleted", detail: "deleted since HEAD" }],
      }),
      new Set(),
    );
    expect(r).toEqual([
      { kind: "non-source-file", file: "package.json", detail: "package.json changed and is not a source file egr indexes (.json); what it changes is not in the call graph" },
      { kind: "outside-function", file: "src/b.ts", detail: "src/b.ts: changed line(s) in no function (line 9, line 12-14, lines deleted after line 20)" },
      { kind: "not-analysed", file: "src/d.ts", detail: "src/d.ts could not be analysed [deleted]: deleted since HEAD" },
    ]);
  });
});

describe("affectedTests over a real graph and git repository, in this process", () => {
  let dir: string;
  let repo: string;
  let conn: GraphConnection;
  let manifest: ParseManifest;

  const git = (...args: string[]): void => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, env, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  const B = ["function g() {", "  return 1;", "}", "", "function h() {", "  return 2;", "}", ""];
  const M = ["class A {", "  run() {", "    return 1;", "  }", "}", "class B {", "  run() {", "    return 2;", "  }", "}", ""];

  beforeAll(async () => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-affected-unit-")));
    repo = join(dir, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "b.ts"), B.join("\n"));
    writeFileSync(join(repo, "src", "a.ts"), ["function f() {", "  return g();", "}", ""].join("\n"));
    writeFileSync(join(repo, "a.test.ts"), ["function testF() {", "  return f();", "}", ""].join("\n"));
    writeFileSync(join(repo, "src", "m.ts"), M.join("\n"));
    // The last line names the untracked file below, so a test mentions it (XSPEC-545 R2: a file no test mentions is no reason) and it stays a non-source change.
    writeFileSync(join(repo, "m.test.ts"), ["function testA() {", "  return new A().run();", "}", "// reads mygraph.incremental-state.json", ""].join("\n"));
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    // The change: g's body and B.run's body. Plus files that belong to a graph, untracked in the work tree.
    writeFileSync(join(repo, "src", "b.ts"), B.map((l) => (l === "  return 1;" ? "  return 10;" : l)).join("\n"));
    writeFileSync(join(repo, "src", "m.ts"), M.map((l) => (l === "    return 2;" ? "    return 20;" : l)).join("\n"));
    mkdirSync(join(repo, ".engram"));
    writeFileSync(join(repo, ".engram", "other.parse-manifest.json"), "{}");
    writeFileSync(join(repo, "mygraph.incremental-state.json"), "{}");

    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);
    const fns: Array<[string, string, string, number, number]> = [
      ["src/b.ts#g", "g", "src/b.ts", 1, 3],
      ["src/b.ts#h", "h", "src/b.ts", 5, 7],
      ["src/a.ts#f", "f", "src/a.ts", 1, 3],
      ["a.test.ts#testF", "testF", "a.test.ts", 1, 3],
      ["src/m.ts#A.run", "run", "src/m.ts", 2, 4],
      ["src/m.ts#B.run", "run", "src/m.ts", 7, 9],
      ["m.test.ts#testA", "testA", "m.test.ts", 1, 3],
    ];
    for (const [id, name, file, s, e] of fns) {
      await conn.query(`CREATE (f:Function {id: $id, name: $name, file: $file, start_line: $s, end_line: $e, confidence: 0.8})`, { id, name, file, s, e });
    }
    const edges: Array<[string, string]> = [["src/a.ts#f", "src/b.ts#g"], ["a.test.ts#testF", "src/a.ts#f"], ["m.test.ts#testA", "src/m.ts#A.run"]];
    for (const [from, to] of edges) {
      await conn.query(`MATCH (a:Function {id: $from}), (b:Function {id: $to}) CREATE (a)-[:CALLS {confidence: 0.9}]->(b)`, { from, to });
    }
    const entry = (path: string): ParseManifest["runs"][string]["files"][number] => ({ path, language: "typescript", errorNodes: 0, errorExtent: 0, sourceExtent: 1, functions: 1, classes: 0 });
    manifest = {
      egrVersion: "0",
      grammarVersions: {},
      // Indexed "after" the edits (a start time in the future): nothing is stale.
      runs: { [repo]: { indexedAt: new Date(Date.now() + 3_600_000).toISOString(), files: ["src/b.ts", "src/a.ts", "a.test.ts", "src/m.ts", "m.test.ts"].map(entry), droppedCalls: {} } },
    };
  });

  afterAll(async () => {
    await conn?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("lists the tests that reach the changed functions with the fewest calls, keeps the graph's own files out, and is not narrowed because B.run shares its name with A.run", async () => {
    const r = await affectedTests(conn, manifest, "HEAD", { repoDir: repo, codeExts: [".ts"], graphPath: join(repo, "mygraph.db") });
    expect(r.depth).toBe(DEFAULT_AFFECTED_DEPTH);
    expect(r.tests).toEqual([
      { file: "a.test.ts", changed: false, reaches: [{ function: "g", functionId: "src/b.ts#g", functionFile: "src/b.ts", hops: 2, via: ["testF"] }] },
      // Found by the name-and-file walk, so listed (run it first) ...
      { file: "m.test.ts", changed: false, reaches: [{ function: "run", functionId: "src/m.ts#B.run", functionFile: "src/m.ts", hops: 1, via: ["testA"] }] },
    ]);
    // ... but not evidence that B.run is covered.
    expect(r.narrowed).toBe(false);
    expect(r.reasons.map((x) => [x.kind, x.function])).toEqual([["untested-function", "run"]]);
    expect([...r.graphFilesIgnored].sort()).toEqual([".engram/other.parse-manifest.json", "mygraph.incremental-state.json"]);
    expect(r.stale).toEqual([]);
    expect(formatAffectedTestsList(r)).toBe("ALL");
  });

  it("with no graph path, only the .engram directory is egr's own; the other untracked file is a non-source change", async () => {
    const r = await affectedTests(conn, manifest, "HEAD", { repoDir: repo, codeExts: [".ts"] });
    expect(r.graphFilesIgnored).toEqual([".engram/other.parse-manifest.json"]);
    expect(r.reasons.filter((x) => x.kind === "non-source-file").map((x) => x.file)).toEqual(["mygraph.incremental-state.json"]);
  });

  it("at depth 1 the test two calls from g is not listed and g becomes a reason", async () => {
    const r = await affectedTests(conn, manifest, "HEAD", { repoDir: repo, codeExts: [".ts"], depth: 1, graphPath: join(repo, "mygraph.db") });
    expect(r.tests.map((t) => t.file)).toEqual(["m.test.ts"]);
    // g: no test within 1 call, and the walk stopped with callers left (f is called by testF); run: its one test is listed.
    expect(r.reasons.map((x) => [x.kind, x.function]).sort()).toEqual([["untested-function", "g"], ["untested-function", "run"], ["walk-truncated", "g"]]);
  });

  it("refuses a depth outside 1 to 10 before reading anything", async () => {
    for (const depth of [0, 11, 1.5]) {
      await expect(affectedTests(conn, manifest, "HEAD", { repoDir: repo, codeExts: [".ts"], depth })).rejects.toThrow(/--depth must be an integer from 1 to 10/);
    }
  });
});
