// implements EGR-SPEC-004
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { GraphConnection } from "../src/graph-db/connection.js";
import { FEEDBACK_LEDGER_DDL, NODE_TABLE_DDL, REL_TABLE_DDL, initSchema } from "../src/graph-db/schema.js";
import { createServer } from "../src/api/server.js";
import { createMcpServer } from "../src/mcp/server.js";
import { assertDistIsFresh } from "./helpers/dist-freshness.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * One source cannot raise a node without end (EGR-SPEC-004).
 *
 * Every test goes in through a product entry (the built `egr` command, the MCP tool, the REST route) and reads the
 * score back out of the database file. The engine takes one writer, so an in-process connection is closed before the
 * next `egr` command.
 */

const CLI = join(process.cwd(), "dist", "cli", "index.js");
assertDistIsFresh(process.cwd(), CLI);

const ALPHA = "a.ts#alpha";
const TWO = "export function alpha() { return 1; }\nexport function beta() { return 2; }\n";

let dir: string;
let project: string;
let db: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "egr-fs-"));
  project = join(dir, "repo");
  mkdirSync(project);
  writeFileSync(join(project, "a.ts"), TWO);
  db = join(dir, "g.db");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function egr(...args: string[]): string {
  const r = runEgr(CLI, args, { env: { ...process.env, ENGRAM_DB: db }, cwd: dir });
  expect(r.status, `egr ${args.join(" ")}: ${r.stderr}`).toBe(0);
  return r.stdout;
}

const index = (...flags: string[]): string => egr("index", project, ...flags);

interface Update {
  before: number;
  after: number;
  blocked?: number;
  blockedReason?: string;
}

/** `egr feedback <type> <id> [--source s] --json`; `source: undefined` leaves the option out. */
function report(type: string, source?: string, id = ALPHA): Update {
  const named = source === undefined ? [] : ["--source", source];
  return JSON.parse(egr("feedback", type, id, ...named, "--json")) as Update;
}

function times(n: number, type: string, source?: string, id = ALPHA): Update {
  let last!: Update;
  for (let i = 0; i < n; i++) last = report(type, source, id);
  return last;
}

async function withGraph<T>(work: (conn: GraphConnection) => Promise<T>): Promise<T> {
  const conn = GraphConnection.open(db);
  try {
    return await work(conn);
  } finally {
    await conn.close();
  }
}

const scoreOn = async (conn: GraphConnection, id = ALPHA): Promise<number> =>
  Number((await conn.query("MATCH (n:Function {id: $id}) RETURN n.confidence AS c", { id }))[0]!.c);
const score = (id = ALPHA): Promise<number> => withGraph((conn) => scoreOn(conn, id));
const records = (): Promise<number> =>
  withGraph(async (conn) => Number((await conn.query("MATCH (l:FeedbackLedger) RETURN count(l) AS c"))[0]!.c));

