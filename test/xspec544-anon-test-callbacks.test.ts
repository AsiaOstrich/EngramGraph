// SPDX-License-Identifier: MIT
// implements XSPEC-544 (R1, R2, R3, R5)
import { it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { STATE_VERSION } from "../src/code-graph/incremental.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * XSPEC-544: a call inside an anonymous `it(...)` / `describe(...)` / hook callback of a JavaScript or TypeScript TEST
 * file has a caller, so `egr callers`, `egr affected-tests`, `egr diff-impact` and `explore`'s impact find the test.
 *
 * Every test drives the BUILT CLI as a child process (`egr index` -> `egr callers` / `affected-tests` / ...), in its own
 * throwaway git repository and graph, so each runs alone, which is how the evidence checker runs it. What is asserted is
 * what the command printed: the callers, the test files, the reasons, the note.
 *
 * The fixture (line numbers matter: a diff hunk is matched against them):
 *
 *   src/calc.ts   sumValues (1-3), then one function per line: bootSetup runCase eachCase onlyCase skipCase
 *                 innerHelperTarget mochaTarget mochaBoot untitledTarget parseConfig
 *   a.test.ts     vitest style: describe("parseConfig") > beforeEach, it, describe("nested") > it, it.each, it.only,
 *                 it.skip, an `it` with a named function inside, an `it` with a title that is not a string
 *   m.spec.js     mocha style: describe > before, it (function expressions)
 *   src/notatest.ts   NOT a test file, but written like one: it must get no blocks (R3)
 */

let built: BuiltEgr;
let work: string;

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, ...extra };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

const CALC = [
  "export function sumValues(a: number, b: number): number {",
  "  return a + b;",
  "}",
  "export function bootSetup(): void {}",
  "export function runCase(): void {}",
  "export function eachCase(n: number): number { return n; }",
  "export function onlyCase(): void {}",
  "export function skipCase(): void {}",
  "export function innerHelperTarget(): void {}",
  "export function mochaTarget(): number { return 1; }",
  "export function mochaBoot(): void {}",
  "export function untitledTarget(): void {}",
  "export function parseConfig(): void {}",
  "",
].join("\n");

const A_TEST = [
  'import { describe, it, expect, beforeEach } from "vitest";', // 1
  'import { sumValues, bootSetup, runCase, eachCase, onlyCase, skipCase, innerHelperTarget, untitledTarget } from "./src/calc";', // 2
  'describe("parseConfig", () => {', // 3
  "  beforeEach(() => { bootSetup(); });", // 4
  '  it("adds", () => { expect(sumValues(1, 2)).toBe(3); });', // 5
  '  describe("nested", () => {', // 6
  '    it("runs", async () => { runCase(); });', // 7
  "  });", // 8
  '  it.each([1, 2])("each %s", (n) => { eachCase(n); });', // 9
  '  it.only("only", () => onlyCase());', // 10
  '  it.skip("skip", () => { skipCase(); });', // 11
  '  it("named inner", () => {', // 12
  "    function inner() { innerHelperTarget(); }", // 13
  "    inner();", // 14
  "  });", // 15
  '  const title = "dynamic";', // 16
  "  it(title, () => { untitledTarget(); });", // 17
  "});", // 18
  "",
].join("\n");

const M_SPEC = [
  'const { mochaTarget, mochaBoot } = require("./src/calc");', // 1
  'describe("mocha style", function () {', // 2
  "  before(function () { mochaBoot(); });", // 3
  '  it("multiplies", function () { mochaTarget(); });', // 4
  "});", // 5
  "",
].join("\n");

/** Written like a test, but `src/notatest.ts` is not a test file by its path: R3, it gets no blocks. */
const NOT_A_TEST = ['import { sumValues } from "./calc";', 'it("looks like a test", () => { sumValues(1, 2); });', ""].join("\n");

interface Fixture {
  repo: string;
  db: string;
  egr(args: string[]): { status: number | null; stdout: string; stderr: string };
  write(rel: string, text: string): void;
  reindex(): { status: number | null; stdout: string; stderr: string };
}

