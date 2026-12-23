// SPDX-License-Identifier: MIT
// `egr impact ADR-001` on a graph that HOLDS ADR-001 used to say no spec with that id is in the graph. `impact` and
// `implementers` take a spec id; an id the graph holds as something else must be named for what it is.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

let built: BuiltEgr;
let work: string;
let db: string;

function egr(args: string[]) {
  const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", cwd: work, timeout: 110_000, env: { ...process.env, ENGRAM_DB: db } });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

async function mcp(name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], env: { ...process.env, ENGRAM_DB: db } as Record<string, string>, stderr: "ignore" }));
  try {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: res.isError === true, text: res.content.map((c) => c.text).join("\n") };
  } finally {
    await client.close();
  }
}

beforeAll(async () => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-kind-"));
  db = join(work, "graph.db");
  const docs = join(work, "docs");
  mkdirSync(docs);
  writeFileSync(join(docs, "ADR-001.md"), "---\nid: ADR-001\nimpacts: SPEC-1\n---\n# ADR-001\n");
  writeFileSync(join(docs, "SPEC-1.md"), "---\nid: SPEC-1\n---\n# SPEC-1\n");
  const r = egr(["index", docs, "--docs"]);
  expect(r.code, r.stderr).toBe(0);
  // The premise: the graph really holds ADR-001, as a Decision, and no Spec of that id.
  const conn = GraphConnection.open(db, { readOnly: true });
  try {
    expect(await conn.query("MATCH (n:Decision {id: 'ADR-001'}) RETURN n.id AS id")).toEqual([{ id: "ADR-001" }]);
    expect(await conn.query("MATCH (n:Spec {id: 'ADR-001'}) RETURN n.id AS id")).toEqual([]);
  } finally {
    await conn.close();
  }
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

const EXPECTED = (asker: string) =>
  `"ADR-001" is in the graph as a Decision node, not a Spec — \`${asker}\` takes a spec id. To see what is connected to it, run \`egr related ADR-001\`.`;

describe("an id that is in the graph but is not a spec", () => {
  it("[kind-impact-cli] `egr impact` says what it is and which command shows it; that command does", () => {
    const r = egr(["impact", "ADR-001"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain(EXPECTED("impact"));
    expect(r.stderr).not.toContain("no spec with id");
    const suggested = egr(["related", "ADR-001", "--json"]);
    expect(suggested.code, suggested.stderr).toBe(0);
    expect(JSON.parse(suggested.stdout).map((n: { id: string }) => n.id)).toContain("SPEC-1");
  }, 120_000);

  it("[kind-implementers-cli] `egr implementers` says the same", () => {
    const r = egr(["implementers", "ADR-001"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(EXPECTED("implementers"));
  });

  it("[kind-mcp] the MCP tools impact_analysis and implementers answer with the same error", async () => {
    for (const [tool, args] of [["impact_analysis", { nodeId: "ADR-001" }], ["implementers", { specId: "ADR-001" }]] as const) {
      const r = await mcp(tool, args);
      expect(r.isError, `${tool}: ${r.text}`).toBe(true);
      expect(r.text).toContain(EXPECTED(tool));
    }
  }, 120_000);

  it("[kind-controls] a spec is still answered, and an id the graph does not hold is still 'not in the graph'", async () => {
    const spec = egr(["impact", "SPEC-1"]);
    expect(spec.code, spec.stderr).toBe(0);
    expect(spec.stdout).toContain("ADR-001");
    const missing = egr(["impact", "ADR-999"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('no spec with id "ADR-999" is in the graph');
    const viaMcp = await mcp("implementers", { specId: "SPEC-999" });
    expect(viaMcp.isError).toBe(false);
    expect(JSON.parse(viaMcp.text).origin).toBeNull();
  }, 120_000);
});
