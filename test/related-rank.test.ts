import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `related` answers "what is connected to this?". What the seed is directly
 * connected to has to come before what merely sits nearby and is called from
 * everywhere: `checkout` calls `chargeCard` and `logIt`, and twenty other
 * functions call `logIt` too.
 */
let built: BuiltEgr;
let work: string;
let dbPath: string;

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-related-rank-"));
  dbPath = join(work, "graph.db");
  const proj = join(work, "proj");
  mkdirSync(proj);
  const jobs = Array.from({ length: 20 }, (_, i) => `export function job${i}() { return logIt("${i}"); }`);
  writeFileSync(
    join(proj, "shop.ts"),
    [
      "export function logIt(message: string) { return message; }",
      "export function chargeCard() { return 1; }",
      'export function checkout() { chargeCard(); return logIt("checkout"); }',
      ...jobs,
      "",
    ].join("\n"),
  );
  const r = spawnSync(process.execPath, [built.cli, "index", proj], { env: { ...process.env, ENGRAM_DB: dbPath }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
}, 120_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

interface Ranked {
  id: string;
  name: string;
  rank: number;
}

/** `chargeCard` before `logIt`, both listed. */
function expectDirectBeforePopular(nodes: Ranked[]): void {
  const names = nodes.map((n) => n.name);
  expect(names).toContain("chargeCard");
  expect(names).toContain("logIt");
  expect(names.indexOf("chargeCard"), JSON.stringify(nodes.slice(0, 6).map((n) => [n.name, n.rank]))).toBeLessThan(names.indexOf("logIt"));
}

describe("related puts what the seed is connected to before what is called from everywhere", () => {
  it("egr related lists chargeCard before logIt for checkout", () => {
    const r = spawnSync(process.execPath, [built.cli, "related", "shop.ts#checkout", "--limit", "50", "--json"], {
      env: { ...process.env, ENGRAM_DB: dbPath },
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expectDirectBeforePopular(JSON.parse(r.stdout) as Ranked[]);
  });

  it("the MCP related tool, on the stdio server that only reads the graph, lists chargeCard before logIt for checkout", async () => {
    const client = new Client({ name: "t", version: "0.0.0" });
    const env = { ...process.env, ENGRAM_DB: dbPath } as Record<string, string>;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [built.mcp], env, stderr: "ignore" }));
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "related");
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      const res = (await client.callTool({ name: "related", arguments: { seedId: "shop.ts#checkout", limit: 50 } })) as {
        content: Array<{ text: string }>;
        isError?: boolean;
      };
      expect(res.isError, res.content[0]!.text).not.toBe(true);
      expectDirectBeforePopular((JSON.parse(res.content[0]!.text) as { nodes: Ranked[] }).nodes);
    } finally {
      await client.close();
    }
  });

  it("egr related leaves the graph file byte for byte as it was, and runs while another process is reading it", async () => {
    const before = readFileSync(dbPath);
    const reader = GraphConnection.open(dbPath, { readOnly: true });
    try {
      const r = spawnSync(process.execPath, [built.cli, "related", "shop.ts#checkout", "--json"], {
        env: { ...process.env, ENGRAM_DB: dbPath },
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      expect((JSON.parse(r.stdout) as Ranked[])[0]?.name).toBe("chargeCard");
    } finally {
      await reader.close();
    }
    expect(readFileSync(dbPath).equals(before), "the graph file changed").toBe(true);
  });
});
