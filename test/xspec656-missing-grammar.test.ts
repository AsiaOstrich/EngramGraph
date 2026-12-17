// dev-platform #656: a grammar package that did not install is said, and everything else works
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { TOOLCHAIN_FIX } from "../language-support.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { createMcpServer } from "../src/mcp/server.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { makeGrammarlessEgr, type GrammarlessEgr } from "./helpers/grammarless-egr.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * On Linux ARM64 without a compiler, nine grammar packages cannot be built and npm leaves them out of node_modules;
 * `npm install engramgraph` still succeeds (measured in `node:22-trixie-slim`, linux/arm64: exit 0). What the user
 * then sees is decided here, and every case below runs the BUILT `egr` the way a user runs it, in a node_modules that
 * really lacks the package:
 *
 *   - the languages that are there index, and their functions are found with `egr callers`;
 *   - the files that were left out are SAID: which language, how many files, what to install;
 *   - the machine-readable output (`--json`) keeps its shape;
 *   - a language with no file in the project is not mentioned (no noise);
 *   - `egr doctor` lists the language as a problem to act on; `egr blindspots` does not claim "all parsed cleanly";
 *   - a query near the left-out files carries `possiblyIncomplete` (CLI text and MCP);
 *   - installing the toolchain and indexing again makes all of it go away.
 */

let work: string;
let built: BuiltEgr;
let absentTs: GrammarlessEgr;
let throwingTs: GrammarlessEgr;
let normal: { cli: string; mcp: string };

const TS_SRC = "export function hello() { return world(); }\nexport function world() { return 1; }\n";
const C_SRC = "int helper(void) { return 2; }\nint run(void) { return helper(); }\n";

