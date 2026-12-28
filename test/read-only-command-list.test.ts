import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { READ_ONLY_COMMANDS } from "../src/cli/read-only-commands.js";
import { diffImpact } from "../src/cli/diff-impact.js";
import { affectedTests, DEFAULT_AFFECTED_DEPTH } from "../src/cli/affected-tests.js";
import { cmdAnchor } from "../src/cli/anchor.js";
import { cmdDiagram } from "../src/cli/diagram.js";
import type { ParseManifest } from "../src/code-graph/parse-manifest.js";
import { explore } from "../src/code-graph/index.js";
import {
  cmdCallers,
  cmdCallees,
  cmdImplementers,
  cmdImplementedSpecs,
  cmdImpact,
  cmdTop,
  cmdBlindspots,
  cmdSignatures,
  cmdRefsCheck,
  cmdRelated,
} from "../src/cli/run.js";

/**
 * Every command claiming to be read-only, executed on a read-only connection
 * (XSPEC-374).
 *
 * The list is written by hand — a command's arguments cannot be derived from
 * its name — and the first draft got three of eleven wrong. `god-nodes`,
 * `communities` and `related` install the algo extension and build a projected
 * graph before they can rank anything; all three are writes, and all three were
 * declared read-only.
 *
 * It shipped green. `related` returns early when the seed id is absent, and
 * every case I wrote used an absent id, so the write path was never reached.
 * It failed the first time a real node was passed to it — on the very spec
 * documenting this work, which is the only reason it was found before release.
 * (`related` now ranks in process with plain MATCH queries and IS on the list;
 * its case below passes a node that exists and asserts what it is linked to.)
 *
 * Hence two properties here, and the second is the one that matters:
 *
 *   1. Every command runs against a read-only connection without raising
 *      `Cannot execute write operations in a read-only database`.
 *   2. Every command runs against DATA THAT EXISTS, asserted non-empty. A
 *      query that returns early is a query whose write path was not tested,
 *      and that is exactly how the defect survived.
 *
 * The mapping is checked against `READ_ONLY_COMMANDS` itself rather than a
 * second hand-written list, so a command added there without a case here fails
 * rather than passing silently.
 */