async function post(conn: GraphConnection, body: Record<string, unknown>): Promise<Update> {
  const res = await createServer({ connection: conn }).fetch(
    new Request("http://localhost/graph/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ functionId: ALPHA, ...body }),
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Update;
}

/** A writable (embedded) MCP server with a client on the other end. */
async function mcpClient(conn: GraphConnection): Promise<(args: Record<string, unknown>) => Promise<Update>> {
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([createMcpServer(conn).connect(serverSide), client.connect(clientSide)]);
  return async (args) => {
    const res = (await client.callTool({ name: "ingest_feedback", arguments: { nodeId: ALPHA, ...args } })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    expect(res.isError, res.content[0]!.text).not.toBe(true);
    return JSON.parse(res.content[0]!.text) as Update;
  };
}

/** A graph as an earlier egr left it: every table it had, and not the ledger. */
async function olderGraph(scores: Record<string, number | null>): Promise<void> {
  await withGraph(async (conn) => {
    for (const ddl of [...NODE_TABLE_DDL, ...REL_TABLE_DDL]) if (ddl !== FEEDBACK_LEDGER_DDL) await conn.execute(ddl);
    for (const [id, c] of Object.entries(scores)) {
      await conn.query("CREATE (:Function {id: $id, name: $id, file: 'a.ts', start_line: 1, provider: 'tree-sitter'})", { id });
      if (c !== null) await conn.query("MATCH (n:Function {id: $id}) SET n.confidence = $c", { id, c });
    }
  });
}

describe("the limit of one source (EGR-SPEC-004 R1)", () => {
  it("one source cannot raise a node past its own limit however often it repeats [fs-limit]", { timeout: 120_000 }, async () => {
    index();
    times(3, "test_fail", "a");
    expect(await score()).toBe(0.25);

    const last = times(10, "test_pass", "b");
    expect(await score()).toBeCloseTo(0.5, 12);
    expect(last.after).toBe(last.before);
    expect(last.blocked).toBeCloseTo(0.1, 12);
    expect(last.blockedReason).toBe("source-limit");
    expect(egr("feedback", "test_pass", ALPHA, "--source", "b")).toBe(
      `${ALPHA}: ${last.after} → ${last.after} (0.1 not added: source "b" has reached its limit of +0.25 on this node)\n`,
    );

    // Another name has its own allowance.
    report("test_pass", "c");
    expect(await score()).toBeCloseTo(0.6, 12);
    // Lowering is not limited.
    times(3, "test_fail", "b");
    expect(await score()).toBe(0.1);
  });

  it("a source gives back all it took off, and the limit counts from there [fs-own]", { timeout: 120_000 }, async () => {
    index();
    times(3, "test_fail", "a");
    times(10, "test_pass", "a");
    expect(await score()).toBe(1);

    times(2, "test_fail", "b");
    times(5, "test_pass", "a");
    expect(await score()).toBeCloseTo(0.75, 12);
  });

  it("text output is what it was when nothing is held back [fs-text]", async () => {
    index();
    expect(egr("feedback", "test_fail", ALPHA)).toBe(`${ALPHA}: 1 → 0.75\n`);
    expect(egr("feedback", "human_fix", ALPHA)).toBe(`${ALPHA}: 0.75 → 0.9\n`);
    egr("feedback", "human_fix", ALPHA);
    // At 1.0 it is the ceiling that stops it, not the source limit.
    expect(egr("feedback", "test_pass", ALPHA, "--source", "a")).toBe(`${ALPHA}: 1 → 1\n`);
    expect(Object.keys(report("test_pass", "a")).sort()).toEqual(["after", "before", "label", "nodeId"]);
  });

  it("a source named __proto__ has the same limit [fs-proto]", { timeout: 120_000 }, async () => {
    index();
    times(3, "test_fail", "a");
    times(6, "test_pass", "__proto__");
    expect(await score()).toBeCloseTo(0.5, 12);
  });

  it("reports that arrive together are all counted, and one source still stops at its limit [fs-together]", async () => {
    index();
    times(3, "test_fail", "a");
    await withGraph(async (conn) => {
      await Promise.all(["s1", "s2", "s3", "s4"].map((source) => post(conn, { type: "test_pass", source })));
      expect(await scoreOn(conn)).toBeCloseTo(0.65, 12);
      await Promise.all(Array.from({ length: 6 }, () => post(conn, { type: "test_pass", source: "s1" })));
      expect(await scoreOn(conn)).toBeCloseTo(0.8, 12);
    });
  });
});

describe("every entry takes a source (EGR-SPEC-004 R2)", () => {
  it("without a name the command line, MCP and REST are one source; empty and blank are no name [fs-unnamed]", { timeout: 120_000 }, async () => {
    index();
    times(3, "test_fail", "a");
    report("test_pass");
    report("test_pass", "  ");
    expect(await score()).toBeCloseTo(0.45, 12);

    await withGraph(async (conn) => {
      const mcp = await mcpClient(conn);
      const partly = await mcp({ type: "test_pass" });
      expect(partly.after).toBeCloseTo(0.5, 12);
      expect(partly.blocked).toBeCloseTo(0.05, 12);
      expect(partly.blockedReason).toBe("source-limit");
      for (const held of [await mcp({ type: "test_pass", source: "" }), await post(conn, { type: "test_pass" }), await post(conn, { type: "test_pass", source: " " })]) {
        expect(held.blocked).toBeCloseTo(0.1, 12);
      }
      expect(await scoreOn(conn)).toBeCloseTo(0.5, 12);
    });
    expect(egr("feedback", "test_pass", ALPHA, "--source", "")).toContain("the unnamed source has reached its limit");
  });

  it("MCP and REST pass the name they are given, and share its allowance with the command line [fs-named]", async () => {
    index();
    times(3, "test_fail", "a");
    await withGraph(async (conn) => {
      const mcp = await mcpClient(conn);
      // Fill the unnamed allowance, so that a name that got lost would be held back.
      for (let i = 0; i < 3; i++) await post(conn, { type: "test_pass" });
      expect(await scoreOn(conn)).toBeCloseTo(0.5, 12);
      await mcp({ type: "test_pass", source: "from-mcp" });
      expect(await scoreOn(conn)).toBeCloseTo(0.6, 12);
      await post(conn, { type: "test_pass", source: "from-rest" });
      expect(await scoreOn(conn)).toBeCloseTo(0.7, 12);
    });
    times(2, "test_pass", "from-mcp");
    expect(await score()).toBeCloseTo(0.85, 12);
  });

  it("REST refuses a source that is not a string, and changes nothing [fs-type]", async () => {
    index();
    await withGraph(async (conn) => {
      for (const source of [123, ["x"], true]) {
        const res = await createServer({ connection: conn }).fetch(
          new Request("http://localhost/graph/ingest", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ functionId: ALPHA, type: "test_fail", source }),
          }),
        );
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "source must be a string" });
      }
      expect(await scoreOn(conn)).toBe(1);
    });
  });

  it("a line break in a name does not start a line of its own in the text output [fs-line]", async () => {
    index();
    times(3, "test_fail", "a");
    const name = "ci\nsrc/x.ts#z: 1 → 0.1";
    times(2, "test_pass", name);
    const text = egr("feedback", "test_pass", ALPHA, "--source", name);
    expect(text).toContain("has reached its limit");
    expect(text.trimEnd().split("\n")).toHaveLength(1);
  });
});

