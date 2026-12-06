// SPDX-License-Identifier: MIT
// implements XSPEC-508
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { cmdIndex } from "../src/cli/run.js";
import { readState, writeState } from "../src/code-graph/incremental.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * dev-platform #509 — a full `egr index <dir>` only ever added and updated what it parsed. A function deleted
 * from a file that still exists, and a call, an import or an `// implements` the file no longer makes, stayed in
 * the graph (#507 removed only whole files, and said so: "use --clean"). `egr callers gone` kept answering for
 * code that is gone, and the incremental state a full index writes has no memory of it, so no later
 * `--incremental` run ever removed it.
 *
 * Every test runs the built CLI as a child process, the way a user does, and reads the answer back from the graph:
 * the symbol must be unknown ("no function named", exit 1 — not `(none)`), and the whole graph must equal what a
 * `--clean` rebuild of the project as it stands gives, node by node and edge by edge. Each `it` builds its own tree
 * and graph, so any one can be run alone.
 */

let built: BuiltEgr;
let scratch: string;

beforeAll(() => {
  built = buildEgr();
  scratch = mkdtempSync(join(tmpdir(), "egr-dev509-"));
});

afterAll(() => {
  built?.cleanup();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** a.ts holds alpha, beta and gone; alpha calls gone. */
const TREE: Record<string, string> = {
  "a.ts": "export function alpha() { return gone() }\nexport function beta() { return 2 }\nexport function gone() { return 3 }\n",
  "b.ts": 'import { alpha } from "./a"\nexport function bravo() { return alpha() }\n',
  "d.ts": "export function delta() { return 4 }\n",
};

interface Setup {
  dir: string;
  proj: string;
  db: string;
  statePath: string;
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
  return { dir, proj, db: join(dir, "g", "graph.db"), statePath: join(dir, "g", "graph.incremental-state.json") };
}

function egr(s: { dir: string }, db: string, args: string[]) {
  return runEgr(built.cli, args, { env: { ...process.env, ENGRAM_DB: db }, cwd: s.dir });
}

interface IndexJson {
  code: { files: number };
  incremental?: { mode: "incremental" | "full"; reason?: string; reparsed: number; reused: number; removed: number; nodesRemoved: number; edgesRemoved: number };
  pruned?: { files: number; nodes: number };
  prunedInFiles?: { nodes: number; edges: number };
  scip?: { callsEmitted: number };
}

function indexJson(s: Setup, args: string[], db = s.db, proj = s.proj): IndexJson {
  const r = egr(s, db, ["index", proj, ...args, "--json"]);
  if (r.status !== 0) throw new Error(`egr index ${args.join(" ")} exited ${r.status}\n${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout) as IndexJson;
}

function edit(s: Setup, name: string, text: string): void {
  writeFileSync(join(s.proj, name), text);
}

type Dump = { nodes: string[]; edges: string[] };

/** Every node and edge of a graph as plain data, so two graphs can be compared. */
async function dumpGraph(db: string): Promise<Dump> {
  const conn = GraphConnection.open(db, { readOnly: true });
  try {
    const nodes: string[] = [];
    const edges: string[] = [];
    for (const r of await conn.query("MATCH (n:Function) RETURN n.id AS id, n.name AS name, n.file AS file, n.start_line AS line"))
      nodes.push(`Function|${r.id}|${r.name}|${r.file}|${r.line}`);
    for (const r of await conn.query("MATCH (n:Class) RETURN n.id AS id, n.file AS file")) nodes.push(`Class|${r.id}|${r.file}`);
    for (const r of await conn.query("MATCH (n:Module) RETURN n.id AS id, n.path AS path")) nodes.push(`Module|${r.id}|${r.path}`);
    for (const r of await conn.query("MATCH (n:Spec) RETURN n.id AS id, n.origin AS origin")) nodes.push(`Spec|${r.id}|${r.origin}`);
    for (const r of await conn.query("MATCH (a:Function)-[e:CALLS]->(b:Function) RETURN a.id AS a, b.id AS b, e.call_count AS n"))
      edges.push(`CALLS|${r.a}|${r.b}|${r.n}`);
    for (const [rel, from, to] of [
      ["DEFINES", "Module", "Function"],
      ["IMPORTS", "Module", "Module"],
      ["IMPLEMENTS", "Module", "Spec"],
    ] as const)
      for (const r of await conn.query(`MATCH (a:${from})-[:${rel}]->(b:${to}) RETURN a.id AS a, b.id AS b`)) edges.push(`${rel}|${r.a}|${r.b}`);
    return { nodes: nodes.sort(), edges: edges.sort() };
  } finally {
    await conn.close();
  }
}

/** The graph a `--clean` rebuild of the project as it stands now would give: the reference. */
async function oracleOf(s: Setup): Promise<Dump> {
  const oracleDb = join(s.dir, "oracle", "graph.db");
  rmSync(join(s.dir, "oracle"), { recursive: true, force: true });
  mkdirSync(join(s.dir, "oracle"), { recursive: true });
  indexJson(s, ["--clean"], oracleDb);
  return dumpGraph(oracleDb);
}

function callers(s: Setup, symbol: string) {
  const r = egr(s, s.db, ["callers", symbol, "--json"]);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, ids: r.status === 0 ? (JSON.parse(r.stdout) as Array<{ id: string }>).map((x) => x.id).sort() : [] };
}

function expectUnknown(s: Setup, symbol: string): void {
  const r = callers(s, symbol);
  expect(r.status, `egr callers ${symbol} should say it does not know the symbol, got: ${r.stdout}`).toBe(1);
  expect(r.stderr).toContain(`no function named "${symbol}"`);
}

function stateFacts(s: Setup, path: string): { fnIds: string[]; calls: unknown[] } {
  const state = JSON.parse(readFileSync(s.statePath, "utf8"));
  return Object.values(state.roots as Record<string, { files: Record<string, { fnIds: string[]; calls: unknown[] }> }>)[0]!.files[path]!;
}

describe("dev-platform #509: a full index drops what a file that still exists no longer holds", () => {
  it("full index -> delete a function (and the call to it) from a file that stays -> full index: the symbol is unknown, --incremental agrees, and the graph is what --clean gives", async () => {
    const s = setup("main");
    indexJson(s, []);
    expect(callers(s, "gone").ids).toEqual(["a.ts#alpha"]);
    edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\n");

    const second = indexJson(s, []); // a full index, no --incremental
    // read back: nothing of the deleted function answers any more (an unknown name is an error, not "(none)")
    expectUnknown(s, "gone");
    // alpha is still there, and no longer has an edge to it
    expect(callers(s, "alpha").ids).toEqual(["b.ts#bravo"]);
    const callees = JSON.parse(egr(s, s.db, ["callees", "alpha", "--json"]).stdout) as Array<{ id: string }>;
    expect(callees.map((c) => c.id)).not.toContain("a.ts#gone");
    // the run says what it removed: the Function, and the call alpha made to it
    expect(second.prunedInFiles).toEqual({ nodes: 1, edges: 1 });
    // the state a full index leaves does not remember the function either
    expect(stateFacts(s, "a.ts").fnIds).toEqual(["a.ts#alpha", "a.ts#beta"]);

    const inc = indexJson(s, ["--incremental"]);
    expect(inc.incremental).toMatchObject({ mode: "incremental", reparsed: 0, reused: 3, removed: 0, nodesRemoved: 0, edgesRemoved: 0 });
    expectUnknown(s, "gone");
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a call no longer made: both functions stay, the edge between them goes", async () => {
    const s = setup("edge-only");
    indexJson(s, []);
    expect(callers(s, "gone").ids).toEqual(["a.ts#alpha"]);
    edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\nexport function gone() { return 3 }\n");

    const second = indexJson(s, []);
    // `gone` is still defined, so it is a known name: nothing calls it any more -> exit 0 and an empty list
    const r = callers(s, "gone");
    expect(r.status).toBe(0);
    expect(r.ids).toEqual([]);
    expect(second.prunedInFiles).toEqual({ nodes: 0, edges: 1 });
    expect(stateFacts(s, "a.ts").calls).toEqual([]);
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a call in ANOTHER file whose target stopped resolving (the callee was renamed) is gone, with its edge", async () => {
    const s = setup("rename");
    indexJson(s, []);
    expect(callers(s, "alpha").ids).toEqual(["b.ts#bravo"]);
    edit(s, "a.ts", "export function alphaTwo() { return gone() }\nexport function beta() { return 2 }\nexport function gone() { return 3 }\n");

    indexJson(s, []);
    expectUnknown(s, "alpha");
    expect(callers(s, "gone").ids).toEqual(["a.ts#alphaTwo"]);
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a second function of the same name turns a call in an UNTOUCHED file ambiguous: the edge that no longer resolves goes", async () => {
    const s = setup("ambiguous", { ...TREE, "b.ts": "export function bravo() { return delta() }\n" });
    indexJson(s, []);
    expect(callers(s, "delta").ids).toEqual(["b.ts#bravo"]);
    edit(s, "a.ts", `${TREE["a.ts"]}export function delta() { return 0 }\n`); // b.ts is not touched
    indexJson(s, []);
    const r = callers(s, "delta");
    expect(r.status).toBe(0); // known, and nothing resolves a call to it any more
    expect(r.ids).toEqual([]);
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("an import no longer made (a bash `source`): the IMPORTS edge goes", async () => {
    const s = setup("import", { "main.sh": "source ./lib.sh\nrun() { helper; }\n", "lib.sh": "helper() { echo 1; }\n" });
    indexJson(s, []);
    expect((await dumpGraph(s.db)).edges).toContain("IMPORTS|main.sh|lib.sh");
    edit(s, "main.sh", "run() { echo 7; }\n");

    indexJson(s, []);
    const after = await dumpGraph(s.db);
    expect(after.edges.filter((e) => e.startsWith("IMPORTS|"))).toEqual([]);
    expect(after).toEqual(await oracleOf(s));
  });

  it("an `// implements` annotation removed from a file: the IMPLEMENTS edge goes, and the spec stub nobody implements any more with it", async () => {
    const s = setup("implements", { ...TREE, "e.ts": "// implements XSPEC-900\nexport function eta() { return 7 }\n" });
    indexJson(s, []);
    expect((await dumpGraph(s.db)).edges).toContain("IMPLEMENTS|e.ts|XSPEC-900");
    edit(s, "e.ts", "export function eta() { return 7 }\n");

    indexJson(s, []);
    const after = await dumpGraph(s.db);
    expect(after.edges.filter((e) => e.startsWith("IMPLEMENTS|"))).toEqual([]);
    expect(after.nodes.filter((n) => n.startsWith("Spec|"))).toEqual([]);
    expect(after).toEqual(await oracleOf(s));
  });

  it("a class deleted from a file that stays goes with its node", async () => {
    const s = setup("class", { ...TREE, "k.ts": "export class Kept {}\nexport class Dropped {}\nexport function kay() { return 1 }\n" });
    indexJson(s, []);
    expect((await dumpGraph(s.db)).nodes).toContain("Class|k.ts#class:Dropped|k.ts");
    edit(s, "k.ts", "export class Kept {}\nexport function kay() { return 1 }\n");

    const second = indexJson(s, []);
    const after = await dumpGraph(s.db);
    expect(after.nodes.some((n) => n.includes("Dropped"))).toBe(false);
    expect(after.nodes).toContain("Class|k.ts#class:Kept|k.ts");
    expect(second.prunedInFiles).toEqual({ nodes: 1, edges: 0 });
    expect(after).toEqual(await oracleOf(s));
  });

  it("--incremental that falls back to a full index (its state was lost) drops what the edited file no longer holds too", async () => {
    const s = setup("incremental-falls-back");
    indexJson(s, []);
    rmSync(s.statePath);
    edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\n");
    const r = indexJson(s, ["--incremental"]);
    expect(r.incremental!.mode).toBe("full");
    expect(r.prunedInFiles).toEqual({ nodes: 1, edges: 1 });
    expectUnknown(s, "gone");
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("a graph that already holds leftovers (an older egr's full index left them) is repaired by the next full index, and --incremental then has nothing to do", async () => {
    const s = setup("repair");
    indexJson(s, []);
    // what an older egr's full index left in the graph: a function of a.ts the file no longer has, and a call to it
    const conn = GraphConnection.open(s.db);
    try {
      await conn.execute("CREATE (:Function {id: 'a.ts#ghost', name: 'ghost', file: 'a.ts', start_line: 40, confidence: 1, provider: 'tree-sitter'})");
      await conn.execute("MATCH (m:Module {id: 'a.ts'}), (f:Function {id: 'a.ts#ghost'}) CREATE (m)-[:DEFINES]->(f)");
      await conn.execute("MATCH (a:Function {id: 'a.ts#beta'}), (b:Function {id: 'a.ts#ghost'}) CREATE (a)-[:CALLS {call_count: 1, confidence: 1, provider: 'tree-sitter'}]->(b)");
    } finally {
      await conn.close();
    }
    expectUnknown(s, "nonexistent");
    expect(callers(s, "ghost").ids).toEqual(["a.ts#beta"]);
    const second = indexJson(s, []);
    expectUnknown(s, "ghost");
    expect(second.prunedInFiles).toEqual({ nodes: 1, edges: 1 });
    const inc = indexJson(s, ["--incremental"]);
    expect(inc.incremental).toMatchObject({ mode: "incremental", reparsed: 0, reused: 3, removed: 0 });
    expect(await dumpGraph(s.db)).toEqual(await oracleOf(s));
  });

  it("indexing again with nothing edited prunes nothing (the run does not report a removal that did not happen), and the graph is untouched", async () => {
    const s = setup("nothing-edited");
    indexJson(s, []);
    const before = await dumpGraph(s.db);
    const again = indexJson(s, []);
    expect(again.prunedInFiles).toBeUndefined();
    expect(again.pruned).toBeUndefined();
    expect(await dumpGraph(s.db)).toEqual(before);
  });

  it("the human summary names what was removed from files that stay", () => {
    const s = setup("text");
    indexJson(s, []);
    edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\n");
    const r = egr(s, s.db, ["index", s.proj]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/pruned in files that remain: 1 node\(s\) and 1 edge\(s\)/);
  });

  it("a row with no recorded provider (written through a bare connection, which no egr command has opened) counts as tree-sitter's, and goes when the file no longer holds it", async () => {
    // Not through the CLI: every egr command that opens a graph backfills a NULL provider to 'tree-sitter' first
    // (graph-db/schema-migration.ts), so the CLI never reaches `cmdIndex` with one. A library caller handing `cmdIndex` a
    // connection of its own can.
    const s = setup("null-provider");
    const conn = GraphConnection.open(join(s.dir, "g", "bare.db"));
    try {
      await initSchema(conn);
      await cmdIndex(conn, { dir: s.proj });
      await conn.execute("MATCH (a:Function {id: 'a.ts#alpha'})-[r:CALLS]->(b:Function {id: 'a.ts#gone'}) SET r.provider = NULL");
      await conn.execute("MATCH (n:Function {id: 'a.ts#gone'}) SET n.provider = NULL");
      edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\n");
      const r = await cmdIndex(conn, { dir: s.proj });
      expect(r.prunedInFiles).toEqual({ nodes: 1, edges: 1 });
      const left = await conn.query("MATCH (n:Function) RETURN n.id AS id");
      expect(left.map((x) => x.id).sort()).toEqual(["a.ts#alpha", "a.ts#beta", "b.ts#bravo", "d.ts#delta"]);
      expect(await conn.query("MATCH (:Function)-[r:CALLS]->(:Function) RETURN r.provider AS p")).toEqual([{ p: "tree-sitter" }]); // bravo -> alpha
    } finally {
      await conn.close();
    }
  });

  it("two roots in one graph: pruning one root's edited file leaves the other root's nodes and edges alone, also the file with the same relative path", async () => {
    const s = setup("two-roots");
    const projB = join(s.dir, "projB");
    mkdirSync(projB);
    // root B has an a.ts of its own (same relative path as A's: it gets a root-qualified id)
    writeFileSync(join(projB, "a.ts"), "export function alpha() { return 1 }\nexport function gone() { return 2 }\nexport function other() { return alpha() + gone() }\n");
    indexJson(s, []); // root A
    indexJson(s, [], s.db, projB); // root B
    const beforeB = (await dumpGraph(s.db)).nodes.filter((n) => n.includes("projB"));
    expect(beforeB.length).toBeGreaterThan(0);

    edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\n");
    indexJson(s, []); // root A again
    const g = await dumpGraph(s.db);
    expect(g.nodes.some((n) => n.startsWith("Function|a.ts#gone|"))).toBe(false);
    // ... and B's `gone` (a different node: its id is root-qualified) is not
    const bGone = g.nodes.filter((n) => n.startsWith("Function|") && n.includes("projB") && n.includes("#gone"));
    expect(bGone.length).toBe(1);
    for (const n of beforeB) expect(g.nodes).toContain(n);
    expect(g.edges.filter((e) => e.startsWith("CALLS|") && e.includes("projB")).length).toBe(2);
  });

  it("a node both roots' manifest sections claim (nodes mixed by an older egr) is not judged by either: it stays", async () => {
    const s = setup("shared");
    const projB = join(s.dir, "projB");
    mkdirSync(projB);
    writeFileSync(join(projB, "d.ts"), "export function delta() { return 40 }\n");
    indexJson(s, []);
    indexJson(s, [], s.db, projB);
    // make root A's manifest section claim B's id for d.ts, as an older egr's did: both sections hold the same id
    const manifestPath = join(s.dir, "g", "graph.parse-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { runs: Record<string, { files: Array<{ path: string; id?: string }> }> };
    const [a, b] = Object.keys(manifest.runs);
    const idOfB = manifest.runs[b!]!.files.find((f) => f.path === "d.ts")!.id ?? "d.ts";
    manifest.runs[a!]!.files.find((f) => f.path === "d.ts")!.id = idOfB;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    edit(s, "d.ts", "export function other() { return 1 }\n"); // A's d.ts no longer defines delta
    indexJson(s, []);
    // delta is root B's function too; with nodes mixed, A cannot tell which of the two it is deleting
    const g = await dumpGraph(s.db);
    expect(idOfB).not.toBe("d.ts"); // B's file has an id of its own, and A's section now claims it
    expect(g.nodes.some((n) => n.startsWith(`Function|${idOfB}#delta|`))).toBe(true);
  });
});

describe("dev-platform #509: the other things that write the same rows are not confused with a stale one", () => {
  const SPEC_DOC = "---\nid: XSPEC-001\ntitle: Alpha spec\nstatus: Draft\n---\n# XSPEC-001\n";

  it("--docs: an `// implements` edge, the spec the document declares and its title survive a plain full index and a second --docs run, and neither run reports a removal", async () => {
    const s = setup("docs", { ...TREE, "a.ts": `// implements XSPEC-001\n${TREE["a.ts"]}`, "XSPEC-001-alpha.md": SPEC_DOC });
    indexJson(s, ["--docs"]);
    const before = await dumpGraph(s.db);
    expect(before.edges).toContain("IMPLEMENTS|a.ts|XSPEC-001");
    expect(before.nodes).toContain("Spec|XSPEC-001|declared");
    const plain = indexJson(s, []);
    const again = indexJson(s, ["--docs"]);
    expect(plain.prunedInFiles).toBeUndefined();
    expect(again.prunedInFiles).toBeUndefined();
    expect(await dumpGraph(s.db)).toEqual(before);
  });

  it("a file this run could not parse (its grammar is not installed here) keeps the rows the graph holds for it, while a file that was parsed is judged as usual", async () => {
    const s = setup("degraded", {
      "a.ts": "export function alpha() { return gone() }\nexport function gone() { return 3 }\n",
      "m.py": "def keep():\n    return helper()\n\ndef helper():\n    return 1\n",
    });
    const conn = GraphConnection.open(join(s.dir, "g", "bare.db"));
    try {
      await initSchema(conn);
      await cmdIndex(conn, { dir: s.proj });
      expect((await conn.query("MATCH (n:Function) WHERE n.file = 'm.py' RETURN n.id AS id")).length).toBe(2);
      // the same project, indexed by a machine that cannot load the Python grammar
      vi.resetModules();
      vi.doMock("../src/code-graph/grammar-registry.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("../src/code-graph/grammar-registry.js")>();
        return { ...actual, isLanguageAvailable: (lang: string) => (lang === "python" ? false : actual.isLanguageAvailable(lang as never)) };
      });
      const degraded = await import("../src/cli/run.js");
      edit(s, "a.ts", "export function alpha() { return 1 }\n"); // a parsed file that lost a function
      const r = await degraded.cmdIndex(conn, { dir: s.proj });
      expect(r.code.skippedLanguages.map((x) => x.language)).toEqual(["python"]);
      // m.py was not parsed: its functions and its call stay. a.ts was: `gone` is removed.
      expect((await conn.query("MATCH (n:Function) RETURN n.id AS id")).map((x) => x.id).sort()).toEqual(["a.ts#alpha", "m.py#helper", "m.py#keep"]);
      expect(await conn.query("MATCH (a:Function)-[:CALLS]->(b:Function) RETURN a.id AS a, b.id AS b")).toEqual([{ a: "m.py#keep", b: "m.py#helper" }]);
      expect(r.prunedInFiles).toEqual({ nodes: 1, edges: 1 });
    } finally {
      vi.doUnmock("../src/code-graph/grammar-registry.js");
      vi.resetModules();
      await conn.close();
    }
  });

  it("--incremental that falls back to a full index drops the root's old state BEFORE it edits the graph, so a run that dies in the middle leaves none", async () => {
    const s = setup("fallback-crash");
    const manifestPath = join(s.dir, "g", "graph.parse-manifest.json");
    const conn = GraphConnection.open(join(s.dir, "g", "bare.db"));
    try {
      await initSchema(conn);
      await cmdIndex(conn, { dir: s.proj, manifestPath });
      const root = resolve(s.proj);
      const state = readState(s.statePath)!;
      expect(state.roots[root]).toBeDefined();
      state.roots[root]!.egrVersion = "0.0.1"; // a state this egr cannot use: the next --incremental indexes in full
      writeState(s.statePath, state);
      const dying = new Proxy(conn, {
        get(target, prop) {
          if (prop === "execute") return () => Promise.reject(new Error("disk full (simulated)"));
          const v = Reflect.get(target, prop, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      await expect(cmdIndex(dying, { dir: s.proj, incremental: true, manifestPath })).rejects.toThrow(/disk full/);
      expect(readState(s.statePath)?.roots[root]).toBeUndefined(); // not left describing a graph that was being edited
    } finally {
      await conn.close();
    }
  });
});

describe("dev-platform #509: what SCIP wrote is not tree-sitter's to remove", () => {
  const SCIP_FIXTURE = join(REPO_ROOT, "test", "fixtures", "scip-poc");

  /** A copy of the C# fixture the committed index.scip describes, plus a TypeScript file of tree-sitter's own. */
  function scipSetup(label: string): Setup {
    const s = setup(label, {});
    for (const f of ["Program.cs", "Models", "Services", "index.scip"]) cpSync(join(SCIP_FIXTURE, f), join(s.proj, f), { recursive: true });
    writeFileSync(join(s.proj, "extra.ts"), "export function one() { return two() }\nexport function two() { return 2 }\n");
    return s;
  }

  const MAIN_TO_VALIDATE = ["Program.cs#Program.Main", "Services/OrderService.cs#OrderService.Validate"];

  async function edgeProvider(s: Setup, from: string, to: string): Promise<unknown[]> {
    const conn = GraphConnection.open(s.db, { readOnly: true });
    try {
      return (await conn.query("MATCH (:Function {id: $from})-[r:CALLS]->(:Function {id: $to}) RETURN r.provider AS p", { from, to })).map((r) => r.p);
    } finally {
      await conn.close();
    }
  }

  it("--scip gap-fills a CALLS edge, then a plain full index that also drops a stale tree-sitter edge keeps SCIP's edge", async () => {
    const s = scipSetup("scip-edge");
    const first = indexJson(s, ["--scip", join(s.proj, "index.scip")]);
    expect(first.scip!.callsEmitted).toBeGreaterThan(0);
    // the edge tree-sitter alone drops as ambiguous: it is SCIP's
    expect(await edgeProvider(s, MAIN_TO_VALIDATE[0]!, MAIN_TO_VALIDATE[1]!)).toEqual(["scip"]);
    expect(callers(s, "one").ids).toEqual([]);
    expect(callers(s, "two").ids).toEqual(["extra.ts#one"]);

    // a stale tree-sitter edge in the same graph, in a file that stays
    edit(s, "extra.ts", "export function one() { return 1 }\nexport function two() { return 2 }\n");
    const second = indexJson(s, []);
    expect(callers(s, "two").ids).toEqual([]); // tree-sitter's stale edge is gone ...
    expect(second.prunedInFiles).toEqual({ nodes: 0, edges: 1 });
    // ... and SCIP's is still there, still SCIP's
    expect(await edgeProvider(s, MAIN_TO_VALIDATE[0]!, MAIN_TO_VALIDATE[1]!)).toEqual(["scip"]);
  });

  it("a Function and a CALLS edge SCIP wrote into a file that stays are kept, while tree-sitter's own stale ones in the same file go", async () => {
    const s = setup("scip-node");
    indexJson(s, []);
    // what a --scip run leaves that tree-sitter's fragment never has: a function only SCIP found, and its edges
    const conn = GraphConnection.open(s.db);
    try {
      await conn.execute("CREATE (:Function {id: 'a.ts#scipOnly', name: 'scipOnly', file: 'a.ts', start_line: 9, confidence: 0.9, provider: 'scip'})");
      await conn.execute("MATCH (m:Module {id: 'a.ts'}), (f:Function {id: 'a.ts#scipOnly'}) CREATE (m)-[:DEFINES]->(f)");
      await conn.execute(
        "MATCH (a:Function {id: 'a.ts#beta'}), (b:Function {id: 'a.ts#scipOnly'}) CREATE (a)-[:CALLS {call_count: 1, confidence: 0.9, provider: 'scip'}]->(b)",
      );
      await conn.execute(
        "MATCH (a:Function {id: 'a.ts#scipOnly'}), (b:Function {id: 'd.ts#delta'}) CREATE (a)-[:CALLS {call_count: 1, confidence: 0.9, provider: 'scip'}]->(b)",
      );
    } finally {
      await conn.close();
    }
    edit(s, "a.ts", "export function alpha() { return 1 }\nexport function beta() { return 2 }\n"); // tree-sitter's `gone` and its edge go
    const second = indexJson(s, []);
    expectUnknown(s, "gone");
    expect(second.prunedInFiles).toEqual({ nodes: 1, edges: 1 });
    const g = await dumpGraph(s.db);
    expect(g.nodes).toContain("Function|a.ts#scipOnly|scipOnly|a.ts|9");
    expect(g.edges).toContain("DEFINES|a.ts|a.ts#scipOnly");
    expect(g.edges).toContain("CALLS|a.ts#beta|a.ts#scipOnly|1");
    expect(g.edges).toContain("CALLS|a.ts#scipOnly|d.ts#delta|1");
  });
});
