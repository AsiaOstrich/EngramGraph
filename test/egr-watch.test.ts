// SPDX-License-Identifier: MIT
/**
 * `egr watch <dir>` — the index follows the files — and `indexHealth.staleFiles`,
 * which says so when it does not (yet).
 *
 * Every case goes through the built entry points as a user does: `egr watch` as a child process, `egr callers` /
 * `egr explore` as child processes, the MCP server over stdio. The effect is READ BACK (the new function is returned by
 * a query; `staleFiles` appears and disappears in an answer), never inferred from a log line alone.
 *
 * Each case builds its own project and graph, so it runs alone.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { removeWorkDir, stopAndWait } from "./helpers/child-cleanup.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";
import { graphOwnFiles, isRelevantChange } from "../src/cli/watch.js";

const require_ = createRequire(import.meta.url);
const RYU = require_.resolve("ryugraph");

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

/** A scratch project with its own graph file (outside the project, so nothing the index writes is a source change). */
function scratch(): { work: string; proj: string; db: string; env: NodeJS.ProcessEnv } {
  const work = mkdtempSync(join(tmpdir(), "egr-watch-"));
  cleanups.push(() => removeWorkDir(work));
  const proj = join(work, "proj");
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "a.ts"), "export function helper() { return 1; }\nexport function main() { return helper(); }\n");
  const db = join(work, "graph.db");
  return { work, proj, db, env: { ...process.env, ENGRAM_DB: db } };
}

/** Add a function that calls `helper`, a little after the last index finished (so its mtime is later than the index's start). */
async function addFunction(proj: string): Promise<void> {
  await sleep(60);
  appendFileSync(join(proj, "a.ts"), "export function freshlyAdded() { return helper(); }\n");
}

/** Enough files that an index run takes seconds, not milliseconds. Each calls the previous function of its file. */
function addFillers(proj: string): void {
  for (let i = 0; i < 40; i += 1) {
    const fns = Array.from({ length: 8 }, (_v, j) => `export function f${i}_${j}(x: number) { return ${j === 0 ? `x + ${i}` : `f${i}_0(x) + ${j}`}; }`);
    writeFileSync(join(proj, `filler${i}.ts`), fns.join("\n") + "\n");
  }
}

interface Watcher {
  child: ChildProcess;
  out(): string;
  err(): string;
  waitFor(re: RegExp, ms?: number): Promise<void>;
  stop(): Promise<number | null>;
}

function startWatch(s: { work: string; proj: string; env: NodeJS.ProcessEnv }, extra: string[] = [], spawnOpts: { detached?: boolean } = {}): Watcher {
  const child = spawn(process.execPath, [built.cli, "watch", s.proj, ...extra], { cwd: s.work, env: s.env, stdio: ["ignore", "pipe", "pipe"], ...spawnOpts });
  let out = "";
  let err = "";
  child.stdout!.on("data", (d) => (out += String(d)));
  child.stderr!.on("data", (d) => (err += String(d)));
  cleanups.push(() => stopAndWait(child));
  const w: Watcher = {
    child,
    out: () => out,
    err: () => err,
    async waitFor(re, ms = 60_000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (re.test(out)) return;
        if (child.exitCode !== null) throw new Error(`egr watch exited ${child.exitCode} before ${re}\nstdout: ${out}\nstderr: ${err}`);
        await sleep(100);
      }
      throw new Error(`timed out waiting for ${re}\nstdout: ${out}\nstderr: ${err}`);
    },
    async stop() {
      if (child.exitCode !== null) return child.exitCode;
      child.kill("SIGTERM");
      const end = Date.now() + 30_000;
      while (child.exitCode === null && Date.now() < end) await sleep(100);
      return child.exitCode;
    },
  };
  return w;
}

