// implements DEC-152 (DEC-152-L1)
import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, realpathSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { formatDiffImpact, parseHunks, type DiffImpactResult } from "../src/cli/diff-impact.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `egr diff-impact <git-ref>` (DEC-152 L1): the functions a change touches, whether the change reached the signature
 * line or only the body, who calls each directly, and which changed functions no test calls — read from the indexed
 * graph, not guessed from the diff.
 *
 * Every test drives the BUILT CLI as a child process in a throwaway git repository, indexes it, edits it, and reads the
 * printed output back — the same path a reviewer takes. Nothing here calls the library function directly.
 *
 * The fixture (line numbers matter: they are what the command matches a diff hunk against):
 *
 *   src/calc.ts   add (1-3)  scale (5-8)  helper (10-12)  untouched (14-16)  VERSION (18)
 *   src/app.ts    compute (2-4) calls scale
 *   test/calc.test.ts  testAdd (2-4) calls add      <- a NAMED function on purpose, so the line numbers below do not
 *                                                       move (anonymous `it(...)` callbacks of a test file are tested in
 *                                                       xspec544-anon-test-callbacks.test.ts).
 *
 * The working-tree edit changes: line 1 and 2 (add: signature + body), line 6 (scale: body only), line 11 (helper:
 * body only), line 18 (VERSION: no function), and README.md (not source).
 */

const RYU = createRequire(import.meta.url).resolve("ryugraph");

let built: BuiltEgr;
let work: string;
let repo: string;
let db: string;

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

