import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `egr god-nodes` uses the rule `explore` uses for names that say nothing about a project: a function with a generic
 * name, or one in a build/tool file, keeps a tenth of its rank, is still listed, and says why.
 *
 * Test code is pushed down too: `explore` leaves it out, and a helper every test calls is not what a project is about.
 *
 * The fixture's plain PageRank order starts `get`, `bundleAll` (in `scripts/`) and `makeFixture` (in `test/`), then
 * `chargeCard`, `sendReceipt`: the three that are pushed down hold exactly the first three places, so a list of two that is cut before it is pushed down cannot
 * contain either of the two real ones.
 */
let built: BuiltEgr;
let work: string;
let db: string;

function egr(argv: string[]) {
  return spawnSync(process.execPath, [built.cli, ...argv], {
    encoding: "utf8",
    env: { ...process.env, ENGRAM_DB: db },
    cwd: work,
    timeout: 120_000,
  });
}

interface Row {
  id: string;
  label: string;
  name: string;
  rank: number;
  noise?: string;
}

function godNodesJson(limit: number): Row[] {
  const r = egr(["god-nodes", "--limit", String(limit), "--json"]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Row[];
}

/** `count` functions named `<prefix>1`… that each call `callee`. */
const callers = (prefix: string, count: number, callee: string): string[] =>
  Array.from({ length: count }, (_, i) => `export function ${prefix}${i + 1}() { return ${callee}(); }`);

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-god-nodes-generic-"));
  const proj = join(work, "proj");
  mkdirSync(join(proj, "scripts"), { recursive: true });
  writeFileSync(
    join(proj, "shop.ts"),
    [
      "export function get() { return 1; }",
      "export function chargeCard() { return 2; }",
      "export function sendReceipt() { return 3; }",
      ...callers("alpha", 6, "get"),
      ...callers("bravo", 4, "chargeCard"),
      ...callers("carol", 2, "sendReceipt"),
      "",
    ].join("\n"),
  );
  writeFileSync(join(proj, "scripts", "pack.ts"), ["export function bundleAll() { return 4; }", ...callers("delta", 5, "bundleAll"), ""].join("\n"));
  db = join(work, "graph.db");
  mkdirSync(join(proj, "test"), { recursive: true });
  writeFileSync(join(proj, "test", "helpers.test.ts"), ["export function makeFixture() { return 5; }", ...callers("echo", 5, "makeFixture"), ""].join("\n"));
  const r = egr(["index", proj]);
  if (r.status !== 0) throw new Error(r.stderr);
}, 180_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("egr god-nodes puts generic names, build files and test code last", () => {
  it("pushes them down before the list is cut, so a short list holds the next names [god-nodes-generic-before-cut]", () => {
    expect(godNodesJson(2).map((n) => n.name)).toEqual(["chargeCard", "sendReceipt"]);
  });

  it("still lists every node, says why one was pushed down, and stays ordered by rank [god-nodes-generic-reason]", () => {
    const all = godNodesJson(1000);
    const byName = new Map(all.map((n) => [n.name, n]));

    // 27 functions and 3 modules: nothing is hidden.
    expect(all).toHaveLength(30);
    expect(byName.get("makeFixture")?.noise).toBe("test-code");
    expect(byName.get("get")?.noise).toBe("generic-name");
    expect(byName.get("bundleAll")?.noise).toBe("build-tooling");
    expect(all.filter((n) => n.noise !== undefined).map((n) => n.name).sort()).toEqual(["bundleAll", "delta1", "delta2", "delta3", "delta4", "delta5", "echo1", "echo2", "echo3", "echo4", "echo5", "get", "makeFixture"]);
    expect(all.map((n) => n.rank)).toEqual(all.map((n) => n.rank).sort((a, b) => b - a));
    expect(byName.get("get")!.rank).toBeLessThan(byName.get("sendReceipt")!.rank);
  });

  it("marks the reason in the text output [god-nodes-generic-text]", () => {
    const r = egr(["god-nodes", "--limit", "1000"]);
    expect(r.status, r.stderr).toBe(0);
    const line = (name: string) => r.stdout.split("\n").find((l) => l.startsWith(`  ${name} (`));
    expect(line("get")).toContain("pushed down: generic-name");
    expect(line("bundleAll")).toContain("pushed down: build-tooling");
    expect(line("makeFixture")).toContain("pushed down: test-code");
    expect(line("chargeCard")).not.toContain("pushed down");
  });
});
