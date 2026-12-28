// SPDX-License-Identifier: MIT
/**
 * `egr watch` from its entry point: the decision that asked for it (DEC-151 D1, D3), case by case.
 *
 *  - an edit that is not committed can be queried within seconds;
 *  - when the system cannot watch the files any more, it stops and says so, instead of running on without seeing anything;
 *  - a branch switch is followed, with one graph for all branches and with one graph per branch;
 *  - an edit in a linked worktree inside the directory is not this watcher's business.
 *
 * Everything runs the built CLI as a child process and reads the effect back with a query. Running out of watches is
 * produced two ways: a module loaded into the process makes `fs.watch` answer as the system does (every platform), and on
 * Linux the kernel's own limit is lowered for the process, where the machine allows that.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cleanGitEnv } from "../src/code-graph/incremental.js";
import { removeWorkDir, stopAndWait } from "./helpers/child-cleanup.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

let built: BuiltEgr;
const cleanups: Array<() => void | Promise<void>> = [];

beforeAll(() => {
  built = buildEgr();
}, 120_000);

afterAll(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  built?.cleanup();
}, 120_000);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const HELPER = "export function helper() { return 1; }\n";
const caller = (name: string): string => `export function ${name}() { return helper(); }\n`;

interface Project {
  work: string;
  proj: string;
  env: NodeJS.ProcessEnv;
}

/**
 * Nothing of the machine's own git or egr settings reaches the cases. `cleanGitEnv` matters most: this suite also runs
 * inside a git hook, whose GIT_* variables would send every `git init` and `git commit` below to the real repository.
 */
function cleanEnv(work: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...cleanGitEnv(), GIT_CONFIG_GLOBAL: join(work, "no-gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of ["ENGRAM_DB", "CODESAGE_DB", "ENGRAM_ISOLATION", "CODESAGE_ISOLATION", "NODE_OPTIONS"]) delete env[k];
  return env;
}

function project(): Project {
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-watch-entry-")));
  cleanups.push(() => removeWorkDir(work));
  const proj = join(work, "proj");
  mkdirSync(proj);
  writeFileSync(join(proj, "a.ts"), HELPER + caller("first"));
  return { work, proj, env: cleanEnv(work) };
}

function git(p: Project, args: string[], cwd = p.proj): void {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd, env: p.env, stdio: "pipe" });
}

interface Running {
  child: ChildProcess;
  out(): string;
  err(): string;
  /** How many index runs have ended well, the first catch-up included. */
  runs(): number;
  /** Wait until a run has ended that this method has not returned for yet (the first catch-up does not count). */
  nextRun(): Promise<void>;
  waitFor(re: RegExp): Promise<void>;
  exit(): Promise<number | null>;
}