function egr(args: string[], opts: { db?: string; cwd?: string } = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [built.cli, ...args], {
    encoding: "utf8",
    env: cleanEnv({ ENGRAM_DB: opts.db ?? db }),
    cwd: opts.cwd ?? repo,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const CALC_BASE = [
  "export function add(a: number, b: number): number {",
  "  return a + b;",
  "}",
  "",
  "export function scale(x: number, factor: number): number {",
  "  const scaled = x * factor;",
  "  return scaled;",
  "}",
  "",
  "export function helper(n: number): number {",
  "  return n + 1;",
  "}",
  "",
  "export function untouched(): number {",
  "  return 1;",
  "}",
  "",
  "export const VERSION = 1;",
  "",
].join("\n");

const CALC_EDITED = [
  "export function add(a: number, b: number, c = 0): number {",
  "  return a + b + c;",
  "}",
  "",
  "export function scale(x: number, factor: number): number {",
  "  const scaled = Math.round(x * factor);",
  "  return scaled;",
  "}",
  "",
  "export function helper(n: number): number {",
  "  return n + 2;",
  "}",
  "",
  "export function untouched(): number {",
  "  return 1;",
  "}",
  "",
  "export const VERSION = 2;",
  "",
].join("\n");

const APP = ['import { scale } from "./calc";', "export function compute(v: number): number {", "  return scale(v, 2);", "}", ""].join("\n");

const CALC_TEST = ['import { add } from "../src/calc";', "export function testAdd(): number {", "  return add(1, 2);", "}", ""].join("\n");

interface ChangedFunction {
  id: string;
  name: string;
  file: string;
  startLine: number;
  endLine: number;
  change: "signature" | "body";
  signatureChanged: boolean;
  bodyChanged: boolean;
  isTest: boolean;
  callers: Array<{ id: string; name: string; file: string; line: number | null; isTest: boolean }>;
  hasTestCaller: boolean;
}

beforeAll(() => {
  built = buildEgr();
  work = realpathSync(mkdtempSync(join(tmpdir(), "egr-diff-impact-")));
  repo = join(work, "repo");
  db = join(work, "graph.db");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "src", "calc.ts"), CALC_BASE);
  writeFileSync(join(repo, "src", "app.ts"), APP);
  writeFileSync(join(repo, "test", "calc.test.ts"), CALC_TEST);
  writeFileSync(join(repo, "README.md"), "# fixture\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");

  // The reviewer's flow: the graph is built at the base, the working tree is edited, and the graph is brought up to the
  // edit with the command the docs name (`--incremental`), which rewrites only the files that changed.
  const first = egr(["index", repo, "--incremental"]);
  if (first.status !== 0) throw new Error(`fixture index failed: ${first.stderr}`);
  writeFileSync(join(repo, "src", "calc.ts"), CALC_EDITED);
  writeFileSync(join(repo, "README.md"), "# fixture\n\nedited\n");
  const idx = egr(["index", repo, "--incremental"]);
  if (idx.status !== 0) throw new Error(`fixture re-index failed: ${idx.stderr}`);
  if (!/incremental: 1 file\(s\) parsed/.test(idx.stdout)) throw new Error(`the second index did not take the incremental path: ${idx.stdout}`);
}, 120_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

it("egr diff-impact against a git ref lists each changed function with whether its signature line or only its body changed, the direct callers of each, and which changed functions have no test caller, reading all of it back from the indexed graph", () => {
  const r = egr(["diff-impact", "HEAD", "--json"]);
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { ref: string; functions: ChangedFunction[]; untestedFunctions: string[] };
  expect(out.ref).toBe("HEAD");

  // Exactly the three functions whose lines changed; `untouched` and the callers are not in the list.
  const byName = new Map(out.functions.map((f) => [f.name, f]));
  expect([...byName.keys()].sort()).toEqual(["add", "helper", "scale"]);

  // 1. signature line vs body only, with the range the graph holds
  const add = byName.get("add")!;
  expect(add.change).toBe("signature");
  expect(add.signatureChanged).toBe(true);
  expect(add.file).toBe("src/calc.ts");
  expect([add.startLine, add.endLine]).toEqual([1, 3]);
  const scale = byName.get("scale")!;
  expect(scale.change).toBe("body");
  expect(scale.signatureChanged).toBe(false);
  expect(scale.bodyChanged).toBe(true);
  expect([scale.startLine, scale.endLine]).toEqual([5, 8]);
  const helper = byName.get("helper")!;
  expect(helper.change).toBe("body");
  expect([helper.startLine, helper.endLine]).toEqual([10, 12]);

  // 2. direct callers, read from the graph (not from the diff): who, where, and whether the caller is a test
  expect(add.callers.map((c) => [c.name, c.file, c.line, c.isTest])).toEqual([["testAdd", "test/calc.test.ts", 2, true]]);
  expect(scale.callers.map((c) => [c.name, c.file, c.line, c.isTest])).toEqual([["compute", "src/app.ts", 2, false]]);
  expect(helper.callers).toEqual([]);

  // 3. the changed functions no test calls: scale (only a non-test caller) and helper (no caller at all)
  expect(add.hasTestCaller).toBe(true);
  expect(scale.hasTestCaller).toBe(false);
  expect(helper.hasTestCaller).toBe(false);
  expect([...out.untestedFunctions].sort()).toEqual([scale.id, helper.id].sort());

  // The same answer in the text a person reads.
  const t = egr(["diff-impact", "HEAD"]);
  expect(t.status, t.stderr).toBe(0);
  expect(t.stdout).toContain("add (src/calc.ts:1-3)");
  expect(t.stdout).toMatch(/add \(src\/calc\.ts:1-3\)[^\n]*signature line changed/);
  expect(t.stdout).toMatch(/scale \(src\/calc\.ts:5-8\)[^\n]*body only/);
  expect(t.stdout).toContain("testAdd (test/calc.test.ts:2) [test]");
  expect(t.stdout).toContain("compute (src/app.ts:2)");
  expect(t.stdout).toMatch(/no test caller:[^\n]*scale[^\n]*helper|no test caller:[^\n]*helper[^\n]*scale/);
  expect(t.stdout).not.toContain("untouched");
  // the test judgment is a guess from the path, and the output says so
  expect(t.stdout).toMatch(/test judgment is a guess/i);
}, 120_000);

it("diff-impact reports the changed lines that sit in no function, and the changed files it does not analyse, instead of dropping them", () => {
  const r = egr(["diff-impact", "HEAD", "--json"]);
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as {
    outsideFunctions: Array<{ file: string; lines: number[][] }>;
    ignoredFiles: Array<{ file: string; reason: string }>;
  };
  // line 18 (`VERSION`) belongs to no function
  expect(out.outsideFunctions).toEqual([{ file: "src/calc.ts", lines: [[18, 18]] }]);
  // README.md is not a source file egr indexes: named, with the reason, not silently skipped
  expect(out.ignoredFiles.map((f) => f.file)).toEqual(["README.md"]);
  expect(out.ignoredFiles[0]!.reason).toMatch(/not a source file/);
}, 60_000);

it("diff-impact refuses a file edited after the index instead of matching its lines against old function ranges", () => {
  const stale = join(work, "stale");
  const staleDb = join(work, "stale.db");
  mkdirSync(join(stale, "src"), { recursive: true });
  writeFileSync(join(stale, "src", "calc.ts"), CALC_BASE);
  git(stale, "init", "-q", "-b", "main");
  git(stale, "add", "-A");
  git(stale, "commit", "-q", "-m", "base");
  expect(egr(["index", stale], { db: staleDb, cwd: stale }).status).toBe(0);
  // an edit AFTER the index: its line numbers are not the graph's
  writeFileSync(join(stale, "src", "calc.ts"), "// a new first line shifts everything\n" + CALC_EDITED);
  const future = new Date(Date.now() + 60_000);
  utimesSync(join(stale, "src", "calc.ts"), future, future);

  const r = egr(["diff-impact", "HEAD", "--json"], { db: staleDb, cwd: stale });
  expect(r.status).toBe(1);
  const out = JSON.parse(r.stdout) as { status: string; functions: unknown[]; notAnalysed: Array<{ file: string; reason: string }> };
  expect(out.status).toBe("incomplete");
  expect(out.functions).toEqual([]);
  expect(out.notAnalysed.map((n) => [n.file, n.reason])).toEqual([["src/calc.ts", "stale"]]);
  expect(r.stderr).toMatch(/egr index .* --incremental/);
}, 120_000);

it("diff-impact on a ref git does not know is an error, not an empty answer", () => {
  const r = egr(["diff-impact", "no-such-ref-xyz"]);
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/no-such-ref-xyz/);
  expect(r.stdout).not.toMatch(/0 changed function/);
}, 60_000);

