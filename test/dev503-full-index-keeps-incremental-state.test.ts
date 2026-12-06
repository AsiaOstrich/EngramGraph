// SPDX-License-Identifier: MIT
// implements XSPEC-508
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { STATE_VERSION } from "../src/code-graph/incremental.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * dev-platform #503 — a full `egr index <dir>` (no `--incremental`) left no incremental state, so
 * every later `egr index <dir> --incremental` was "indexed in full — no incremental state yet" and
 * cost as much as a full rebuild (measured on gin: 3.98 s for a one-file edit, against 1.0 s when
 * the first index had been made with `--incremental`).
 *
 * Every test runs the built CLI as a child process (the way a user does) and reads the graph and
 * the state file back from disk. "Only that file was processed" is shown by `incremental.reparsed`,
 * which is counted where the parser is called (`extractProjectDetailed`), not by a clock. Each `it`
 * builds its own tree and graph, so any one can be run alone.
 */

let built: BuiltEgr;
let scratch: string;

beforeAll(() => {
  built = buildEgr();
  scratch = mkdtempSync(join(tmpdir(), "egr-dev503-"));
});

afterAll(() => {
  built?.cleanup();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

const TREE: Record<string, string> = {
  "a.ts": "export function alpha() { return 1 }\n",
  "b.ts": 'import { alpha } from "./a"\nexport function beta() { return alpha() }\n',
  "c.ts": 'import { beta } from "./b"\nexport function gamma() { return beta() }\n',
  "d.ts": "export function delta() { return 4 }\n",
  "e.ts": "export function epsilon() { return 5 }\n",
  "f.ts": "export function zeta() { return 6 }\n",
};

interface Setup {
  dir: string;
  proj: string;
  db: string;
  statePath: string;
  manifestPath: string;
}

function setup(label: string, tree: Record<string, string> = TREE): Setup {
  const dir = mkdtempSync(join(scratch, `${label}-`));
  const proj = join(dir, "proj");
  mkdirSync(proj);
  for (const [name, text] of Object.entries(tree)) writeFileSync(join(proj, name), text);
  mkdirSync(join(dir, "g"));
  return {
    dir,
    proj,
    db: join(dir, "g", "graph.db"),
    statePath: join(dir, "g", "graph.incremental-state.json"),
    manifestPath: join(dir, "g", "graph.parse-manifest.json"),
  };
}

function egr(s: { dir: string }, db: string, args: string[]) {
  return runEgr(built.cli, args, { env: { ...process.env, ENGRAM_DB: db }, cwd: s.dir });
}

interface IndexJson {
  code: { files: number };
  incremental?: { mode: "incremental" | "full"; reason?: string; reparsed: number; reused: number; changed: number; added: number; removed: number };
}

function indexJson(s: Setup, args: string[], db = s.db, proj = s.proj): IndexJson {
  const r = egr(s, db, ["index", proj, ...args, "--json"]);
  if (r.status !== 0) throw new Error(`egr index ${args.join(" ")} exited ${r.status}\n${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout) as IndexJson;
}

/** Every node and edge of a graph as plain data, so two graphs can be compared. */
async function dumpGraph(db: string): Promise<{ nodes: string[]; edges: string[] }> {
  const conn = GraphConnection.open(db, { readOnly: true });
  try {
    const nodes: string[] = [];
    const edges: string[] = [];
    for (const r of await conn.query("MATCH (n:Function) RETURN n.id AS id, n.name AS name, n.file AS file, n.start_line AS line"))
      nodes.push(`Function|${r.id}|${r.name}|${r.file}|${r.line}`);
    for (const r of await conn.query("MATCH (n:Module) RETURN n.id AS id, n.path AS path")) nodes.push(`Module|${r.id}|${r.path}`);
    for (const r of await conn.query("MATCH (a:Function)-[r:CALLS]->(b:Function) RETURN a.id AS a, b.id AS b, r.call_count AS n"))
      edges.push(`CALLS|${r.a}|${r.b}|${r.n}`);
    for (const r of await conn.query("MATCH (a:Module)-[:DEFINES]->(b:Function) RETURN a.id AS a, b.id AS b")) edges.push(`DEFINES|${r.a}|${r.b}`);
    for (const r of await conn.query("MATCH (a:Module)-[:IMPORTS]->(b:Module) RETURN a.id AS a, b.id AS b")) edges.push(`IMPORTS|${r.a}|${r.b}`);
    return { nodes: nodes.sort(), edges: edges.sort() };
  } finally {
    await conn.close();
  }
}

function callersOf(s: Setup, symbol: string): string[] {
  const r = egr(s, s.db, ["callers", symbol, "--json"]);
  if (r.status !== 0) throw new Error(`egr callers ${symbol} exited ${r.status}\n${r.stdout}${r.stderr}`);
  return (JSON.parse(r.stdout) as Array<{ id: string }>).map((x) => x.id).sort();
}

/** The graph a `--clean` rebuild of the project as it stands now would give: the reference. */
async function oracleOf(s: Setup): Promise<{ nodes: string[]; edges: string[] }> {
  const oracleDb = join(s.dir, "oracle", "graph.db");
  mkdirSync(join(s.dir, "oracle"), { recursive: true });
  indexJson(s, ["--clean"], oracleDb);
  return dumpGraph(oracleDb);
}

describe("dev-platform #503: a full index leaves the incremental state the next --incremental run needs", () => {
  it("full index -> edit ONE file -> --incremental parses only that file, and the graph is what a --clean rebuild gives", async () => {
    const s = setup("one-file");
    const first = indexJson(s, []); // plain: no --incremental
    expect(first.incremental).toBeUndefined();
    expect(first.code.files).toBe(6);
    // read back: the state beside the graph exists and remembers every file
    expect(existsSync(s.statePath)).toBe(true);
    const state = JSON.parse(readFileSync(s.statePath, "utf8"));
    expect(state.version).toBe(STATE_VERSION);
    expect(Object.keys(state.roots[Object.keys(state.roots)[0]!].files).sort()).toEqual(Object.keys(TREE).sort());

    // edit one file: b.ts gains a function and stops calling alpha(), c.ts is untouched
    writeFileSync(join(s.proj, "b.ts"), 'export function beta() { return 2 }\nexport function betaTwo() { return beta() }\n');
    const second = indexJson(s, ["--incremental"]);
    expect(second.incremental).toMatchObject({ mode: "incremental", reparsed: 1, reused: 5, changed: 1, added: 0, removed: 0 });
    expect(second.incremental!.reason).toBeUndefined();

    // the graph reflects the edit, and equals a rebuild from scratch
    expect(callersOf(s, "beta")).toEqual(["b.ts#betaTwo", "c.ts#gamma"]);
    expect(callersOf(s, "alpha")).toEqual([]);
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a plain index run AGAIN after an incremental one keeps the state usable (the next --incremental parses nothing)", () => {
    const s = setup("plain-twice");
    indexJson(s, ["--incremental"]);
    indexJson(s, []); // a plain run in between
    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental).toMatchObject({ mode: "incremental", reparsed: 0, reused: 6 });
  });

  it("a state file that was lost after a full index: --incremental says so, indexes in full, and the next run is incremental", async () => {
    const s = setup("lost");
    indexJson(s, []);
    expect(existsSync(s.statePath)).toBe(true);
    rmSync(s.statePath);
    writeFileSync(join(s.proj, "d.ts"), "export function delta() { return 40 }\nexport function deltaTwo() { return delta() }\n");

    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental!.mode).toBe("full");
    expect(r.incremental!.reason).toContain("no incremental state yet");
    expect(r.incremental!.reparsed).toBe(6);
    expect(callersOf(s, "delta")).toEqual(["d.ts#deltaTwo"]);
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
    expect(indexJson(s, ["--incremental"]).incremental).toMatchObject({ mode: "incremental", reparsed: 0 });
  });

  it("a graph that was emptied or replaced while the state stayed: --incremental says so and indexes in full (the state does not give a wrong graph)", async () => {
    const s = setup("emptied");
    indexJson(s, []);
    // replace the graph with an empty one but keep the state and the manifest beside it
    for (const f of [s.db, `${s.db}.wal`]) rmSync(f, { force: true });
    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental!.mode).toBe("full");
    expect(r.incremental!.reason).toMatch(/fewer files than the incremental state remembers/);
    expect(r.incremental!.reparsed).toBe(6);
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("full index -> delete a file -> --incremental removes that file's nodes, and the graph is what a --clean rebuild gives", async () => {
    const s = setup("delete-then-incremental");
    indexJson(s, []);
    expect(callersOf(s, "beta")).toEqual(["c.ts#gamma"]);
    rmSync(join(s.proj, "b.ts"));

    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental).toMatchObject({ mode: "incremental", reparsed: 0, reused: 5, removed: 1 });
    // read back: the function is gone from the graph (an unknown name is an error, not "(none)")
    const gone = egr(s, s.db, ["callers", "beta", "--json"]);
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain('no function named "beta"');
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("full index -> delete a file -> FULL index again -> --incremental: the second full index already removed the file (dev-platform #507), and --incremental has nothing left to do", async () => {
    const s = setup("delete-between-full-indexes");
    indexJson(s, []);
    rmSync(join(s.proj, "b.ts"));
    indexJson(s, []); // a full index removes the nodes of a file deleted since the last index, and writes a state that no longer lists b.ts

    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental).toMatchObject({ mode: "incremental", reparsed: 0, removed: 0 });
    // read back: the function is gone from the graph (an unknown name is an error, not "(none)")
    const gone = egr(s, s.db, ["callers", "beta", "--json"]);
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain('no function named "beta"');
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("an index with --scip keeps no state, so the next --incremental says it has none and indexes in full", () => {
    const fixture = join(process.cwd(), "test/fixtures/scip-poc");
    const s = setup("scip");
    const r = indexJson(s, ["--scip", join(fixture, "index.scip")], s.db, fixture);
    expect(r.incremental).toBeUndefined();
    // the overlay is not part of what the state remembers: a state written here would let a later
    // --incremental diff tree-sitter's facts against a graph that also holds SCIP's edges
    expect(existsSync(s.statePath)).toBe(false);

    const next = indexJson(s, ["--incremental"], s.db, fixture);
    expect(next.incremental!.mode).toBe("full");
    expect(next.incremental!.reason).toContain("no incremental state yet");
    expect(existsSync(s.statePath)).toBe(true);
  });

  it("an index with --scip over a graph that had a state removes that root's state (it no longer describes the graph)", () => {
    const fixture = join(process.cwd(), "test/fixtures/scip-poc");
    const s = setup("scip-after");
    indexJson(s, [], s.db, fixture);
    expect(existsSync(s.statePath)).toBe(true);
    indexJson(s, ["--scip", join(fixture, "index.scip")], s.db, fixture);
    expect(existsSync(s.statePath)).toBe(false);
  });
});
