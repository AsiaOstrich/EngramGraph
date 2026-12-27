// implements XSPEC-547
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { writeFragment, WRITE_BATCH_SIZE } from "../src/graph-db/writer.js";
import type { GraphFragment } from "../src/graph-db/types.js";
import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";
import { writeFragmentRowByRow } from "./helpers/row-by-row-writer.js";

/**
 * XSPEC-547 — the graph is written in batches, inside one transaction, and comes out exactly as it did when it was
 * written one row at a time.
 *
 * Three claims, three entry points:
 *   AC-1  `egr index` (the built CLI, as a child process) leaves the same graph the row-by-row writer left.
 *   AC-2  a 1,000-node fragment costs a handful of statements, not thousands (counted at the connection).
 *   R3    a batch that fails half way leaves the graph as it was, and `egr index` exits non-zero and names the batch.
 *
 * AC-2 is a performance claim, so no behavioural test would turn red if the writer went back to one query per row;
 * the statement count is the test that does.
 */

const RYU = createRequire(import.meta.url).resolve("ryugraph");

let built: BuiltEgr;
let scratch: string;

beforeAll(() => {
  built = buildEgr();
  scratch = mkdtempSync(join(tmpdir(), "egr-547-"));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

function egr(args: string[], db: string, extraEnv: Record<string, string> = {}, nodeArgs: string[] = []) {
  return spawnSync(process.execPath, [...nodeArgs, built.cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ENGRAM_DB: db, ...extraEnv },
    cwd: scratch,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
}

/** Every node and edge of the graph with all its properties, as sorted JSON lines, internal ids removed. */
async function dumpGraph(conn: GraphConnection): Promise<string[]> {
  const clean = (v: unknown): unknown => {
    if (typeof v === "bigint") return Number(v);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([k]) => !k.startsWith("_"))
          .map(([k, x]) => [k, clean(x)]),
      );
    }
    return v;
  };
  const lines: string[] = [];
  for (const label of ["Function", "Class", "Module", "Spec", "Decision", "Doc"]) {
    for (const r of await conn.query(`MATCH (n:${label}) RETURN n`)) lines.push(`N ${label} ${JSON.stringify(clean(r.n))}`);
  }
  for (const label of ["CALLS", "IMPORTS", "DEFINES", "IMPLEMENTS", "IMPACTS", "SUPERSEDES", "RELATES", "DECISION_RELATES", "REFERENCES"]) {
    for (const r of await conn.query(`MATCH (a)-[e:${label}]->(b) RETURN a.id AS a, b.id AS b, e`)) {
      lines.push(`E ${label} ${r.a} -> ${r.b} ${JSON.stringify(clean(r.e))}`);
    }
  }
  return lines.sort();
}

async function withGraph<T>(path: string, fn: (conn: GraphConnection) => Promise<T>): Promise<T> {
  const conn = GraphConnection.open(path);
  try {
    await initSchema(conn);
    return await fn(conn);
  } finally {
    await conn.close();
  }
}

/** A fixed project: two languages, calls inside and across files, a class, a spec implemented by code, linked docs. */
function writeFixtureProject(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(
    join(dir, "src", "a.ts"),
    "// implements SPEC-1\nimport { helper } from './b';\nexport class Box { open() { return helper(); } }\n" +
      "export function alpha() { return beta() + helper(); }\nexport function beta() { return 1; }\nexport function lonely() { return 2; }\n",
  );
  writeFileSync(join(dir, "src", "b.ts"), "export function helper() { return 3; }\nexport function helper2() { return helper(); }\n");
  writeFileSync(join(dir, "src", "c.py"), "def py_one():\n    return py_two()\n\ndef py_two():\n    return 1\n\nclass Thing:\n    def go(self):\n        return py_one()\n");
  writeFileSync(join(dir, "docs", "spec-1.md"), "---\nid: SPEC-1\nimpacted_by: [DEC-1]\n---\n# SPEC-1\nSee [[SPEC-2]].\n");
  writeFileSync(join(dir, "docs", "spec-2.md"), "---\nid: SPEC-2\nstatus: Draft\n---\n# SPEC-2\nbody\n");
  writeFileSync(join(dir, "docs", "dec-1.md"), "---\nid: DEC-1\nsupersedes: DEC-0\n---\n# DEC-1\nbody mentions [[SPEC-404]]\n");
}