let seq = 0;
function fixture(opts: { files?: Record<string, string> } = {}): Fixture {
  const dir = join(work, `case-${++seq}`);
  const repo = join(dir, "repo");
  const db = join(dir, "graph.db");
  mkdirSync(join(repo, "src"), { recursive: true });
  const write = (rel: string, text: string): void => writeFileSync(join(repo, rel), text);
  const files: Record<string, string> = { "src/calc.ts": CALC, "a.test.ts": A_TEST, "m.spec.js": M_SPEC, "src/notatest.ts": NOT_A_TEST, "package.json": '{"name":"fixture","version":"1.0.0"}\n', ...opts.files };
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const egr = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", env: cleanEnv({ ENGRAM_DB: db }), cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const reindex = (): { status: number | null; stdout: string; stderr: string } => egr(["index", repo, "--incremental"]);
  const first = reindex();
  if (first.status !== 0) throw new Error(`fixture index failed: ${first.stderr}`);
  return { repo, db, egr, write, reindex };
}

interface CallerNode {
  id: string;
  name: string;
  file: string;
}

/** `egr callers <name> --json` as the bare array it prints. */
function callers(fx: Fixture, name: string, extra: string[] = []): CallerNode[] {
  const r = fx.egr(["callers", name, "--json", ...extra]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as CallerNode[];
}
const names = (list: CallerNode[]): string[] => list.map((c) => c.name);

interface Reach {
  function: string;
  functionFile: string;
  hops: number;
  via: string[];
}
interface AffectedResult {
  narrowed: boolean;
  reasons: Array<{ kind: string; file: string; detail: string; function?: string }>;
  tests: Array<{ file: string; changed: boolean; reaches: Reach[] }>;
  note: string;
}
function affected(fx: Fixture, extra: string[] = []): AffectedResult {
  const r = fx.egr(["affected-tests", "HEAD", "--json", ...extra]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as AffectedResult;
}

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-xspec544-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// R1
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-544 R1: after egr index, egr callers names the anonymous it(...) callback of a vitest test as the caller", () => {
  const fx = fixture();
  const list = callers(fx, "sumValues");
  expect(list).toEqual([{ id: "a.test.ts#test@5:14", name: "it: adds", file: "a.test.ts" }]);
  // and in the text a person reads
  const t = fx.egr(["callers", "sumValues"]);
  expect(t.stdout).toContain("it: adds (a.test.ts)");
});

it("XSPEC-544 R1: egr affected-tests lists the test file whose anonymous it(...) callback calls a changed function, with the block that reaches it, and the change is not 'untested'", () => {
  const fx = fixture();
  fx.write("src/calc.ts", CALC.replace("  return a + b;", "  return a + b + 0;"));
  expect(fx.reindex().status).toBe(0);

  const out = affected(fx);
  expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
  expect(out.tests[0]!.changed).toBe(false);
  expect(out.tests[0]!.reaches).toEqual([{ function: "sumValues", functionId: "src/calc.ts#sumValues", functionFile: "src/calc.ts", hops: 1, via: ["it: adds"] }]);
  // sumValues is also called at the top level of src/notatest.ts (an `it(...)` written in a file that is not a test file, so it
  // has no blocks: R3). That call has no caller node, so the list cannot be said to be all of it.
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.function, r.file])).toEqual([["top-level-call-sites", "sumValues", "src/calc.ts"]]);

  // the text, and the --list form a CI script reads
  const t = fx.egr(["affected-tests", "HEAD"]);
  expect(t.stdout).toMatch(/reaches sumValues \(src\/calc\.ts\) in 1 call\(s\) via it: adds/);
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.stdout).toBe("ALL\n");
}, 120_000);