function project(name: string, files: Record<string, string>): string {
  const dir = join(work, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function envFor(db: string): NodeJS.ProcessEnv {
  return { ...process.env, ENGRAM_DB: db };
}

function egr(entry: { cli: string }, db: string, args: string[], cwd = work) {
  return runEgr(entry.cli, args, { env: envFor(db), cwd });
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-656-"));
  absentTs = makeGrammarlessEgr(join(work, "absent-ts"), built, { absent: ["tree-sitter-typescript"] });
  throwingTs = makeGrammarlessEgr(join(work, "throwing-ts"), built, { throwing: ["tree-sitter-typescript"] });
  normal = { cli: built.cli, mcp: built.mcp };
}, 120_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("egr index when the TypeScript grammar package is not installed", () => {
  it("[656-index-says-it] indexes the C file, finds its function with egr callers, and names TypeScript, the 1 skipped file and what to install", () => {
    const proj = project("p1", { "src/app.ts": TS_SRC, "src/util.c": C_SRC });
    const db = join(work, "p1.db");
    const idx = egr(absentTs, db, ["index", proj]);
    // Exit status follows the existing convention: a skipped language is not an error.
    expect(idx.status, idx.stderr).toBe(0);
    expect(idx.stdout).toMatch(/^code: 1 files, 2 functions/m); // only the C file was read
    // The skipped line: language, count, package, the fact that it is NOT in the graph, and the fix.
    const line = idx.stdout.split("\n").find((l) => l.startsWith("skipped: 1 TypeScript file(s)"));
    expect(line, idx.stdout).toBeDefined();
    expect(line).toContain("tree-sitter-typescript");
    expect(line).toContain("NOT in the graph");
    expect(line).toContain(TOOLCHAIN_FIX);
    // And the language is in the graph's read-back: the C function is found.
    const callers = egr(absentTs, db, ["callers", "helper"]);
    expect(callers.status, callers.stderr).toBe(0);
    expect(callers.stdout).toContain("run");
    // The TypeScript function is NOT: it is absent, and the command says so (exit 1), instead of printing "(none)".
    const ts = egr(absentTs, db, ["callers", "world"]);
    expect(ts.status).toBe(1);
  });

  it("[656-index-grammar-throws] a grammar that is installed but throws on load is handled the same way, with its own reason", () => {
    const proj = project("p1b", { "src/app.ts": TS_SRC, "src/util.c": C_SRC });
    const db = join(work, "p1b.db");
    const idx = egr(throwingTs, db, ["index", proj]);
    expect(idx.status, idx.stderr).toBe(0);
    expect(idx.stdout).toContain("skipped: 1 TypeScript file(s)");
    expect(idx.stdout).toContain("wrong ELF class");
    expect(idx.stdout).not.toContain("not installed: npm leaves"); // a package that is there and throws is not "not installed"
    expect(egr(throwingTs, db, ["callers", "helper"]).stdout).toContain("run");
  });

  it("[656-index-json-shape] --json stays one parseable document on stdout and carries the skipped language without the bulky directory list", () => {
    const proj = project("p2", { "src/app.ts": TS_SRC, "src/util.c": C_SRC });
    const db = join(work, "p2.db");
    const idx = egr(absentTs, db, ["index", proj, "--json"]);
    expect(idx.status, idx.stderr).toBe(0);
    const doc = JSON.parse(idx.stdout) as { code: { files: number; skippedLanguages: Array<Record<string, unknown>> } };
    expect(doc.code.files).toBe(1);
    expect(doc.code.skippedLanguages).toHaveLength(1);
    expect(doc.code.skippedLanguages[0]).toMatchObject({ language: "typescript", label: "TypeScript", package: "tree-sitter-typescript", files: 1 });
    expect(doc.code.skippedLanguages[0]).not.toHaveProperty("dirs");
  });

  it("[656-index-no-noise] a project with no TypeScript file says nothing about TypeScript at index time", () => {
    const proj = project("p3", { "src/util.c": C_SRC });
    const db = join(work, "p3.db");
    const idx = egr(absentTs, db, ["index", proj]);
    expect(idx.status, idx.stderr).toBe(0);
    expect(idx.stdout).not.toMatch(/skipped:.*(TypeScript|grammar)/);
    expect(idx.stdout).not.toContain("tree-sitter-typescript");
    const bs = egr(absentTs, db, ["blindspots"]);
    expect(bs.stdout).toContain("all 1 indexed files parsed cleanly");
  });
});

describe("egr index --scip when the grammar of the SCIP-indexed language is not installed", () => {
  it("[656-scip-missing-grammar] the overlay does not abort the index: the C# files are skipped and named, exit 0, and the overlay resolves nothing instead of throwing", () => {
    const noCsharp = makeGrammarlessEgr(join(work, "absent-csharp"), built, { absent: ["tree-sitter-c-sharp"] });
    const fixture = join(__dirname, "fixtures", "scip-poc");
    const db = join(work, "scip.db");
    const r = egr(noCsharp, db, ["index", fixture, "--scip", join(fixture, "index.scip")]);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("skipped:");
    expect(r.stdout).toContain("C# file(s)");
    expect(r.stdout).toContain("tree-sitter-c-sharp");
    expect(r.stdout).toContain("skipped: 7 C# file(s)");
    expect(r.stdout).toContain("0 definitions resolved"); // no C# file was read, so nothing of the SCIP index has a node to attach to
  });
});

describe("what a query and the diagnostics say afterwards", () => {
  let proj: string;
  let db: string;

  beforeAll(() => {
    proj = project("p4", { "src/app.ts": TS_SRC, "src/util.c": C_SRC, "docs/other.c": "int lone(void) { return 0; }\n" });
    db = join(work, "p4.db");
    const idx = egr(absentTs, db, ["index", proj]);
    if (idx.status !== 0) throw new Error(idx.stderr);
  });

  it("[656-doctor-problem] egr doctor lists TypeScript as a problem with the fix, still exits 0, and says how many files this graph lacks", () => {
    const r = egr(absentTs, db, ["doctor"]);
    expect(r.status, r.stderr).toBe(0); // doctor reports the installation; its exit code is unchanged
    expect(r.stdout).toMatch(/^problems: \d+/m);
    expect(r.stdout).toContain("✗ TypeScript, TSX (tree-sitter-typescript): not installed here, so those files are skipped at index time; 1 of this graph's files are not in it");
    expect(r.stdout.match(/^ {2}fix: /gm)).toHaveLength(1); // one fix line for all the missing grammars, not one per language
    expect(r.stdout).toContain(`fix: ${TOOLCHAIN_FIX}`);

    const j = egr(absentTs, db, ["doctor", "--json"]);
    const d = JSON.parse(j.stdout) as { problems: Array<{ kind: string; language: string; filesNotInGraph?: number; fix: string }>; languages: Array<{ language: string; available: boolean }> };
    const ts = d.problems.find((p) => p.language === "typescript");
    expect(ts).toMatchObject({ kind: "language-unavailable", filesNotInGraph: 1 });
    expect(ts!.fix).toContain("python3");
    expect(d.languages.find((l) => l.language === "typescript")!.available).toBe(false);
    expect(d.languages.find((l) => l.language === "c")!.available).toBe(true);
  });

  it("[656-doctor-clean-machine] on a machine where every grammar loads, the problem list has no language in it", () => {
    const r = egr(normal, join(work, "none.db"), ["doctor", "--json"]);
    const d = JSON.parse(r.stdout) as { problems: Array<{ language: string }>; unavailable: number };
    expect(d.problems.length).toBe(d.unavailable); // only what really cannot load on THIS machine (for example Dart on some), never TypeScript
    expect(d.problems.find((p) => p.language === "typescript")).toBeUndefined();
  });

  it("[656-blindspots-not-clean] egr blindspots does not say 'all parsed cleanly' when files were left out for want of a grammar", () => {
    const r = egr(absentTs, db, ["blindspots"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("all 2 indexed files parsed cleanly");
    expect(r.stdout).toContain("none among the 2 files that were read");
    expect(r.stdout).toContain("not in the graph: 1 TypeScript file(s)");
    const j = JSON.parse(egr(absentTs, db, ["blindspots", "--json"]).stdout) as { skippedLanguages: Array<{ label: string; files: number; fix: string }> };
    expect(j.skippedLanguages).toEqual([expect.objectContaining({ label: "TypeScript", files: 1 })]);
  });

  it("[656-signatures-not-clean] egr signatures says the same as egr blindspots when a grammar is missing: not 'all parsed cleanly', and it names the language", () => {
    const r = egr(absentTs, db, ["signatures"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("parsed cleanly");
    expect(r.stdout).toContain("signatures: none among the 2 files that were read — but the graph is not the whole project:");
    expect(r.stdout).toContain("not in the graph: 1 TypeScript file(s)");
    // the sentence is the one `egr blindspots` prints for it, word for word
    const bs = egr(absentTs, db, ["blindspots"]).stdout;
    const line = /^not in the graph: .*$/m.exec(bs)![0];
    expect(r.stdout).toContain(line);
    const j = JSON.parse(egr(absentTs, db, ["signatures", "--json"]).stdout) as { skippedLanguages: Array<{ label: string; files: number }> };
    expect(j.skippedLanguages).toEqual([expect.objectContaining({ label: "TypeScript", files: 1 })]);
  });

  it("[656-query-possibly-incomplete-cli] a query whose answer sits next to the left-out file says possibly incomplete and names TypeScript; one far from it does not", () => {
    const near = egr(absentTs, db, ["callers", "helper"]);
    expect(near.status, near.stderr).toBe(0);
    expect(near.stdout).toContain("⚠ possibly incomplete");
    expect(near.stdout).toContain("TypeScript files near this result are not in the graph");
    const far = egr(absentTs, db, ["callers", "lone"]);
    expect(far.status, far.stderr).toBe(0);
    expect(far.stdout).not.toContain("possibly incomplete");
  });

  it("[656-query-possibly-incomplete-mcp] the MCP call_chain answer carries indexHealth.possiblyIncomplete and the missing language; blindspots lists the skipped language", async () => {
    const conn = GraphConnection.open(db, { readOnly: true });
    const server = createMcpServer(conn, { manifestPath: db.replace(/\.db$/, "") + ".parse-manifest.json" });
    const client = new Client({ name: "t", version: "0.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const res = (await client.callTool({ name: "call_chain", arguments: { symbol: "helper", direction: "callers" } })) as { content: Array<{ text: string }> };
    const data = JSON.parse(res.content[0]!.text) as { indexHealth?: { possiblyIncomplete?: boolean; missingLanguagesNear?: string[]; skippedLanguages?: unknown[]; skippedLanguagesFix?: string } };
    expect(data.indexHealth?.possiblyIncomplete).toBe(true);
    expect(data.indexHealth?.missingLanguagesNear).toEqual(["TypeScript"]);
    // Language and count only, and the fix once: this travels with every answer, and there can be eleven of them.
    expect(data.indexHealth?.skippedLanguages).toEqual([{ language: "typescript", label: "TypeScript", files: 1 }]);
    expect(data.indexHealth?.skippedLanguagesFix).toContain(TOOLCHAIN_FIX);
    const far = (await client.callTool({ name: "call_chain", arguments: { symbol: "lone", direction: "callers" } })) as { content: Array<{ text: string }> };
    const farData = JSON.parse(far.content[0]!.text) as { indexHealth?: { possiblyIncomplete?: boolean } };
    expect(farData.indexHealth?.possiblyIncomplete).toBeUndefined();
    const bs = (await client.callTool({ name: "blindspots", arguments: {} })) as { content: Array<{ text: string }> };
    expect(JSON.parse(bs.content[0]!.text)).toMatchObject({ skippedLanguages: [{ label: "TypeScript", files: 1 }] });
  });

  it("[656-mcp-doctor-stdio] the MCP doctor tool of the built stdio server, on the same machine, lists TypeScript in problems", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [absentTs.mcp],
      env: Object.fromEntries(Object.entries({ ...envFor(db), PATH: process.env.PATH ?? "" }).filter(([, v]) => typeof v === "string")) as Record<string, string>,
      cwd: work,
    });
    const client = new Client({ name: "t", version: "0.0.0" });
    await client.connect(transport);
    try {
      const res = (await client.callTool({ name: "doctor", arguments: {} })) as { content: Array<{ text: string }> };
      const d = JSON.parse(res.content[0]!.text) as { problems: Array<{ language: string; kind: string }> };
      expect(d.problems.some((p) => p.language === "typescript" && p.kind === "language-unavailable")).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe("after the toolchain is installed and the project is indexed again", () => {
  it("[656-recovery-full] the TypeScript file comes into the graph, the skipped line and the manifest record are gone, and the queries stop warning", () => {
    const proj = project("p5", { "src/app.ts": TS_SRC, "src/util.c": C_SRC });
    const db = join(work, "p5.db");
    expect(egr(absentTs, db, ["index", proj]).stdout).toContain("skipped: 1 TypeScript file(s)");
    expect(egr(absentTs, db, ["callers", "world"]).status).toBe(1);

    const again = egr(normal, db, ["index", proj]); // the same graph, an egr that has the grammar
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("skipped:");
    expect(again.stdout).toMatch(/^code: 2 files/m);
    const callers = egr(normal, db, ["callers", "world"]);
    expect(callers.status, callers.stderr).toBe(0);
    expect(callers.stdout).toContain("hello");
    expect(callers.stdout).not.toContain("possibly incomplete");
    expect(egr(normal, db, ["blindspots"]).stdout).toContain("all 2 indexed files parsed cleanly");
    const manifest = JSON.parse(readFileSync(db.replace(/\.db$/, "") + ".parse-manifest.json", "utf8")) as { runs: Record<string, { skippedLanguages?: unknown }> };
    for (const run of Object.values(manifest.runs)) expect(run.skippedLanguages).toBeUndefined();
  });

  it("[656-recovery-changed-from] --incremental --changed-from HEAD, where git lists no change, still brings in the TypeScript file the earlier run could not read", () => {
    const proj = project("p7", { "src/app.ts": TS_SRC, "src/util.c": C_SRC });
    const db = join(work, "p7.db");
    // Git with every repository-pointing variable cleared: a fixture repo must never be mistaken for the real one.
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", proj, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
    expect(egr(absentTs, db, ["index", proj, "--incremental"]).stdout).toContain("skipped: 1 TypeScript file(s)");
    const again = egr(normal, db, ["index", proj, "--incremental", "--changed-from", "HEAD"]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("skipped:");
    expect(egr(normal, db, ["callers", "world"]).stdout).toContain("hello");
  });

  it("[656-recovery-incremental] --incremental after the grammar comes back parses the TypeScript file that was never in the remembered state", () => {
    const proj = project("p6", { "src/app.ts": TS_SRC, "src/util.c": C_SRC });
    const db = join(work, "p6.db");
    expect(egr(absentTs, db, ["index", proj, "--incremental"]).stdout).toContain("skipped: 1 TypeScript file(s)");
    const again = egr(normal, db, ["index", proj, "--incremental"]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("skipped:");
    expect(egr(normal, db, ["callers", "world"]).stdout).toContain("hello");
  });
});
