// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R2)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { realPath } from "../src/code-graph/path-utils.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { stopAndWait } from "./helpers/child-cleanup.js";
import { cleanEnv, ThrowawayRepo } from "./helpers/throwaway-repo.js";

/**
 * XSPEC-560 R2: the index records the commit, branch and uncommitted changes of each indexed folder; `doctor` and
 * `blindspots` always say them, and a query adds both commits only when the folder is now at another one.
 */

const CODE: Record<string, string> = {
  "src/a.ts": "export function leaf(): number {\n  return 1;\n}\nexport function top(): number {\n  return leaf();\n}\n",
};

let built: BuiltEgr;
const repos: ThrowawayRepo[] = [];
const dirs: string[] = [];

beforeAll(() => {
  built = buildEgr();
});
afterAll(() => {
  built?.cleanup();
  for (const r of repos) r.remove();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo(): ThrowawayRepo {
  const r = new ThrowawayRepo(built.cli);
  repos.push(r);
  for (const [f, text] of Object.entries(CODE)) r.write(f, text);
  r.commit();
  return r;
}
function ok(r: ThrowawayRepo, args: string[], opts: { env?: Record<string, string> } = {}): { stdout: string; stderr: string } {
  const out = r.egr(args, opts);
  if (out.status !== 0) throw new Error(`egr ${args.join(" ")} exited ${out.status}: ${out.stderr}`);
  return out;
}
const index = (r: ThrowawayRepo, ...extra: string[]): void => void ok(r, ["index", r.dir, ...extra]);
const head = (r: ThrowawayRepo): string => r.git("rev-parse", "HEAD").trim();
/** Another commit with the same files, on a new branch: nothing but the commit changes. */
const moveOn = (r: ThrowawayRepo): string => {
  r.git("checkout", "-q", "-b", "next");
  r.git("commit", "-q", "--allow-empty", "-m", "next");
  return head(r);
};

interface Elsewhere {
  root?: string;
  indexed: { commit: string | null; branch: string | null };
  current: { commit: string | null; branch: string | null };
}
interface State {
  commit?: string | null;
  branch?: string | null;
  dirty?: boolean;
  unavailable?: string;
}
const versions = (r: ThrowawayRepo, cmd: "doctor" | "blindspots", env?: Record<string, string>): Array<{ root: string; state?: State }> =>
  (JSON.parse(ok(r, [cmd, "--json"], { env }).stdout) as { indexVersions: Array<{ root: string; state?: State }> }).indexVersions;
const elsewhereOf = (r: ThrowawayRepo, args: string[]): Elsewhere[] | undefined =>
  (JSON.parse(ok(r, args).stdout) as { indexHealth?: { indexedElsewhere?: Elsewhere[] } }).indexHealth?.indexedElsewhere;

async function mcpClient(r: ThrowawayRepo): Promise<{ callChain: () => Promise<Elsewhere[] | undefined>; close: () => Promise<void> }> {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], cwd: r.dir, env: cleanEnv({ ENGRAM_DB: r.db }) as Record<string, string>, stderr: "ignore" }));
  return {
    callChain: async () => {
      const res = (await client.callTool({ name: "call_chain", arguments: { symbol: "leaf" } })) as { content: Array<{ text: string }> };
      const data = JSON.parse(res.content[0]!.text) as { callers: unknown[]; indexHealth?: { indexedElsewhere?: Elsewhere[] } };
      if (data.callers.length === 0) throw new Error("the fixture has a caller");
      return data.indexHealth?.indexedElsewhere;
    },
    close: () => client.close(),
  };
}