it("XSPEC-544 R1: mocha style (describe / before / it with function expressions in a .spec.js file) and the vitest forms .each, .only, .skip, and an untitled it are all found", () => {
  const fx = fixture();
  expect(callers(fx, "mochaTarget")).toEqual([expect.objectContaining({ name: "it: multiplies", file: "m.spec.js" })]);
  expect(callers(fx, "mochaBoot")).toEqual([expect.objectContaining({ name: "before: <anonymous>@3", file: "m.spec.js" })]);
  expect(names(callers(fx, "eachCase"))).toEqual(["it: each %s"]);
  expect(names(callers(fx, "onlyCase"))).toEqual(["it: only"]);
  expect(names(callers(fx, "skipCase"))).toEqual(["it: skip"]);
  expect(names(callers(fx, "untitledTarget"))).toEqual(["it: <anonymous>@17"]);

  // and through affected-tests: a mocha test and a vitest test, from one change
  fx.write("src/calc.ts", CALC.replace("export function mochaTarget(): number { return 1; }", "export function mochaTarget(): number { return 2; }").replace("export function eachCase(n: number): number { return n; }", "export function eachCase(n: number): number { return n + 1; }"));
  expect(fx.reindex().status).toBe(0);
  const out = affected(fx);
  expect(out.tests.map((t) => [t.file, t.reaches.map((r) => [r.function, r.via])])).toEqual([
    ["a.test.ts", [["eachCase", ["it: each %s"]]]],
    ["m.spec.js", [["mochaTarget", ["it: multiplies"]]]],
  ]);
  expect(out.narrowed).toBe(true);
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-544 R2: a call in a nested describe belongs to the innermost it; beforeEach and before are tests of their own; a named function inside a block keeps its own call", () => {
  const fx = fixture();
  // innermost: `runCase` is called by the `it` in the inner describe, and by neither describe, at any depth
  expect(names(callers(fx, "runCase", ["--depth", "5"]))).toEqual(["it: runs"]);
  // a hook is a block of its own (`beforeEach` at line 4), and it is a caller like any other
  expect(names(callers(fx, "bootSetup", ["--depth", "5"]))).toEqual(["beforeEach: <anonymous>@4"]);
  // a named function inside an `it`: the call belongs to it, not to the `it`; the `it` calls the named function
  expect(names(callers(fx, "innerHelperTarget"))).toEqual(["inner"]);
  expect(names(callers(fx, "innerHelperTarget", ["--depth", "3"])).sort()).toEqual(["inner", "it: named inner"]);

  // the hook is a test, so a change under it reaches its file through affected-tests
  fx.write("src/calc.ts", CALC.replace("export function bootSetup(): void {}", "export function bootSetup(): void { /* edit */ }"));
  expect(fx.reindex().status).toBe(0);
  const out = affected(fx);
  expect(out.tests.map((t) => [t.file, t.reaches.map((r) => r.via)])).toEqual([["a.test.ts", [["beforeEach: <anonymous>@4"]]]]);
}, 120_000);

it("XSPEC-544 R2: describe(\"parseConfig\") does not become a second definition of the function parseConfig: egr callers parseConfig answers for one definition", () => {
  const fx = fixture();
  const t = fx.egr(["callers", "parseConfig"]);
  expect(t.status, t.stderr).toBe(0);
  expect(t.stdout).not.toMatch(/merged|defined \d+ times/);
  // and affected-tests for a change to it goes by that one definition
  fx.write("src/calc.ts", CALC.replace("export function parseConfig(): void {}", "export function parseConfig(): void { /* edit */ }"));
  expect(fx.reindex().status).toBe(0);
  const out = affected(fx);
  expect(out.reasons.map((r) => r.kind)).toEqual(["untested-function"]);
  expect(out.reasons[0]!.detail).not.toMatch(/same name/);
}, 120_000);

it("XSPEC-544 R1: editing inside an it(...) callback of a test file is a change to that test, not to 'no function': the file is listed and the answer stays narrowed", () => {
  const fx = fixture();
  fx.write("a.test.ts", A_TEST.replace("expect(sumValues(1, 2)).toBe(3)", "expect(sumValues(1, 2)).toBe(3.0)"));
  expect(fx.reindex().status).toBe(0);

  const out = affected(fx);
  expect(out.tests).toEqual([{ file: "a.test.ts", changed: true, reaches: [] }]);
  expect(out.reasons).toEqual([]);
  expect(out.narrowed).toBe(true);

  // diff-impact reads the same change: test functions only, none of them reported as untested
  const d = fx.egr(["diff-impact", "HEAD", "--json"]);
  expect(d.status, d.stderr).toBe(0);
  const di = JSON.parse(d.stdout) as { functions: Array<{ name: string; file: string; isTest: boolean }>; untestedFunctions: string[]; outsideFunctions: unknown[] };
  expect(di.functions.map((f) => f.name)).toContain("it: adds");
  expect(di.functions.every((f) => f.isTest && f.file === "a.test.ts")).toBe(true);
  expect(di.untestedFunctions).toEqual([]);
  expect(di.outsideFunctions).toEqual([]);
}, 120_000);

