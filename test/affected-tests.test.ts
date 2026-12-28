// SPDX-License-Identifier: MIT
// implements XSPEC-541 (R1, R2, R3, R4 help text)
import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `egr affected-tests <git-ref>` (XSPEC-541): the test files that reach a changed function through up to `--depth`
 * calls, and whether that list may stand in for the whole suite (`narrowed`).
 *
 * Every test drives the BUILT CLI as a child process, in its OWN throwaway git repository and graph (so each one runs
 * alone, which is how the evidence checker runs it): commit the base, `egr index`, edit, `egr index --incremental`
 * (a file edited after the index is refused as stale), then read back what `affected-tests` printed.
 *
 * The fixture (line numbers matter: they are what a diff hunk is matched against):
 *
 *   src/b.ts     g (1-3)   h (5-7)   K (9, top-level const)
 *   src/a.ts     f (2-4) calls g
 *   src/c.ts     cfn (1-3)
 *   src/d.ts     dfn (1-3)  (called by nothing; deleted in one case)
 *   a.test.ts    testF (2-4) calls f        <- NAMED functions on purpose, so the numbers below do not move (the
 *   c.test.ts    testC (2-4) calls cfn         anonymous `it(...)` callbacks of a test file are tested in
 *                                              xspec544-anon-test-callbacks.test.ts)
 *   package.json
 *
 * So `testF -> f -> g` reaches `g` in 2 calls, nothing reaches `h`, and `c.test.ts` is unrelated to `g`.
 */

const RYU = createRequire(import.meta.url).resolve("ryugraph");

let built: BuiltEgr;
let work: string;

/** Environment for a child process: no GIT_* variable of ours reaches a throwaway repository. */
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
  repo: string;
  db: string;
  egr(args: string[]): { status: number | null; stdout: string; stderr: string };
  write(rel: string, text: string): void;
  remove(rel: string): void;
  /** `egr index <repo> --incremental`, as a reviewer would after editing. */
  reindex(): void;
}

const B_BASE = [
  "export function g(x: number): number {",
  "  return x + 1;",
  "}",
  "",
  "export function h(): number {",
  "  return 2;",
  "}",
  "",
  "export const K = 1;",
  "",
].join("\n");

/** `B_BASE` with line `n` (1-based) replaced. */
const bWith = (n: number, text: string): string => B_BASE.split("\n").map((l, i) => (i === n - 1 ? text : l)).join("\n");
const G_BODY_EDIT = bWith(2, "  return x + 100;"); // inside g
const H_BODY_EDIT = bWith(6, "  return 3;"); // inside h
const K_EDIT = bWith(9, "export const K = 2;"); // in no function

const A_SRC = ['import { g } from "./b";', "export function f(v: number): number {", "  return g(v) * 2;", "}", ""].join("\n");
const C = ["export function cfn(): number {", "  return 7;", "}", ""].join("\n");
const D = ["export function dfn(): number {", "  return 9;", "}", ""].join("\n");
const A_TEST = ['import { f } from "./src/a";', "export function testF(): number {", "  return f(1);", "}", ""].join("\n");
const C_TEST = ['import { cfn } from "./src/c";', "export function testC(): number {", "  return cfn();", "}", ""].join("\n");
const PKG = JSON.stringify({ name: "fixture", version: "1.0.0" }, null, 2) + "\n";

let seq = 0;
/**
 * A fresh repository and graph. `extra` adds files to the base commit; `defaultDb` leaves ENGRAM_DB unset, so the graph
 * goes where a user's does by default: `<repo>/.engram/graph.db`, inside the work tree, untracked.
 */