describe("XSPEC-547 AC-1: `egr index` leaves the graph the row-by-row writer left", () => {
  it("the same fixture project, indexed twice with a SAGE-adjusted confidence in between, reads back identical [xspec547-ac1-egr-index-same-graph]", async () => {
    const proj = join(scratch, "proj-ac1");
    writeFixtureProject(proj);

    // The row-by-row reference runs `cmdIndex` in this process with the old writer swapped in for the module.
    vi.resetModules();
    let referenceWrites = 0;
    vi.doMock("../src/graph-db/writer.js", () => ({
      writeFragment: (...args: Parameters<typeof writeFragmentRowByRow>) => {
        referenceWrites += 1;
        return writeFragmentRowByRow(...args);
      },
    }));
    const { cmdIndex: cmdIndexReference } = await import("../src/cli/run.js");
    vi.doUnmock("../src/graph-db/writer.js");
    vi.resetModules();

    const batchedDb = join(scratch, "batched.db");
    const referenceDb = join(scratch, "reference.db");

    // Run 1: both start from nothing.
    const first = egr(["index", proj, "--docs"], batchedDb);
    expect(first.status, first.stderr).toBe(0);
    await withGraph(referenceDb, (conn) => cmdIndexReference(conn, { dir: proj, docs: true }));

    // Between runs SAGE learns something about one function; a re-index must not take it back (XSPEC-373 B1).
    const adjust = async (conn: GraphConnection) => {
      await conn.execute("MATCH (n:Function) WHERE n.name = 'alpha' SET n.confidence = 0.25");
    };
    await withGraph(batchedDb, adjust);
    await withGraph(referenceDb, adjust);

    // Run 2: every node already exists, so the overwrite policy decides each one.
    const second = egr(["index", proj, "--docs"], batchedDb);
    expect(second.status, second.stderr).toBe(0);
    await withGraph(referenceDb, (conn) => cmdIndexReference(conn, { dir: proj, docs: true }));

    const batched = await withGraph(batchedDb, dumpGraph);
    const reference = await withGraph(referenceDb, dumpGraph);

    // Not an empty comparison: the properties that carry the overwrite rules are in what was compared.
    const text = batched.join("\n");
    expect(batched.filter((l) => l.startsWith("N Function")).length).toBeGreaterThanOrEqual(8);
    expect(batched.filter((l) => l.startsWith("E CALLS")).length).toBeGreaterThanOrEqual(5);
    expect(text).toContain('"confidence":0.25'); // the SAGE value survived the second run
    expect(text).toMatch(/N Spec .*"origin":"declared"/);
    expect(text).toMatch(/N Spec .*"origin":"referenced"/);
    expect(text).toMatch(/E CALLS .*"provider":"tree-sitter"/);

    expect(batched).toEqual(reference);
    // The reference side really went through the old writer (a mock that missed would compare the batched writer with itself).
    expect(referenceWrites).toBeGreaterThanOrEqual(4);
  }, 120_000);
});

