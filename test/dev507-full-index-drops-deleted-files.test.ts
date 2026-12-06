// SPDX-License-Identifier: MIT
// implements XSPEC-508
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * dev-platform #507 — a full `egr index <dir>` never removed the nodes of a file that was deleted
 * since the last index. Since #503 the state a full index leaves no longer lists such a file either,
 * so a following `--incremental` run reported "removed 0" and the graph still answered
 * `egr callers beta` for a function in a file that is gone. (Before #503 the missing state at least
 * forced a rebuild that hid it by accident.)
 *
 * Every test runs the built CLI as a child process, the way a user does, and reads the answer back
 * from the graph: a symbol of a deleted file must be unknown ("no function named", exit 1), and the
 * whole graph must equal what a `--clean` rebuild of the project as it stands gives. Each `it`
 * builds its own tree and graph, so any one can be run alone.
 */

let built: BuiltEgr;
let scratch: string;

beforeAll(() => {
  built = buildEgr();
  scratch = mkdtempSync(join(tmpdir(), "egr-dev507-"));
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
  for (const [name, text] of Object.entries(tree)) {
    mkdirSync(join(proj, name, ".."), { recursive: true });
    writeFileSync(join(proj, name), text);
  }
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
  incremental?: { mode: "incremental" | "full"; reason?: string; reparsed: number; reused: number; removed: number };
  pruned?: { files: number; nodes: number };
  prunedInFiles?: { nodes: number; edges: number };
  knowledge?: { specs: number; decisions: number; pruned?: { specs: number; decisions: number; demoted: number } };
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
    for (const r of await conn.query("MATCH (n:Class) RETURN n.id AS id, n.file AS file")) nodes.push(`Class|${r.id}|${r.file}`);
    for (const r of await conn.query("MATCH (n:Module) RETURN n.id AS id, n.path AS path")) nodes.push(`Module|${r.id}|${r.path}`);
    for (const label of ["Spec", "Decision"])
      for (const r of await conn.query(`MATCH (n:${label}) RETURN n.id AS id, n.title AS title, n.origin AS origin, n.path AS path`))
        nodes.push(`${label}|${r.id}|${r.title}|${r.origin}|${r.path}`);
    const pairs: Array<[string, string, string]> = [
      ["CALLS", "Function", "Function"],
      ["DEFINES", "Module", "Function"],
      ["IMPORTS", "Module", "Module"],
      ["IMPLEMENTS", "Module", "Spec"],
      ["IMPACTS", "Decision", "Spec"],
      ["SUPERSEDES", "Decision", "Decision"],
      ["DECISION_RELATES", "Decision", "Decision"],
      ["RELATES", "Spec", "Spec"],
    ];
    for (const [rel, from, to] of pairs)
      for (const r of await conn.query(`MATCH (a:${from})-[:${rel}]->(b:${to}) RETURN a.id AS a, b.id AS b`)) edges.push(`${rel}|${r.a}|${r.b}`);
    return { nodes: nodes.sort(), edges: edges.sort() };
  } finally {
    await conn.close();
  }
}

/** The graph a `--clean` rebuild of the project as it stands now would give: the reference. */
async function oracleOf(s: Setup, args: string[] = []): Promise<{ nodes: string[]; edges: string[] }> {
  const oracleDb = join(s.dir, "oracle", "graph.db");
  rmSync(join(s.dir, "oracle"), { recursive: true, force: true });
  mkdirSync(join(s.dir, "oracle"), { recursive: true });
  indexJson(s, ["--clean", ...args], oracleDb);
  return dumpGraph(oracleDb);
}

function callers(s: Setup, symbol: string) {
  const r = egr(s, s.db, ["callers", symbol, "--json"]);
  return { status: r.status, stderr: r.stderr, ids: r.status === 0 ? (JSON.parse(r.stdout) as Array<{ id: string }>).map((x) => x.id).sort() : [] };
}

function expectUnknown(s: Setup, symbol: string): void {
  const r = callers(s, symbol);
  expect(r.status, `egr callers ${symbol} should say it does not know the symbol`).toBe(1);
  expect(r.stderr).toContain(`no function named "${symbol}"`);
}