describe("XSPEC-560 R2: a query says when the folder is at another commit than the index", () => {
  it("R2: index at A, switch to B: callers says A and B; back at A it says nothing", async () => {
    const r = repo();
    const a = head(r);
    index(r);
    const server = await mcpClient(r);
    try {
      const before = ok(r, ["callers", "leaf", "--json"]);
      expect(before.stderr).toBe("");
      expect(await server.callChain()).toBeUndefined();

      const b = moveOn(r);
      const after = ok(r, ["callers", "leaf", "--json"]);
      expect(after.stdout).toBe(before.stdout); // stdout stays the plain list scripts parse
      expect(after.stderr).toContain(`egr: ⚠ the index is of branch main at ${a.slice(0, 12)}, the working folder is now at branch next at ${b.slice(0, 12)}`);
      // The same server process, so what is said was not remembered from its first answer.
      expect(await server.callChain()).toEqual([{ indexed: { commit: a, branch: "main" }, current: { commit: b, branch: "next" } }]);

      r.git("checkout", "-q", "main");
      expect(ok(r, ["callers", "leaf", "--json"]).stderr).toBe("");
      expect(await server.callChain()).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("R2: explore, diff-impact, affected-tests and the text of callers say it too", () => {
    const r = repo();
    // A change for diff-impact and affected-tests to report, made before the index so that the index is not behind.
    r.write("src/a.ts", CODE["src/a.ts"]!.replace("return 1;", "return 2;"));
    index(r);
    expect(elsewhereOf(r, ["explore", "leaf", "--json"])).toBeUndefined();
    const b = moveOn(r);
    for (const args of [["explore", "leaf", "--json"], ["diff-impact", "HEAD", "--json"], ["affected-tests", "HEAD", "--json"]]) {
      expect(elsewhereOf(r, args)?.[0]?.current.commit, args.join(" ")).toBe(b);
    }
    for (const args of [["explore", "leaf"], ["explore", "zzzznothing"], ["diff-impact", "HEAD"], ["affected-tests", "HEAD"], ["callers", "leaf"], ["callees", "top"]]) {
      expect(ok(r, args).stdout, args.join(" ")).toContain("the working folder is now at branch next");
    }
  });

  it("R2: a query asks git once per indexed folder, however it fits its answer", () => {
    const r = repo();
    // Enough callers of one function that explore cuts and recomputes its answer many times.
    r.write("src/many.ts", `import { leaf } from "./a";\n${Array.from({ length: 40 }, (_, i) => `export function leafCaller${i}(): number {\n  return leaf();\n}\n`).join("")}`);
    r.commit("many");
    index(r);
    moveOn(r);
    const log = join(r.work, "git-calls.log");
    for (const args of [["explore", "leaf", "--json", "--max-chars", "2000"], ["callers", "leaf", "--json"]]) {
      writeFileSync(log, "");
      const out = r.egr(args, { env: { EGR_GIT_CALL_LOG: log }, preload: join(__dirname, "helpers", "git-call-log.mjs") });
      expect(out.status, out.stderr).toBe(0);
      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      expect(calls.filter((c) => c.includes('"rev-parse"')), args.join(" ")).toHaveLength(1);
      expect(calls.filter((c) => c.includes('"status"')), args.join(" ")).toHaveLength(0);
    }
  });

  it("R2: another branch at the same commit adds nothing", () => {
    const r = repo();
    index(r);
    r.git("checkout", "-q", "-b", "same");
    expect(ok(r, ["callers", "leaf", "--json"]).stderr).toBe("");
    expect(elsewhereOf(r, ["explore", "leaf", "--json"])).toBeUndefined();
  });

  it("R2: a detached HEAD is said as such", () => {
    const r = repo();
    const a = head(r);
    r.git("commit", "-q", "--allow-empty", "-m", "b");
    index(r);
    r.git("checkout", "-q", a);
    expect(elsewhereOf(r, ["explore", "leaf", "--json"])).toEqual([{ indexed: { commit: expect.any(String), branch: "main" }, current: { commit: a, branch: null } }]);
    expect(ok(r, ["callers", "leaf"]).stdout).toContain(`now at detached HEAD at ${a.slice(0, 12)}`);
  });

  it("R2: index --incremental records the new commit", () => {
    const r = repo();
    index(r);
    const b = moveOn(r);
    index(r, "--incremental");
    expect(ok(r, ["callers", "leaf", "--json"]).stderr).toBe("");
    expect(versions(r, "doctor")[0]!.state).toEqual({ commit: b, branch: "next", dirty: false });
  });
});

describe("XSPEC-560 R2: doctor and blindspots always say which version is indexed", () => {
  it("R2: a clean folder: commit, branch and no uncommitted changes", () => {
    const r = repo();
    index(r);
    const a = head(r);
    for (const cmd of ["doctor", "blindspots"] as const) {
      expect(versions(r, cmd)).toEqual([{ root: r.dir, state: { commit: a, branch: "main", dirty: false } }]);
      expect(ok(r, [cmd]).stdout).toContain(`index of ${r.dir}: branch main at ${a.slice(0, 12)}, no uncommitted changes`);
    }
  });

  it("R2: uncommitted changes at index time, edited or untracked, are said", () => {
    for (const file of ["src/a.ts", "src/new.ts"]) {
      const r = repo();
      r.write(file, "export function extra(): number {\n  return 3;\n}\n");
      index(r);
      expect(versions(r, "doctor")[0]!.state?.dirty, file).toBe(true);
      expect(ok(r, ["doctor"]).stdout).toContain("includes uncommitted changes");
      expect(ok(r, ["blindspots"]).stdout).toContain("includes uncommitted changes");
    }
  });

  it("R2: the graph's own files inside the project are not an uncommitted change", () => {
    const r = repo();
    for (const db of [join(r.dir, "graph.db"), join(r.dir, ".engram", "graph.db"), join(r.dir, "plain-graph")]) {
      const env = { ENGRAM_DB: db };
      ok(r, ["index", r.dir], { env });
      ok(r, ["index", r.dir], { env }); // the second run sees what the first one wrote
      expect(versions(r, "doctor", env)[0]!.state?.dirty, db).toBe(false);
      r.git("clean", "-qfdx");
    }
  });

  it("R2: a project that is not git indexes and answers, and doctor says so", () => {
    const work = realPath(mkdtempSync(join(tmpdir(), "egr-x560-nogit-")));
    dirs.push(work);
    const proj = join(work, "proj");
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src/a.ts"), CODE["src/a.ts"]!);
    const r = repo(); // only for its runner: the project is the folder beside
    const env = { ENGRAM_DB: join(work, "g.db"), GIT_CEILING_DIRECTORIES: work };
    ok(r, ["index", proj], { env });
    expect(ok(r, ["callers", "leaf", "--json"], { env }).stderr).toBe("");
    expect(versions(r, "doctor", env)).toEqual([{ root: proj, state: { unavailable: "not a git project" } }]);
    expect(ok(r, ["doctor"], { env }).stdout).toContain(`index of ${proj}: not a git project`);
  });

  it("R2: without git, index and queries succeed and the reason is recorded", () => {
    const r = repo();
    const env = { PATH: join(r.work, "nothing-here"), Path: join(r.work, "nothing-here") };
    ok(r, ["index", r.dir], { env });
    ok(r, ["callers", "leaf"], { env });
    expect(versions(r, "doctor", env)[0]!.state).toEqual({ unavailable: "git is not installed" });
  });

  it("R2: git failing is recorded with what it said, and nothing fails", () => {
    const r = repo();
    writeFileSync(join(r.dir, ".git", "index"), "not an index");
    index(r);
    expect(versions(r, "doctor")[0]!.state?.unavailable).toContain("git failed:");
    ok(r, ["callers", "leaf"]);
  });

  it("R2: a graph an older egr indexed says the version is unknown, and a query adds nothing", () => {
    const r = repo();
    index(r);
    const path = r.db.replace(/\.db$/, ".parse-manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as { runs: Record<string, { indexedState?: unknown }> };
    for (const run of Object.values(manifest.runs)) delete run.indexedState;
    writeFileSync(path, JSON.stringify(manifest));
    moveOn(r);
    expect(ok(r, ["callers", "leaf", "--json"]).stderr).toBe("");
    expect(versions(r, "blindspots")).toEqual([{ root: r.dir }]);
    expect(ok(r, ["doctor"]).stdout).toContain("version unknown");
  });

  it("R2: egr watch does not run again for git writes that move no commit", async () => {
    const r = repo();
    index(r);
    const child = spawn(process.execPath, [built.cli, "watch", r.dir], { env: cleanEnv({ ENGRAM_DB: r.db }), cwd: r.work, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    const runs = (): number => (out.match(/^\[watch\] index done \(git commit\)/gm) ?? []).length;
    const waitFor = async (what: () => boolean): Promise<void> => {
      for (const until = Date.now() + 60_000; !what(); ) {
        if (Date.now() > until || child.exitCode !== null) throw new Error(`gave up waiting, in:\n${out}`);
        await new Promise((done) => setTimeout(done, 50));
      }
    };
    try {
      await waitFor(() => /^\[watch\] ready$/m.test(out));
      // Each writes in the git folder (the index, HEAD, logs/HEAD) and leaves the commit and the files as they were.
      r.git("update-index", "--really-refresh");
      r.git("checkout", "-q", "-b", "same-commit");
      r.git("reset", "-q");
      await new Promise((done) => setTimeout(done, 3_000));
      expect(runs(), out).toBe(0);
      // The same watch does run for a commit, so the silence above was not deafness.
      r.git("commit", "-q", "--allow-empty", "-m", "empty");
      await waitFor(() => runs() > 0);
      await new Promise((done) => setTimeout(done, 1_500));
      expect(runs(), out).toBe(1);
    } finally {
      await stopAndWait(child);
    }
  }, 120_000);

  it("R2: egr watch records a commit that changes no file", async () => {
    const r = repo();
    r.write("src/a.ts", CODE["src/a.ts"]!.replace("return 1;", "return 2;"));
    index(r);
    const child = spawn(process.execPath, [built.cli, "watch", r.dir], { env: cleanEnv({ ENGRAM_DB: r.db }), cwd: r.work, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.stderr.on("data", (d) => (out += String(d)));
    const waitFor = async (re: RegExp): Promise<void> => {
      for (const until = Date.now() + 60_000; !re.test(out); ) {
        if (Date.now() > until || child.exitCode !== null) throw new Error(`no ${re} in:\n${out}`);
        await new Promise((done) => setTimeout(done, 50));
      }
    };
    try {
      await waitFor(/^\[watch\] ready$/m);
      expect(versions(r, "doctor")[0]!.state?.dirty).toBe(true);
      r.git("commit", "-q", "-a", "-m", "the edit");
      const b = head(r);
      await waitFor(/^\[watch\] index done \(git commit\)/m);
      expect(versions(r, "doctor")[0]!.state).toEqual({ commit: b, branch: "main", dirty: false });
    } finally {
      await stopAndWait(child);
    }
  }, 120_000);
});