it("XSPEC-544 R1: a line of a test file outside every block (an import) is still 'outside a function', so the answer is not narrowed", () => {
  const fx = fixture();
  fx.write("a.test.ts", A_TEST.replace('import { describe, it, expect, beforeEach } from "vitest";', 'import { describe, it, expect, beforeEach, vi } from "vitest";'));
  expect(fx.reindex().status).toBe(0);
  const out = affected(fx);
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["outside-function", "a.test.ts"]]);
}, 120_000);

it("XSPEC-544 R1: after a line is inserted above an it(...) block, egr index --incremental leaves exactly one node for the block (its id carries the line), and diff-impact does not list the old one", () => {
  const fx = fixture();
  expect(callers(fx, "sumValues").map((c) => c.id)).toEqual(["a.test.ts#test@5:14"]);
  fx.write("a.test.ts", A_TEST.replace('  it("adds", () => { expect(sumValues(1, 2)).toBe(3); });', '  // a comment line added above\n  it("adds", () => { expect(sumValues(1, 2)).toBe(3.0); });'));
  const r = fx.reindex();
  expect(r.status, r.stderr).toBe(0);
  // the block moved down one line: one node, the new id; the node of the old position is gone
  expect(callers(fx, "sumValues")).toEqual([{ id: "a.test.ts#test@6:14", name: "it: adds", file: "a.test.ts" }]);
  expect(callers(fx, "runCase", ["--depth", "5"]).map((c) => c.id)).toEqual(["a.test.ts#test@8:16"]);
  // and a diff-impact of that very change reads the new nodes only: each block once
  const d = JSON.parse(fx.egr(["diff-impact", "HEAD", "--json"]).stdout) as { functions: Array<{ id: string; name: string; startLine: number }> };
  const adds = d.functions.filter((f) => f.name === "it: adds");
  expect(adds.map((f) => [f.id, f.startLine])).toEqual([["a.test.ts#test@6:14", 6]]);
  expect(new Set(d.functions.map((f) => f.id)).size).toBe(d.functions.length);
  expect(d.functions.map((f) => f.id)).not.toContain("a.test.ts#test@5:14");
}, 120_000);

it("XSPEC-544 R1: after a line is inserted above an it(...) block, a plain egr index leaves exactly one node for the block, as --clean does (a full index removes the node of the old line, as it does for any function a file no longer defines: dev-platform #509)", () => {
  const fx = fixture();
  fx.write("a.test.ts", A_TEST.replace('  it("adds"', '  // a comment line added above\n  it("adds"'));
  // a plain index removes what the file no longer holds (before #509 it kept the node of the old line until --clean)
  const plain = fx.egr(["index", fx.repo]);
  expect(plain.status, plain.stderr).toBe(0);
  expect(callers(fx, "sumValues")).toEqual([{ id: "a.test.ts#test@6:14", name: "it: adds", file: "a.test.ts" }]);
  // and a rebuild gives the same
  const clean = fx.egr(["index", fx.repo, "--clean"]);
  expect(clean.status, clean.stderr).toBe(0);
  expect(callers(fx, "sumValues")).toEqual([{ id: "a.test.ts#test@6:14", name: "it: adds", file: "a.test.ts" }]);
}, 120_000);

