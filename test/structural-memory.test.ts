import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema, NODE_TABLE_DDL, REL_TABLE_DDL } from "../src/graph-db/schema.js";
import { godNodes, communities, related } from "../src/structural-memory/query.js";
import { cmdRelated } from "../src/cli/run.js";
import { NotInGraphError } from "../src/code-graph/lookup.js";

/**
 * DEC-027 (graphify) L3 structural memory, reimplemented against ryugraph's
 * native `algo` extension (PageRank + Louvain) rather than ported Python.
 *
 * Every describe block below shares ONE connection for its whole group
 * (beforeAll/afterAll, not beforeEach/afterEach): opening/closing many
 * separate GraphConnections that each LOAD the ryugraph ALGO extension
 * crashes the native addon on worker teardown once cumulative connections
 * in a single process cross ~6 (observed empirically in this suite — not a
 * bug in the query logic; all assertions pass individually either way, only
 * the process-exit teardown segfaults). Scenarios within a group use
 * disjoint node ids so they can safely share one seeded graph.
 */
describe("structural memory (DEC-027 L3)", () => {
  let dir: string;
  let conn: GraphConnection;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-test-structural-"));
    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);

    // Hub-and-spoke: `f.core` is called by three others.
    await conn.execute(`CREATE (:Function {id: 'f.core', name: 'core', file: 'a.ts', start_line: 1, confidence: 1.0})`);
    for (const spoke of ["a", "b", "c"]) {
      await conn.execute(`CREATE (:Function {id: 'f.${spoke}', name: '${spoke}', file: 'a.ts', start_line: 1, confidence: 1.0})`);
      await conn.execute(`MATCH (a:Function {id: 'f.${spoke}'}), (b:Function {id: 'f.core'}) CREATE (a)-[:CALLS {call_count: 1}]->(b)`);
    }

    // Disjoint heterogeneous nodes for the display-name resolution case.
    await conn.execute(`CREATE (:Module {id: 'm.a', path: 'src/a.ts'})`);
    await conn.execute(`CREATE (:Spec {id: 's.1', title: 'XSPEC-327', status: 'Draft', confidence: 1.0})`);
  });

  afterAll(async () => {
    await conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("godNodes ranks the most-called function highest", async () => {
    const ranked = await godNodes(conn, 10);

    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0]?.id).toBe("f.core");
    expect(ranked[0]?.name).toBe("core");
    expect(ranked[0]?.label).toBe("Function");
    expect(ranked[0]?.rank).toBeGreaterThan(ranked[ranked.length - 1]?.rank ?? 0);
  });

  it("godNodes respects limit", async () => {
    const ranked = await godNodes(conn, 2);

    expect(ranked).toHaveLength(2);
  });

  it("godNodes resolves display names across heterogeneous node types", async () => {
    const ranked = await godNodes(conn, 10);
    const byId = new Map(ranked.map((n) => [n.id, n]));

    expect(byId.get("m.a")?.name).toBe("src/a.ts");
    expect(byId.get("s.1")?.name).toBe("XSPEC-327");
  });

  it("communities groups directly-connected nodes into the same cluster", async () => {
    const members = await communities(conn);

    expect(members.length).toBeGreaterThan(0);
    const coreCommunity = members.find((m) => m.id === "f.core")?.communityId;
    const spokeCommunities = members
      .filter((m) => m.id !== "f.core")
      .map((m) => m.communityId);
    expect(spokeCommunities.every((c) => c === coreCommunity)).toBe(true);
  });

  it("godNodes is callable twice on the same connection (idempotent projection)", async () => {
    const first = await godNodes(conn, 10);
    const second = await godNodes(conn, 10);

    expect(first.length).toBeGreaterThan(0);
    expect(second.length).toBe(first.length);
  });
});

describe("structural memory (DEC-027 L3) — empty graph", () => {
  let dir: string;
  let conn: GraphConnection;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-test-structural-empty-"));
    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);
  });

  afterAll(async () => {
    await conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns empty array on an empty graph (no error)", async () => {
    const ranked = await godNodes(conn, 10);
    expect(ranked).toEqual([]);
  });
});

/**
 * DEC-028 (HippoRAG) L4a — seeded PageRank approximation. Two disconnected
 * neighbourhoods: `seed` is in a small local group, `b-hub` is a much
 * stronger hub far away. A correct seeded ranking must never let the
 * far-away hub leak in, even though it would dominate a *global* ranking.
 */
