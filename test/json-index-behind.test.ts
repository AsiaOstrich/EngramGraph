import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * A graph that is behind its files said so in the text output only. A script or an agent that reads `--json` got the
 * old answer and nothing else. The array on stdout cannot carry a statement about itself, so the warning goes to
 * stderr, for every query command that prints it as text.
 */
let built: BuiltEgr;
let work: string;
let proj: string;

function egr(argv: string[]) {
  const r = spawnSync(process.execPath, [built.cli, ...argv], {
    encoding: "utf8",
    env: { ...process.env, ENGRAM_DB: join(work, "graph.db") },
    cwd: work,
    timeout: 120_000,
  });
  if (r.status !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
  return r;
}

const QUERIES: string[][] = [
  ["callers", "target"],
  ["callees", "one"],
  ["implementers", "SPEC-1"],
  ["implemented-by", "one.ts"],
];
const fresh = new Map<string, { stdout: string; stderr: string }>();

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-json-behind-"));
  proj = join(work, "proj");
  mkdirSync(proj);
  writeFileSync(join(proj, "target.ts"), "export function target() { return 1; }\n");
  writeFileSync(join(proj, "one.ts"), '// @implements SPEC-1\nimport { target } from "./target.js";\nexport function one() { return target(); }\n');
  writeFileSync(join(proj, "gone.ts"), 'import { target } from "./target.js";\nexport function gone() { return target(); }\n');
  egr(["index", proj]);
  for (const q of QUERIES) fresh.set(q[0]!, egr([...q, "--json"]));
  // After the index: one file changed, one deleted.
  writeFileSync(join(proj, "one.ts"), '// @implements SPEC-1\nimport { target } from "./target.js";\nexport function one() { return target() + 1; }\nexport function two() { return target(); }\n');
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(proj, "one.ts"), later, later);
  rmSync(join(proj, "gone.ts"));
}, 180_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("a query with --json says on stderr that the index is behind", () => {
  for (const q of QUERIES) {
    it(`egr ${q.join(" ")} --json [json-index-behind-${q[0]}]`, () => {
      // Control: on a graph that is up to date there is nothing to say.
      expect(fresh.get(q[0]!)!.stderr).toBe("");
      const r = egr([...q, "--json"]);
      expect(r.stderr).toMatch(/^egr: ⚠ index is behind: 2 file\(s\) changed/);
      expect(r.stdout).toBe(fresh.get(q[0]!)!.stdout); // stdout is the same JSON as before
      expect(() => JSON.parse(r.stdout) as unknown).not.toThrow();
      expect(egr(q).stderr).toBe(""); // the text output already carries it; not said twice
      expect(egr(q).stdout).toContain("⚠ index is behind: 2 file(s) changed");
    });
  }
});