it("XSPEC-544: callers lists callers that share a file and a name in the order of their lines, every time (a tie in ORDER BY file, name was left to the database)", () => {
  // 300 blocks all named `it: same` in one file: the file and the name tie for every pair, so only the line tells them
  // apart. `ORDER BY file, name` alone left the order of a tie to the database, and it came back scrambled (and on CI
  // on Linux, in another order than on a developer's machine, which is how this was found with only two blocks).
  const n = 300;
  const lines = ['import { sumValues } from "./src/calc";'];
  for (let i = 0; i < n; i++) lines.push('it("same", () => { sumValues(1, 2); });');
  const fx = fixture({ files: { "many.test.ts": lines.join("\n") + "\n" } });
  const ids = callers(fx, "sumValues").filter((c) => c.file === "many.test.ts").map((c) => Number(/@(\d+):/.exec(c.id)![1]));
  expect(ids).toHaveLength(n);
  expect(ids).toEqual(Array.from({ length: n }, (_, i) => i + 2));
  // callees reads the same order rule
  const callees = fx.egr(["callees", "it: same", "--json", "--file", "many.test.ts"]);
  expect(callees.status, callees.stderr).toBe(0);
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// R3 (the byte-for-byte regression is xspec544-non-test-unchanged.test.ts)
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-544 R3: the same it(...) written in a file that is not a test file gets no caller node", () => {
  const fx = fixture();
  // `src/notatest.ts` calls sumValues from inside an `it` callback; only the test file's block is a caller
  expect(callers(fx, "sumValues").map((c) => c.file)).toEqual(["a.test.ts"]);
  const t = fx.egr(["callers", "sumValues", "--file", "src/calc.ts"]);
  expect(t.stdout).not.toContain("notatest");
});

// ---------------------------------------------------------------------------------------------------------------------
// upgrading an existing graph
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-544: an incremental state written by an earlier egr (version 3) is not used: the next --incremental run parses every file again and says why, so an unchanged test file gets its blocks", () => {
  const fx = fixture();
  const statePath = fx.db.replace(/\.db$/, "") + ".incremental-state.json";
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { version: number };
  expect(state.version).toBe(STATE_VERSION);

  // an earlier egr's state, on a graph that was indexed by it (no blocks yet): pretend by version 3
  writeFileSync(statePath, JSON.stringify({ ...state, version: 3 }));
  const r = fx.reindex();
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toMatch(new RegExp(`older egr \\(state version 3, now ${STATE_VERSION}\\), so every file is parsed again`));
  expect((JSON.parse(readFileSync(statePath, "utf8")) as { version: number }).version).toBe(STATE_VERSION);
  expect(names(callers(fx, "sumValues"))).toEqual(["it: adds"]);
});

// ---------------------------------------------------------------------------------------------------------------------
// R5
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-544 R5: explore's impact finds the it(...) test, and its reading note no longer says such a test has no caller (it still names interfaces, callbacks and reflection)", () => {
  const fx = fixture();
  const r = fx.egr(["explore", "sumValues", "--json"]);
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { symbols: Array<{ name: string; impact?: { tests: string[] } }>; note?: string };
  const sym = out.symbols.find((s) => s.name === "sumValues");
  expect(sym?.impact?.tests, r.stdout).toEqual(["it: adds (a.test.ts:5)"]);
  expect(out.note).toContain("impact comes from the graph's call edges");
  expect(out.note).not.toMatch(/it\(\.\.\.\)|has no caller|tests written that way/);
  expect(out.note).toMatch(/anonymous callback outside a JavaScript or TypeScript test file/);
  expect(out.note).toMatch(/interface/);
  expect(out.note).toMatch(/callback/);
  expect(out.note).toMatch(/reflection/);
});

it("XSPEC-544 R5: the affected-tests note and the diff-impact judgment note no longer say an anonymous it(...) callback has no caller", () => {
  const fx = fixture();
  fx.write("src/calc.ts", CALC.replace("  return a + b;", "  return a + b + 0;"));
  expect(fx.reindex().status).toBe(0);
  const a = affected(fx);
  expect(a.note).not.toMatch(/anonymous it\(/);
  expect(a.note).toMatch(/HTTP route, a dynamic import, a mock or reflection/);
  expect(a.note).toMatch(/anonymous callback or block outside JavaScript and TypeScript test files/);
  const d = JSON.parse(fx.egr(["diff-impact", "HEAD", "--json"]).stdout) as { testJudgment: string };
  expect(d.testJudgment).not.toMatch(/is not in the graph\.$/);
  expect(d.testJudgment).toMatch(/JavaScript \/ TypeScript test file/);
});