describe("read-only command list (XSPEC-374)", () => {
  let dir: string;
  let dbPath: string;
  let manifestPath: string;
  let mdPath: string;
  let gitRepo: string;
  let diffManifest: ParseManifest;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-rocmd-"));
    dbPath = join(dir, "graph.db");
    manifestPath = join(dir, "parse-manifest.json");

    const seed = GraphConnection.open(dbPath);
    await initSchema(seed);
    // A neighbourhood every command below can actually hit. Empty results were
    // what hid the defect, so each case asserts it found something.
    await seed.query(
      `CREATE (s:Spec {id: 'SPEC-1', title: 'Real', status: 'draft', confidence: 0.9, origin: 'declared'})`,
    );
    await seed.query(`CREATE (m:Module {id: 'src/a.ts', path: 'src/a.ts'})`);
    // `file` and the line range are what `diff-impact` matches a changed line against (DEC-152 L1).
    await seed.query(`CREATE (f:Function {id: 'src/a.ts#alpha', name: 'alpha', file: 'src/a.ts', start_line: 1, end_line: 3, confidence: 0.8})`);
    await seed.query(`CREATE (g:Function {id: 'src/a.ts#beta', name: 'beta', file: 'src/a.ts', start_line: 5, end_line: 7, confidence: 0.7})`);
    await seed.query(
      `MATCH (f:Function {id: 'src/a.ts#alpha'}), (g:Function {id: 'src/a.ts#beta'})
       CREATE (f)-[:CALLS {confidence: 0.9}]->(g)`,
    );
    // `diagram` draws calls between directories only, so one call has to cross one.
    await seed.query(`CREATE (m:Module {id: 'lib/c.ts', path: 'lib/c.ts'})`);
    await seed.query(`CREATE (f:Function {id: 'lib/c.ts#gamma', name: 'gamma', file: 'lib/c.ts', start_line: 1, end_line: 2, confidence: 0.6})`);
    await seed.query(`MATCH (f:Function {id: 'lib/c.ts#gamma'}), (g:Function {id: 'src/a.ts#beta'}) CREATE (f)-[:CALLS {confidence: 0.5}]->(g)`);
    await seed.query(
      `MATCH (m:Module {id: 'src/a.ts'}), (s:Spec {id: 'SPEC-1'}) CREATE (m)-[:IMPLEMENTS]->(s)`,
    );
    // `impact` walks Decision-[:IMPACTS]->Spec, which the first version of this
    // fixture had no edge for — so the case returned an empty list and failed
    // its own non-empty assertion. Left as written rather than weakened: an
    // empty result is the condition under which the write path is skipped, and
    // weakening it here would rebuild the blind spot this file exists to close.
    await seed.query(
      `CREATE (d:Decision {id: 'DEC-1', title: 'A decision', date: '2026-08-11', confidence: 0.9, origin: 'declared'})`,
    );
    await seed.query(
      `MATCH (d:Decision {id: 'DEC-1'}), (s:Spec {id: 'SPEC-1'}) CREATE (d)-[:IMPACTS]->(s)`,
    );
    await seed.close();

    // `refs check`'s fixture: a Markdown note citing the same `src/a.ts`
    // Module the queries above already use, so it finds real data without
    // needing a second graph.
    mdPath = join(dir, "note.md");
    writeFileSync(mdPath, "See `src/a.ts` for details.\n");

    // `diff-impact`'s fixture: a git repository whose src/a.ts has a line changed INSIDE `beta` (5-7), and a manifest
    // that says src/a.ts was indexed from this directory after that edit (a start time in the future: not stale).
    gitRepo = realpathSync.native(mkdtempSync(join(tmpdir(), "engram-rocmd-git-")));
    mkdirSync(join(gitRepo, "src"), { recursive: true });
    const lines = ["function alpha() {", "  return beta();", "}", "", "function beta() {", "  return 1;", "}", ""];
    writeFileSync(join(gitRepo, "src", "a.ts"), lines.join("\n"));
    const git = (...args: string[]): void => {
      const env = { ...process.env };
      for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: gitRepo, env, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    writeFileSync(join(gitRepo, "src", "a.ts"), lines.map((l) => (l === "  return 1;" ? "  return 2;" : l)).join("\n"));
    diffManifest = {
      egrVersion: "0",
      grammarVersions: {},
      runs: { [gitRepo]: { indexedAt: new Date(Date.now() + 3_600_000).toISOString(), files: [{ path: "src/a.ts", language: "typescript", errorNodes: 0, errorExtent: 0, sourceExtent: 1, functions: 2, classes: 0 }] } },
    };
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(gitRepo, { recursive: true, force: true });
  });

  /**
   * One case per read-only command. `nonEmpty` proves the query reached real
   * data — without it, a command that returns early looks identical to one
   * that never writes.
   */
  const CASES: Record<string, (conn: GraphConnection) => Promise<boolean>> = {
    callers: async (c) => (await cmdCallers(c, "beta")).length > 0,
    callees: async (c) => (await cmdCallees(c, "alpha")).length > 0,
    implementers: async (c) => (await cmdImplementers(c, "SPEC-1")).modules.length > 0,
    "implemented-by": async (c) => (await cmdImplementedSpecs(c, "src/a.ts")).specs.length > 0,
    impact: async (c) => (await cmdImpact(c, "SPEC-1")).decisions.length > 0,
    top: async (c) => (await cmdTop(c, "Function")).length > 0,
    // These two read a manifest file, never the graph — they cannot write by
    // construction. Present so the key-set assertion below covers the whole
    // list rather than the subset that happens to take a connection.
    blindspots: async () => cmdBlindspots(manifestPath) !== undefined,
    signatures: async () => cmdSignatures(manifestPath) !== undefined,
    refs: async (c) => {
      const r = await cmdRefsCheck(c, [mdPath]);
      return r.items.some((it) => it.status === "present");
    },
    // The seed exists and has neighbours: an absent id returns early and would prove nothing.
    related: async (c) => (await cmdRelated(c, "SPEC-1")).some((n) => n.id === "src/a.ts"),
    // XSPEC-531: explore must reach its expansion and ranking on a graph that has nodes AND edges, on a read-only
    // connection. A write anywhere on that path raises the read-only refusal here.
    explore: async (c) => {
      const r = await explore(c, { topic: "where is alpha calling beta" });
      return r.status === "ok" && r.symbols.some((s) => s.name === "alpha") && r.symbols.some((s) => s.name === "beta") && r.callPaths.some((p) => p.includes("alpha → beta"));
    },
    // `anchor` reads the graph (the functions of src/a.ts and the CALLS edge between them) on a read-only connection and
    // plans, without writing (`dryRun`), a block for each of the two; what it writes is source files, never the graph.
    anchor: async (c) => {
      const r = await cmdAnchor(c, { path: gitRepo, manifestPath, manifest: diffManifest, dryRun: true });
      return r.status === "ok" && r.filesInGraph === 1 && r.blocks === 2 && r.bytesAdded > 0;
    },
    // EGR-SPEC-001: the arrow read from the cross-directory CALLS edge, on a read-only connection.
    diagram: async (c) => (await cmdDiagram(c, { manifestPath })).edges.some((e) => e.from === "lib" && e.to === "src"),
    // DEC-152 L1: the changed function is found, and its caller is read from the CALLS edge — on a read-only connection.
    "diff-impact": async (c) => {
      const r = await diffImpact(c, diffManifest, "HEAD", { repoDir: gitRepo, codeExts: [".ts"] });
      const beta = r.functions.find((f) => f.name === "beta");
      return r.status === "ok" && beta !== undefined && beta.change === "body" && beta.callers.some((x) => x.name === "alpha");
    },
    // XSPEC-541: the same changed function, then the `callers` walk up to depth 3 — on a read-only connection. No test reaches
    // beta here (alpha is not test code), so the walk ran and found beta's caller, and the answer is "not narrowed".
    "affected-tests": async (c) => {
      const r = await affectedTests(c, diffManifest, "HEAD", { repoDir: gitRepo, codeExts: [".ts"] });
      return r.depth === DEFAULT_AFFECTED_DEPTH && !r.narrowed && r.reasons.some((x) => x.kind === "untested-function" && x.function === "beta");
    },
  };

  it("has a case for every declared read-only command, and no extras", () => {
    // Traverse the list itself. A command added to READ_ONLY_COMMANDS without
    // a case here fails now, instead of being declared read-only untested —
    // which is precisely what happened to `related`.
    expect(Object.keys(CASES).sort()).toEqual([...READ_ONLY_COMMANDS].sort());
  });

  it.each(Object.keys(CASES))("%s runs on a read-only connection and finds data", async (cmd) => {
    const conn = GraphConnection.open(dbPath, { readOnly: true });
    try {
      // The failure this exists to catch surfaces as a thrown error, not a
      // wrong answer: "Cannot execute write operations in a read-only
      // database!". Awaiting it here means a writing command fails loudly.
      const foundData = await CASES[cmd]!(conn);
      expect(foundData).toBe(true);
    } finally {
      await conn.close();
    }
  });

  it("excludes the two commands that write in order to read", () => {
    // Regression pin with the reason attached: these rank nodes via the algo
    // extension, which must be INSTALLed, and a projected graph, which must be
    // CREATEd. Both are writes on a supposedly read-only path. If a future
    // change makes them projection-free they may join the list above — but
    // only by passing the case there, not by editing this expectation.
    for (const cmd of ["god-nodes", "communities"]) {
      expect(READ_ONLY_COMMANDS.has(cmd)).toBe(false);
    }
  });
});