it("diff-impact says to re-index when the graph predates the end-line column, instead of answering from half a graph", async () => {
  const oldRepo = join(work, "old");
  const oldDb = join(work, "old.db");
  mkdirSync(join(oldRepo, "src"), { recursive: true });
  writeFileSync(join(oldRepo, "src", "calc.ts"), CALC_BASE);
  git(oldRepo, "init", "-q", "-b", "main");
  git(oldRepo, "add", "-A");
  git(oldRepo, "commit", "-q", "-m", "base");
  writeFileSync(join(oldRepo, "src", "calc.ts"), CALC_EDITED);
  expect(egr(["index", oldRepo], { db: oldDb, cwd: oldRepo }).status).toBe(0);
  // make it a graph from before this change: no end-line columns
  const conn = GraphConnection.open(oldDb);
  await conn.execute("ALTER TABLE Function DROP definition_end_lines");
  await conn.execute("ALTER TABLE Function DROP end_line");
  await conn.execute("CHECKPOINT");
  await conn.close();

  const r = egr(["diff-impact", "HEAD"], { db: oldDb, cwd: oldRepo });
  expect(r.status).toBe(1);
  expect(r.stderr).toMatch(/did not record where a function ends/);
  expect(r.stderr).toContain("egr index <dir>");
  expect(r.stderr).not.toContain("Binder");
  expect(r.stderr).not.toMatch(/egr index <dir> --clean/); // a plain index is enough, and --clean would drop every root of a shared graph
  expect(r.stdout).toBe(""); // no report from rows that cannot be placed

  // The fix it names works: a plain index migrates the columns in and fills them, and the same question is then answered.
  const fix = egr(["index", oldRepo], { db: oldDb, cwd: oldRepo });
  expect(fix.status, fix.stderr).toBe(0);
  const again = egr(["diff-impact", "HEAD", "--json"], { db: oldDb, cwd: oldRepo });
  expect(again.status, again.stderr).toBe(0);
  const out = JSON.parse(again.stdout) as { functions: ChangedFunction[] };
  expect(out.functions.map((f) => [f.name, f.change]).sort()).toEqual([["add", "signature"], ["helper", "body"], ["scale", "body"]]);
}, 120_000);
it("diff-impact attributes deleted lines to the function they were deleted from, and names a deletion that sat in no function", () => {
  const r1 = join(work, "del");
  const d1 = join(work, "del.db");
  mkdirSync(join(r1, "src"), { recursive: true });
  const base = [
    "export function pad(s: string): string {", // 1
    "  const a = s;", //                            2
    "  const b = a;", //                            3
    "  return b;", //                               4
    "}", //                                        5
    "// note", //                                  6
    "export const X = 1;", //                      7
    "",
  ];
  writeFileSync(join(r1, "src", "pad.ts"), base.join("\n"));
  git(r1, "init", "-q", "-b", "main");
  git(r1, "add", "-A");
  git(r1, "commit", "-q", "-m", "base");
  // delete line 3 (inside pad) and line 6 (after pad, in no function)
  writeFileSync(join(r1, "src", "pad.ts"), base.filter((_, i) => i !== 2 && i !== 5).join("\n"));
  expect(egr(["index", r1], { db: d1, cwd: r1 }).status).toBe(0);

  const r = egr(["diff-impact", "HEAD", "--json"], { db: d1, cwd: r1 });
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { functions: ChangedFunction[]; outsideFunctions: Array<{ file: string; lines: number[][]; deletedAfter?: number[] }> };
  expect(out.functions.map((f) => [f.name, f.change, f.signatureChanged, f.bodyChanged])).toEqual([["pad", "body", false, true]]);
  expect(out.outsideFunctions).toEqual([{ file: "src/pad.ts", lines: [], deletedAfter: [4] }]);
}, 120_000);

