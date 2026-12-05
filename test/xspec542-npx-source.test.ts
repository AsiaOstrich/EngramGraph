// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R1 security)
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { MCP_ENTRY } from "../src/cli/agent-setup.js";

/**
 * `egr-mcp` is a command of the `engramgraph` package, not a package on the npm registry. A bare `npx egr-mcp` makes npx look
 * that name up on the registry when egr is not installed, so whoever registers it runs code on the user's machine
 * (dependency confusion). Everything that tells a user or a config file to run it must say where the command comes from:
 * `npx -y -p engramgraph egr-mcp`.
 */

const ROOT = join(__dirname, "..");

function markdown(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === ".git" || name === "coverage" || name.startsWith("dist-test-")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) markdown(p, out);
    else if (name.endsWith(".md")) out.push(p);
  }
  return out;
}

describe("npx egr-mcp always names its package (dependency confusion)", () => {
  it("the MCP entry `egr setup` writes is npx with -p engramgraph before egr-mcp", () => {
    expect(MCP_ENTRY.command).toBe("npx");
    const args = MCP_ENTRY.args as string[];
    expect(args.indexOf("-p")).toBeGreaterThanOrEqual(0);
    expect(args[args.indexOf("-p") + 1]).toBe("engramgraph");
    expect(args.indexOf("egr-mcp")).toBeGreaterThan(args.indexOf("engramgraph"));
  });

  it("no README, doc or translation tells anyone to run `npx egr-mcp` without `-p engramgraph`, and none puts egr-mcp alone in a config's args", () => {
    const files = markdown(ROOT);
    expect(files.length).toBeGreaterThan(8); // the walk found the READMEs, docs/ and both locales
    const offenders: string[] = [];
    let good = 0;
    for (const f of files) {
      const lines = readFileSync(f, "utf8").split("\n");
      lines.forEach((line, i) => {
        const where = `${relative(ROOT, f)}:${i + 1}: ${line.trim()}`;
        for (const m of line.matchAll(/npx\s+((?:-\S+\s+(?:engramgraph\s+)?)*)egr-mcp/g)) {
          if (/-p\s+engramgraph\s/.test(m[0] + " ") || /--package[= ]engramgraph\s/.test(m[0] + " ")) good++;
          else offenders.push(where);
        }
        if (/"args":\s*\[\s*"egr-mcp"/.test(line)) offenders.push(where);
      });
    }
    expect(offenders).toEqual([]);
    expect(good).toBeGreaterThanOrEqual(8); // the scan saw the documented commands, so "no offender" is not "nothing scanned"
  });

  it("--help and the doctor text say it the same way (the strings are in the CLI source)", () => {
    for (const rel of ["src/cli/index.ts"]) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(src).toContain("claude mcp add egr -- npx -y -p engramgraph egr-mcp");
      expect(src).not.toMatch(/npx egr-mcp/);
    }
  });
});
