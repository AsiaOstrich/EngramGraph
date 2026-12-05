// SPDX-License-Identifier: MIT
// implements XSPEC-544 (R3)
import { it, expect } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { extractProject } from "../src/code-graph/extractor.js";
import type { ProjectFile } from "../src/code-graph/types.js";

/**
 * XSPEC-544 R3: a file that is not a test file reads exactly as it did before the extractor gave a test file's anonymous
 * callbacks a node. This is the regression comparison: the nodes and the call edges of a fixed set of sources, written
 * under NON-test paths, against `fixtures/xspec544-non-test-golden.json`, which was written by the extractor as it was
 * BEFORE that change (a clean checkout of the commit before it, with this test run under `A544_WRITE_GOLDEN=1`).
 * Nothing in the golden file was produced by the code under test.
 *
 * The sources are the awkward ones on purpose: code written like a test (`describe` / `it` / hooks) in files whose
 * path says it is not one, in every JavaScript-family extension, plus anonymous callbacks of every other kind (route
 * handlers, array callbacks, effects), and the test files of other languages. If the "only test files" condition is
 * removed from the extractor, the first group gains nodes and this comparison goes red.
 *
 * To regenerate (only ever on the code BEFORE a deliberate change to non-test extraction):
 *   A544_WRITE_GOLDEN=1 npx vitest run test/xspec544-non-test-unchanged.test.ts
 */

const GOLDEN = join(__dirname, "fixtures", "xspec544-non-test-golden.json");

const FILES: ProjectFile[] = [
  {
    path: "src/helper.ts",
    source: [
      "export function helper(): number { return 1; }",
      "export function handler(): void {}",
      "export function other(n: number): number { return n; }",
      "export function boot(): void {}",
      "",
    ].join("\n"),
  },
  {
    // test-shaped code in a source file: the path says it is not a test file
    path: "src/suite.ts",
    source: [
      'describe("looks like a suite", () => {',
      "  beforeEach(() => { boot(); });",
      '  it("x", () => { helper(); });',
      '  it.each([1, 2])("t %s", (n) => { other(n); });',
      "  function named() { handler(); }",
      "});",
      "const registered = () => { helper(); };",
      "export function real() { registered(); describe('nested in real', () => { it('y', () => helper()); }); }",
      "",
    ].join("\n"),
  },
  {
    path: "lib/tester.js",
    source: [
      'it("x", function () { helper(); });',
      'test.only("y", () => { handler(); });',
      'before(function () { boot(); });',
      "module.exports = { run() { other(1); } };",
      "",
    ].join("\n"),
  },
  {
    path: "src/widget.tsx",
    source: [
      "export function Widget() {",
      "  useEffect(() => { helper(); }, []);",
      "  return <button onClick={() => handler()}>x</button>;",
      "}",
      'describe("in a tsx file", () => { it("z", () => { boot(); }); });',
      "",
    ].join("\n"),
  },
  {
    path: "src/server.ts",
    source: [
      "export class Server {",
      "  start() { this.app.get('/', () => { handler(); }); [1, 2].forEach((n) => other(n)); }",
      "}",
      "export function mk() { return [1].map(() => helper()); }",
      "",
    ].join("\n"),
  },
  { path: "lib/runner.mjs", source: 'it("m", () => { helper(); });\nexport function go() { boot(); }\n' },
  // the test files of other languages: read as before
  { path: "src/helper.py", source: "def helper_py():\n    return 1\n" },
  { path: "tests/test_sample.py", source: "def test_x():\n    helper_py()\n\ndef test_y():\n    test_x()\n" },
  { path: "src/thing.rb", source: "def thing\n  1\nend\n" },
  { path: "spec/thing_spec.rb", source: 'describe "thing" do\n  it "works" do\n    thing()\n  end\nend\n' },
];

/** The nodes and edges as plain, sorted data: what "node and call edge for node" is compared on. */
function dump(): { nodes: unknown[]; edges: unknown[]; counts: Record<string, number> } {
  const r = extractProject(FILES);
  const nodes = r.fragment.nodes
    .map((n) => ({ label: n.label, id: n.id, properties: n.properties }))
    .sort((a, b) => (a.label + a.id < b.label + b.id ? -1 : a.label + a.id > b.label + b.id ? 1 : 0));
  const edges = r.fragment.edges
    .map((e) => ({ label: e.label, from: e.from, to: e.to, properties: (e as { properties?: unknown }).properties ?? null }))
    .sort((a, b) => {
      const ka = `${a.label} ${a.from} ${a.to}`;
      const kb = `${b.label} ${b.from} ${b.to}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  return { nodes, edges, counts: { functions: r.functions, calls: r.calls, ambiguous: r.ambiguous, unresolved: r.unresolved } };
}

it("XSPEC-544 R3: the nodes and the call edges of the same sources under non-test paths are the ones an earlier egr wrote, entry by entry", () => {
  const now = JSON.parse(JSON.stringify(dump())) as ReturnType<typeof dump>;
  if (process.env.A544_WRITE_GOLDEN === "1") {
    writeFileSync(GOLDEN, JSON.stringify(now, null, 2) + "\n");
    return;
  }
  expect(existsSync(GOLDEN), "golden file missing").toBe(true);
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as ReturnType<typeof dump>;
  expect(now.nodes).toEqual(golden.nodes);
  expect(now.edges).toEqual(golden.edges);
  expect(now.counts).toEqual(golden.counts);
  // the golden file is not empty: there are real call edges in it, so "equal" says something
  expect(golden.edges.filter((e) => (e as { label: string }).label === "CALLS").length).toBeGreaterThan(5);
});

it("XSPEC-544 R3: none of the test-shaped sources above produced a node named like a test block", () => {
  const ids = extractProject(FILES).fragment.nodes.map((n) => n.id);
  expect(ids.filter((id) => id.includes("#test@"))).toEqual([]);
});