function stateFilesOf(s: Setup): string[] {
  const state = JSON.parse(readFileSync(s.statePath, "utf8"));
  return Object.keys(Object.values(state.roots as Record<string, { files: Record<string, unknown> }>)[0]!.files).sort();
}

describe("dev-platform #507: a full index removes the nodes of files deleted since the last index", () => {
  it("full index -> delete a file -> full index again: the deleted file's symbol is unknown, --incremental agrees, and the graph is what --clean gives", async () => {
    const s = setup("main");
    indexJson(s, []);
    expect(callers(s, "beta").ids).toEqual(["c.ts#gamma"]);
    rmSync(join(s.proj, "b.ts"));

    const second = indexJson(s, []); // a full index, no --incremental
    expect(second.code.files).toBe(3);
    // read back: nothing of b.ts answers any more (an unknown name is an error, not "(none)")
    expectUnknown(s, "beta");
    // and the run says what it removed
    expect(second.pruned).toEqual({ files: 1, nodes: 2 }); // the Module and its one Function
    // the state and the manifest no longer list the file
    expect(stateFilesOf(s)).toEqual(["a.ts", "c.ts", "d.ts"]);
    const manifest = JSON.parse(readFileSync(s.manifestPath, "utf8"));
    expect(Object.values(manifest.runs as Record<string, { files: Array<{ path: string }> }>)[0]!.files.map((f) => f.path).sort()).toEqual(["a.ts", "c.ts", "d.ts"]);

    const inc = indexJson(s, ["--incremental"]);
    expect(inc.incremental).toMatchObject({ mode: "incremental", reparsed: 0, reused: 3, removed: 0 });
    expectUnknown(s, "beta");
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a graph with no incremental state (an older egr's, or a --scip run's): a full index after the deletion still removes the file", async () => {
    const s = setup("no-state");
    indexJson(s, []);
    rmSync(s.statePath); // the state is not what knows which files the root held: the manifest is
    rmSync(join(s.proj, "b.ts"));
    indexJson(s, []);
    expectUnknown(s, "beta");
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("--incremental that falls back to a full index (its state was lost) removes the deleted file too", async () => {
    const s = setup("incremental-falls-back");
    indexJson(s, []);
    rmSync(s.statePath);
    rmSync(join(s.proj, "b.ts"));
    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental!.mode).toBe("full");
    expectUnknown(s, "beta");
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a file the root now excludes leaves the graph on the next full index, as it does on --incremental", async () => {
    const s = setup("excluded", { ...TREE, "gen/g.ts": "export function generated() { return 9 }\n" });
    indexJson(s, []);
    expect(callers(s, "generated").status).toBe(0);
    indexJson(s, ["--exclude", "gen/**"]);
    expectUnknown(s, "generated");
  });

  it("the nodes of a file that implemented a spec go with it, and the spec stub nobody implements any more goes too", async () => {
    const s = setup("implements", { ...TREE, "e.ts": "// implements XSPEC-900\nexport function eta() { return 7 }\n" });
    indexJson(s, []);
    rmSync(join(s.proj, "e.ts"));
    indexJson(s, []);
    expectUnknown(s, "eta");
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("indexing again with nothing deleted prunes nothing (the run does not report a removal that did not happen)", () => {
    const s = setup("nothing-deleted");
    indexJson(s, []);
    const again = indexJson(s, []);
    expect(again.pruned).toBeUndefined();
    expect(callers(s, "beta").ids).toEqual(["c.ts#gamma"]);
  });

  it("two roots in one graph: deleting a file of one root and indexing that root leaves the other root's nodes alone, also the file with the same relative path", async () => {
    const s = setup("two-roots");
    // root B has a b.ts of its own (same relative path as A's: it gets a root-qualified id) and an x.ts
    const projB = join(s.dir, "projB");
    mkdirSync(projB);
    writeFileSync(join(projB, "b.ts"), "export function bravo() { return 20 }\n");
    writeFileSync(join(projB, "x.ts"), "export function xray() { return 21 }\n");
    indexJson(s, []); // root A
    indexJson(s, [], s.db, projB); // root B
    const beforeB = await dumpGraph(s.db);
    expect(beforeB.nodes.filter((n) => n.startsWith("Module|")).length).toBe(6); // A: 4 files; B: 2

    rmSync(join(s.proj, "b.ts"));
    indexJson(s, []); // root A again
    expectUnknown(s, "beta");
    expect(callers(s, "bravo").status).toBe(0); // B's b.ts has the same relative path as the deleted one: still there
    expect(callers(s, "xray").status).toBe(0);
    const after = await dumpGraph(s.db);
    expect(after.nodes.filter((n) => n.includes("bravo") || n.includes("xray")).length).toBe(2);
    expect(after.nodes.some((n) => n.startsWith("Module|"))).toBe(true);
    // B was untouched: every node and edge it had is still there
    for (const n of beforeB.nodes.filter((x) => x.includes("bravo") || x.includes("xray") || x.includes("projB"))) expect(after.nodes).toContain(n);
  });

  it("a root whose deleted file is held by ANOTHER root's section too (nodes mixed by an older egr) leaves that node alone", async () => {
    const s = setup("shared");
    const projB = join(s.dir, "projB");
    mkdirSync(projB);
    writeFileSync(join(projB, "d.ts"), "export function delta() { return 40 }\n");
    indexJson(s, []);
    indexJson(s, [], s.db, projB);
    // make root A's manifest section claim B's id for d.ts, as an older egr's did: both sections hold "d.ts"
    const manifest = JSON.parse(readFileSync(s.manifestPath, "utf8")) as { runs: Record<string, { files: Array<{ path: string; id?: string }> }> };
    const [a, b] = Object.keys(manifest.runs);
    const idInB = manifest.runs[b!]!.files.find((f) => f.path === "d.ts")!;
    const idOfB = idInB.id ?? "d.ts";
    manifest.runs[a!]!.files.find((f) => f.path === "d.ts")!.id = idOfB;
    writeFileSync(s.manifestPath, JSON.stringify(manifest));
    rmSync(join(s.proj, "d.ts"));
    indexJson(s, []);
    // the node both sections claim is still in the graph (it is root B's file, which still exists)
    const g = await dumpGraph(s.db);
    expect(g.nodes.some((n) => n.startsWith(`Module|${idOfB}|`))).toBe(true);
  });
});

describe("dev-platform #507 + #509: a file that still exists is judged too (this test used to pin the limit \"only whole files\")", () => {
  it("a function deleted from a file that still exists is gone after a full index, as it is after --clean", async () => {
    const s = setup("edited-file");
    indexJson(s, []);
    writeFileSync(join(s.proj, "d.ts"), "export function other() { return 1 }\n"); // delta is deleted from d.ts
    const second = indexJson(s, []);
    expectUnknown(s, "delta"); // #509: a full index removes it, no --clean needed
    expect(second.pruned).toBeUndefined(); // the file is not gone: this is not #507's count ...
    expect(second.prunedInFiles).toEqual({ nodes: 1, edges: 0 }); // ... it is #509's
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });
});

const SPEC_DOC = "---\nid: XSPEC-001\ntitle: Alpha spec\nstatus: Draft\n---\n# XSPEC-001\n";
const DEC_DOC = "---\nid: DEC-010\ntitle: Beta decision\ndate: 2026-01-01\n---\n# DEC-010\nImpacts [[XSPEC-001]].\n";
const DEC2_DOC = "---\nid: DEC-011\ntitle: Gamma decision\ndate: 2026-01-02\n---\n# DEC-011\nAlso touches [[XSPEC-001]] and [[XSPEC-777]].\n";

describe("dev-platform #507: --docs removes the nodes of documents deleted since the last index", () => {
  it("deleting a spec document and a decision document: the next full `--docs` index equals a --clean --docs rebuild", async () => {
    const s = setup("docs", { "a.ts": TREE["a.ts"]!, "XSPEC-001-alpha.md": SPEC_DOC, "DEC-010-beta.md": DEC_DOC });
    const first = indexJson(s, ["--docs"]);
    expect(first.knowledge).toMatchObject({ specs: 1, decisions: 1 });
    expect((await dumpGraph(s.db)).nodes.filter((n) => n.startsWith("Spec|") || n.startsWith("Decision|")).length).toBe(2);
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    rmSync(join(s.proj, "DEC-010-beta.md"));

    const second = indexJson(s, ["--docs"]);
    expect(second.knowledge!.pruned).toMatchObject({ specs: 1, decisions: 1 });
    const g = await dumpGraph(s.db);
    expect(g.nodes.filter((n) => n.startsWith("Spec|") || n.startsWith("Decision|"))).toEqual([]);
    expect(g.edges.filter((e) => e.startsWith("IMPACTS|"))).toEqual([]);
    expect(g).toEqual(await oracleOf(s, ["--docs"]));
  });

  it("a spec whose document is deleted while code still `// implements` it and another document still links it stays as a stub, with its edges, as --clean gives", async () => {
    const s = setup("docs-implemented", {
      "a.ts": "// implements XSPEC-001\nexport function alpha() { return 1 }\n",
      "XSPEC-001-alpha.md": SPEC_DOC,
      "DEC-010-beta.md": DEC_DOC,
      "DEC-011-gamma.md": DEC2_DOC,
    });
    indexJson(s, ["--docs"]);
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    const second = indexJson(s, ["--docs"]);
    expect(second.knowledge!.pruned).toMatchObject({ specs: 1, decisions: 0, demoted: 1 });
    const g = await dumpGraph(s.db);
    // the code's claim and the surviving decisions' links are still there; the declared title is not
    expect(g.edges).toContain("IMPLEMENTS|a.ts|XSPEC-001");
    expect(g.edges).toContain("IMPACTS|DEC-010|XSPEC-001");
    expect(g.edges).toContain("IMPACTS|DEC-011|XSPEC-001");
    expect(g.nodes.find((n) => n.startsWith("Spec|XSPEC-001|"))).toMatch(/^Spec\|XSPEC-001\|null\|annotated\|null$/);
    expect(g).toEqual(await oracleOf(s, ["--docs"]));
  });

  it("a spec whose document is deleted while a document in the SAME directory still links it is a stub afterwards: counted as demoted, and the graph is what --clean gives", async () => {
    const s = setup("docs-linked-in-same-dir", { "a.ts": TREE["a.ts"]!, "XSPEC-001-alpha.md": SPEC_DOC, "DEC-010-beta.md": DEC_DOC });
    indexJson(s, ["--docs"]);
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    const second = indexJson(s, ["--docs"]);
    // the node is not gone: the surviving decision's link writes it back as the stub a reference makes
    expect(second.knowledge!.pruned).toEqual({ specs: 1, decisions: 0, demoted: 1 });
    const g = await dumpGraph(s.db);
    expect(g.nodes.find((n) => n.startsWith("Spec|XSPEC-001|"))).toBe("Spec|XSPEC-001|null|referenced|null");
    expect(g.edges).toContain("IMPACTS|DEC-010|XSPEC-001");
    expect(g).toEqual(await oracleOf(s, ["--docs"]));
  });

  it("an edge a deleted document declared goes with it, an edge the surviving documents still declare is rewritten", async () => {
    const s = setup("docs-edges", {
      "a.ts": TREE["a.ts"]!,
      "XSPEC-001-alpha.md": SPEC_DOC,
      "DEC-010-beta.md": DEC_DOC,
      "DEC-011-gamma.md": DEC2_DOC,
    });
    indexJson(s, ["--docs"]);
    rmSync(join(s.proj, "DEC-010-beta.md"));
    indexJson(s, ["--docs"]);
    const g = await dumpGraph(s.db);
    expect(g.nodes.some((n) => n.startsWith("Decision|DEC-010|"))).toBe(false);
    expect(g.edges).not.toContain("IMPACTS|DEC-010|XSPEC-001");
    expect(g.edges).toContain("IMPACTS|DEC-011|XSPEC-001");
    expect(g).toEqual(await oracleOf(s, ["--docs"]));
  });

  it("without --docs the document nodes are left alone (a run that did not read the documents does not judge them)", async () => {
    const s = setup("docs-not-asked", { "a.ts": TREE["a.ts"]!, "XSPEC-001-alpha.md": SPEC_DOC });
    indexJson(s, ["--docs"]);
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    indexJson(s, []);
    expect((await dumpGraph(s.db)).nodes.some((n) => n.startsWith("Spec|XSPEC-001|"))).toBe(true);
    indexJson(s, ["--docs"]); // asked now: it goes
    expect((await dumpGraph(s.db)).nodes.some((n) => n.startsWith("Spec|XSPEC-001|"))).toBe(false);
  });

  it("two roots: a document deleted from one root does not touch the documents of another root, even when its directory name starts with the same text", async () => {
    const s = setup("docs-two-roots", { "a.ts": TREE["a.ts"]!, "XSPEC-001-alpha.md": SPEC_DOC });
    const sibling = `${s.proj}2`; // ".../proj2" begins with ".../proj"
    mkdirSync(sibling);
    writeFileSync(join(sibling, "XSPEC-002-other.md"), "---\nid: XSPEC-002\ntitle: Other spec\nstatus: Draft\n---\n# XSPEC-002\n");
    indexJson(s, ["--docs"]);
    indexJson(s, ["--docs"], s.db, sibling);
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    indexJson(s, ["--docs"]);
    const g = await dumpGraph(s.db);
    expect(g.nodes.some((n) => n.startsWith("Spec|XSPEC-001|"))).toBe(false);
    expect(g.nodes.some((n) => n.startsWith("Spec|XSPEC-002|"))).toBe(true);
    // and the other way round: re-indexing proj2 with its document gone leaves proj's alone
    writeFileSync(join(s.proj, "XSPEC-001-alpha.md"), SPEC_DOC);
    indexJson(s, ["--docs"]);
    rmSync(join(sibling, "XSPEC-002-other.md"));
    indexJson(s, ["--docs"], s.db, sibling);
    const g2 = await dumpGraph(s.db);
    expect(g2.nodes.some((n) => n.startsWith("Spec|XSPEC-001|"))).toBe(true);
    expect(g2.nodes.some((n) => n.startsWith("Spec|XSPEC-002|"))).toBe(false);
  });

  it("a spec whose document is deleted keeps the link a decision of ANOTHER root declared to it (that root's documents decide on its next index)", async () => {
    const s = setup("docs-other-root-link", { "a.ts": TREE["a.ts"]!, "XSPEC-001-alpha.md": SPEC_DOC });
    const sibling = join(s.dir, "projB");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "DEC-010-beta.md"), DEC_DOC);
    indexJson(s, ["--docs"]);
    indexJson(s, ["--docs"], s.db, sibling);
    expect((await dumpGraph(s.db)).edges).toContain("IMPACTS|DEC-010|XSPEC-001");
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    indexJson(s, ["--docs"]);
    const g = await dumpGraph(s.db);
    expect(g.edges).toContain("IMPACTS|DEC-010|XSPEC-001");
    expect(g.nodes.find((n) => n.startsWith("Spec|XSPEC-001|"))).toMatch(/^Spec\|XSPEC-001\|null\|referenced\|null$/);
    expect(g.nodes.some((n) => n.startsWith("Decision|DEC-010|Beta decision|declared|"))).toBe(true); // the other root's document is untouched
  });

  it("a node an earlier egr wrote with no recorded path is not attributed to any root and stays", async () => {
    const s = setup("docs-no-path", { "a.ts": TREE["a.ts"]!, "XSPEC-001-alpha.md": SPEC_DOC });
    indexJson(s, ["--docs"]);
    const conn = GraphConnection.open(s.db);
    try {
      await conn.execute("MATCH (n:Spec {id: 'XSPEC-001'}) SET n.path = NULL");
    } finally {
      await conn.close();
    }
    rmSync(join(s.proj, "XSPEC-001-alpha.md"));
    indexJson(s, ["--docs"]);
    expect((await dumpGraph(s.db)).nodes.some((n) => n.startsWith("Spec|XSPEC-001|"))).toBe(true);
    expect(existsSync(s.statePath)).toBe(true);
  });
});
