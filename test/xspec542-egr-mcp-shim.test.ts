// SPDX-License-Identifier: MIT
// implements XSPEC-542 (egr-mcp alias package)
import { it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `shim/egr-mcp/` is the package that owns the name `egr-mcp` on npm: it only starts engramgraph's MCP stdio server.
 * It is not part of the main package, so this test installs it the way npm would, by hand:
 *
 *   <tmp>/node_modules/engramgraph/   the entry `src/index.ts`, built from the CURRENT source (inside the repository, so
 *                                     ryugraph, tree-sitter and the MCP SDK resolve from the repository's node_modules)
 *   <tmp>/egr-mcp/                    the shim's own index.js and package.json, copied unchanged
 *
 * then runs `node <tmp>/egr-mcp/index.js` and speaks MCP to it: `initialize` (server name and version) and `tools/list`.
 * The tool list is compared with the one the repository's own `egr-mcp` bin gives.
 */

let built: BuiltEgr;
let tmp: string;
let work: string;

beforeAll(() => {
  built = buildEgr();
  tmp = mkdtempSync(join(REPO_ROOT, "dist-test-shim-"));
  const lib = join(tmp, "node_modules", "engramgraph");
  mkdirSync(lib, { recursive: true });
  execFileSync(
    process.execPath,
    [join(REPO_ROOT, "node_modules", "tsup", "dist", "cli-default.js"), "src/index.ts", "--no-config", "--format", "esm", "--target", "node22", "--shims", "--out-dir", lib.slice(REPO_ROOT.length + 1)],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 },
  );
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name: "engramgraph", version: "0.0.0-test", type: "module", exports: { ".": "./index.js" } }));
  mkdirSync(join(tmp, "egr-mcp"));
  for (const f of ["index.js", "package.json"]) copyFileSync(join(REPO_ROOT, "shim", "egr-mcp", f), join(tmp, "egr-mcp", f));
  work = mkdtempSync(join(tmpdir(), "egr-shim-"));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  if (work) rmSync(work, { recursive: true, force: true });
});

async function ask(entry: string): Promise<{ server: { name: string; version: string } | undefined; tools: string[] }> {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: { ...(process.env as Record<string, string>), ENGRAM_DB: join(work, "none.db") },
      cwd: work,
      stderr: "ignore",
    }),
  );
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    return { server: client.getServerVersion(), tools };
  } finally {
    await client.close();
  }
}

it("the egr-mcp alias starts engramgraph's MCP server: initialize names it, tools/list gives the same tools as the egr-mcp bin", async () => {
  const viaShim = await ask(join(tmp, "egr-mcp", "index.js"));
  expect(viaShim.server?.name).toBe("engramgraph");
  expect(viaShim.server?.version).toMatch(/^\d+\.\d+\.\d+/);
  expect(viaShim.tools).toEqual(expect.arrayContaining(["call_chain", "explore", "cochange", "doctor"]));
  expect(viaShim.tools.length).toBeGreaterThanOrEqual(11);
  const viaBin = await ask(built.mcp);
  expect(viaShim.tools).toEqual(viaBin.tools);
}, 90_000);

it("the shim package is what npm will publish under the name egr-mcp: MIT, one bin, engramgraph as its only dependency, and a README that says it is an alias", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "shim", "egr-mcp", "package.json"), "utf8"));
  expect(pkg.name).toBe("egr-mcp");
  expect(pkg.license).toBe("MIT");
  expect(pkg.bin).toEqual({ "egr-mcp": "index.js" });
  expect(Object.keys(pkg.dependencies)).toEqual(["engramgraph"]);
  expect(pkg.files).toEqual(["index.js", "README.md", "LICENSE"]);
  expect(existsSync(join(REPO_ROOT, "shim", "egr-mcp", "LICENSE"))).toBe(true);
  expect(readFileSync(join(REPO_ROOT, "shim", "egr-mcp", "LICENSE"), "utf8")).toBe(readFileSync(join(REPO_ROOT, "LICENSE"), "utf8"));
  const readme = readFileSync(join(REPO_ROOT, "shim", "egr-mcp", "README.md"), "utf8");
  expect(readme).toContain("only an alias");
  expect(readme).toContain("npx -y -p engramgraph egr-mcp");
  // the main package does not carry it
  const main = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  expect(main.files.some((f: string) => f.startsWith("shim"))).toBe(false);
});