/** `egr watch .` in the project, with a short debounce. */
function watch(p: Project, opts: { args?: string[]; env?: NodeJS.ProcessEnv; via?: (cmd: string[]) => string[] } = {}): Running {
  const cmd = [process.execPath, built.cli, "watch", ".", "--debounce", "300", ...(opts.args ?? [])];
  const [bin, ...rest] = opts.via ? opts.via(cmd) : cmd;
  const child = spawn(bin!, rest, { cwd: p.proj, env: { ...p.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let seen = 1; // the first catch-up
  const runs = (): number => (out.match(/^\[watch\] index done/gm) ?? []).length;
  child.stdout!.on("data", (d) => (out += String(d)));
  child.stderr!.on("data", (d) => (err += String(d)));
  cleanups.push(() => stopAndWait(child));
  const until = async (what: string, done: () => boolean): Promise<void> => {
    const end = Date.now() + 60_000;
    while (!done()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}\nstdout: ${out}\nstderr: ${err}`);
      await sleep(50);
    }
  };
  return {
    child,
    out: () => out,
    err: () => err,
    runs,
    async nextRun() {
      await until("an index run", () => runs() > seen || child.exitCode !== null);
      if (runs() <= seen) throw new Error(`egr watch exited ${child.exitCode}\nstdout: ${out}\nstderr: ${err}`);
      seen = runs();
    },
    waitFor: (re) =>
      until(String(re), () => {
        if (!re.test(out) && child.exitCode !== null) throw new Error(`egr watch exited ${child.exitCode}\nstdout: ${out}\nstderr: ${err}`);
        return re.test(out);
      }),
    async exit() {
      await until("egr watch to end", () => child.exitCode !== null);
      return child.exitCode;
    },
  };
}

/** Who calls `helper`, as `egr callers` answers in the project now; undefined while the graph is locked or not there. */
function callers(p: Project, args: string[] = [], cwd = p.proj): string[] | undefined {
  const r = runEgr(built.cli, ["callers", "helper", "--json", ...args], { env: p.env, cwd });
  return r.status === 0 ? (JSON.parse(r.stdout) as Array<{ name: string }>).map((n) => n.name).sort() : undefined;
}

/**
 * Wait until the answer is `expected`; returns how long that took, in ms. It asks once after each run of `w`, not every
 * 100 ms: a query holds the graph while it reads, so a test that asks all the time locks out the run it is waiting for
 * (measured under load: three refused runs and 3.5 s of back-off, all of the test's own making).
 */
async function answers(w: Running, p: Project, expected: string[], args: string[] = []): Promise<number> {
  const from = Date.now();
  for (;;) {
    await w.nextRun(); // throws after 60 s without one
    const now = callers(p, args);
    if (JSON.stringify(now) === JSON.stringify(expected)) return Date.now() - from;
    if (Date.now() - from > 60_000) throw new Error(`callers of helper: wanted ${JSON.stringify(expected)}, last answer ${JSON.stringify(now)}\nstdout: ${w.out()}`);
  }
}

/**
 * A module for `node --require` that makes `fs.watch` answer as a system that has run out: every call after the first
 * `allowed` throws, and once the file `gone` exists a watch that was granted fails.
 */
function exhausted(p: Project, code: "ENOSPC" | "EMFILE", allowed: number): { env: NodeJS.ProcessEnv; failNow: () => void } {
  const gone = join(p.work, "fail-now");
  const preload = join(p.work, "exhausted.cjs");
  writeFileSync(
    preload,
    `const fs = require("node:fs"); const real = fs.watch; let n = 0;
const fail = (path) => Object.assign(new Error("${code}: no more watches, watch '" + path + "'"), { code: "${code}" });
fs.watch = (path, ...rest) => {
  if (++n > ${allowed}) throw fail(path);
  const w = real(path, ...rest);
  const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(gone)})) { clearInterval(t); w.emit("error", fail(path)); } }, 50);
  w.on("close", () => clearInterval(t));
  return w;
};
require("node:module").syncBuiltinESMExports();
`,
  );
  return { env: { NODE_OPTIONS: `--require ${JSON.stringify(preload)}` }, failNow: () => writeFileSync(gone, "") };
}

/** What every "cannot watch any more" message must hold: what to run instead, and (for the limit) what to raise. */
function expectClearStop(w: Running, code: string): void {
  expect(w.err()).toContain(code);
  expect(w.err()).toContain("egr index . --incremental");
  expect(w.err()).toMatch(code === "ENOSPC" ? /fs\.inotify\.max_user_watches/ : /ulimit -n/);
}

describe("egr watch, from the command", () => {
  it("egr watch re-indexes an edited but uncommitted file so that egr callers returns the new caller within a few seconds, and stops with a clear message instead of silently when the OS watch limit is exhausted", async () => {
    const p = project();
    const { env, failNow } = exhausted(p, "ENOSPC", Infinity);
    const w = watch(p, { env });
    await w.waitFor(/^\[watch\] ready$/m);
    const asked = Date.now();
    expect(callers(p)).toEqual(["first"]);
    const oneQuery = Date.now() - asked;

    writeFileSync(join(p.proj, "a.ts"), HELPER + caller("first") + caller("second"));
    const took = await answers(w, p, ["first", "second"]);
    // Measured: 1.8 s where one query takes 0.8 s. The limit is 10 s, and more only on a machine so busy that one
    // query takes over a second (a full test run beside it): the wait is a debounce, one run and one query.
    expect(took, `one query takes ${oneQuery} ms\nstdout: ${w.out()}\nstderr: ${w.err()}`).toBeLessThan(Math.max(10_000, 10 * oneQuery));

    // The record of the run: when, how long it took, how soon after the edit (file count and result are in the summary).
    expect(w.out()).toMatch(/^\[watch\] index done \(a\.ts\): .*1 file\(s\) parsed.* \[\d{4}-\d\d-\d\d \d\d:\d\d:\d\d, took \d+\.\d s, \d+\.\d s after the change\]$/m);

    failNow(); // the system takes the watch away while it is idle
    expect(await w.exit()).toBe(1);
    expect(w.err()).toContain("[watch] stopped: the file watcher failed");
    expectClearStop(w, "ENOSPC");
  }, 120_000);

  it.each(["ENOSPC", "EMFILE"] as const)("when the files cannot be watched from the start (%s) it exits 1 with the same advice and never says ready", async (code) => {
    const p = project();
    const w = watch(p, exhausted(p, code, 0));
    expect(await w.exit()).toBe(1);
    expect(w.err()).toContain("cannot watch .");
    expectClearStop(w, code);
    expect(w.out()).not.toContain("ready");
  }, 60_000);
});

/** Run a command in a user namespace of its own whose limit on inotify watches is `limit`. */
const withKernelLimit = (limit: number) => (cmd: string[]): string[] => ["unshare", "-Ur", "sh", "-c", `echo ${limit} > /proc/sys/user/max_inotify_watches && exec "$@"`, "sh", ...cmd];
const kernelLimitWorks = process.platform === "linux" && spawnSync("unshare", withKernelLimit(9)(["true"]).slice(1)).status === 0;

// `fs.watch(dir, { recursive: true })` on Linux swallows this failure (see watch-tree.ts), which no stand-in shows.
describe.runIf(kernelLimitWorks)("egr watch, with the Linux kernel's own limit on watches", () => {
  function wide(dirs: number): Project {
    const p = project();
    for (let i = 0; i < dirs; i += 1) mkdirSync(join(p.proj, `d${i}`));
    return p;
  }

  it("a tree that needs more watches than there are: exit 1 before it says ready", async () => {
    const w = watch(wide(30), { via: withKernelLimit(20) });
    expect(await w.exit()).toBe(1);
    expectClearStop(w, "ENOSPC");
    expect(w.out()).not.toContain("ready");
  }, 60_000);

  it("a directory that appears later and cannot be watched: it stops then", async () => {
    const p = wide(10);
    const w = watch(p, { via: withKernelLimit(11) }); // ten directories and the root
    await w.waitFor(/^\[watch\] ready$/m);
    mkdirSync(join(p.proj, "one-too-many"));
    expect(await w.exit()).toBe(1);
    expect(w.err()).toContain("[watch] stopped: the file watcher failed");
    expectClearStop(w, "ENOSPC");
  }, 60_000);
});

describe("egr watch follows a branch switch", () => {
  /** `main` has the caller `first`; `other` has `second` in its place and 30 more files. */
  function twoBranches(): Project {
    const p = project();
    git(p, ["init", "-q", "-b", "main"]);
    writeFileSync(join(p.proj, ".gitignore"), ".engram/\n");
    git(p, ["add", "."]);
    git(p, ["commit", "-q", "-m", "main"]);
    git(p, ["switch", "-q", "-c", "other"]);
    writeFileSync(join(p.proj, "a.ts"), HELPER + caller("second"));
    for (let i = 0; i < 30; i += 1) writeFileSync(join(p.proj, `more${i}.ts`), `export const v${i} = ${i};\n`);
    git(p, ["add", "."]);
    git(p, ["commit", "-q", "-m", "other"]);
    git(p, ["switch", "-q", "main"]);
    return p;
  }

  it("one graph for all branches: queries read the branch checked out now, after one run for the whole switch", async () => {
    const p = twoBranches();
    const w = watch(p);
    await w.waitFor(/^\[watch\] ready$/m);
    await sleep(1_000); // events of the files written just before are not the switch's
    const before = w.runs();
    git(p, ["switch", "-q", "other"]);
    await answers(w, p, ["second"]);
    await sleep(1_500); // a second run would have started by now
    expect(w.runs() - before).toBe(1);
  }, 120_000);

  it("one graph per branch: a new branch with the same files gets its graph without an edit, and going back finds the first one up to date", async () => {
    const p = twoBranches();
    const iso = ["--isolation", "git-branch"];
    const w = watch(p, { args: iso });
    await w.waitFor(/^\[watch\] ready$/m);
    expect(callers(p, iso)).toEqual(["first"]);

    git(p, ["switch", "-q", "-c", "same-files"]); // no file changes: only HEAD does
    await answers(w, p, ["first"], iso);
    git(p, ["switch", "-q", "other"]);
    await answers(w, p, ["second"], iso);
    git(p, ["switch", "-q", "main"]);
    await answers(w, p, ["first"], iso);
    expect(w.err()).toBe("");
  }, 120_000);
});

describe("egr watch and linked worktrees", () => {
  it("an edit in a linked worktree inside the directory changes nothing in the main graph and starts no run; egr watch in the worktree keeps a graph of its own", async () => {
    const p = project();
    git(p, ["init", "-q", "-b", "main"]);
    writeFileSync(join(p.proj, ".gitignore"), ".engram/\n.trees/\n");
    git(p, ["add", "."]);
    git(p, ["commit", "-q", "-m", "main"]);
    git(p, ["worktree", "add", "-q", "-b", "side", ".trees/side"]);
    const side: Project = { ...p, proj: join(p.proj, ".trees/side") };

    const w = watch(p);
    await w.waitFor(/^\[watch\] ready$/m);
    const inSide = watch(side);
    await inSide.waitFor(/^\[watch\] ready$/m);
    await sleep(1_000);
    const before = w.runs();

    writeFileSync(join(side.proj, "a.ts"), HELPER + caller("onlyInWorktree"));
    await answers(inSide, side, ["onlyInWorktree"]);
    await sleep(1_500);
    expect(callers(p)).toEqual(["first"]);
    expect(w.runs()).toBe(before);

    writeFileSync(join(p.proj, "a.ts"), HELPER + caller("inMain")); // and it is still watching its own files
    await answers(w, p, ["inMain"]);
  }, 120_000);
});
