// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R3)
import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { cleanEnv, git, runCli } from "./helpers/xspec542.js";

/**
 * `egr hook post-edit` (XSPEC-542 R3), the built CLI run the way Claude Code runs it: the hook's JSON on stdin, the
 * answer read from stdout and the exit status. Each test makes its own repository, git history and index (so each runs
 * alone), edits a file ON DISK AFTER the index (the graph's line numbers are then out of date, as in a real session) and
 * pipes the event in.
 *
 *   src/b.ts   g (the edited function) and h (no caller anywhere)      -- cochanges with src/c.ts in 3 commits
 *   src/a.ts   f calls g (imported from ./b)
 *   src/e.ts   ALSO defines g; src/k.ts's k calls THAT g (imported from ./e)
 *   src/c.ts   a file that changes together with src/b.ts
 */

const RYU = createRequire(import.meta.url).resolve("ryugraph");

let built: BuiltEgr;
let work: string;
let seq = 0;

const B = ["export function g(x: number): number {", "  return x + 1;", "}", "", "export function h(): number {", "  return 2;", "}", ""].join("\n");
const A = ['import { g } from "./b";', "export function f(): number {", "  return g(1);", "}", ""].join("\n");
const E = ["export function g(x: number): number {", "  return x * 3;", "}", ""].join("\n");
const K = ['import { g } from "./e";', "export function k(): number {", "  return g(2);", "}", ""].join("\n");

interface Fx {
  repo: string;
  file(rel: string): string;
  hook(event: unknown | string, opts?: { cwd?: string }): { status: number | null; stdout: string; stderr: string };
  event(rel: string, oldS: string, newS: string, extra?: Record<string, unknown>): Record<string, unknown>;
}

function fixture(opts: { index?: boolean } = {}): Fx {
  const repo = join(work, `r${++seq}`);
  mkdirSync(join(repo, "src"), { recursive: true });
  const w = (rel: string, t: string): void => writeFileSync(join(repo, rel), t);
  w("src/b.ts", B);
  w("src/a.ts", A);
  w("src/e.ts", E);
  w("src/k.ts", K);
  w("src/c.ts", "export const c = 1;\n");
  git(repo, "init", "-q", "-b", "main");
  // `git commit` starts `git maintenance run --auto` in the background, and that process holds
  // .git/objects/maintenance.lock for a moment. A listing taken in that moment has one file more
  // than the next one, and the R3 "writes nothing at all" test blamed the hook (seen 2026-12-17).
  git(repo, "config", "maintenance.auto", "false");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  for (let i = 0; i < 3; i++) {
    w("src/b.ts", B + `// rev ${i}\n`);
    w("src/c.ts", `export const c = ${i + 2};\n`);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", `together ${i}`);
  }
  w("src/b.ts", B);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "b alone");
  if (opts.index !== false) {
    const r = runCli(built.cli, ["index", repo], { cwd: repo });
    if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  }
  return {
    repo,
    file: (rel) => join(repo, rel),
    hook: (event, o = {}) => runCli(built.cli, ["hook", "post-edit"], { cwd: o.cwd ?? repo, input: typeof event === "string" ? event : JSON.stringify(event) }),
    event: (rel, oldS, newS, extra = {}) => ({ session_id: "s-1", cwd: repo, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(repo, rel), old_string: oldS, new_string: newS }, ...extra }),
  };
}

/** What the hook says to the agent, or null for no output. */
const context = (stdout: string): string | null => {
  if (stdout === "") return null;
  const o = JSON.parse(stdout);
  expect(o.hookSpecificOutput.hookEventName).toBe("PostToolUse");
  return o.hookSpecificOutput.additionalContext as string;
};

const usage = (repo: string): string[][] =>
  readFileSync(join(repo, ".engram", "hook-usage.tsv"), "utf8").trimEnd().split("\n").map((l) => l.split("\t"));