describe("older graphs and nodes created again (EGR-SPEC-004 R3)", () => {
  it("a graph of an earlier version comes back to 1.0 with no name, with no migration and no backup [fs-older]", { timeout: 120_000 }, async () => {
    await olderGraph({ [ALPHA]: 0.25, "a.ts#beta": 0.25 });

    times(9, "test_pass");
    expect(await score()).toBe(1);
    // A name has only its own allowance: what the old graph was missing belongs to the unnamed source.
    times(5, "test_pass", "new", "a.ts#beta");
    expect(await score("a.ts#beta")).toBeCloseTo(0.5, 12);

    expect(readdirSync(dir).filter((f) => f.includes("pre-migration-backup"))).toEqual([]);
    expect(existsSync(db)).toBe(true);
  });

  it("REST on an older graph opened without initSchema still takes feedback [fs-no-ledger]", async () => {
    await olderGraph({ [ALPHA]: 0.5 });
    await withGraph(async (conn) => {
      expect((await post(conn, { type: "test_pass" })).after).toBeCloseTo(0.6, 12);
    });
  });

  it("a node removed and indexed again under the same id starts without the old record, even at the same score [fs-recreated]", { timeout: 120_000 }, async () => {
    index();
    // Leaves a record at score 1.0 that says `up` has used its allowance.
    report("test_fail", "down");
    times(3, "test_pass", "up");
    expect(await score()).toBe(1);

    writeFileSync(join(project, "a.ts"), "export function beta() { return 2; }\n");
    index();
    expect(await withGraph(async (conn) => (await conn.query("MATCH (n:Function {id: $id}) RETURN n.id AS id", { id: ALPHA })).length)).toBe(0);
    writeFileSync(join(project, "a.ts"), TWO);
    index();
    expect(await score()).toBe(1);

    report("test_fail", "other");
    times(3, "test_pass", "up");
    expect(await score()).toBe(1);
  });

  it("a score moved by something that keeps no record starts a new record [fs-moved]", { timeout: 120_000 }, async () => {
    index();
    times(3, "test_fail", "a");
    times(3, "test_pass", "b");
    expect(await score()).toBeCloseTo(0.5, 12);
    // What egr 0.19 does: the score alone.
    await withGraph((conn) => conn.execute("MATCH (n:Function {id: $id}) SET n.confidence = 0.25", { id: ALPHA }));
    times(3, "test_pass", "b");
    expect(await score()).toBeCloseTo(0.5, 12);
  });

  it("the record still holds after a full and an incremental index; --clean removes it [fs-reindex]", { timeout: 120_000 }, async () => {
    index();
    times(3, "test_fail", "a");
    times(3, "test_pass", "b");

    index();
    expect(await score()).toBeCloseTo(0.5, 12);
    expect(report("test_pass", "b").blocked).toBeCloseTo(0.1, 12);

    index("--incremental");
    writeFileSync(join(project, "a.ts"), "// moved down a line\n" + TWO.replace("return 1", "return 11"));
    index("--incremental");
    expect(await score()).toBeCloseTo(0.5, 12);
    expect(report("test_pass", "b").blocked).toBeCloseTo(0.1, 12);
    expect(await score()).toBeCloseTo(0.5, 12);
    expect(await records()).toBe(1);

    index("--clean");
    expect(await score()).toBe(1);
    expect(await records()).toBe(0);
  });

  it("the score and the limit of a document survive indexing the documents again [fs-docs]", { timeout: 120_000 }, async () => {
    writeFileSync(join(project, "s.md"), "---\nid: SPEC-1\n---\n# one\n");
    writeFileSync(join(project, "d.md"), "---\nid: DEC-1\n---\n# two\n\nsee [[SPEC-2]]\n");
    const spec = (type: string, source: string, id = "SPEC-1", label = "Spec"): Update =>
      JSON.parse(egr("feedback", type, id, "--label", label, "--source", source, "--json")) as Update;
    index("--docs");
    for (let i = 0; i < 3; i++) spec("test_fail", "a");
    for (let i = 0; i < 3; i++) spec("test_pass", "b");
    spec("test_fail", "a", "DEC-1", "Decision");

    index("--docs");
    const again = spec("test_pass", "b");
    expect(again.before).toBeCloseTo(0.5, 12);
    expect(again.blocked).toBeCloseTo(0.1, 12);
    expect(spec("status_change", "a", "DEC-1", "Decision").before).toBe(0.75);

    // A spec that was only referred to has no score; when its document appears it gets the starting value.
    writeFileSync(join(project, "s2.md"), "---\nid: SPEC-2\n---\n# written now\n");
    index("--docs");
    expect(spec("status_change", "a", "SPEC-2").before).toBe(1);
  });

  it("an interrupted report leaves no score without its record [fs-interrupted]", async () => {
    index();
    await withGraph(async (conn) => {
      await initSchema(conn);
      const real = conn.query.bind(conn);
      let writes = 0;
      let failFrom = 1;
      conn.query = (cypher, params) => {
        if (/\b(SET|MERGE|DELETE)\b/.test(cypher) && ++writes >= failFrom) return Promise.reject(new Error("cut off"));
        return real(cypher, params);
      };
      const send = () =>
        createServer({ connection: conn }).fetch(
          new Request("http://localhost/graph/ingest", { method: "POST", body: JSON.stringify({ type: "test_fail", functionId: ALPHA }) }),
        );
      const count = async () => Number((await real("MATCH (l:FeedbackLedger) RETURN count(l) AS c"))[0]!.c);
      // Cut off at the first write: nothing changed.
      expect((await send()).status).toBe(500);
      expect([await scoreOn(conn), await count()]).toEqual([1, 0]);
      // Cut off after the first write: there is no second one to lose, so score and record are both there.
      writes = 0;
      failFrom = 2;
      expect((await send()).status).toBe(200);
      expect([await scoreOn(conn), await count()]).toEqual([0.75, 1]);
    });
  });
});

