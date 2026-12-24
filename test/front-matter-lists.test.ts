// SPDX-License-Identifier: MIT
// Front-matter values that take more than one line (a list, a folded title), read the way a user gets them:
// `egr index <dir> --docs`, then the graph itself.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

let built: BuiltEgr;
let work: string;
let docs: string;
let db: string;

const doc = (...lines: string[]) => lines.join("\n") + "\n";

const CORPUS: Record<string, string> = {
  "ADR-001.md": doc("---", "id: ADR-001", "status: Superseded", "---", "# ADR-001 first"),
  "ADR-002.md": doc("---", "id: ADR-002", "status: Accepted", "---", "# ADR-002 second"),
  // Every shape in one document: an indented list, a list at the key's own indent, a flow list over several lines, a
  // folded title, comments, and nested keys that must not replace the document's own.
  "ADR-003.md": doc(
    "---",
    "id: ADR-003",
    "title: >",
    "  Use the graph",
    "  for links",
    "status: Accepted",
    "supersedes:   # replaced decisions",
    "  - ADR-001 # not ADR-009",
    "related:",
    '- "ADR-002"',
    "# - ADR-008",
    "",
    "impacts:",
    "  [SPEC-1,",
    "   SPEC-2]",
    "evidence:",
    "  - kind: vitest",
    "    id: SPEC-99",
    "    status: removed",
    "    title: not the document's",
    "---",
    "# ADR-003 third",
  ),
  // The same list written with CRLF line endings.
  "SPEC-3.md": doc("---", "id: SPEC-3", "depends_on: [", "  SPEC-1,", "  SPEC-2", "]", "related:", "  - ADR-002", "  - ADR-001", "implements:", "  - id: ADR-003", "---", "# SPEC-3").replace(/\n/g, "\r\n"),
  // No `id` of its own: a nested one must not name it.
  "notes.md": doc("---", "upstream:", "  id: SPEC-77", "---", "# Notes"),
};

function egr(args: string[]) {
  const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", cwd: work, timeout: 110_000, env: { ...process.env, ENGRAM_DB: db } });
  return { code: r.status, stdout: r.stdout, out: r.stdout + r.stderr };
}

async function graph<T>(cypher: string): Promise<T[]> {
  const conn = GraphConnection.open(db, { readOnly: true });
  try {
    return (await conn.query(cypher)) as T[];
  } finally {
    await conn.close();
  }
}

async function edges(label: string): Promise<string[]> {
  const rows = await graph<{ a: string; b: string }>(`MATCH (a)-[r:${label}]->(b) RETURN a.id AS a, b.id AS b`);
  return rows.map((r) => `${r.a}->${r.b}`).sort();
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-fm-"));
  docs = join(work, "docs");
  db = join(work, "graph.db");
  mkdirSync(docs);
  for (const [name, text] of Object.entries(CORPUS)) writeFileSync(join(docs, name), text);
  const r = egr(["index", docs, "--docs"]);
  expect(r.code, r.out).toBe(0);
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("egr index --docs: front-matter values over several lines", () => {
  it("[fm-lists-edges] every relationship written as a list reaches the graph, and nothing from a comment does", async () => {
    expect(await edges("SUPERSEDES")).toEqual(["ADR-003->ADR-001"]);
    expect(await edges("DECISION_RELATES")).toEqual(["ADR-003->ADR-002"]);
    expect(await edges("IMPACTS")).toEqual(["ADR-001->SPEC-3", "ADR-002->SPEC-3", "ADR-003->SPEC-1", "ADR-003->SPEC-2", "ADR-003->SPEC-3"]);
    expect(await edges("RELATES")).toEqual(["SPEC-3->SPEC-1", "SPEC-3->SPEC-2"]);
  });

  it("[fm-lists-nodes] a folded title is read whole, and a nested key never replaces the document's own", async () => {
    const [adr] = await graph<{ title: string }>("MATCH (n:Decision) WHERE n.id = 'ADR-003' RETURN n.title AS title");
    expect(adr?.title).toBe("Use the graph for links");
    const ids = await graph<{ id: string }>("MATCH (n:Decision) RETURN n.id AS id UNION ALL MATCH (n:Spec) RETURN n.id AS id");
    expect(ids.map((r) => r.id).sort()).toEqual(["ADR-001", "ADR-002", "ADR-003", "SPEC-1", "SPEC-2", "SPEC-3"]);
  });

  it("[fm-lists-lint] `egr lint` sees a `supersedes` list: the replaced decision counts as declared", () => {
    const findings = (dir: string) => JSON.parse(egr(["lint", dir, "--json"]).stdout).counts["superseded-without-declaration"];
    expect(findings(docs)).toBe(0);
    // The control: the same superseded decision with no document declaring it is reported.
    const bare = join(work, "bare");
    mkdirSync(bare);
    writeFileSync(join(bare, "ADR-001.md"), CORPUS["ADR-001.md"]!);
    expect(findings(bare)).toBe(1);
  });
});