/** Run a query until `pick` returns something; a refused open (the writer is in the way for a moment) is retried. */
async function until<T>(what: string, ms: number, pick: () => T | undefined): Promise<T> {
  const end = Date.now() + ms;
  let last = "";
  while (Date.now() < end) {
    try {
      const v = pick();
      if (v !== undefined) return v;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for: ${what} ${last}`);
}

/** Names of the functions that call `helper`, or undefined when the query was refused or answered nothing usable. */
function callersOfHelper(s: { work: string; env: NodeJS.ProcessEnv }): string[] | undefined {
  const r = runEgr(built.cli, ["callers", "helper", "--json"], { env: s.env, cwd: s.work });
  if (r.status !== 0) return undefined; // locked by the writer for a moment
  return (JSON.parse(r.stdout) as Array<{ name: string }>).map((n) => n.name);
}

interface ExploreOut {
  status: string;
  indexHealth?: { staleFiles?: number; staleSample?: string[] };
}
function exploreHelper(s: { work: string; env: NodeJS.ProcessEnv }): ExploreOut | undefined {
  const r = runEgr(built.cli, ["explore", "helper", "--json"], { env: s.env, cwd: s.work });
  if (r.status !== 0) return undefined;
  return JSON.parse(r.stdout) as ExploreOut;
}

describe("egr watch: the graph follows the files", () => {
  it("a function added while `egr watch` runs is returned by `egr callers`, with no `egr index` run by hand [egr-watch-follows-edit]", async () => {
    const s = scratch();
    const w = startWatch(s, ["--debounce", "200"]);
    await w.waitFor(/\[watch\] ready/);
    // The initial catch-up built the graph from nothing: the original callers are there already.
    expect(callersOfHelper(s)).toEqual(["main"]);

    await addFunction(s.proj);

    const names = await until("freshlyAdded among the callers of helper", 60_000, () => {
      const n = callersOfHelper(s);
      return n && n.includes("freshlyAdded") ? n : undefined;
    });
    expect(names.sort()).toEqual(["freshlyAdded", "main"]);
    expect(w.out()).toMatch(/\[watch\] index done/);
    await w.stop();
  }, 120_000);

  it("a path that is not source (notes.txt, node_modules, .engram) does not start an index run [egr-watch-ignores-noise]", async () => {
    const s = scratch();
    const w = startWatch(s, ["--debounce", "200"]);
    await w.waitFor(/\[watch\] ready/);
    const runs = (): number => (w.out().match(/\[watch\] index done/g) ?? []).length;
    expect(runs()).toBe(1); // the initial catch-up

    await sleep(60);
    writeFileSync(join(s.proj, "notes.txt"), "not code\n");
    mkdirSync(join(s.proj, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(s.proj, "node_modules", "pkg", "x.ts"), "export function vendored() { return 1; }\n");
    mkdirSync(join(s.proj, ".engram"), { recursive: true });
    writeFileSync(join(s.proj, ".engram", "y.ts"), "export function own() { return 1; }\n");
    await sleep(2_000); // ten times the debounce

    expect(runs()).toBe(1);
    // ...and a real source edit right after still gets through (the watcher is alive, it just ignored those).
    await addFunction(s.proj);
    await until("the second index run", 60_000, () => (runs() >= 2 ? true : undefined));
    await w.stop();
  }, 120_000);

  it("a graph file with no extension kept inside the watched directory does not start runs of its own [egr-watch-own-graph]", async () => {
    const base = scratch();
    // `egr watch` indexes a file with no extension, and so this graph file would look like one.
    const db = join(base.proj, "graphfile");
    const s = { ...base, db, env: { ...base.env, ENGRAM_DB: db } };
    const w = startWatch(s, ["--debounce", "200"]);
    await w.waitFor(/\[watch\] ready/);
    const runs = (): number => (w.out().match(/\[watch\] index done/g) ?? []).length;
    await sleep(4_000); // twenty debounces: the writes of the catch-up itself have long been seen
    expect(runs()).toBe(1);

    // ...and the watcher is still following the source.
    await addFunction(s.proj);
    await until("freshlyAdded among the callers of helper", 60_000, () => (callersOfHelper(s)?.includes("freshlyAdded") ? true : undefined));
    await sleep(4_000);
    expect(runs()).toBe(2); // the one run for the edit; the graph written by it started no third
    await w.stop();
  }, 120_000);

  it("SIGTERM stops it with exit 0 and leaves the graph readable [egr-watch-stops-cleanly]", async () => {
    if (process.platform === "win32") return; // no SIGTERM to send
    const s = scratch();
    const w = startWatch(s, ["--debounce", "200"]);
    await w.waitFor(/\[watch\] ready/);
    expect(await w.stop()).toBe(0);
    expect(callersOfHelper(s)).toEqual(["main"]);
  }, 120_000);

  it("Ctrl-C reaches the whole foreground process group, and the index run in progress still finishes and leaves a readable graph [egr-watch-ctrl-c-group]", async () => {
    if (process.platform === "win32") return; // process groups and SIGINT to a group are POSIX
    const s = scratch();
    addFillers(s.proj);
    // The index run is held at its start until this test lets it go, so it IS in progress when the signal arrives. A fixed
    // wait is a guess about speed: on an idle machine the run was over within the 500 ms this test used to sleep.
    const started = join(s.work, "index-started");
    const go = join(s.work, "index-go");
    const hook = join(s.work, "hold-index.cjs");
    writeFileSync(
      hook,
      `const fs=require("fs");
       if(process.argv[2]==="index"){fs.writeFileSync(${JSON.stringify(started)},"");const nap=new Int32Array(new SharedArrayBuffer(4));
       for(const end=Date.now()+60000;!fs.existsSync(${JSON.stringify(go)})&&Date.now()<end;)Atomics.wait(nap,0,0,20);}`,
    );
    // `detached` makes the watcher the leader of its own process group, which is what a terminal's foreground group is.
    const w = startWatch({ ...s, env: { ...s.env, NODE_OPTIONS: `--require=${hook}` } }, ["--debounce", "200"], { detached: true });
    cleanups.push(() => {
      try {
        process.kill(-w.child.pid!, "SIGKILL");
      } catch {
        /* already gone */
      }
    });
    await until("the watcher's index run to start", 60_000, () => (existsSync(started) ? true : undefined));
    process.kill(-w.child.pid!, "SIGINT"); // what the terminal does on Ctrl-C: every process in the group, not only the watcher
    await w.waitFor(/\[watch\] stopping/); // the watcher has seen the signal while the run is still going
    writeFileSync(go, "");

    const end = Date.now() + 120_000;
    while (w.child.exitCode === null && Date.now() < end) await sleep(100);
    // It was told it was mid-run, waited for the run, and the run was not killed by the same signal.
    expect(w.out()).toMatch(/\[watch\] stopping: letting the index run in progress finish/);
    expect(w.err()).not.toMatch(/initial index failed/);
    expect(w.child.exitCode).toBe(0);
    expect(w.out()).toMatch(/\[watch\] index done \(initial\)/);
    // The effect, read back: the graph holds the project, files and all.
    expect(callersOfHelper(s)).toEqual(["main"]);
    const r = runEgr(built.cli, ["callers", "f39_0", "--json"], { env: s.env, cwd: s.work });
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as Array<{ name: string }>).map((n) => n.name)).toContain("f39_1"); // the last file's function is in the graph
  }, 180_000);

  it("the watcher being SIGKILLed mid-run does not stop the index run it started: the orphan exits 0, and the graph and the incremental state are complete [egr-watch-orphan-run]", async () => {
    if (process.platform === "win32") return; // detached + SIGKILL of a single pid are POSIX; Windows is untested (see CHANGELOG)
    const s = scratch();
    addFillers(s.proj);
    // Record every egr process's start and its exit code: the orphan has no parent left to wait for it.
    const log = join(s.work, "exit-log.jsonl");
    const hook = join(s.work, "exit-log.cjs");
    writeFileSync(
      hook,
      `const fs=require("fs");const log=process.env.EGR_TEST_EXIT_LOG;
       if(log){const cmd=process.argv[2];fs.appendFileSync(log,JSON.stringify({ev:"start",pid:process.pid,cmd,t:Date.now()})+"\\n");
       process.on("exit",(code)=>fs.appendFileSync(log,JSON.stringify({ev:"exit",pid:process.pid,cmd,code,t:Date.now()})+"\\n"));}`,
    );
    const env = { ...s.env, EGR_TEST_EXIT_LOG: log, NODE_OPTIONS: `--require=${hook}` };
    const events = (): Array<{ ev: string; pid: number; cmd: string; code?: number; t: number }> =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];

    const w = startWatch({ ...s, env }, ["--debounce", "200"]);
    // Poll tightly: the kill has to land while the run is still indexing, and every poll interval is time the run can use up.
    let run: { ev: string; pid: number; cmd: string; code?: number; t: number } | undefined;
    for (const end = Date.now() + 60_000; !run && Date.now() < end; ) {
      run = events().find((e) => e.ev === "start" && e.cmd === "index");
      if (!run) await sleep(5);
    }
    if (!run) throw new Error("timed out waiting for the watcher's index run to start");
    // Only the watcher is killed. Its pipe to the run (stdout and stderr) is closed with it, while the run is still indexing.
    expect(events().some((e) => e.ev === "exit" && e.pid === run!.pid), "the run had already exited before the kill").toBe(false);
    process.kill(w.child.pid!, "SIGKILL");
    const killedAt = Date.now();
    const exitOf = (): { ev: string; pid: number; cmd: string; code?: number; t: number } | undefined => events().find((e) => e.ev === "exit" && e.pid === run!.pid);
    const exited = await until("the orphaned index run to exit", 120_000, exitOf);
    // The premise of this test is that the run was still going when the watcher died. If it had already ended, the orphan
    // path was never exercised and a pass would prove nothing: fail (the project must be large enough that this cannot happen).
    expect(exited.t, "the index run was already over when the watcher was killed: the test did not exercise an orphaned run").toBeGreaterThanOrEqual(killedAt);
    await until("the killed watcher to be reaped", 10_000, () => (w.child.signalCode !== null || w.child.exitCode !== null ? true : undefined));
    expect(w.child.signalCode, "the watcher died by the kill").toBe("SIGKILL");
    // It was killed by neither the signal nor a write to the closed pipe: it finished and exited 0.
    expect(exited.code).toBe(0);

    // The effect, read back. The graph reads and holds the whole project (the last file too).
    expect(callersOfHelper(s)).toEqual(["main"]);
    const r = runEgr(built.cli, ["callers", "f39_0", "--json"], { env: s.env, cwd: s.work });
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as Array<{ name: string }>).map((n) => n.name)).toContain("f39_1");
    // The incremental state is whole: the next incremental run finds nothing left to parse.
    const again = runEgr(built.cli, ["index", s.proj, "--incremental"], { env: s.env, cwd: s.work });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/incremental: 0 file\(s\) parsed \(0 changed, 0 new\)/);
  }, 180_000);

  it("`egr index` whose stdout and stderr readers are gone (a closed pipe, `| head`) still finishes: exit 0, graph and incremental state written [egr-index-closed-pipe]", async () => {
    if (process.platform === "win32") return;
    const s = scratch();
    const c = spawn(process.execPath, [built.cli, "index", s.proj, "--incremental"], { cwd: s.work, env: s.env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => stopAndWait(c));
    c.stdout!.destroy(); // the reader hangs up before the run has anything to say
    c.stderr!.destroy();
    const code = await new Promise<number | null>((res) => {
      const t = setTimeout(() => res(-1), 60_000);
      c.on("exit", (x) => {
        clearTimeout(t);
        res(x);
      });
    });
    expect(code).toBe(0);
    expect(callersOfHelper(s)).toEqual(["main"]);
    const again = runEgr(built.cli, ["index", s.proj, "--incremental"], { env: s.env, cwd: s.work });
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/incremental: 0 file\(s\) parsed \(0 changed, 0 new\)/);
  }, 120_000);

  it("`egr mcp` is not covered by the closed-output rule: once its stdout reader is gone it ends instead of running on silently [egr-mcp-closed-stdout]", async () => {
    if (process.platform === "win32") return;
    const s = scratch();
    const c = spawn(process.execPath, [built.cli, "mcp"], { cwd: s.work, env: s.env, stdio: ["pipe", "pipe", "pipe"] });
    cleanups.push(() => stopAndWait(c));
    let exited = false;
    c.on("exit", () => (exited = true));
    c.stdin!.on("error", () => undefined); // the server may be gone by the time a later write lands
    c.stdout!.destroy(); // the client hangs up its read side while keeping stdin open: the server's first reply has nowhere to go
    c.stderr!.resume();
    c.stdin!.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "closed-stdout", version: "0" } } }) + "\n",
    );
    // A server that swallowed the write error would stay up here, stdin still open, serving nobody.
    await until("egr mcp to end after its stdout reader was closed", 30_000, () => (exited ? true : undefined));
    expect(c.exitCode, "it ended by itself (an exit status), not by this test's cleanup kill").not.toBeNull();
  }, 60_000);

  it("a second writer can run while `egr watch` is idle: it does not hold the graph between runs [egr-watch-short-hold]", async () => {
    const s = scratch();
    const w = startWatch(s, ["--debounce", "200"]);
    await w.waitFor(/\[watch\] ready/);
    const r = runEgr(built.cli, ["index", s.proj, "--incremental"], { env: s.env, cwd: s.work });
    expect(r.status, r.stderr).toBe(0);
    // ...and it still follows the files afterwards.
    await addFunction(s.proj);
    await until("freshlyAdded after the manual index", 60_000, () => (callersOfHelper(s)?.includes("freshlyAdded") ? true : undefined));
    await w.stop();
  }, 120_000);

  it("while another process holds the graph it logs, waits and retries, and the function appears once the lock is released [egr-watch-lock-backoff]", async () => {
    const s = scratch();
    const w = startWatch(s, ["--debounce", "200"]);
    await w.waitFor(/\[watch\] ready/);

    // Another writer takes the graph (the same hold `cli-exit-codes.test.ts` uses).
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const {Database,Connection}=require(${JSON.stringify(RYU)});
         try {
           const db=new Database(${JSON.stringify(s.db)});
           const c=new Connection(db);
           c.query("RETURN 1").then(()=>process.stdout.write("held\\n")).catch((e)=>{console.error(String(e));process.exit(3);});
           setInterval(()=>{},1000);
         } catch(e){console.error(String(e));process.exit(3);}`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(() => stopAndWait(holder));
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

    await addFunction(s.proj);
    await w.waitFor(/\[watch\] graph is locked by another writer; retry 1 in \d+ ms/);
    expect(w.child.exitCode, "the watcher must stay alive while the graph is locked").toBeNull();

    holder.kill("SIGKILL");
    await until("freshlyAdded once the lock is gone", 90_000, () => (callersOfHelper(s)?.includes("freshlyAdded") ? true : undefined));
    expect(w.child.exitCode).toBeNull();
    await w.stop();
  }, 180_000);
});