describe("a user who names no source (EGR-SPEC-004)", () => {
  /** 0.19's rule, whole: the score moves by weight × 0.25 and stays in [0.1, 1]. */
  const WEIGHT: Record<string, number> = { test_fail: -1, test_pass: 0.4, human_fix: 0.6, status_change: 0 };
  const before019 = (score: number, type: string): number => Math.min(1, Math.max(0.1, score + WEIGHT[type]! * 0.25));

  it("gets, report by report, the numbers the earlier version gave [fs-same-numbers]", async () => {
    index();
    const fixed = ["test_fail", "test_fail", "test_fail", ...Array<string>(12).fill("test_pass"), "human_fix", ...Array<string>(8).fill("test_fail"), ...Array<string>(12).fill("human_fix")];
    const types = Object.keys(WEIGHT);
    let seed = 7;
    const mixed = Array.from({ length: 400 }, () => types[(seed = (seed * 48271) % 2147483647) % types.length]!);
    await withGraph(async (conn) => {
      let expected = 1;
      for (const [i, type] of [...fixed, ...mixed].entries()) {
        const got = await post(conn, { type });
        expect(got.before, `report ${i} (${type})`).toBe(expected);
        expected = before019(expected, type);
        expect(got.after, `report ${i} (${type})`).toBe(expected);
        expect(got.blocked, `report ${i} (${type})`).toBeUndefined();
      }
    });
  });

  it("differs on a node that had no score at all: it stops at 0.75 [fs-unjudged]", async () => {
    await olderGraph({ [ALPHA]: null });
    await withGraph(async (conn) => {
      for (let i = 0; i < 8; i++) await post(conn, { type: "test_pass" });
      expect(await scoreOn(conn)).toBeCloseTo(0.75, 12);
    });
  });
});