function fixture(opts: { extra?: Record<string, string>; defaultDb?: boolean } = {}): Fixture {
  const dir = join(work, `case-${++seq}`);
  const repo = join(dir, "repo");
  const db = opts.defaultDb ? join(repo, ".engram", "graph.db") : join(dir, "graph.db");
  mkdirSync(join(repo, "src"), { recursive: true });
  const write = (rel: string, text: string): void => writeFileSync(join(repo, rel), text);
  write("src/b.ts", B_BASE);
  write("src/a.ts", A_SRC);
  write("src/c.ts", C);
  write("src/d.ts", D);
  write("a.test.ts", A_TEST);
  write("c.test.ts", C_TEST);
  write("package.json", PKG);
  for (const [rel, text] of Object.entries(opts.extra ?? {})) write(rel, text);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const egr = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [built.cli, ...args], {
      encoding: "utf8",
      env: opts.defaultDb ? (() => { const e = cleanEnv(); delete e.ENGRAM_DB; return e; })() : cleanEnv({ ENGRAM_DB: db }),
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const reindex = (): void => {
    const r = egr(["index", repo, "--incremental"]);
    if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  };
  reindex();
  return { repo, db, egr, write, remove: (rel) => unlinkSync(join(repo, rel)), reindex };
}

interface Reach {
  function: string;
  functionFile: string;
  hops: number;
  via: string[];
}
interface TestFile {
  file: string;
  changed: boolean;
  reaches: Reach[];
}
interface Result {
  ref: string;
  depth: number;
  narrowed: boolean;
  reasons: Array<{ kind: string; file: string; detail: string; function?: string }>;
  tests: TestFile[];
  graphFilesIgnored: string[];
  note: string;
}

const json = (r: { status: number | null; stdout: string; stderr: string }): Result => {
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Result;
};

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-affected-tests-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// R1: the list
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-541 R1: egr affected-tests lists the test file that reaches a changed function, with the function and the number of calls, and leaves an unrelated test file out", () => {
  const fx = fixture();
  fx.write("src/b.ts", G_BODY_EDIT);
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(out.ref).toBe("HEAD");
  expect(out.depth).toBe(10); // the walk is read to its end by default (DEFAULT_AFFECTED_DEPTH)
  expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
  const a = out.tests[0]!;
  expect(a.changed).toBe(false);
  expect(a.reaches).toEqual([{ function: "g", functionFile: "src/b.ts", functionId: expect.any(String), hops: 2, via: ["testF"] }]);
  // Only g changed, a test reaches it, nothing else changed: the list may stand in for the suite.
  expect(out.narrowed).toBe(true);
  expect(out.reasons).toEqual([]);
  // R4: not measured yet, so the output says "run these first", never "skip the rest".
  expect(out.note).toMatch(/not been measured/i);

  // The same answer in the text a person reads.
  const t = fx.egr(["affected-tests", "HEAD"]);
  expect(t.status, t.stderr).toBe(0);
  expect(t.stdout).toContain("a.test.ts");
  expect(t.stdout).toMatch(/g \(src\/b\.ts\) in 2 call\(s\) via testF/);
  expect(t.stdout).not.toContain("c.test.ts");
  expect(t.stdout).toMatch(/narrowed: true/);
  expect(t.stdout).toMatch(/not been measured/i);

  // R3: the CI form — paths only, one per line.
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.status, l.stderr).toBe(0);
  expect(l.stdout).toBe("a.test.ts\n");
}, 120_000);

it("XSPEC-541 R1: --depth limits how many calls away a test may be — at depth 1 the test two calls from g is not listed, and the answer is not narrowed", () => {
  const fx = fixture();
  fx.write("src/b.ts", G_BODY_EDIT);
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json", "--depth", "1"]));
  expect(out.depth).toBe(1);
  expect(out.tests).toEqual([]);
  expect(out.narrowed).toBe(false);
  // g has no test within 1 call, and the walk stopped while f (one call away) still has a caller, testF.
  expect(out.reasons.map((r) => [r.kind, r.function])).toEqual([["untested-function", "g"], ["walk-truncated", "g"]]);

  // A depth that is not a positive integer up to 10 is a usage error, not an answer.
  for (const bad of ["0", "abc", "11"]) {
    const r = fx.egr(["affected-tests", "HEAD", "--depth", bad]);
    expect(r.status, `--depth ${bad}`).toBe(1);
    expect(r.stderr).toMatch(/--depth/);
    expect(r.stdout).toBe("");
  }
}, 120_000);

it("XSPEC-541 R1: a changed test file is listed itself, even when no changed function is reached by it", () => {
  const fx = fixture();
  fx.write("c.test.ts", C_TEST.replace("return cfn();", "return cfn() + 1;"));
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(out.tests.map((t) => [t.file, t.changed])).toEqual([["c.test.ts", true]]);
  // A change to test code alone leaves nothing untested: narrowed.
  expect(out.narrowed).toBe(true);
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.stdout).toBe("c.test.ts\n");
}, 120_000);

it("XSPEC-541 R1: with the graph in its default place inside the repository, its own untracked files are not counted as changes", () => {
  const fx = fixture({ defaultDb: true });
  fx.write("src/b.ts", G_BODY_EDIT);
  fx.reindex();
  // The precondition this test is about: git does see the graph's files as untracked changes.
  expect(git(fx.repo, "status", "--porcelain", "--untracked-files=all")).toMatch(/\.engram\/graph\.db/);

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
  expect(out.reasons).toEqual([]);
  expect(out.narrowed).toBe(true);
  expect(out.graphFilesIgnored).toContain(".engram/graph.db");
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.stdout).toBe("a.test.ts\n");
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// R2: each condition that makes the answer "run everything", alone in its own fixture
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-541 R2: a changed non-test function no test reaches makes narrowed false, and the reason names the function (exit 0)", () => {
  const fx = fixture();
  fx.write("src/b.ts", H_BODY_EDIT);
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(out.tests).toEqual([]);
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.file, r.function])).toEqual([["untested-function", "src/b.ts", "h"]]);
}, 120_000);