describe("related — seeded structural ranking (DEC-028 L4a)", () => {
  let dir: string;
  let conn: GraphConnection;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-test-related-"));
    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);

    await conn.execute(`CREATE (:Function {id: 'seed', name: 'seed', file: 'a.ts', start_line: 1, confidence: 1.0})`);
    await conn.execute(`CREATE (:Function {id: 'a1', name: 'a1', file: 'a.ts', start_line: 1, confidence: 1.0})`);
    await conn.execute(`CREATE (:Function {id: 'a2', name: 'a2', file: 'a.ts', start_line: 1, confidence: 1.0})`);
    await conn.execute(`MATCH (x:Function {id:'seed'}),(y:Function {id:'a1'}) CREATE (x)-[:CALLS {call_count:1}]->(y)`);
    await conn.execute(`MATCH (x:Function {id:'a1'}),(y:Function {id:'a2'}) CREATE (x)-[:CALLS {call_count:1}]->(y)`);

    await conn.execute(`CREATE (:Function {id: 'b-hub', name: 'b-hub', file: 'b.ts', start_line: 1, confidence: 1.0})`);
    for (const n of ["b1", "b2", "b3", "b4", "b5"]) {
      await conn.execute(`CREATE (:Function {id: '${n}', name: '${n}', file: 'b.ts', start_line: 1, confidence: 1.0})`);
      await conn.execute(`MATCH (x:Function {id:'${n}'}),(y:Function {id:'b-hub'}) CREATE (x)-[:CALLS {call_count:1}]->(y)`);
    }

    // A separate, disjoint module→spec component for cross-node-type traversal.
    // IMPLEMENTS is Module→Spec (XSPEC-331), so a Function reaches its Spec
    // through the defining Module: Function ← DEFINES ← Module → IMPLEMENTS → Spec.
    await conn.execute(`CREATE (:Module {id: 'c.ts', path: 'c.ts'})`);
    await conn.execute(`CREATE (:Function {id: 'f1', name: 'f1', file: 'c.ts', start_line: 1, confidence: 1.0})`);
    await conn.execute(`CREATE (:Spec {id: 's1', title: 'XSPEC-1', status: 'Draft', confidence: 1.0})`);
    await conn.execute(`MATCH (m:Module {id:'c.ts'}),(f:Function {id:'f1'}) CREATE (m)-[:DEFINES]->(f)`);
    await conn.execute(`MATCH (m:Module {id:'c.ts'}),(s:Spec {id:'s1'}) CREATE (m)-[:IMPLEMENTS]->(s)`);
  });

  afterAll(async () => {
    await conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ranks the seed's own neighbourhood, never the disconnected far-away hub", async () => {
    const ranked = await related(conn, "seed", 2, 10);

    expect(ranked.map((n) => n.id).sort()).toEqual(["a1", "a2"]);
    expect(ranked.some((n) => n.id === "b-hub")).toBe(false);
    // a1 is called by the seed, a2 only by a1: what the seed is connected to comes first.
    expect(ranked.map((n) => n.id)).toEqual(["a1", "a2"]);
  });

  it("excludes the seed itself from results", async () => {
    const ranked = await related(conn, "seed", 2, 10);

    expect(ranked.some((n) => n.id === "seed")).toBe(false);
  });

  it("respects limit", async () => {
    const ranked = await related(conn, "seed", 2, 1);

    expect(ranked).toHaveLength(1);
  });

  it("crosses node types (Function → Module → Spec via DEFINES + IMPLEMENTS)", async () => {
    // IMPLEMENTS is Module→Spec, so a Function reaches its Spec through the
    // defining Module; related() surfaces both across the two edge types.
    const ranked = await related(conn, "f1", 2, 10);

    const spec = ranked.find((n) => n.label === "Spec");
    expect(spec?.id).toBe("s1");
    expect(spec?.name).toBe("XSPEC-1");
    // the defining module is part of the crossed-type neighbourhood too
    expect(ranked.some((n) => n.id === "c.ts")).toBe(true);
  });

  it("returns empty array for a seed id that does not exist", async () => {
    const ranked = await related(conn, "nonexistent", 2, 10);

    expect(ranked).toEqual([]);
  });

  it("is callable twice with different seeds on the same connection", async () => {
    const fromSeed = await related(conn, "seed", 2, 10);
    const fromBHub = await related(conn, "b-hub", 2, 10);

    expect(fromSeed.map((n) => n.id).sort()).toEqual(["a1", "a2"]);
    expect(fromBHub.map((n) => n.id).sort()).toEqual(["b1", "b2", "b3", "b4", "b5"]);
  });
});

/**
 * The same rule across the knowledge side of the graph: a spec that twenty modules implement and a decision that only
 * this spec is tied to are both one link from `m-shop`'s neighbourhood.
 */