describe("indexHealth.staleFiles: files newer than the index", () => {
  it("explore says one file is newer than the index after an edit and says nothing once `egr watch` has indexed it [egr-watch-stale-hint]", async () => {
    const s = scratch();
    // A long debounce makes the window between the edit and the index run wide and certain.
    const w = startWatch(s, ["--debounce", "4000"]);
    await w.waitFor(/\[watch\] ready/);

    // Control: right after an index, nothing is newer than it and the answer carries no `indexHealth` at all.
    const before = await until("explore before the edit", 30_000, () => exploreHelper(s));
    expect(before.indexHealth).toBeUndefined();

    await addFunction(s.proj);

    // The watcher has not processed the edit (it is still inside its 4 s debounce).
    const stale = await until("staleFiles after the edit", 3_000, () => {
      const e = exploreHelper(s);
      return e?.indexHealth?.staleFiles ? e : undefined;
    });
    expect(stale.indexHealth!.staleFiles).toBe(1);
    expect(stale.indexHealth!.staleSample).toEqual(["a.ts"]);
    expect(w.out().match(/\[watch\] index done/g)).toHaveLength(1); // still only the initial run

    // The text output of a query says it too, in words.
    const text = runEgr(built.cli, ["callers", "helper"], { env: s.env, cwd: s.work });
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toMatch(/1 file\(s\) changed since this graph was indexed/);

    // The watcher catches up: the new function is in the graph and the hint is gone.
    await until("the hint to disappear", 90_000, () => {
      const e = exploreHelper(s);
      return e && e.indexHealth?.staleFiles === undefined && callersOfHelper(s)?.includes("freshlyAdded") ? true : undefined;
    });
    await w.stop();
  }, 180_000);

  it("the MCP tool call_chain carries indexHealth.staleFiles for an edited file, and loses it after `egr index --incremental` [egr-watch-stale-mcp]", async () => {
    const s = scratch();
    const first = runEgr(built.cli, ["index", s.proj, "--incremental"], { env: s.env, cwd: s.work });
    expect(first.status, first.stderr).toBe(0);

    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], env: { ...s.env } as Record<string, string>, stderr: "ignore" }));
    try {
      const ask = async (): Promise<{ staleFiles?: number }> => {
        const res = (await client.callTool({ name: "call_chain", arguments: { symbol: "helper", direction: "callers" } })) as { content: Array<{ text: string }> };
        return (JSON.parse(res.content.map((c) => c.text).join("\n")) as { indexHealth?: { staleFiles?: number } }).indexHealth ?? {};
      };
      expect((await ask()).staleFiles).toBeUndefined();

      await addFunction(s.proj);
      let seen: number | undefined;
      for (const end = Date.now() + 15_000; Date.now() < end && seen === undefined; await sleep(300)) seen = (await ask()).staleFiles;
      expect(seen).toBe(1);

      const again = runEgr(built.cli, ["index", s.proj, "--incremental"], { env: s.env, cwd: s.work });
      expect(again.status, again.stderr).toBe(0);
      let gone = false;
      for (const end = Date.now() + 15_000; Date.now() < end && !gone; await sleep(300)) gone = (await ask()).staleFiles === undefined;
      expect(gone).toBe(true);
    } finally {
      await client.close();
    }
  }, 120_000);

  it("the four MCP tools that return indexHealth say in their description what staleFiles means and that completeness is possiblyIncomplete [egr-watch-mcp-descriptions]", async () => {
    const s = scratch();
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], env: { ...s.env } as Record<string, string>, stderr: "ignore" }));
    try {
      const tools = (await client.listTools()).tools;
      for (const name of ["call_chain", "implementers", "implemented_specs", "explore"]) {
        const d = tools.find((t) => t.name === name)?.description ?? "";
        expect(d, name).toMatch(/`indexHealth\.staleFiles` is how many indexed files were changed on disk after the last index/);
        expect(d, name).toMatch(/read `indexHealth\.possiblyIncomplete`, not whether `indexHealth` is present/);
      }
      // Tools that do not return indexHealth do not carry the note.
      expect(tools.find((t) => t.name === "blindspots")?.description ?? "").not.toMatch(/staleFiles/);
    } finally {
      await client.close();
    }
  }, 60_000);

  it("a file deleted after the index counts as newer than it: the graph still holds a file that is gone [egr-watch-stale-deleted]", async () => {
    const s = scratch();
    writeFileSync(join(s.proj, "b.ts"), "export function other() { return 2; }\n");
    const first = runEgr(built.cli, ["index", s.proj, "--incremental"], { env: s.env, cwd: s.work });
    expect(first.status, first.stderr).toBe(0);
    await sleep(60);
    rmSync(join(s.proj, "b.ts"));
    const e = await until("staleFiles after the delete", 15_000, () => {
      const x = exploreHelper(s);
      return x?.indexHealth?.staleFiles ? x : undefined;
    });
    expect(e.indexHealth!.staleSample).toEqual(["b.ts"]);
  }, 60_000);
});