it("XSPEC-541 R2: a changed file that is not source code (package.json) makes narrowed false and the reason names it; --list prints exactly ALL", () => {
  const fx = fixture();
  fx.write("src/b.ts", G_BODY_EDIT);
  fx.write("package.json", PKG.replace("1.0.0", "1.0.1"));
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  // The list itself is still given (run these first) ...
  expect(out.tests.map((t) => t.file)).toEqual(["a.test.ts"]);
  // ... but it may not stand in for the suite.
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["non-source-file", "package.json"]]);

  const t = fx.egr(["affected-tests", "HEAD"]);
  expect(t.status, t.stderr).toBe(0);
  expect(t.stdout).toMatch(/narrowed: false/);
  expect(t.stdout).toContain("package.json");

  // R3: stdout is exactly ALL (what a CI script compares), and the reasons go to stderr.
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.status, l.stderr).toBe(0);
  expect(l.stdout).toBe("ALL\n");
  expect(l.stderr).toContain("package.json");
}, 120_000);

it("XSPEC-541 R2: a changed method that shares its name with another function of the same file is not counted as reached, even when the walk finds a test", () => {
  const M = ["export class A {", "  run(): number {", "    return 1;", "  }", "}", "", "export class B {", "  run(): number {", "    return 2;", "  }", "}", ""].join("\n");
  const M_TEST = ['import { A } from "./src/m";', "export function testA(): number {", "  return new A().run();", "}", ""].join("\n");
  const fx = fixture({ extra: { "src/m.ts": M, "m.test.ts": M_TEST } });
  fx.write("src/m.ts", M.replace("return 2;", "return 22;")); // B.run only
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  // Still listed (run it first) ...
  expect(out.tests.map((t) => t.file)).toEqual(["m.test.ts"]);
  // ... but a test of A.run is not evidence that B.run is covered.
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.file, r.function])).toEqual([["untested-function", "src/m.ts", "run"]]);
  expect(out.reasons[0]!.detail).toMatch(/same name/);
}, 120_000);

it("XSPEC-541 R2: a changed line in no function makes narrowed false and the reason names the file and line (exit 0)", () => {
  const fx = fixture();
  fx.write("src/b.ts", K_EDIT);
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["outside-function", "src/b.ts"]]);
  expect(out.reasons[0]!.detail).toMatch(/\b9\b/);
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.stdout).toBe("ALL\n");
}, 120_000);

it("XSPEC-541 R2: a changed file that could not be analysed (a deleted source file) makes narrowed false, and it is not an error (exit 0)", () => {
  const fx = fixture();
  fx.remove("src/d.ts");
  fx.reindex();

  const out = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((r) => [r.kind, r.file])).toEqual([["not-analysed", "src/d.ts"]]);
  expect(out.reasons[0]!.detail).toMatch(/deleted/);
  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.status, l.stderr).toBe(0);
  expect(l.stdout).toBe("ALL\n");
}, 120_000);

it("XSPEC-541 R2: a file edited after the index is refused as stale — exit 1, stderr names the command to run, and --list still prints ALL", () => {
  const fx = fixture();
  fx.write("src/b.ts", G_BODY_EDIT);
  // no re-index: the graph holds the old line ranges of src/b.ts

  const r = fx.egr(["affected-tests", "HEAD", "--json"]);
  expect(r.status).toBe(1);
  const out = JSON.parse(r.stdout) as Result;
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((x) => [x.kind, x.file])).toEqual([["not-analysed", "src/b.ts"]]);
  expect(r.stderr).toMatch(/src\/b\.ts \[stale\].*egr index/);

  const l = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(l.status).toBe(1);
  expect(l.stdout).toBe("ALL\n");
}, 120_000);

it("XSPEC-541 R2: a ref git does not know is an error (exit 1, no answer)", () => {
  const fx = fixture();
  const r = fx.egr(["affected-tests", "no-such-ref", "--json"]);
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr).toMatch(/no-such-ref/);
  const missing = fx.egr(["affected-tests"]);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toMatch(/affected-tests requires a <git-ref>/);
}, 120_000);

