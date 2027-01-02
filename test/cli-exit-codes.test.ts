// implements XSPEC-457
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { related } from "../src/structural-memory/query.js";
import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * XSPEC-457 R2 + R4 — the CLI's exit status says whether the command did what
 * was asked, and "the graph does not contain that" is not "there is nothing".
 *
 * Two defects, one class: a command printed that it could not do the thing and
 * then exited 0.
 *   R2  `related` printed an I/O exception (graph locked) and exited 0 on the
 *       reporter's Windows machine, where `god-nodes` / `communities` / `index`
 *       / `feedback` all exited 1.
 *   R4  `callers NoSuchSymbolXYZ` printed `(none)`, exit 0 — the same words and
 *       status as a real function nobody calls.
 *
 * Fixed as a class, so this file is a TABLE over every command rather than a
 * test per reported command, and a guard fails if the CLI gains a command the
 * table does not know. All runs are the built CLI as a child process.
 */

const require_ = createRequire(import.meta.url);
const RYU = require_.resolve("ryugraph");

let built: BuiltEgr;
let work: string;
let dbPath: string;
let proj: string;

function egr(args: string[], db = dbPath): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [built.cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ENGRAM_DB: db },
    cwd: work,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-exit-"));
  dbPath = join(work, "graph.db");
  proj = join(work, "proj");
  mkdirSync(join(proj, "docs"), { recursive: true });
  writeFileSync(
    join(proj, "a.ts"),
    "// implements SPEC-1\nexport function alpha() { return beta(); }\nexport function beta() { return 1; }\nexport function lonely() { return 2; }\n",
  );
  writeFileSync(join(proj, "docs", "spec-1.md"), "---\nid: SPEC-1\nimpacted_by: [DEC-1]\n---\n# SPEC-1\nbody\n");
  writeFileSync(join(proj, "docs", "dec-1.md"), "---\nid: DEC-1\n---\n# DEC-1\nbody\n");
  writeFileSync(join(proj, "docs", "note.md"), "See `a.ts` and `beta` for the details.\n");
  writeFileSync(join(proj, "docs", "spec-2.md"), "---\nid: SPEC-2\n---\n# SPEC-2\nno code implements this\n");
  const r = egr(["index", proj, "--docs"]);
  if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
}, 120_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("XSPEC-457 R4: an input the graph does not contain is an error, not '(none)'", () => {
  it("callers of a symbol that is not in the graph exits 1 and says the graph has no such function [xspec457-r4-callers]", () => {
    const r = egr(["callers", "NoSuchSymbolXYZ"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no function named "NoSuchSymbolXYZ" is in the graph/);
    expect(r.stderr).toMatch(/not the same as "nothing calls it"/);
    expect(r.stdout).not.toMatch(/\(none\)/);
  });

  it("callers of a real function that nobody calls exits 0 and says there are none", () => {
    const r = egr(["callers", "lonely"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("callers(lonely):");
    expect(r.stdout).toContain("(none)");
  });

  it("callers of a misspelt symbol offers the near names", () => {
    const r = egr(["callers", "betta"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Did you mean: beta\?/);
  });

  it("callees of a symbol that is not in the graph exits 1; of a real leaf function exits 0 with (none)", () => {
    const missing = egr(["callees", "NoSuchSymbolXYZ"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/no function named "NoSuchSymbolXYZ" is in the graph/);
    const leaf = egr(["callees", "lonely"]);
    expect(leaf.status, leaf.stderr).toBe(0);
    expect(leaf.stdout).toContain("(none)");
  });

  it("callers --json for an unknown symbol prints nothing on stdout, like `top BogusLabel`", () => {
    const r = egr(["callers", "NoSuchSymbolXYZ", "--json"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    const top = egr(["top", "BogusLabel"]);
    expect(top.status).toBe(1);
    expect(top.stdout).toBe("");
  });

  it("impact of a spec id the graph has not seen exits 1; of an indexed spec exits 0", () => {
    const missing = egr(["impact", "SPEC-999"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/no spec with id "SPEC-999" is in the graph/);
    const real = egr(["impact", "SPEC-1"]);
    expect(real.status, real.stderr).toBe(0);
    expect(real.stdout).toContain("DEC-1");
  });
});

describe("XSPEC-457 R4: the same distinction over MCP stdio", () => {
  async function withServer<T>(fn: (call: (name: string, args: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>) => Promise<T>): Promise<T> {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [built.mcp], env: { ...process.env, ENGRAM_DB: dbPath } as Record<string, string>, stderr: "ignore" }),
    );
    try {
      return await fn(async (name, args) => {
        const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
        return { isError: res.isError === true, text: res.content.map((c) => c.text).join("\n") };
      });
    } finally {
      await client.close();
    }
  }

  it("call_chain for a symbol the graph does not contain is an error that says so, with near names — not callers: [] [xspec457-r4-mcp-call-chain]", async () => {
    await withServer(async (call) => {
      const missing = await call("call_chain", { symbol: "betta", direction: "callers" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toMatch(/no function named "betta" is in the graph/);
      expect(missing.text).toMatch(/Did you mean: beta\?/);
      expect(missing.text).not.toMatch(/"callers"/);
    });
  });

  it("call_chain for a real function nobody calls answers callers: [] with symbolFound: true", async () => {
    await withServer(async (call) => {
      const lonely = await call("call_chain", { symbol: "lonely", direction: "callers" });
      expect(lonely.isError).toBe(false);
      const body = JSON.parse(lonely.text) as { callers: unknown[]; symbolFound: boolean };
      expect(body.callers).toEqual([]);
      expect(body.symbolFound).toBe(true);
    });
  });

  it("impact_analysis for a spec id the graph has not seen is an error; for an indexed spec it answers", async () => {
    await withServer(async (call) => {
      const missing = await call("impact_analysis", { nodeId: "SPEC-999" });
      expect(missing.isError).toBe(true);
      expect(missing.text).toMatch(/no spec with id "SPEC-999" is in the graph/);
      const real = await call("impact_analysis", { nodeId: "SPEC-1" });
      expect(real.isError).toBe(false);
      expect(real.text).toContain("DEC-1");
    });
  });
});

describe("XSPEC-457 R2: every command that said it could not do the thing now exits non-zero", () => {
  it("feedback on a node that is not there exits 1 (it printed 'node not found' and exited 0) [xspec457-r2-feedback]", () => {
    const r = egr(["feedback", "test_fail", "NoSuchNode"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no Function node with id "NoSuchNode" is in the graph/);
    const ok = egr(["feedback", "test_fail", "a.ts#beta"]);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/a\.ts#beta: .* → /);
  });

  it("related on an id that is not in the graph exits 1 (it printed '(none)' and exited 0)", () => {
    const r = egr(["related", "no-such-id"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no node with id "no-such-id" is in the graph/);
  });

  it("related on a real node exits 0 and ranks its neighbours", () => {
    const r = egr(["related", "a.ts#beta"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("related(a.ts#beta):");
  });

  it("implementers of a spec id the graph has never seen exits 1; of a spec nobody implements exits 0 [xspec457-r2-implementers]", () => {
    const missing = egr(["implementers", "SPEC-999"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/no spec with id "SPEC-999" is in the graph/);
    const none = egr(["implementers", "SPEC-2"]);
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).toContain("no file declares it implements it");
    const some = egr(["implementers", "SPEC-1"]);
    expect(some.status, some.stderr).toBe(0);
    expect(some.stdout).toContain("a.ts");
  });

  it("implemented-by a path that is not a module exits 1; an indexed module that declares nothing exits 0", () => {
    const missing = egr(["implemented-by", "src/never/indexed.ts"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/no module with path "src\/never\/indexed.ts" is in the graph/);
    const real = egr(["implemented-by", "a.ts"]);
    expect(real.status, real.stderr).toBe(0);
    expect(real.stdout).toContain("SPEC-1");
  });

  it("related does not swallow a failure of a graph read (a fault at the query that reads the links propagates)", async () => {
    // `related` answers [] for "no such seed" and for "nothing around it", so a failed read must never end up as
    // either. Driven in-process, with a connection whose link query raises the I/O error a lock refusal
    // produces; the Windows workflow runs the real-lock version of this in scripts/mcp-concurrency-verify.mjs.
    const dir = mkdtempSync(join(tmpdir(), "egr-read-fault-"));
    const real = GraphConnection.open(join(dir, "g.db"));
    try {
      await initSchema(real);
      await real.query(`CREATE (f:Function {id: 'x#f', name: 'f', confidence: 0.5})`);
      let faulted = false;
      const faulty = new Proxy(real, {
        get(target, prop, recv) {
          if (prop === "query") {
            return async (cypher: string, params?: Record<string, never>) => {
              if (/RETURN a\.id AS a/.test(cypher)) {
                faulted = true;
                throw new Error("IO exception: Could not set lock on file : /g.db");
              }
              return target.query(cypher, params);
            };
          }
          const v = Reflect.get(target, prop, recv);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }) as GraphConnection;
      await expect(related(faulty, "x#f")).rejects.toThrow(/Could not set lock/);
      expect(faulted).toBe(true);
    } finally {
      await real.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("XSPEC-457 R2: the lock — every command that opens the graph fails with a non-zero status when another process holds it", () => {
  let holder: ChildProcess | undefined;
  let lockedDb: string;
  // Everything the holder wrote to stderr, and how it ended. dev-platform #508: one CI run saw `explore` answer with
  // exit 0 on a "locked" graph, and nothing here could tell "explore went around the lock" from "the holder had died,
  // so the graph was never locked". The holder is therefore checked before and after every command.
  let holderStderr = "";
  let holderEnd: { code: number | null; signal: NodeJS.Signals | null } | undefined;

  /**
   * Whether the lock holder is still running; if not, a message that says how it ended and what it printed.
   * `egr()` is a synchronous spawn, so the event loop has not seen a holder that died during it: yield first, or
   * `exitCode` still reads null for a process that is already gone.
   */
  async function holderGone(): Promise<string | undefined> {
    await new Promise((r) => setTimeout(r, 25));
    if (holder && holder.exitCode === null && holder.signalCode === null && !holderEnd) return undefined;
    const code = holder?.exitCode ?? holderEnd?.code ?? null;
    const signal = holder?.signalCode ?? holderEnd?.signal ?? null;
    return `the lock holder is not running (exit code ${code === null ? "none" : code}, signal ${signal ?? "none"}), so the graph was not locked; holder stderr: ${JSON.stringify(holderStderr)}`;
  }

  beforeAll(async () => {
    // A separate copy: this one stays locked for the whole group.
    lockedDb = join(work, "locked.db");
    const seed = spawnSync(process.execPath, [built.cli, "index", proj, "--docs"], {
      env: { ...process.env, ENGRAM_DB: lockedDb },
      encoding: "utf8",
    });
    if (seed.status !== 0) throw new Error(seed.stderr);
    // The holder keeps its Database and Connection on globalThis. dev-platform #508: they used to be locals of the
    // try block, so nothing referenced them once the first query resolved; a garbage collection in the holder closed
    // the database and released the lock while the process stayed alive, and the last command of the table (`explore`)
    // then answered on an unlocked graph. Measured: without the references a forced gc() lets `callers` and `explore`
    // both answer; with them both are refused. The holder forces two collections before it reports "held", so a
    // holder that drops its handles fails every case here, not one case now and then.
    holder = spawn(
      process.execPath,
      [
        "--expose-gc",
        "-e",
        `const {Database,Connection}=require(${JSON.stringify(RYU)});
         try {
           const db=new Database(${JSON.stringify(lockedDb)});
           const c=new Connection(db);
           globalThis.__lockHandles=[db,c];
           c.query("RETURN 1")
             .then(async()=>{for(let i=0;i<2;i++){global.gc();await new Promise((r)=>setTimeout(r,100));}process.stdout.write("held\\n");})
             .catch((e)=>{console.error(String(e));process.exit(3);});
           setInterval(()=>{},1000);
         } catch(e){console.error(String(e));process.exit(3);}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    holder.stderr!.on("data", (d) => {
      holderStderr += String(d);
    });
    holder.on("exit", (code, signal) => {
      holderEnd = { code, signal };
    });
    await new Promise<void>((res, rej) => {
      const t = setTimeout(() => rej(new Error("lock holder did not start")), 20_000);
      holder!.stdout!.on("data", (d) => {
        if (String(d).includes("held")) {
          clearTimeout(t);
          res();
        }
      });
      holder!.on("exit", (c) => rej(new Error(`lock holder exited ${c}`)));
    });
  }, 60_000);

  afterAll(() => {
    holder?.kill();
  });

  const LOCKED: Array<[string, string[]]> = [
    ["index", ["index", "PROJ"]],
    ["index --docs", ["index", "PROJ", "--docs"]],
    ["callers", ["callers", "beta"]],
    ["callees", ["callees", "alpha"]],
    ["implementers", ["implementers", "SPEC-1"]],
    ["implemented-by", ["implemented-by", "a.ts"]],
    ["impact", ["impact", "SPEC-1"]],
    ["feedback", ["feedback", "test_fail", "a.ts#beta"]],
    ["top", ["top", "Function"]],
    ["god-nodes", ["god-nodes"]],
    ["communities", ["communities"]],
    ["related", ["related", "a.ts#beta"]],
    ["related (id that is not in the graph)", ["related", "no-such-id"]],
    // The note cites `a.ts` and `beta`, so this command must reach the graph to answer.
    ["refs check", ["refs", "check", "PROJ/docs/note.md"]],
    // XSPEC-531: a topic that matches, so the command must reach the graph; a locked graph is an error, not "no match".
    ["explore", ["explore", "where is beta called"]],
    // EGR-SPEC-001: a locked graph is an error, not an empty picture.
    ["diagram", ["diagram"]],
  ];

  it.each(LOCKED)("%s exits non-zero and names the lock, not an empty result", async (_name, argv) => {
    const args = argv.map((a) => a.replace("PROJ", proj));
    // A graph nobody holds answers normally; only a live holder makes a refusal the right answer.
    expect(await holderGone(), "before the command").toBeUndefined();
    const r = egr(args, lockedDb);
    // After the command too: a command that killed the holder, or one that ran while it was dying, must not read as a pass or as an `explore` bug.
    expect(await holderGone(), `after \`egr ${argv.join(" ")}\` (it answered: exit ${r.status}, stdout ${JSON.stringify(r.stdout.slice(0, 200))})`).toBeUndefined();
    expect(r.status, `${r.stdout}\n${r.stderr}`).not.toBe(0);
    expect(r.status).not.toBeNull();
    expect(r.stderr).toMatch(/Could not set lock|another process has this graph open/);
    expect(r.stdout).not.toMatch(/\(none\)/);
  });
});

describe("XSPEC-457 R2: the command table covers every command the CLI has", () => {
  it("no command in src/cli/index.ts is missing from the exit-status tables above", () => {
    const src = readFileSync(join(REPO_ROOT, "src", "cli", "index.ts"), "utf8");
    const found = new Set<string>();
    for (const m of src.matchAll(/case "([a-z-]+)":/g)) found.add(m[1]!);
    for (const m of src.matchAll(/cmd === "([a-z-]+)"/g)) found.add(m[1]!);
    // Commands whose failure behaviour is exercised in this file (by name in a test above or in LOCKED).
    const covered = new Set([
      "index", "callers", "callees", "implementers", "implemented-by", "impact", "feedback", "top",
      "god-nodes", "communities", "related", "refs", "explore", "diagram",
    ]);
    // Not graph commands that can fail on a graph: they read files / report the install / run until killed.
    const exempt = new Set([
      "gc", // inspects <git-common-dir>/engram; outside a git repo it reports and exits 0 (nothing to remove)
      "blindspots", "signatures", // read the parse-health manifest; "no manifest yet" is a state, not an error
      "doctor", // reports the installation
      "cochange", // reads git, never the graph, so a locked graph cannot touch it; its own exit-1 "無法判定" cases are in xspec514-r2-cochange.test.ts
      "lint", // reads documents, never the graph, so a locked graph cannot touch it; findings exit 0 by design and its exit-1 cases (no <dir>, not a directory) are in kg-consistency-lint.test.ts
      "page-refs", // reads the parse-health manifest and the pages, never the graph, so a locked graph cannot touch it; its exit-1 cases (no such file, nothing indexed) are in xspec560-r4-page-refs.test.ts
      "mcp", "serve", // long-running servers
      "affected-tests", // diff-impact underneath: asks git first, so not under this table's non-git cwd; its exit-1 cases (unknown ref, stale file, bad --depth) are in affected-tests.test.ts
      "anchor", // opens the graph read-only (a writer that holds it can still refuse it: that exit-1 case is in anchor.test.ts) and writes source files; its other exit-1 cases (graph behind, last index failed, a write that fails, a bad option, no such path) are there too
      "diff-impact", // asks git first (a directory that is not a work tree is its own error), so it cannot run under this table's non-git cwd; its locked-graph case is in diff-impact.test.ts
      "setup", // edits the assistant's config files, never the graph, so a locked graph cannot touch it; its exit-1 cases (invalid JSON, codex not provided, a write that does not read back) are in xspec542-setup.test.ts and xspec542-inprocess.test.ts
      "hook", // `hook post-edit` exits 0 on EVERY error by design (a hook must not block an edit), a locked graph included; that is what xspec542-hook.test.ts asserts
      "watch", // long-running; opens no graph itself (each index run is a child `egr index`, whose lock behaviour is the "index" row above); its own cases are in egr-watch.test.ts
    ]);
    const unknown = [...found].filter((c) => !covered.has(c) && !exempt.has(c));
    expect(unknown, `commands with no exit-status case: ${unknown.join(", ")} — add each to the tables in this file`).toEqual([]);
    expect(found.size).toBeGreaterThanOrEqual(15);
  });
});

// The one run of a non-ASCII path against the real engine on the system it is about. The same entry points are
// run on every system, with the refusal supplied, in test/open-error-non-ascii-path.test.ts.
// The engine converts the full path to the system's ANSI code page, so what opens depends on the machine: the folder
// name is chosen for the code page it has, and a name that no such code page can write is the other arm.
const NAME_IN_CODE_PAGE: Readonly<Record<string, string>> = {
  "1250": "café",
  "1252": "café",
  "932": "日本語フォルダ",
  "936": "中文文件夹",
  "949": "한국어폴더",
  "950": "中文資料夾",
  "65001": "中文資料夾",
};
const IN_NO_ANSI_CODE_PAGE = "中文 한국어 ไทย";

/** The system's ANSI code page (not the console's, which `chcp` reports). */
function ansiCodePage(): string {
  const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage";
  const r = spawnSync("reg", ["query", key, "/v", "ACP"], { encoding: "utf8" });
  const found = /\bACP\s+REG_SZ\s+(\d+)/.exec(r.stdout ?? "")?.[1];
  if (!found) throw new Error(`could not read the ANSI code page: ${r.stdout}${r.stderr}`);
  return found;
}

describe.skipIf(process.platform !== "win32")("Windows only: egr index in a folder with a non-English name", () => {
  let root: string;
  let codePage: string;
  const project = (name: string): string => {
    const folder = join(root, name);
    mkdirSync(folder);
    writeFileSync(join(folder, "a.ts"), "export function alpha() { return beta(); }\nexport function beta() { return 1; }\n");
    return folder;
  };
  const run = (cwd: string, args: string[], extra: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } => {
    const env = { ...process.env };
    for (const k of ["ENGRAM_DB", "CODESAGE_DB", "ENGRAM_ISOLATION", "CODESAGE_ISOLATION"]) delete env[k];
    const r = spawnSync(process.execPath, [built.cli, ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "egr-nonascii-"));
    // The temporary folder itself can hold such characters (the user's name); the ASCII arm needs one that does not.
    if (/[^\x00-\x7f]/.test(root)) throw new Error(`set TEMP to a folder with an ASCII path to run this test: ${root}`);
    codePage = ansiCodePage();
    console.log(`ANSI code page: ${codePage}`);
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("the machine's code page is one these tests have a name for, and on GitHub's runners it is the one both arms were written for", () => {
    expect(NAME_IN_CODE_PAGE[codePage], `add a folder name that code page ${codePage} can write`).toBeTruthy();
    if (process.env.GITHUB_ACTIONS) expect(codePage).toBe("1252");
  });

  it("a name the code page can write: indexes and answers in that folder; from outside it says to set ENGRAM_DB [open-error-windows-real]", () => {
    const folder = project(NAME_IN_CODE_PAGE[codePage]!);
    const direct = run(folder, ["index", "."]);
    expect(direct.status, direct.stderr).toBe(0);
    const inside = join(folder, ".engram", "graph.db");
    expect(existsSync(inside)).toBe(true);
    const here = run(folder, ["callers", "beta"]);
    expect(here.status, here.stderr).toBe(0);
    expect(here.stdout).toContain("alpha");
    // A second index opens a graph that exists, and backs it up or replaces it where it needs to.
    const again = run(folder, ["index", "."]);
    expect(again.status, again.stderr).toBe(0);

    // From outside, the graph has no ASCII path: the engine refuses it. If this starts to pass, the engine opens such
    // a path on this machine, and the advice and the limit in docs/CLI.md are out of date.
    if (codePage === "65001") return;
    const outside = run(root, ["callers", "beta"], { ENGRAM_DB: inside });
    expect(outside.status, outside.stderr).toBe(1);
    expect(outside.stderr).toContain("$env:ENGRAM_DB");
  }, 300_000);

  it("a name the code page cannot write: says to set ENGRAM_DB, and an ASCII path works [open-error-windows-code-page]", () => {
    const folder = project(IN_NO_ANSI_CODE_PAGE);
    const direct = run(folder, ["index", "."]);
    if (codePage === "65001") {
      expect(direct.status, direct.stderr).toBe(0); // UTF-8 writes every name
    } else {
      // If this starts to pass, the engine no longer goes through the code page: take the limit out of docs/CLI.md.
      expect(direct.status, direct.stderr).toBe(1);
      expect(direct.stderr).toContain("$env:ENGRAM_DB");
      expect(direct.stderr).not.toContain("run egr from");
    }
    const elsewhere = { ENGRAM_DB: join(root, "db", "graph.db") };
    const indexed = run(folder, ["index", "."], elsewhere);
    expect(indexed.status, indexed.stderr).toBe(0);
    const callers = run(folder, ["callers", "beta"], elsewhere);
    expect(callers.status, callers.stderr).toBe(0);
    expect(callers.stdout).toContain("alpha");
  }, 300_000);
});