describe("related — popular nodes, ties and lone nodes", () => {
  let dir: string;
  let conn: GraphConnection;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-test-related-popular-"));
    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);

    await conn.execute(`CREATE (:Module {id: 'shop.ts', path: 'shop.ts'})`);
    await conn.execute(`CREATE (:Spec {id: 'SPEC-LOGGING', title: 'Logging', confidence: 1.0})`);
    await conn.execute(`CREATE (:Spec {id: 'SPEC-PAY', title: 'Payment', confidence: 1.0})`);
    for (const s of ["SPEC-LOGGING", "SPEC-PAY"]) {
      await conn.execute(`MATCH (m:Module {id:'shop.ts'}), (s:Spec {id:'${s}'}) CREATE (m)-[:IMPLEMENTS]->(s)`);
    }
    for (let i = 0; i < 20; i += 1) {
      await conn.execute(`CREATE (:Module {id: 'other${i}.ts', path: 'other${i}.ts'})`);
      await conn.execute(`MATCH (m:Module {id:'other${i}.ts'}), (s:Spec {id:'SPEC-LOGGING'}) CREATE (m)-[:IMPLEMENTS]->(s)`);
    }

    // Three leaves that the shape of the graph cannot tell apart, created in reverse id order. The last one is of another
    // kind whose name sorts before "Module", so ordering by kind would put it first.
    await conn.execute(`CREATE (:Spec {id: 'SPEC-TIE', title: 'Tie', confidence: 1.0})`);
    for (const id of ["tie-b.ts", "tie-a.ts"]) {
      await conn.execute(`CREATE (:Module {id: '${id}', path: '${id}'})`);
      await conn.execute(`MATCH (m:Module {id:'${id}'}), (s:Spec {id:'SPEC-TIE'}) CREATE (m)-[:IMPLEMENTS]->(s)`);
    }
    await conn.execute(`CREATE (:Decision {id: 'tie-c', title: 'Tie', confidence: 1.0})`);
    await conn.execute(`MATCH (d:Decision {id:'tie-c'}), (s:Spec {id:'SPEC-TIE'}) CREATE (d)-[:IMPACTS]->(s)`);

    await conn.execute(`CREATE (:Module {id: 'lone.ts', path: 'lone.ts'})`);
  });

  afterAll(async () => {
    await conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ranks the spec only this module implements before the spec everything implements", async () => {
    const ids = (await related(conn, "shop.ts", 2, 50)).map((n) => n.id);

    expect(ids.indexOf("SPEC-PAY")).toBe(0);
    expect(ids.indexOf("SPEC-LOGGING")).toBeGreaterThan(0);
  });

  it("counts a node's links across the whole graph, not only inside the neighbourhood", async () => {
    // One link away, the twenty other implementers of SPEC-LOGGING are outside the neighbourhood. Counted only inside
    // it the two specs would look alike and fall back to the id, which puts SPEC-LOGGING first.
    const ids = (await related(conn, "shop.ts", 1, 50)).map((n) => n.id);

    expect(ids).toEqual(["SPEC-PAY", "SPEC-LOGGING"]);
  });

  it("orders nodes of equal rank by id, whatever order they were written in", async () => {
    const ranked = await related(conn, "SPEC-TIE", 2, 10);

    expect(ranked.map((n) => n.id)).toEqual(["tie-a.ts", "tie-b.ts", "tie-c"]);
    expect(new Set(ranked.map((n) => n.rank)).size).toBe(1);

    // The engine does not promise a row order: the answer must be the same when every query returns its rows reversed.
    const reversed = new Proxy(conn, {
      get(target, prop) {
        if (prop === "query") return async (cypher: string, params?: Record<string, never>) => (await target.query(cypher, params)).reverse();
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await related(reversed, "SPEC-TIE", 2, 10)).toEqual(ranked);
  });

  it("answers [] for a node with nothing around it", async () => {
    expect(await related(conn, "lone.ts", 2, 10)).toEqual([]);
  });
});

/**
 * `related` opens the graph read-only, so a graph made by an earlier egr is not brought up to date first: it may have
 * only some of the tables.
 */