describe("which changes start an index run", () => {
  const opts = { docs: false, exclude: undefined };
  it("source files do, and so do files with no extension (shell scripts); dependencies, build output and the graph's own directory do not", () => {
    expect(isRelevantChange("a.ts", opts)).toBe(true);
    expect(isRelevantChange("src/deep/b.py", opts)).toBe(true);
    expect(isRelevantChange("bin-script", opts)).toBe(true);
    expect(isRelevantChange("src\\win\\c.go", opts)).toBe(true); // a Windows event path
    expect(isRelevantChange("node_modules/pkg/x.ts", opts)).toBe(false);
    expect(isRelevantChange(".engram/graph.parse-manifest.json", opts)).toBe(false);
    expect(isRelevantChange(".git/index", opts)).toBe(false);
    expect(isRelevantChange("dist/out.js", opts)).toBe(false);
    expect(isRelevantChange("README.txt", opts)).toBe(false);
    expect(isRelevantChange("graph.db.wal", opts)).toBe(false);
  });

  it("the graph's own files never count, wherever they are, even with no extension; a source file with a similar name still does", () => {
    // Absolute as this platform writes it (with a drive letter on Windows), as `egr watch` passes it.
    const root = resolve("/w/proj");
    const own = { dir: root, files: graphOwnFiles(join(root, "graphfile")) };
    const o = { docs: false, exclude: undefined, own };
    expect(isRelevantChange("graphfile", o)).toBe(false);
    expect(isRelevantChange("graphfile.wal", o)).toBe(false);
    expect(isRelevantChange("graphfile.parse-manifest.json", o)).toBe(false);
    expect(isRelevantChange("graphfile.incremental-state.json", o)).toBe(false);
    expect(isRelevantChange("sub/graphfile", o)).toBe(true); // another file that happens to share the name
    expect(isRelevantChange("graphfile.ts", o)).toBe(true);
    // Without the graph's location nothing is excluded on this ground: a file with no extension counts.
    expect(isRelevantChange("graphfile", { docs: false, exclude: undefined })).toBe(true);
    // `.db` form: <name>.db -> <name>.parse-manifest.json / <name>.incremental-state.json
    const db = { dir: root, files: graphOwnFiles(join(root, "g.db")) };
    expect(isRelevantChange("g.parse-manifest.json", { docs: false, exclude: undefined, own: db })).toBe(false);
    expect(isRelevantChange("g.ts", { docs: false, exclude: undefined, own: db })).toBe(true);
  });

  it("markdown counts only with --docs, and --exclude patterns apply as they do for `egr index`", () => {
    expect(isRelevantChange("docs/a.md", opts)).toBe(false);
    expect(isRelevantChange("docs/a.md", { docs: true, exclude: undefined })).toBe(true);
    expect(isRelevantChange("gen/a.ts", { docs: false, exclude: ["gen/"] })).toBe(false);
    expect(isRelevantChange("src/gen/a.ts", { docs: false, exclude: ["gen/"] })).toBe(false); // an unanchored trailing-slash pattern, as in `index`
    expect(isRelevantChange("src/a.ts", { docs: false, exclude: ["gen/"] })).toBe(true);
    expect(isRelevantChange("a.generated.ts", { docs: false, exclude: ["*.generated.ts"] })).toBe(false);
  });
});

