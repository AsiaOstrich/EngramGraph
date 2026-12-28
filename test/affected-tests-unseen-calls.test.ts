// SPDX-License-Identifier: MIT
import { it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `egr affected-tests` must not say `narrowed: true` when the call graph cannot see a test that reaches the change.
 * The two merged gin pull requests that made it say so (gin #3359 and #4417; each test below is a minimal Go project
 * with the shape that hid the test), one hole per fixture so a cut of one rule turns only its own test red.
 *
 * Every test drives the BUILT CLI (`egr index`, edit, `egr index --incremental`, `egr affected-tests HEAD --json`) in
 * its own throwaway git repository and graph, and reads back what it printed.
 *
 * The shape of every Go fixture: `Core` is the function that changes. `core_test.go` calls it directly, so a test
 * reaches it and `untested-function` does not fire: before the rules under test, `narrowed` was `true` and the list was
 * `core_test.go` alone, while another test also depends on `Core` through something the graph does not hold.
 */

let built: BuiltEgr;
let work: string;

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, ...extra };
}

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: cleanEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
}

interface Fixture {
  repo: string;
  db: string;
  egr(args: string[]): { status: number | null; stdout: string; stderr: string };
  write(rel: string, text: string): void;
  reindex(): void;
}

let seq = 0;
/** A git repository with `files` committed, indexed once with `egr index --incremental` (`plain`: a plain `egr index`, which is its own branch). */
function fixture(files: Record<string, string>, opts: { plain?: boolean } = {}): Fixture {
  const dir = join(work, `case-${++seq}`);
  const repo = join(dir, "repo");
  const db = join(dir, "graph.db");
  mkdirSync(repo, { recursive: true });
  const write = (rel: string, text: string): void => {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), text);
  };
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const egr = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", env: cleanEnv({ ENGRAM_DB: db }), cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const reindex = (): void => {
    const r = egr(opts.plain ? ["index", repo] : ["index", repo, "--incremental"]);
    if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  };
  reindex();
  return { repo, db, egr, write, reindex };
}

interface Result {
  depth: number;
  narrowed: boolean;
  reasons: Array<{ kind: string; file: string; detail: string; function?: string }>;
  tests: Array<{ file: string; reaches: Array<{ function: string; hops: number }> }>;
}