describe("XSPEC-547 R1: the batched writer decides like the row-by-row writer, row by row", () => {
  /**
   * Fragments that hit every branch of the overwrite policy, in the order a caller could send them: the same id
   * twice in one fragment (the second row is judged against what the first one just stored), integers and fractions
   * in one column (the driver types a whole `UNWIND` list by its first row), NULLs, a label with no confidence
   * column, an origin that must not be downgraded, edges with and without provenance, an edge to a node that is not there.
   */
  const fn = (id: string, props: Record<string, string | number | null>): GraphFragment["nodes"][number] => ({
    label: "Function",
    id,
    properties: { name: id, file: "a.ts", start_line: 1, confidence: 1, provider: "tree-sitter", ...props },
  });
  const calls = (from: string, to: string, props: Record<string, string | number>): GraphFragment["edges"][number] => ({
    label: "CALLS",
    fromLabel: "Function",
    from,
    toLabel: "Function",
    to,
    properties: props,
  });
  const sequence: GraphFragment[] = [
    {
      nodes: [
        fn("f1", { confidence: 1 }),
        fn("f2", { confidence: 0.5 }), // fraction after an integer in the same column
        fn("f3", { confidence: 0.75, definition_lines: "[1,9]", end_line: 4 }),
        fn("f4", { definition_lines: null }),
        // The same properties listed in another order: the driver reads the fields of an UNWIND row by position.
        { label: "Function", id: "ko1", properties: { provider: "tree-sitter", confidence: 1, start_line: 1, file: "a.ts", name: "ko1" } },
        { label: "Function", id: "ko2", properties: { name: "ko2", file: "b.ts", start_line: 2, confidence: 0.5, provider: "tree-sitter" } },
        { label: "Function", id: "ko3", properties: { file: "c.ts", name: "ko3", provider: "tree-sitter", start_line: 3, confidence: 1 } },
        fn("dup", { name: "first", confidence: 0.3, provider: "tree-sitter" }),
        fn("dup", { name: "second", confidence: 0.9, provider: "scip" }), // beats the row before it
        fn("dup", { name: "third", confidence: 0.6, provider: "other" }), // does not beat the second
        { label: "Class", id: "c1", properties: { name: "C", file: "a.ts", provider: "tree-sitter" } },
        { label: "Class", id: "c1", properties: { name: "C2", file: "a.ts", provider: "scip" } }, // no confidence: other provider loses
        { label: "Module", id: "m1", properties: { path: "a.ts" } },
        { label: "Module", id: "m1", properties: { path: "b.ts" } }, // no provenance: last wins
        { label: "Spec", id: "S1", properties: { title: "real", status: "Draft", confidence: 1, origin: "declared", path: "/x/s1.md" } },
        { label: "Spec", id: "S1", properties: { title: "S1", status: "unknown", confidence: 1, origin: "referenced" } }, // weaker origin loses
        { label: "Spec", id: "S2", properties: { title: "S2", status: "unknown", confidence: 1, origin: "referenced" } },
        { label: "Spec", id: "S2", properties: { title: "found it", status: "Draft", confidence: 1, origin: "declared", path: "/x/s2.md" } },
      ],
      edges: [
        calls("f1", "f2", { call_count: 1, confidence: 0.5, provider: "tree-sitter" }),
        calls("f1", "f3", { call_count: 2, confidence: 0.9, provider: "tree-sitter" }),
        calls("f1", "f3", { call_count: 7, confidence: 0.4, provider: "scip" }), // same edge twice, second loses
        calls("f2", "f1", { call_count: 3 }),
        calls("ko1", "ko2", { provider: "tree-sitter", confidence: 0.8, call_count: 1 }),
        calls("ko2", "ko3", { call_count: 4, confidence: 0.5, provider: "tree-sitter" }),
        calls("ko3", "ko1", { confidence: 0.6, call_count: 2, provider: "tree-sitter" }),
        calls("f2", "ghost", { call_count: 1, confidence: 1, provider: "tree-sitter" }), // endpoint missing: no edge
        { label: "DEFINES", fromLabel: "Module", from: "m1", toLabel: "Function", to: "f1" },
        { label: "IMPLEMENTS", fromLabel: "Module", from: "m1", toLabel: "Spec", to: "S1" },
      ],
    },
    // The same ids again, so every one of them already exists and the policy decides against the database.
    {
      nodes: [
        fn("f1", { name: "renamed", confidence: 1 }), // same provider: name changes, confidence stays
        fn("f2", { name: "by-scip", confidence: 0.9, provider: "scip" }), // higher confidence, other provider: wins
        fn("f3", { name: "by-scip-low", confidence: 0.2, provider: "scip" }), // lower: loses
        { label: "Spec", id: "S1", properties: { title: "newer title", status: "Done", confidence: 1, origin: "declared", path: "/x/s1.md" } },
        { label: "Spec", id: "S2", properties: { title: "S2", status: "unknown", confidence: 1, origin: "annotated" } },
      ],
      edges: [
        calls("f1", "f2", { call_count: 5, confidence: 0.5, provider: "tree-sitter" }),
        calls("f1", "f3", { call_count: 1, confidence: 0.95, provider: "scip" }), // higher: wins
        calls("f2", "f1", { call_count: 4 }),
      ],
    },
  ];

  it("every fragment of the sequence leaves the same nodes, edges and properties as the row-by-row writer [xspec547-r1-same-decisions]", async () => {
    const batchedDb = join(scratch, "r1-batched.db");
    const referenceDb = join(scratch, "r1-reference.db");
    const batched = GraphConnection.open(batchedDb);
    const reference = GraphConnection.open(referenceDb);
    try {
      await initSchema(batched);
      await initSchema(reference);
      for (const fragment of sequence) {
        await writeFragment(batched, fragment);
        await writeFragmentRowByRow(reference, fragment);
        expect(await dumpGraph(batched)).toEqual(await dumpGraph(reference));
      }
      const dump = (await dumpGraph(batched)).join("\n");
      // The cases above are not vacuous: each branch left its mark in the graph that was compared.
      expect(dump).toMatch(/"name":"renamed".*"confidence":1\b/); // same provider rewrote the name
      expect(dump).toContain('"name":"by-scip"'); // a better provider superseded
      expect(dump).toContain('"id":"f3","name":"f3"'); // a worse one did not
      expect(dump).toContain('"title":"found it"'); // a declared document replaced its stub
      expect(dump).toContain('"title":"newer title"');
      expect(dump).toContain('"id":"f3","name":"f3","file":"a.ts","start_line":1,"confidence":0.75'); // a fraction survived next to integers
      expect(dump).not.toContain("ghost");
      // Properties listed in another order landed in their own columns.
      expect(dump).toContain('"id":"ko2","name":"ko2","file":"b.ts","start_line":2,"confidence":0.5');
      expect(dump).toContain('"id":"ko3","name":"ko3","file":"c.ts","start_line":3,"confidence":1');
      expect(dump).toMatch(/E CALLS ko2 -> ko3 \{"call_count":4,"confidence":0.5/);
    } finally {
      await batched.close();
      await reference.close();
    }
  });

  it("a fraction is not stored as the integer next to which it was sent (driver types an UNWIND list by its first row)", async () => {
    const db = join(scratch, "r1-types.db");
    await withGraph(db, async (conn) => {
      await writeFragment(conn, {
        nodes: [fn("one", { confidence: 1 }), fn("half", { confidence: 0.5 }), fn("two", { confidence: 2 }), fn("quarter", { confidence: 0.25 })],
        edges: [],
      });
      const rows = await conn.query("MATCH (n:Function) RETURN n.id AS id, n.confidence AS c ORDER BY id");
      expect(rows.map((r) => [r.id, r.c])).toEqual([["half", 0.5], ["one", 1], ["quarter", 0.25], ["two", 2]]);
    });
  });
});

describe("XSPEC-547 AC-2: a fragment costs a handful of statements, not one per row", () => {
  function bigFragment(n: number): GraphFragment {
    const nodes: GraphFragment["nodes"] = [{ label: "Module", id: "big.ts", properties: { path: "big.ts" } }];
    const edges: GraphFragment["edges"] = [];
    for (let i = 0; i < n; i++) {
      nodes.push({ label: "Function", id: `big.ts#f${i}`, properties: { name: `f${i}`, file: "big.ts", start_line: i + 1, confidence: 1, provider: "tree-sitter" } });
      edges.push({ label: "DEFINES", fromLabel: "Module", from: "big.ts", toLabel: "Function", to: `big.ts#f${i}` });
      if (i > 0) {
        edges.push({
          label: "CALLS",
          fromLabel: "Function",
          from: `big.ts#f${i}`,
          toLabel: "Function",
          to: `big.ts#f${i - 1}`,
          properties: { call_count: 1, confidence: 0.8, provider: "tree-sitter" },
        });
      }
    }
    return { nodes, edges };
  }

  /** Count every statement that reaches the engine through the connection (`execute` goes through `query`). */
  function counting(conn: GraphConnection): { count: () => number } {
    let n = 0;
    const real = conn.query.bind(conn);
    (conn as unknown as { query: GraphConnection["query"] }).query = (cypher, params) => {
      n += 1;
      return real(cypher, params);
    };
    return { count: () => n };
  }

  it("1,000 nodes (and their 1,999 edges) take at most 50 statements, and all of them are in the graph [xspec547-ac2-statement-count]", async () => {
    await withGraph(join(scratch, "ac2.db"), async (conn) => {
      const seen = counting(conn);
      await writeFragment(conn, bigFragment(1000));
      expect(seen.count()).toBeLessThanOrEqual(50);

      const fns = await conn.query("MATCH (n:Function) RETURN count(n) AS c");
      const defines = await conn.query("MATCH (:Module)-[e:DEFINES]->(:Function) RETURN count(e) AS c");
      const callsRows = await conn.query("MATCH (:Function)-[e:CALLS]->(:Function) RETURN count(e) AS c");
      expect([Number(fns[0]?.c), Number(defines[0]?.c), Number(callsRows[0]?.c)]).toEqual([1000, 1000, 999]);
    });
  });

  it("a rewrite of the same fragment costs the same few statements (existing nodes are read in batches too)", async () => {
    await withGraph(join(scratch, "ac2-again.db"), async (conn) => {
      await writeFragment(conn, bigFragment(1000));
      const seen = counting(conn);
      await writeFragment(conn, bigFragment(1000));
      expect(seen.count()).toBeLessThanOrEqual(50);
    });
  });

  it("the batch size is a named constant, and a fragment bigger than one batch is split by it", async () => {
    expect(WRITE_BATCH_SIZE).toBeGreaterThan(0);
    await withGraph(join(scratch, "ac2-split.db"), async (conn) => {
      const seen = counting(conn);
      await writeFragment(conn, bigFragment(WRITE_BATCH_SIZE * 2 + 1));
      // Not one statement for the lot: the Function nodes alone need three chunks.
      expect(seen.count()).toBeGreaterThan(5);
      const fns = await conn.query("MATCH (n:Function) RETURN count(n) AS c");
      expect(Number(fns[0]?.c)).toBe(WRITE_BATCH_SIZE * 2 + 1);
    });
  });
});

describe("XSPEC-547 R3: a batch that fails half way leaves the graph as it was", () => {
  /** One file with enough functions that the Function nodes need two chunks. */
  function writeBigProject(dir: string): void {
    mkdirSync(dir, { recursive: true });
    const body = Array.from({ length: WRITE_BATCH_SIZE + 100 }, (_, i) => `export function fn${i}() { return ${i}; }`).join("\n");
    writeFileSync(join(dir, "big.ts"), body + "\n");
  }

  async function counts(db: string): Promise<{ functions: number; modules: number; sentinel: number }> {
    return withGraph(db, async (conn) => {
      const one = async (q: string) => Number((await conn.query(q))[0]?.c);
      return {
        functions: await one("MATCH (n:Function) RETURN count(n) AS c"),
        modules: await one("MATCH (n:Module) RETURN count(n) AS c"),
        sentinel: await one("MATCH (n:Module {id: 'sentinel'}) RETURN count(n) AS c"),
      };
    });
  }

  it("through the public writer: a rejected batch leaves nothing of the fragment, and the connection takes the next fragment [xspec547-r3-writer-rollback]", async () => {
    await withGraph(join(scratch, "r3-inproc.db"), async (conn) => {
      await conn.execute("MERGE (:Module {id: 'sentinel', path: 'sentinel'})");
      const bad: GraphFragment = {
        nodes: [
          { label: "Module", id: "m-good", properties: { path: "good.ts" } },
          // `no_such_column` is not a column of Function: the engine refuses this batch, which comes after the Module one.
          { label: "Function", id: "src/providers/confidence-f-bad", properties: { name: "bad", no_such_column: 1 } },
        ],
        edges: [],
      };
      await expect(writeFragment(conn, bad)).rejects.toThrow(/writeFragment: batch 2 of 2: Function nodes \(1 rows\).*nothing of this fragment was written \(earlier fragments of the same run may already be committed\).*no_such_column/s);
      // The message names tables, never an id: cli/run.ts reads "provider" / "confidence" in a message as a missing column.
      await expect(writeFragment(conn, bad)).rejects.not.toThrow(/providers|confidence-f-bad/);

      const ids = async () => (await conn.query("MATCH (n:Module) RETURN n.id AS id ORDER BY id")).map((r) => r.id);
      expect(await ids()).toEqual(["sentinel"]);

      // Not left inside a transaction: the next fragment is written, and is a transaction of its own.
      await writeFragment(conn, { nodes: [{ label: "Module", id: "m-next", properties: { path: "next.ts" } }], edges: [] });
      expect(await ids()).toEqual(["m-next", "sentinel"]);
    });
  });

  const inject = (failBatch: number | null, failBegin = false) => ({
    env: {
      EGR_RYUGRAPH_PATH: RYU,
      ...(failBatch ? { EGR_FAIL_WRITE_BATCH: String(failBatch) } : {}),
      ...(failBegin ? { EGR_FAIL_BEGIN: "1" } : {}),
    },
    // A URL, not a path: `--import C:\...` is read as a URL with the scheme `c:` on Windows.
    nodeArgs: ["--import", pathToFileURL(join(REPO_ROOT, "test", "helpers", "fail-nth-write.mjs")).href],
  });

  it("control: with nothing failing the same project indexes fully (so the failing run below fails because of the injection)", async () => {
    const proj = join(scratch, "proj-r3-control");
    writeBigProject(proj);
    const db = join(scratch, "r3-control.db");
    await withGraph(db, (conn) => conn.execute("MERGE (:Module {id: 'sentinel', path: 'sentinel'})"));
    const { env, nodeArgs } = inject(null);
    const r = egr(["index", proj], db, env, nodeArgs);
    expect(r.status, r.stderr).toBe(0);
    const c = await counts(db);
    expect(c.functions).toBe(WRITE_BATCH_SIZE + 100);
    expect(c.sentinel).toBe(1);
  }, 120_000);

  it("the second write statement fails: exit status is not 0, the message names the batch, and the first batch is not in the graph [xspec547-r3-rollback]", async () => {
    const proj = join(scratch, "proj-r3");
    writeBigProject(proj);
    const db = join(scratch, "r3.db");
    // The graph already holds something: after the failed run it must still hold exactly that.
    await withGraph(db, (conn) => conn.execute("MERGE (:Module {id: 'sentinel', path: 'sentinel'})"));
    expect(await counts(db)).toEqual({ functions: 0, modules: 1, sentinel: 1 });

    const { env, nodeArgs } = inject(2);
    const r = egr(["index", proj], db, env, nodeArgs);

    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/writeFragment: batch 2 of \d+: \w+ nodes /);
    expect(r.stderr).toMatch(/nothing of this fragment was written/);
    // A run writes several fragments; the message must not read as "the whole run was undone".
    expect(r.stderr).toMatch(/earlier fragments of the same run may already be committed/);
    expect(await counts(db)).toEqual({ functions: 0, modules: 1, sentinel: 1 });
  }, 120_000);

  it("the engine refuses to open the transaction: the error still says writeFragment, exit status is not 0, nothing is written", async () => {
    const proj = join(scratch, "proj-r3-begin");
    writeBigProject(proj);
    const db = join(scratch, "r3-begin.db");
    await withGraph(db, (conn) => conn.execute("MERGE (:Module {id: 'sentinel', path: 'sentinel'})"));
    const { env, nodeArgs } = inject(null, true);
    const r = egr(["index", proj], db, env, nodeArgs);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/writeFragment: opening the transaction failed, nothing of this fragment was written/);
    expect(r.stderr).toMatch(/injected refusal of BEGIN TRANSACTION/);
    expect(await counts(db)).toEqual({ functions: 0, modules: 1, sentinel: 1 });
  }, 120_000);

  it("an edge batch fails after all the node batches went through: still nothing of the node batches stays", async () => {
    const proj = join(scratch, "proj-r3-last");
    writeBigProject(proj);
    const db = join(scratch, "r3-last.db");
    await withGraph(db, (conn) => conn.execute("MERGE (:Module {id: 'sentinel', path: 'sentinel'})"));
    // Module, two Function chunks and then the DEFINES edges: the fourth write statement is an edge batch.
    const { env, nodeArgs } = inject(4);
    const r = egr(["index", proj], db, env, nodeArgs);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/batch 4 of \d+: \w+ edges /); // it really was an edge batch
    expect(await counts(db)).toEqual({ functions: 0, modules: 1, sentinel: 1 });
  }, 120_000);
});