it("diff-impact tells apart two same-name definitions in one file: only the one whose lines changed is reported, with its own range", () => {
  const r2 = join(work, "redef");
  const d2 = join(work, "redef.db");
  mkdirSync(r2, { recursive: true });
  const py = (factor: number): string =>
    [
      "def run(x):", //            1
      "    return x + 1", //       2
      "", //                       3
      "def run(x):", //            4
      `    y = x * ${factor}`, //  5
      "    return y", //           6
      "",
    ].join("\n");
  writeFileSync(join(r2, "calc.py"), py(2));
  git(r2, "init", "-q", "-b", "main");
  git(r2, "add", "-A");
  git(r2, "commit", "-q", "-m", "base");
  writeFileSync(join(r2, "calc.py"), py(3));
  expect(egr(["index", r2], { db: d2, cwd: r2 }).status).toBe(0);

  const r = egr(["diff-impact", "HEAD", "--json"], { db: d2, cwd: r2 });
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { functions: ChangedFunction[] };
  expect(out.functions.map((f) => [f.name, f.startLine, f.endLine, f.change])).toEqual([["run", 4, 6, "body"]]);
}, 120_000);
it("diff-impact on a graph another process holds open for writing exits 1 and names the lock, not an empty report", async () => {
  const lockedDb = join(work, "locked.db");
  expect(egr(["index", repo], { db: lockedDb }).status).toBe(0);
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const {Database,Connection}=require(${JSON.stringify(RYU)});
       try {
         const db=new Database(${JSON.stringify(lockedDb)});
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
    const r = egr(["diff-impact", "HEAD"], { db: lockedDb });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
    expect(r.stderr).toMatch(/Could not set lock|another process has this graph open/);
    expect(r.stdout).not.toMatch(/changed function/);
  } finally {
    holder.kill();
  }
}, 120_000);

it("parseHunks reads the new-side range and the old-side count from every -U0 hunk header, with or without a count", () => {
  const patch = [
    "diff --git a/x.ts b/x.ts",
    "--- a/x.ts",
    "+++ b/x.ts",
    "@@ -3 +3 @@ one line replaced",
    "-a",
    "+b",
    "@@ -10,2 +10,0 @@ two lines deleted after line 10",
    "-c",
    "-d",
    "@@ -20,0 +21,3 @@ three lines inserted",
    "+e",
  ].join("\n");
  expect(parseHunks(patch)).toEqual([
    { newStart: 3, newCount: 1, oldCount: 1 },
    { newStart: 10, newCount: 0, oldCount: 2 },
    { newStart: 21, newCount: 3, oldCount: 0 },
  ]);
  expect(parseHunks("Binary files a/x.png and b/x.png differ")).toEqual([]);
});