const ask = (fx: Fixture, ...extra: string[]): Result => {
  const r = fx.egr(["affected-tests", "HEAD", "--json", ...extra]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Result;
};

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-unseen-calls-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------------
// The Go project every case starts from
// ---------------------------------------------------------------------------------------------------------------------

const CORE = ["package lib", "", "func Core() int {", "\treturn 1", "}", ""].join("\n");
const CORE_EDITED = ["package lib", "", "func Core() int {", "\treturn 2", "}", ""].join("\n");
const CORE_TEST = ["package lib", "", 'import "testing"', "", "func TestCore(t *testing.T) {", "\tCore()", "}", ""].join("\n");

/** `Core`, its direct test, and nothing else: the control. */
const BASE: Record<string, string> = { "go.mod": "module example.com/lib\n\ngo 1.22\n", "core.go": CORE, "core_test.go": CORE_TEST };

// ---------------------------------------------------------------------------------------------------------------------
// ambiguous: the call to a name several functions carry is dropped (gin #4417: `r.ServeHTTP(w, req)`)
// ---------------------------------------------------------------------------------------------------------------------

/** `Run` is a method of two types, in two files; `run_test.go` calls `a.Run()` and defines neither. */
const AMBIGUOUS: Record<string, string> = {
  ...BASE,
  "a.go": ["package lib", "", "type A struct{}", "", "func (a A) Run() int {", "\treturn Core()", "}", ""].join("\n"),
  "b.go": ["package lib", "", "type B struct{}", "", "func (b B) Run() int {", "\treturn 0", "}", ""].join("\n"),
  "run_test.go": ["package lib", "", 'import "testing"', "", "func TestRun(t *testing.T) {", "\tvar a A", "\ta.Run()", "}", ""].join("\n"),
};

it("control: a changed function reached by its direct test, with an ambiguous name elsewhere that the walk never meets, stays narrowed: true", () => {
  // `Run` is ambiguous here too, but nothing on the walk up from `Helper` carries that name: the rule must not be global.
  const fx = fixture({
    ...AMBIGUOUS,
    "helper.go": ["package lib", "", "func Helper() int {", "\treturn 1", "}", ""].join("\n"),
    "helper_test.go": ["package lib", "", 'import "testing"', "", "func TestHelper(t *testing.T) {", "\tHelper()", "}", ""].join("\n"),
  });
  fx.write("helper.go", ["package lib", "", "func Helper() int {", "\treturn 2", "}", ""].join("\n"));
  fx.reindex();

  const out = ask(fx);
  expect(out.tests.map((t) => t.file)).toEqual(["helper_test.go"]);
  expect(out.reasons).toEqual([]);
  expect(out.narrowed).toBe(true);
}, 120_000);

it("a changed function that the walk reaches through a name several functions carry is narrowed: false, with the name and the call sites in the reason", () => {
  const fx = fixture(AMBIGUOUS);
  fx.write("core.go", CORE_EDITED);
  fx.reindex();

  const out = ask(fx);
  // The graph holds no edge from run_test.go: it is not listed, which is the very miss. What must not happen is a `true`.
  expect(out.tests.map((t) => t.file)).toEqual(["core_test.go"]);
  expect(out.narrowed).toBe(false);
  const r = out.reasons.filter((x) => x.kind === "ambiguous-call-sites");
  expect(r.map((x) => [x.function, x.file])).toEqual([["Run", "a.go"]]);
  expect(r[0]!.detail).toMatch(/1 call site\(s\) of the name `Run` were not linked because several functions carry it/);
  // `--list` is what a CI script reads: it must say ALL.
  expect(fx.egr(["affected-tests", "HEAD", "--list"]).stdout).toBe("ALL\n");
}, 120_000);

it("a call on a receiver that lands on the caller's own file's function of that name, while other functions carry the name too, is narrowed: false (a test file with its own fake `Run`)", () => {
  // run_test.go defines its own `Run` (a fake) AND calls the real `a.Run()`: the call resolves to the fake in the same
  // file, no edge reaches A.Run, and nothing is skipped as ambiguous: the shape of gin's utils_test.go.
  const fx = fixture({
    ...BASE,
    "a.go": AMBIGUOUS["a.go"]!,
    "run_test.go": ["package lib", "", 'import "testing"', "", "type fake struct{}", "", "func (f fake) Run() int {", "\treturn 0", "}", "", "func TestRun(t *testing.T) {", "\tvar a A", "\ta.Run()", "}", ""].join("\n"),
  });
  fx.write("core.go", CORE_EDITED);
  fx.reindex();

  const out = ask(fx);
  expect(out.tests.map((t) => t.file)).toEqual(["core_test.go"]);
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((x) => [x.kind, x.function, x.file])).toEqual([["ambiguous-call-sites", "Run", "a.go"]]);
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// top level: a call in no function has no caller node (gin #3359: `var engine = sync.OnceValue(func() ... { return gin.Default() })`)
// ---------------------------------------------------------------------------------------------------------------------

it("a changed function that a package-level initializer calls is narrowed: false (`top-level-call-sites`), and the control without the initializer is true", () => {
  const withInit: Record<string, string> = {
    ...BASE,
    "boot.go": ['package lib', '', 'import "sync"', '', 'var engine = sync.OnceValue(func() int {', "\treturn Core()", "})", ""].join("\n"),
    "boot_test.go": ["package lib", "", 'import "testing"', "", "func TestBoot(t *testing.T) {", "\tengine()", "}", ""].join("\n"),
  };
  const fx = fixture(withInit);
  fx.write("core.go", CORE_EDITED);
  fx.reindex();
  const out = ask(fx);
  expect(out.tests.map((t) => t.file)).toEqual(["core_test.go"]);
  expect(out.narrowed).toBe(false);
  const r = out.reasons.filter((x) => x.kind === "top-level-call-sites");
  expect(r.map((x) => [x.function, x.file])).toEqual([["Core", "core.go"]]);
  expect(r[0]!.detail).toMatch(/1 call\(s\) to the name `Core` sit outside every function/);
  // Only this rule: `Core` is not ambiguous.
  expect(out.reasons.map((x) => x.kind)).toEqual(["top-level-call-sites"]);

  const control = fixture(BASE);
  control.write("core.go", CORE_EDITED);
  control.reindex();
  const c = ask(control);
  expect(c.narrowed).toBe(true);
  expect(c.reasons).toEqual([]);
}, 120_000);

it("top-level code outside Go counts too: a TypeScript module that calls the changed function at its top level is narrowed: false", () => {
  const ts: Record<string, string> = {
    "package.json": '{ "name": "f", "version": "1.0.0" }\n',
    "core.ts": ["export function core(): number {", "  return 1;", "}", ""].join("\n"),
    "core.test.ts": ['import { core } from "./core";', "export function testCore(): number {", "  return core();", "}", ""].join("\n"),
    "boot.ts": ['import { core } from "./core";', "export const value = core();", ""].join("\n"),
  };
  const fx = fixture(ts);
  fx.write("core.ts", ["export function core(): number {", "  return 2;", "}", ""].join("\n"));
  fx.reindex();
  const out = ask(fx);
  expect(out.tests.map((t) => t.file)).toEqual(["core.test.ts"]);
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((x) => [x.kind, x.function])).toEqual([["top-level-call-sites", "core"]]);
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// depth: a walk cut at --depth is not a walk (gin #4417: the test is 5 calls from the change, the default was 3)
// ---------------------------------------------------------------------------------------------------------------------

/** `TestDeep -> Mid3 -> Mid2 -> Mid1 -> Core`: the second test is 4 calls from `Core`. All names are unique. */
const DEEP: Record<string, string> = {
  ...BASE,
  "mid.go": ["package lib", "", "func Mid1() int {", "\treturn Core()", "}", "", "func Mid2() int {", "\treturn Mid1()", "}", "", "func Mid3() int {", "\treturn Mid2()", "}", ""].join("\n"),
  "deep_test.go": ["package lib", "", 'import "testing"', "", "func TestDeep(t *testing.T) {", "\tMid3()", "}", ""].join("\n"),
};

it("the default walk reads to the end of the call chain: a test 4 calls from the change is listed (it was past the old default of 3), and the answer is narrowed: true", () => {
  const fx = fixture(DEEP);
  fx.write("core.go", CORE_EDITED);
  fx.reindex();

  const out = ask(fx);
  expect(out.depth).toBe(10);
  expect(out.tests.map((t) => t.file)).toEqual(["core_test.go", "deep_test.go"]);
  expect(out.tests.find((t) => t.file === "deep_test.go")!.reaches[0]!.hops).toBe(4);
  expect(out.narrowed).toBe(true);
  expect(out.reasons).toEqual([]);
}, 120_000);

it("--depth that stops the walk while callers remain is narrowed: false (`walk-truncated`); a depth that reaches the end is true", () => {
  const fx = fixture(DEEP);
  fx.write("core.go", CORE_EDITED);
  fx.reindex();

  const cut = ask(fx, "--depth", "2");
  expect(cut.depth).toBe(2);
  // core_test.go is 1 call away and listed; deep_test.go is 4 away and not: the answer must not be `true`.
  expect(cut.tests.map((t) => t.file)).toEqual(["core_test.go"]);
  expect(cut.narrowed).toBe(false);
  expect(cut.reasons.map((x) => [x.kind, x.function])).toEqual([["walk-truncated", "Core"]]);
  // A smaller --depth can still be raised, and the reason says so.
  expect(cut.reasons[0]!.detail).toMatch(/a larger --depth reads further/);

  // Exactly the length of the chain (Core <- Mid1 <- Mid2 <- Mid3 <- TestDeep is 4 calls): nothing is left beyond.
  const whole = ask(fx, "--depth", "4");
  expect(whole.narrowed).toBe(true);
  expect(whole.tests.map((t) => t.file)).toEqual(["core_test.go", "deep_test.go"]);
}, 120_000);

it("a chain longer than the largest --depth is narrowed: false (`walk-truncated`) at the default depth, and the reason does not tell the user to raise --depth, which cannot go higher", () => {
  // Core <- Mid1 <- ... <- Mid11 <- TestLong: the test is 12 calls from Core, the walk reads 10.
  const mids = Array.from({ length: 11 }, (_, i) => `func Mid${i + 1}() int {\n\treturn ${i === 0 ? "Core()" : `Mid${i}()`}\n}\n`).join("\n");
  const fx = fixture({
    ...BASE,
    "mid.go": `package lib\n\n${mids}`,
    "long_test.go": ["package lib", "", 'import "testing"', "", "func TestLong(t *testing.T) {", "\tMid11()", "}", ""].join("\n"),
  });
  fx.write("core.go", CORE_EDITED);
  fx.reindex();

  const out = ask(fx);
  expect(out.depth).toBe(10);
  expect(out.tests.map((t) => t.file)).toEqual(["core_test.go"]); // the 12-call test is past the walk
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((x) => [x.kind, x.function])).toEqual([["walk-truncated", "Core"]]);
  expect(out.reasons[0]!.detail).not.toMatch(/larger --depth/);
  expect(out.reasons[0]!.detail).toMatch(/--depth 10 is the most it takes, so only the whole suite covers a chain this long/);
  expect(fx.egr(["affected-tests", "HEAD", "--list"]).stdout).toBe("ALL\n");
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// an index that never recorded the unlinked call sites
// ---------------------------------------------------------------------------------------------------------------------

it("an index whose manifest has no record of the unlinked call sites (an older egr wrote it) is narrowed: false (`call-sites-not-recorded`), never a silent true", () => {
  const fx = fixture(BASE);
  fx.write("core.go", CORE_EDITED);
  fx.reindex();
  expect(ask(fx).narrowed).toBe(true); // with the record, the control is true

  // What an index written before the record looked like: the same manifest with no `droppedCalls` in any root's section.
  const manifestPath = fx.db.replace(/\.db$/, "") + ".parse-manifest.json";
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { runs: Record<string, { droppedCalls?: unknown }> };
  const roots = Object.values(manifest.runs);
  expect(roots.length).toBeGreaterThan(0);
  expect(roots.every((r) => r.droppedCalls !== undefined)).toBe(true);
  for (const r of roots) delete r.droppedCalls;
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const out = ask(fx);
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((x) => x.kind)).toEqual(["call-sites-not-recorded"]);
  expect(out.reasons[0]!.detail).toMatch(/run `egr index <dir>` again \(with or without --incremental; an index built only through the MCP `index_code` tool needs one run of the CLI\)/);
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
// a plain `egr index` (no --incremental) is its own branch of the index command
// ---------------------------------------------------------------------------------------------------------------------

it("a plain `egr index` (no --incremental) records the unlinked call sites too: the manifest holds them and the initializer case is narrowed: false", () => {
  const fx = fixture(
    {
      ...BASE,
      "boot.go": ['package lib', '', 'import "sync"', '', 'var engine = sync.OnceValue(func() int {', "\treturn Core()", "})", ""].join("\n"),
    },
    { plain: true },
  );
  fx.write("core.go", CORE_EDITED);
  fx.reindex();

  const manifest = JSON.parse(readFileSync(fx.db.replace(/\.db$/, "") + ".parse-manifest.json", "utf8")) as { runs: Record<string, { droppedCalls?: Record<string, { topLevel?: number }> }> };
  expect(Object.values(manifest.runs).map((r) => r.droppedCalls?.Core?.topLevel)).toEqual([1]);

  const out = ask(fx);
  expect(out.narrowed).toBe(false);
  expect(out.reasons.map((x) => [x.kind, x.function])).toEqual([["top-level-call-sites", "Core"]]);
}, 120_000);