// Kept so the file can be read as "what is spawned": the CLI invocation `egr watch` with no directory is an error, not a hang.
describe("egr watch argument errors", () => {
  it("needs a directory, and says so with exit 1", () => {
    const s = scratch();
    const r = spawnSync(process.execPath, [built.cli, "watch"], { cwd: s.work, env: s.env, encoding: "utf8", timeout: 30_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/watch requires a <dir>/);
  });

  it("refuses a directory that does not exist, and a --debounce that is not a whole number of milliseconds", () => {
    const s = scratch();
    const missing = spawnSync(process.execPath, [built.cli, "watch", join(s.work, "nope")], { cwd: s.work, env: s.env, encoding: "utf8", timeout: 30_000 });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/is not a directory/);
    const bad = spawnSync(process.execPath, [built.cli, "watch", s.proj, "--debounce", "soon"], { cwd: s.work, env: s.env, encoding: "utf8", timeout: 30_000 });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/--debounce must be a whole number/);
  });
});

describe("0.18 docs review: what `egr watch` prints and how it stops", () => {
  it("`egr watch . --docs --exclude ...` prints a catch-up command with those options, and pasted into a shell it runs and indexes the Markdown too [egr-watch-printed-command-flags]", async () => {
    if (process.platform === "win32") return; // the line is quoted for the shell of the platform; a POSIX shell reads it back here
    const s = scratch();
    writeFileSync(join(s.proj, "NOTE.md"), "---\nid: SPEC-PRINTED\n---\n# A spec the printed command must index\n");
    mkdirSync(join(s.proj, "gen out"), { recursive: true });
    writeFileSync(join(s.proj, "gen out", "skipped.ts"), "export function shouldNotBeIndexed() { return 0; }\n");
    const child = spawn(process.execPath, [built.cli, "watch", ".", "--docs", "--exclude", "gen out/**", "--debounce", "200"], { cwd: s.proj, env: s.env, stdio: ["ignore", "pipe", "pipe"] });
    cleanups.push(() => stopAndWait(child));
    let out = "";
    child.stdout!.on("data", (d) => (out += String(d)));
    const end = Date.now() + 90_000;
    while (!/\[watch\] ready/.test(out)) {
      if (child.exitCode !== null) throw new Error(`egr watch exited ${child.exitCode} before ready: ${out}`);
      if (Date.now() > end) throw new Error(`egr watch was not ready in 90 s: ${out}`);
      await sleep(100);
    }
    const printed = /catching up first with: (egr index .*)$/m.exec(out)?.[1];
    expect(printed, out).toBe("egr index . --incremental --docs --exclude 'gen out/**'");
    child.kill("SIGTERM");
    await until("the watcher to end", 30_000, () => (child.exitCode !== null ? true : undefined));

    // Pasted as printed (`egr` is the built entry here): it indexes the document, which a command without `--docs` would not,
    // and it leaves out the directory it was told to leave out.
    const pasted = printed!.replace(/^egr /, `${JSON.stringify(process.execPath)} ${JSON.stringify(built.cli)} `);
    const r = spawnSync(pasted, { shell: true, cwd: s.proj, env: s.env, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const spec = runEgr(built.cli, ["implementers", "SPEC-PRINTED", "--json"], { env: s.env, cwd: s.work });
    expect(spec.status, spec.stderr).toBe(0);
    expect(spec.stdout).toContain("SPEC-PRINTED");
    const skipped = runEgr(built.cli, ["callers", "shouldNotBeIndexed"], { env: s.env, cwd: s.work });
    expect(skipped.status, "the excluded directory is not in the graph").not.toBe(0);
  }, 180_000);

  it("Ctrl-C while the initial index waits for the lock ends the watcher with exit 0 and no `failed` line [egr-watch-stop-while-locked]", async () => {
    if (process.platform === "win32") return; // SIGINT of a single pid is POSIX
    const s = scratch();
    const first = runEgr(built.cli, ["index", s.proj], { env: s.env, cwd: s.work }); // the graph file has to exist for the holder to open it
    expect(first.status, first.stderr).toBe(0);
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const {Database,Connection}=require(${JSON.stringify(RYU)});
         try {
           const db=new Database(${JSON.stringify(s.db)});
           const c=new Connection(db);
           c.query("RETURN 1").then(()=>process.stdout.write("held\\n")).catch((e)=>{console.error(String(e));process.exit(3);});
           setInterval(()=>{},1000);
         } catch(e){console.error(String(e));process.exit(3);}`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(() => stopAndWait(holder));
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

    const w = startWatch(s, ["--debounce", "200"]); // its initial index is refused: the lock is held
    await w.waitFor(/\[watch\] graph is locked by another writer; retry 1 in \d+ ms \(initial\)/);
    w.child.kill("SIGINT"); // what Ctrl-C does
    await until("the watcher to end", 30_000, () => (w.child.exitCode !== null ? true : undefined));
    expect(w.child.exitCode, `stdout: ${w.out()}\nstderr: ${w.err()}`).toBe(0);
    expect(w.err()).not.toMatch(/failed/);
    expect(w.out()).not.toMatch(/failed/);
    // which line says it depends on whether the signal landed in the back-off sleep or in a retry that had just started
    expect(w.out()).toMatch(/\[watch\] (stopping: not waiting for the lock any more|stopping: letting the index run in progress finish|stopped before the initial index could run)/);
  }, 180_000);
});