it("formatDiffImpact prints every part of a report: functions, the test gap, lines in no function, what was not analysed, ignored files and index health", () => {
  const caller = { id: "t.test.ts#t", name: "t", file: "t.test.ts", line: 2, isTest: true, confidence: 0.8 };
  const fn = (name: string, over: Partial<DiffImpactResult["functions"][number]> = {}): DiffImpactResult["functions"][number] => ({
    id: `a.ts#${name}`, name, file: "a.ts", startLine: 1, endLine: 3, change: "body", signatureChanged: false, bodyChanged: true,
    added: false, isTest: false, callers: [], hasTestCaller: false, ...over,
  });
  const ignored = Array.from({ length: 12 }, (_, i) => ({ file: `doc${i}.md`, reason: "not a source file egr indexes (.md)" }));
  const report: DiffImpactResult = {
    ref: "main",
    status: "incomplete",
    filesChanged: 15,
    functions: [
      fn("sig", { change: "signature", signatureChanged: true, callers: [caller], hasTestCaller: true }),
      fn("both", { change: "signature", signatureChanged: true, bodyChanged: true }),
      fn("fresh", { added: true, change: "signature", signatureChanged: true }),
      fn("body"),
      fn("testHelper", { isTest: true }),
    ],
    untestedFunctions: ["a.ts#both", "a.ts#fresh", "a.ts#body"],
    outsideFunctions: [{ file: "a.ts", lines: [[20, 20], [30, 33]], deletedAfter: [7] }, { file: "b.ts", lines: [], deletedAfter: [2, 9] }],
    ignoredFiles: ignored,
    notAnalysed: [{ file: "c.ts", reason: "stale", detail: "edited after the graph was indexed; run `egr index . --incremental` and ask again" }],
    testJudgment: "JUDGMENT-NOTE",
    indexHealth: { filesIndexed: 9, partial: 1, failed: 0, possiblyIncomplete: true, blindspotsTotal: 1, blindspots: ["z.ts"], staleFiles: 1, staleSample: ["c.ts"] },
  };
  const text = formatDiffImpact(report);
  expect(text).toContain("INCOMPLETE: 1 file(s) could not be analysed");
  expect(text).toContain("sig (a.ts:1-3)  signature line changed");
  expect(text).toContain("both (a.ts:1-3)  signature line changed (and the body)");
  expect(text).toContain("fresh (a.ts:1-3)  new function");
  expect(text).toContain("body (a.ts:1-3)  body only");
  expect(text).toContain("testHelper (a.ts:1-3)  body only  [this is test code]");
  expect(text).toContain("t (t.test.ts:2) [test]");
  expect(text).toContain("direct callers: (none in the graph)");
  expect(text).toContain("no test caller: both, fresh, body");
  expect(text).toContain("a.ts: lines 20, 30-33; lines deleted after line 7");
  expect(text).toContain("b.ts: lines deleted after line 2, 9");
  expect(text).toContain("NOT analysed");
  expect(text).toContain("c.ts [stale] edited after the graph was indexed");
  expect(text).toContain("not source code, not analysed (12)");
  expect(text).toContain("… and 2 more (--json lists them all)");
  expect(text).toContain("index is behind");
  expect(text).toContain("possibly incomplete: 1 file(s)");
  expect(text).toContain("JUDGMENT-NOTE");

  // A clean report says there is no gap, and does not claim one.
  const clean = formatDiffImpact({ ...report, status: "ok", functions: [fn("sig", { callers: [caller], hasTestCaller: true })], untestedFunctions: [], outsideFunctions: [], ignoredFiles: [], notAnalysed: [], indexHealth: undefined });
  expect(clean).toContain("no test caller: (none");
  expect(clean).not.toContain("INCOMPLETE");
  expect(clean).not.toContain("NOT analysed");
});

it("diff-impact analyses an extension-less shebang script the index read, instead of calling it 'not a source file'", () => {
  const sh = join(work, "sh");
  const shDb = join(work, "sh.db");
  mkdirSync(join(sh, "tools"), { recursive: true });
  const script = (word: string): string => ["#!/bin/bash", "deploy() {", `  echo ${word}`, "}", ""].join("\n");
  writeFileSync(join(sh, "tools", "release"), script("one"));
  git(sh, "init", "-q", "-b", "main");
  git(sh, "add", "-A");
  git(sh, "commit", "-q", "-m", "base");
  writeFileSync(join(sh, "tools", "release"), script("two"));
  expect(egr(["index", sh], { db: shDb, cwd: sh }).status).toBe(0);

  const r = egr(["diff-impact", "HEAD", "--json"], { db: shDb, cwd: sh });
  expect(r.status, r.stderr).toBe(0);
  const out = JSON.parse(r.stdout) as { functions: ChangedFunction[]; ignoredFiles: unknown[] };
  expect(out.functions.map((f) => [f.name, f.file, f.change])).toEqual([["deploy", "tools/release", "body"]]);
  expect(out.ignoredFiles).toEqual([]);
}, 120_000);