describe("related — a graph that predates some of the tables", () => {
  it("answers on a read-only connection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engram-test-related-old-"));
    const path = join(dir, "graph.db");
    try {
      const writer = GraphConnection.open(path);
      const wanted = /TABLE (Function|Module|CALLS|DEFINES)\b/;
      for (const ddl of [...NODE_TABLE_DDL, ...REL_TABLE_DDL].filter((d) => wanted.test(d))) await writer.execute(ddl);
      await writer.execute(`CREATE (:Module {id: 'a.ts', path: 'a.ts'})`);
      await writer.execute(`CREATE (:Function {id: 'a.ts#f', name: 'f', file: 'a.ts', start_line: 1, confidence: 1.0})`);
      await writer.execute(`MATCH (m:Module {id:'a.ts'}), (f:Function {id:'a.ts#f'}) CREATE (m)-[:DEFINES]->(f)`);
      await writer.close();

      const reader = GraphConnection.open(path, { readOnly: true });
      try {
        expect((await related(reader, "a.ts#f", 2, 10)).map((n) => n.id)).toEqual(["a.ts"]);
        // An id that is in no table is still reported as not in the graph, not as a missing table.
        await expect(cmdRelated(reader, "no-such-id")).rejects.toBeInstanceOf(NotInGraphError);
      } finally {
        await reader.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Found while making `related` read-only: the engine answers a query that starts from a list of ids without naming the
 * node table with rows of other nodes, and not every time. Here the answer is checked in full, on fresh connections.
 */
describe("related — the same, complete answer every time on a graph with several node tables", () => {
  it("lists exactly what is around the seed, twelve times in a row", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engram-test-related-repeat-"));
    const path = join(dir, "graph.db");
    try {
      const writer = GraphConnection.open(path);
      await initSchema(writer);
      await writer.execute(`CREATE (:Spec {id: 'SPEC-1', title: 'Real', confidence: 1.0})`);
      await writer.execute(`CREATE (:Decision {id: 'DEC-1', title: 'A decision', confidence: 1.0})`);
      await writer.execute(`CREATE (:Module {id: 'src/a.ts', path: 'src/a.ts'})`);
      await writer.execute(`CREATE (:Function {id: 'src/a.ts#alpha', name: 'alpha', file: 'src/a.ts', start_line: 1, confidence: 1.0})`);
      await writer.execute(`CREATE (:Function {id: 'src/a.ts#beta', name: 'beta', file: 'src/a.ts', start_line: 5, confidence: 1.0})`);
      await writer.execute(`MATCH (f:Function {id:'src/a.ts#alpha'}), (g:Function {id:'src/a.ts#beta'}) CREATE (f)-[:CALLS {call_count:1}]->(g)`);
      await writer.execute(`MATCH (m:Module {id:'src/a.ts'}), (s:Spec {id:'SPEC-1'}) CREATE (m)-[:IMPLEMENTS]->(s)`);
      await writer.execute(`MATCH (d:Decision {id:'DEC-1'}), (s:Spec {id:'SPEC-1'}) CREATE (d)-[:IMPACTS]->(s)`);
      await writer.close();

      for (let i = 0; i < 12; i += 1) {
        const reader = GraphConnection.open(path, { readOnly: true });
        try {
          expect((await related(reader, "SPEC-1", 2, 10)).map((n) => n.id), `call ${i}`).toEqual(["DEC-1", "src/a.ts"]);
        } finally {
          await reader.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Past a few hundred ids in one step, the links are read a whole table at a time and picked in process. */
describe("related — more nodes in one step than one query is given", () => {
  let dir: string;
  let conn: GraphConnection;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "engram-test-related-many-"));
    conn = GraphConnection.open(join(dir, "graph.db"));
    await initSchema(conn);
    const ids = ["hub", "tail", "apart-a", "apart-b", ...Array.from({ length: 600 }, (_, i) => `j${i}`)];
    await conn.execute(`UNWIND $ids AS id CREATE (:Function {id: id, name: id, file: 'a.ts', start_line: 1, confidence: 1.0})`, { ids });
    const jobs = ids.slice(4);
    await conn.execute(`UNWIND $ids AS id MATCH (j:Function {id: id}), (h:Function {id: 'hub'}) CREATE (j)-[:CALLS {call_count: 1}]->(h)`, { ids: jobs });
    for (const [from, to] of [["j7", "tail"], ["apart-a", "apart-b"]]) {
      await conn.execute(`MATCH (a:Function {id:'${from}'}), (b:Function {id:'${to}'}) CREATE (a)-[:CALLS {call_count: 1}]->(b)`);
    }
  });

  afterAll(async () => {
    await conn.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists every node within the depth and none outside it", async () => {
    const found = (await related(conn, "j0", 3, 1000)).map((n) => n.id).sort();

    const others = Array.from({ length: 599 }, (_, i) => `j${i + 1}`);
    expect(found).toEqual(["hub", "tail", ...others].sort());
  });
});
