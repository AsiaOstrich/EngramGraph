// SPDX-License-Identifier: MIT
// implements XSPEC-545 (R1)
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { traceOutsideLines } from "../src/cli/top-level-uses.js";
import type { Definition } from "../src/cli/diff-impact.js";

/**
 * XSPEC-545 R1: `egr affected-tests` traces a changed line outside every function to the functions of the same file
 * that use the name it defines (an import, a top-level const / let / var), and lists their tests instead of answering
 * "run everything" (`outside-function`).
 *
 * The first block drives the BUILT CLI as a child process, one throwaway git repository and graph per test (each runs
 * alone, which is how the evidence checker runs it): commit the base, `egr index`, commit the edit, `egr index
 * --incremental` (a file edited after the index is refused as stale), then `egr affected-tests HEAD^1 --json` and read
 * back the list and the reasons. The second block reads the rules of `traceOutsideLines` in this process, one case per
 * way a name is refused.
 *
 * The fixture (line numbers matter: the diff hunk is matched against them):
 *
 *   src/a.ts      1 const LIMIT = 3;
 *                 2 export function check(n) { return n < LIMIT }        (lines 2-4)
 *   a.test.ts     it("check", () => check(1))        <- reaches check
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

interface Fixture {
  egr(args: string[]): { status: number | null; stdout: string; stderr: string };
  /** Write the edited files, commit them, and index again: the diff to read is `HEAD^1`. */
  commitEdit(files: Record<string, string>): void;
}

let seq = 0;
/** A fresh repository whose base commit holds `files`, indexed. */
function fixture(files: Record<string, string>): Fixture {
  const dir = join(work, `case-${++seq}`);
  const repo = join(dir, "repo");
  const db = join(dir, "graph.db");
  mkdirSync(join(repo, "src"), { recursive: true });
  const write = (files2: Record<string, string>): void => {
    for (const [rel, text] of Object.entries(files2)) writeFileSync(join(repo, rel), text);
  };
  write(files);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const egr = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", env: cleanEnv({ ENGRAM_DB: db }), cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const index = (): void => {
    const r = egr(["index", repo, "--incremental"]);
    if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  };
  index();
  return {
    egr,
    commitEdit: (edited) => {
      write(edited);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "edit");
      index();
    },
  };
}

interface Result {
  narrowed: boolean;
  reasons: Array<{ kind: string; file: string; detail: string }>;
  tests: Array<{ file: string; changed: boolean; reaches: Array<{ function: string; functionFile: string; hops: number; via: string[] }> }>;
}
const json = (r: { status: number | null; stdout: string; stderr: string }): Result => {
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Result;
};