beforeAll(() => {
  built = buildEgr();
  work = realpathSync(mkdtempSync(join(tmpdir(), "egr-hook-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

it("R3: an edit in g prints g's direct caller as name (file:line), not the callers of the other g, plus the top co-changed files", () => {
  const fx = fixture();
  // Edit AFTER the index, and push g down by three lines first: the graph's line numbers no longer match the file.
  const edited = ["// a", "// b", "// c", B.replace("x + 1", "x + 2")].join("\n");
  writeFileSync(fx.file("src/b.ts"), edited);
  const r = fx.hook(fx.event("src/b.ts", "x + 1", "x + 2"));
  expect(r.status, r.stderr).toBe(0);
  expect(r.stderr).toBe("");
  const ctx = context(r.stdout)!;
  expect(ctx).toContain("g (src/b.ts:4) has 1 direct caller(s): f (src/a.ts:2)");
  expect(ctx).not.toContain("k (");
  expect(ctx).toContain("src/c.ts (4x)");
  expect(ctx).not.toContain("src/a.ts (");

  // one record of what it did
  const rows = usage(fx.repo);
  expect(rows[0]).toEqual(["ts", "session", "file", "functions", "attached", "note"]);
  expect(rows).toHaveLength(2);
  expect(rows[1]![1]).toBe("s-1");
  expect(rows[1]![2]).toBe(fx.file("src/b.ts"));
  expect(rows[1]![3]).toBe("g");
  expect(rows[1]![4]).toBe("2"); // one caller line and one co-changed file
});

it("R3: the same name in another file is told apart: editing e.ts's g names k, never f", () => {
  const fx = fixture();
  writeFileSync(fx.file("src/e.ts"), E.replace("x * 3", "x * 4"));
  const ctx = context(fx.hook(fx.event("src/e.ts", "x * 3", "x * 4")).stdout)!;
  expect(ctx).toContain("g (src/e.ts:1) has 1 direct caller(s): k (src/k.ts:2)");
  expect(ctx).not.toContain("f (");
});

it("R3: an edit in a function nobody calls prints nothing (even though the file has co-change history), exit 0, and is recorded with 0 attached", () => {
  const fx = fixture();
  writeFileSync(fx.file("src/b.ts"), B.replace("return 2;", "return 3;"));
  const r = fx.hook(fx.event("src/b.ts", "return 2;", "return 3;"));
  expect(r.status).toBe(0);
  expect(r.stdout).toBe("");
  const rows = usage(fx.repo);
  expect(rows).toHaveLength(2);
  expect(rows[1]!.slice(3, 5)).toEqual(["h", "0"]);
  expect(rows[1]![5]).toContain("no direct callers");
});

it("R3: a Write of a whole file reads the same callers", () => {
  const fx = fixture();
  writeFileSync(fx.file("src/b.ts"), B.replace("x + 1", "x + 9"));
  const ev = { session_id: "s-2", cwd: fx.repo, tool_name: "Write", tool_input: { file_path: fx.file("src/b.ts"), content: B.replace("x + 1", "x + 9") } };
  const ctx = context(fx.hook(ev).stdout)!;
  expect(ctx).toContain("f (src/a.ts:2)");
});

it("R3: events that are not an edit of source code print nothing and are not recorded", () => {
  const fx = fixture();
  expect(fx.hook(fx.event("src/b.ts", "x", "y", { tool_name: "Bash" })).stdout).toBe("");
  writeFileSync(fx.file("notes.md"), "text");
  const md = fx.hook(fx.event("notes.md", "t", "text"));
  expect(md.status).toBe(0);
  expect(md.stdout).toBe("");
  expect(existsSync(join(fx.repo, ".engram", "hook-usage.tsv"))).toBe(false);
});

it("R3: no index, bad JSON, an empty stdin, a vanished file and an unknown option all exit 0 with no output at all", () => {
  const noIndex = fixture({ index: false });
  writeFileSync(noIndex.file("src/b.ts"), B.replace("x + 1", "x + 2"));
  const r1 = noIndex.hook(noIndex.event("src/b.ts", "x + 1", "x + 2"));
  expect([r1.status, r1.stdout, r1.stderr]).toEqual([0, "", ""]);

  const fx = fixture();
  for (const bad of ["{ not json", "", "[]", "null"]) {
    const r = fx.hook(bad);
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
  }
  unlinkSync(fx.file("src/a.ts"));
  const gone = fx.hook(fx.event("src/a.ts", "g(1)", "g(2)"));
  expect([gone.status, gone.stdout, gone.stderr]).toEqual([0, "", ""]);
  expect(usage(fx.repo).at(-1)![5]).toMatch(/^error: /);

  // an option the command does not have: still exit 0, nothing printed (the usual error path would print and exit 1)
  const opt = runCli(built.cli, ["hook", "post-edit", "--no-such-option"], { cwd: fx.repo, input: "{}" });
  expect([opt.status, opt.stdout, opt.stderr]).toEqual([0, "", ""]);
});

/** Every path under `dir`, relative, sorted: what a directory holds. */
function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const rel = join(d, e.name).slice(dir.length + 1);
      out.push(e.isDirectory() ? rel + "/" : rel);
      if (e.isDirectory()) walk(join(d, e.name));
    }
  };
  walk(dir);
  return out.sort();
}

it("R3: in a project with no graph the hook writes nothing at all: the directory holds exactly what it held before, no .engram", () => {
  const fx = fixture({ index: false });
  writeFileSync(fx.file("src/b.ts"), B.replace("x + 1", "x + 2"));
  const before = listing(fx.repo);
  expect(before).not.toContain(".engram/");
  for (const ev of [fx.event("src/b.ts", "x + 1", "x + 2"), fx.event("src/gone.ts", "a", "b"), { tool_name: "Write", cwd: fx.repo, tool_input: { file_path: fx.file("src/b.ts"), content: "x" } }]) {
    const r = fx.hook(ev);
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
  }
  expect(listing(fx.repo)).toEqual(before);
  // and with a graph the same edit is recorded beside it
  const indexed = fixture();
  writeFileSync(indexed.file("src/b.ts"), B.replace("x + 1", "x + 2"));
  indexed.hook(indexed.event("src/b.ts", "x + 1", "x + 2"));
  expect(existsSync(join(indexed.repo, ".engram", "hook-usage.tsv"))).toBe(true);
});

it("R3: a graph another process holds locked ends with exit 0 and no output", async () => {
  const fx = fixture();
  writeFileSync(fx.file("src/b.ts"), B.replace("x + 1", "x + 2"));
  const holder = spawn(
    process.execPath,
    [
      "-e",
      `const {Database,Connection}=require(${JSON.stringify(RYU)});
       try {
         const db=new Database(${JSON.stringify(join(fx.repo, ".engram", "graph.db"))});
         const c=new Connection(db);
         c.query("RETURN 1").then(()=>process.stdout.write("held\\n")).catch((e)=>{console.error(String(e));process.exit(3);});
         setInterval(()=>{},1000);
       } catch(e){console.error(String(e));process.exit(3);}`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  ); // another process with the graph open for writing, as a running `egr index` is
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
    const r = fx.hook(fx.event("src/b.ts", "x + 1", "x + 2"));
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
    expect(usage(fx.repo).at(-1)![5]).toMatch(/^error: /);
  } finally {
    holder.kill();
    await new Promise((res) => holder.once("exit", res));
  }
  // and once the writer is gone the same event is answered
  expect(context(fx.hook(fx.event("src/b.ts", "x + 1", "x + 2")).stdout)).toContain("f (src/a.ts:2)");
});

it("R3: the hook that `egr setup` writes is the command that answers (setup, then run its own command line)", () => {
  const fx = fixture();
  expect(runCli(built.cli, ["setup", "claude-code"], { cwd: fx.repo }).status).toBe(0);
  const settings = JSON.parse(readFileSync(join(fx.repo, ".claude", "settings.local.json"), "utf8"));
  const cmd: string = settings.hooks.PostToolUse[0].hooks[0].command;
  expect(cmd).toBe("egr hook post-edit");
  // run that command line's arguments through the built CLI
  writeFileSync(fx.file("src/b.ts"), B.replace("x + 1", "x + 2"));
  const r = runCli(built.cli, cmd.split(" ").slice(1), { cwd: fx.repo, input: JSON.stringify(fx.event("src/b.ts", "x + 1", "x + 2")) });
  expect(context(r.stdout)).toContain("f (src/a.ts:2)");
});