it("XSPEC-541 R3: under --list a ref git does not know still prints exactly ALL on stdout, with the error on stderr and a non-zero exit", () => {
  const fx = fixture();
  const r = fx.egr(["affected-tests", "no-such-ref", "--list"]);
  expect(r.status).not.toBe(0);
  expect(r.stdout).toBe("ALL\n");
  expect(r.stderr).toMatch(/no-such-ref/);
  // A missing <git-ref> is the same: an error, and ALL.
  const missing = fx.egr(["affected-tests", "--list"]);
  expect(missing.status).not.toBe(0);
  expect(missing.stdout).toBe("ALL\n");
  expect(missing.stderr).toMatch(/affected-tests requires a <git-ref>/);
}, 120_000);

it("XSPEC-541 R3: under --list a bad --depth or an unknown option still prints exactly ALL on stdout, with the error on stderr and a non-zero exit", () => {
  const fx = fixture();
  for (const bad of ["0", "11", "abc"]) {
    const r = fx.egr(["affected-tests", "HEAD", "--list", "--depth", bad]);
    expect(r.status, `--depth ${bad}`).not.toBe(0);
    expect(r.stdout, `--depth ${bad}`).toBe("ALL\n");
    expect(r.stderr).toMatch(/--depth/);
  }
  // An unknown option fails while the arguments are parsed, before the command is known: still ALL.
  const u = fx.egr(["affected-tests", "HEAD", "--list", "--no-such-option"]);
  expect(u.status).not.toBe(0);
  expect(u.stdout).toBe("ALL\n");
  expect(u.stderr).toMatch(/no-such-option/);
  // Without --list an error prints nothing on stdout, as before.
  const plain = fx.egr(["affected-tests", "no-such-ref"]);
  expect(plain.status).not.toBe(0);
  expect(plain.stdout).toBe("");
}, 120_000);

it("XSPEC-541 R3: when nothing changed, --list prints nothing and exits 0 (there is nothing to test)", () => {
  const fx = fixture();
  const r = fx.egr(["affected-tests", "HEAD", "--list"]);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toBe("");
  const j = json(fx.egr(["affected-tests", "HEAD", "--json"]));
  expect(j.narrowed).toBe(true);
  expect(j.tests).toEqual([]);
}, 120_000);

it("XSPEC-541: affected-tests on a graph another process holds open for writing exits 1 and names the lock, not an empty list", async () => {
  const fx = fixture();
  // A real change, so the answer needs the graph (with nothing changed there is nothing to read and nothing to lock).
  fx.write("src/b.ts", G_BODY_EDIT);
  fx.reindex();
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const {Database,Connection}=require(${JSON.stringify(RYU)});
       try {
         const db=new Database(${JSON.stringify(fx.db)});
         const c=new Connection(db);
         c.query("RETURN 1").then(()=>process.stdout.write("held\\n")).catch((e)=>{console.error(String(e));process.exit(3);});
         setInterval(()=>{},1000);
       } catch(e){console.error(String(e));process.exit(3);}`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  try {
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("lock holder did not start")), 20_000);
      holder.stdout!.on("data", (d) => {
        if (String(d).includes("held")) {
          clearTimeout(t);
          res();
        }
      });
      holder.on("exit", (c) => rej(new Error(`lock holder exited ${c}`)));
    });
    const r = fx.egr(["affected-tests", "HEAD", "--list"]);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stderr).toMatch(/Could not set lock|another process has this graph open/);
    // R3: an error under --list still leaves stdout exactly ALL, never an empty "nothing to run".
    expect(r.stdout).toBe("ALL\n");
  } finally {
    holder.kill();
  }
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// R4: until accuracy is measured, the help text does not suggest skipping tests
// ---------------------------------------------------------------------------------------------------------------------

it("XSPEC-541 R4: egr --help describes affected-tests as a list to run first, says its accuracy has not been measured, and does not suggest skipping the other tests", () => {
  const r = spawnSync(process.execPath, [built.cli, "--help"], { encoding: "utf8", env: cleanEnv() });
  expect(r.status, r.stderr).toBe(0);
  const start = r.stdout.indexOf("  affected-tests <git-ref>");
  expect(start).toBeGreaterThan(-1);
  // The entry runs until the next command at the same indentation.
  const rest = r.stdout.slice(start + 3);
  const next = rest.search(/\n {2}[a-z]/);
  const entry = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ");
  expect(entry).toMatch(/accuracy has not been measured/i);
  expect(entry).toMatch(/run first/i);
  expect(entry).toMatch(/do not skip the other tests/i);
  // --list: ALL on any error, empty when nothing changed (XSPEC-541 R3).
  expect(entry).toMatch(/exactly ALL on ANY failure/);
  expect(entry).toMatch(/when nothing changed, stdout is empty and the exit status is 0/);
  // Nowhere does it say the rest may be skipped.
  expect(entry).not.toMatch(/(?<!do not )skip the (other|remaining) tests|safe to skip|can skip/i);
}, 60_000);