const A = (line1: string, extraTail = ""): string => [line1, "export function check(n: number): boolean {", "  return n < LIMIT;", "}", extraTail].join("\n") + "\n";
const A_TEST = ['import { check } from "./src/a";', "", 'it("check", () => {', "  check(1);", "});", ""].join("\n");

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-xspec545-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("XSPEC-545 R1: egr affected-tests, from the CLI", () => {
  it("XSPEC-545 R1: a changed top-level const that a function of the file uses lists the test of that function and gives no outside-function reason", () => {
    const fx = fixture({ "src/a.ts": A("const LIMIT = 3;"), "a.test.ts": A_TEST });
    fx.commitEdit({ "src/a.ts": A("const LIMIT = 4;") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.reasons.map((r) => r.kind)).not.toContain("outside-function");
    expect(out.reasons).toEqual([]);
    expect(out.narrowed).toBe(true);
    expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
    // The function that uses LIMIT is the changed function the test reaches (the test block calls it directly).
    expect(out.tests[0]!.reaches.map((r) => [r.function, r.functionFile, r.hops])).toEqual([["check", "src/a.ts", 1]]);
    // --list: the paths, because the list may stand in for the suite.
    const l = fx.egr(["affected-tests", "HEAD^1", "--list"]);
    expect(l.status, l.stderr).toBe(0);
    expect(l.stdout).toBe("a.test.ts\n");
  }, 120_000);

  it("XSPEC-545 R1: a changed import whose name a tested function uses lists that test and gives no outside-function reason", () => {
    const B = ["export function g(x: number): number {", "  return x + 1;", "}", ""].join("\n");
    const A_IMPORT = (spec: string): string => [`import { g } from "${spec}";`, "export function f(v: number): number {", "  return g(v) * 2;", "}", ""].join("\n");
    const T = ['import { f } from "./src/a";', "", 'it("f", () => {', "  f(1);", "});", ""].join("\n");
    const fx = fixture({ "src/a.ts": A_IMPORT("./b"), "src/b.ts": B, "a.test.ts": T });
    fx.commitEdit({ "src/a.ts": A_IMPORT("./b.js") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.reasons).toEqual([]);
    expect(out.narrowed).toBe(true);
    expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
    expect(out.tests[0]!.reaches.map((r) => r.function)).toEqual(["f"]);
  }, 120_000);

  it("XSPEC-545 R1: a top-level call that runs code (init()) stays outside-function, narrowed is false and --list prints ALL", () => {
    const fx = fixture({ "src/a.ts": A("const LIMIT = 3;"), "a.test.ts": A_TEST });
    fx.commitEdit({ "src/a.ts": A("const LIMIT = 3;", "init();") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.narrowed).toBe(false);
    expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["outside-function", "src/a.ts"]]);
    expect(out.reasons[0]!.detail).toMatch(/\b5\b/);
    const l = fx.egr(["affected-tests", "HEAD^1", "--list"]);
    expect(l.stdout).toBe("ALL\n");
    expect(l.stderr).toContain("changed line(s) in no function");
  }, 120_000);

  it("XSPEC-545 R1: an exported const stays outside-function even when a tested function of the file uses it", () => {
    const fx = fixture({ "src/a.ts": A("export const LIMIT = 3;"), "a.test.ts": A_TEST });
    fx.commitEdit({ "src/a.ts": A("export const LIMIT = 4;") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.narrowed).toBe(false);
    expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["outside-function", "src/a.ts"]]);
    expect(fx.egr(["affected-tests", "HEAD^1", "--list"]).stdout).toBe("ALL\n");
  }, 120_000);

  it("XSPEC-545 R1: a const that is exported by a separate export { LIMIT } stays outside-function", () => {
    const fx = fixture({ "src/a.ts": A("const LIMIT = 3;", "export { LIMIT };"), "a.test.ts": A_TEST });
    fx.commitEdit({ "src/a.ts": A("const LIMIT = 4;", "export { LIMIT };") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.narrowed).toBe(false);
    expect(out.reasons.map((r) => r.kind)).toEqual(["outside-function"]);
  }, 120_000);

  it("XSPEC-545 R1: a changed const that no function uses stays outside-function", () => {
    const fx = fixture({ "src/a.ts": A("const LIMIT = 3;", "const UNUSED = 1;"), "a.test.ts": A_TEST });
    fx.commitEdit({ "src/a.ts": A("const LIMIT = 3;", "const UNUSED = 2;") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.narrowed).toBe(false);
    expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["outside-function", "src/a.ts"]]);
  }, 120_000);

  it("XSPEC-545 R1: when the function that uses the const has no test, the reason stays and no test file is invented", () => {
    const fx = fixture({ "src/a.ts": A("const LIMIT = 3;"), "src/c.ts": "export function other(): number {\n  return 1;\n}\n", "c.test.ts": 'import { other } from "./src/c";\n\nit("other", () => {\n  other();\n});\n' });
    fx.commitEdit({ "src/a.ts": A("const LIMIT = 4;") });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.narrowed).toBe(false);
    expect(out.tests).toEqual([]);
    expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["outside-function", "src/a.ts"]]);
  }, 120_000);

  it("XSPEC-545 R1: --list still prints only ALL when any reason is left, even though the traced const found its test", () => {
    // A traced const (cleared) plus a changed package.json (non-source-file): the list is given, but may not stand in for the suite.
    const fx = fixture({ "src/a.ts": A("const LIMIT = 3;"), "a.test.ts": A_TEST, "package.json": '{"name":"x","version":"1.0.0"}\n' });
    fx.commitEdit({ "src/a.ts": A("const LIMIT = 4;"), "package.json": '{"name":"x","version":"1.0.1"}\n' });

    const out = json(fx.egr(["affected-tests", "HEAD^1", "--json"]));
    expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
    expect(out.reasons.map((r) => r.kind)).toEqual(["non-source-file"]);
    const l = fx.egr(["affected-tests", "HEAD^1", "--list"]);
    expect(l.stdout).toBe("ALL\n");
    expect(l.stderr).toContain("package.json");
  }, 120_000);

  it("XSPEC-545 R1: --help says the tracing is JavaScript / TypeScript only", () => {
    const r = spawnSync(process.execPath, [built.cli, "--help"], { encoding: "utf8", env: cleanEnv() });
    expect(r.status, r.stderr).toBe(0);
    const start = r.stdout.indexOf("  affected-tests <git-ref>");
    const rest = r.stdout.slice(start + 3);
    const next = rest.search(/\n {2}[a-z]/);
    const entry = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ");
    expect(entry).toMatch(/JavaScript and TypeScript only/);
    expect(entry).toMatch(/not exported/);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------------
// The rules, one refusal each, in this process
// ---------------------------------------------------------------------------------------------------------------------

describe("XSPEC-545 R1: traceOutsideLines", () => {
  let dir: string;
  beforeAll(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-xspec545-unit-")));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Write `lines` to a file, give the function `check` the range of its own lines, and trace `ranges`. */
  let n = 0;
  const trace = (lines: string[], ranges: number[][], ext = "ts", opts: { hasDeletions?: boolean; defs?: Definition[] } = {}): ReturnType<typeof traceOutsideLines> => {
    const file = join(dir, `f${++n}.${ext}`);
    writeFileSync(file, lines.join("\n") + "\n");
    const defs = opts.defs ?? lines.flatMap((l, i) => (l.startsWith("function ") || l.startsWith("export function ") ? [{ id: `${file}#fn${i}`, name: "fn", file, startLine: i + 1, endLine: lines.findIndex((x, j) => j >= i && x === "}") + 1 }] : []));
    return traceOutsideLines(file, ranges, opts.hasDeletions ?? false, defs);
  };

  it("traces a const to the functions that use it, in every use position (call, shorthand property, type)", () => {
    const r = trace(["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}", "function b() {", "  return { LIMIT };", "}"], [[1, 1]]);
    expect(r).toMatchObject({ traced: true, names: ["LIMIT"] });
    if (r.traced) expect(r.users.map((u) => u.name)).toEqual(["fn", "fn"]);
    const t = trace(["import { Foo } from './x';", "function a(v: Foo) {", "  return v;", "}"], [[1, 1]]);
    expect(t.traced).toBe(true);
  });

  it("traces a changed statement that spans several lines, and several names at once", () => {
    const r = trace(["const A = {", "  a: 1,", "  b: 2,", "};", "const B = 2;", "function f() {", "  return [A, B];", "}"], [[3, 3], [5, 5]]);
    expect(r).toMatchObject({ traced: true, names: ["A", "B"] });
  });

  const blockedCases: Array<[string, string[], number[][], RegExp, string?, boolean?]> = [
    ["a top-level call", ["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}", "init();"], [[5, 5]], /expression_statement/],
    ["an exported declaration", ["export const LIMIT = 3;", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /exported/],
    ["an export clause that names it", ["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}", "export { LIMIT };"], [[1, 1]], /exported/],
    ["export default of it", ["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}", "export default LIMIT;"], [[1, 1]], /exported/],
    ["module.exports", ["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}", "module.exports = { LIMIT };"], [[1, 1]], /exported/, "js"],
    ["exports.x", ["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}", "exports.limit = LIMIT;"], [[1, 1]], /exported/, "js"],
    ["a use in another top-level initializer", ["const LIMIT = 3;", "const TWICE = LIMIT * 2;", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /outside any function \(line 2\)/],
    ["a use in a top-level callback", ["const LIMIT = 3;", "run(() => LIMIT);", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /outside any function \(line 2\)/],
    ["a use in a class field", ["const LIMIT = 3;", "class K {", "  x = LIMIT;", "}", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /outside any function \(line 3\)/],
    ["no function uses it", ["const LIMIT = 3;", "function a() {", "  return 1;", "}"], [[1, 1]], /no function uses LIMIT/],
    ["one of several names with no user", ["import { a, b } from './x';", "function f() {", "  return a;", "}"], [[1, 1]], /no function uses b/],
    ["an initializer that calls a function", ["const LIMIT = compute();", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /runs code or defines a function/],
    ["an initializer that builds an object", ["const LIMIT = new Map();", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /runs code or defines a function/],
    ["an initializer that is a function", ["const LIMIT = () => 3;", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /runs code or defines a function/],
    ["destructuring", ["const { LIMIT } = cfg;", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /destructuring/],
    ["a side-effect import", ["import './setup';", "function a() {", "  return 1;", "}"], [[1, 1]], /side-effect import/],
    ["a comment", ["// the limit", "const LIMIT = 3;", "function a() {", "  return LIMIT;", "}"], [[1, 2]], /comment/],
    ["a class", ["class K {", "  x = 1;", "}", "function a() {", "  return 1;", "}"], [[2, 2]], /class_declaration/],
    ["a type alias", ["type T = number;", "function a() {", "  return 1;", "}"], [[1, 1]], /type_alias_declaration/],
    ["a blank line", ["const LIMIT = 3;", "", "function a() {", "  return LIMIT;", "}"], [[1, 2]], /line 2/],
    ["a syntax error", ["const LIMIT = ;;; (", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /syntax error/],
    ["deleted lines in the same file", ["const LIMIT = 3;", "function a() {", "  return LIMIT;", "}"], [[1, 1]], /deleted/, "ts", true],
    ["a file that is not JavaScript or TypeScript", ["LIMIT = 3", "def a():", "    return LIMIT"], [[1, 1]], /only JavaScript and TypeScript/, "py"],
  ];
  it.each(blockedCases)("is not traced: %s", (_label, lines, ranges, why, ext, deletions) => {
    const r = trace(lines, ranges, ext ?? "ts", { hasDeletions: deletions === true });
    expect(r.traced).toBe(false);
    if (!r.traced) expect(r.why).toMatch(why);
  });

  it("is not traced when no line is given or the file cannot be read", () => {
    expect(trace(["const A = 1;"], []).traced).toBe(false);
    const missing = traceOutsideLines(join(dir, "does-not-exist.ts"), [[1, 1]], false, []);
    expect(missing.traced).toBe(false);
    if (!missing.traced) expect(missing.why).toMatch(/could not be read/);
  });
});
