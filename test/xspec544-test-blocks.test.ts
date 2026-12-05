// SPDX-License-Identifier: MIT
// implements XSPEC-544 (R1, R2)
import { describe, it, expect } from "vitest";

import { extractProject } from "../src/code-graph/extractor.js";
import { collectTestBlocks, hasTestBlocks } from "../src/code-graph/test-blocks.js";
import type { GraphEdge, GraphNode } from "../src/graph-db/types.js";

/**
 * The anonymous callbacks of a JavaScript / TypeScript test file as functions of the graph (XSPEC-544 R1, R2): what
 * the extractor writes for them, read back from the nodes and the CALLS edges it returns. The CLI-level tests
 * (`xspec544-anon-test-callbacks.test.ts`) run the same thing from `egr index` to `egr affected-tests`; these pin the
 * rules one at a time (which calls make a block, what it is called, who a call belongs to).
 */

/** The fragment of one file plus a library file `src/lib.ts` that defines the functions the test calls. */
function extract(testPath: string, testSource: string): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const lib = ["x", "y", "z", "setup", "run", "helperTarget", "inner", "parseConfig"].map((n) => `export function ${n}() {}`).join("\n");
  const { fragment } = extractProject([
    { path: "src/lib.ts", source: lib },
    { path: testPath, source: testSource },
  ]);
  return { nodes: fragment.nodes, edges: fragment.edges };
}

/** Names of the Function nodes of one file. */
const namesIn = (nodes: GraphNode[], file: string): string[] =>
  nodes.filter((n) => n.label === "Function" && n.properties.file === file).map((n) => String(n.properties.name));

/** `caller name -> callee name` for the CALLS edges that go to `src/lib.ts`. */
function callsOf(nodes: GraphNode[], edges: GraphEdge[]): Array<[string, string]> {
  const name = new Map(nodes.filter((n) => n.label === "Function").map((n) => [n.id, String(n.properties.name)]));
  return edges
    .filter((e) => e.label === "CALLS")
    .map((e) => [name.get(e.from) ?? e.from, name.get(e.to) ?? e.to] as [string, string])
    .sort();
}

describe("XSPEC-544 R1: a test file's anonymous callbacks are functions", () => {
  it("names a block `<kind>: <title>`, `<kind>: <anonymous>@<line>` without a title, and links the calls inside it", () => {
    const src = [
      'import { describe, it, beforeEach } from "vitest";', // 1
      'describe("suite", () => {', // 2
      "  beforeEach(() => { setup(); });", // 3
      '  it("runs x", () => { x(); });', // 4
      "  it(`tpl title`, function () { y(); });", // 5
      "  const title = 'dyn';", // 6
      "  it(title, () => { z(); });", // 7
      "});", // 8
    ].join("\n");
    const { nodes, edges } = extract("a.test.ts", src);
    expect(namesIn(nodes, "a.test.ts").sort()).toEqual(
      ["beforeEach: <anonymous>@3", "describe: suite", "it: <anonymous>@7", "it: runs x", "it: tpl title"].sort(),
    );
    expect(callsOf(nodes, edges)).toEqual(
      [["beforeEach: <anonymous>@3", "setup"], ["it: <anonymous>@7", "z"], ["it: runs x", "x"], ["it: tpl title", "y"]].sort(),
    );
  });

  it("covers the modifiers, tables, mocha's hooks and function expressions; and nothing that only looks like one", () => {
    const src = [
      'it.only("only", () => x());', // 1
      'it.skip("skip", () => { y(); });', // 2
      'test.concurrent("conc", async () => { z(); });', // 3
      'it.each([1, 2])("each %s", (n) => { x(); });', // 4
      "it.each`a|b`('tag table', () => { y(); });", // 5
      'describe.skip.each([1])("both", () => { z(); });', // 6
      'it.runIf(true)("runif", () => { x(); });', // 7
      'before(function () { y(); });', // 8
      'after("named hook", function () { z(); });', // 9
      'context("ctx", () => { x(); });', // 10
      'specify("spec", () => { y(); });', // 11
      "// below: NOT blocks",
      'app.get("/", () => { x(); });', // 13
      "items.each(() => { y(); });", // 14
      'expect(() => z()).toThrow();', // 15
      'it("by reference", runCase);', // 16
      'it.unknown("modifier", () => { x(); });', // 17
    ].join("\n");
    const { nodes } = extract("b.test.ts", src);
    expect(namesIn(nodes, "b.test.ts").sort()).toEqual(
      [
        "it: only", "it: skip", "test: conc", "it: each %s", "it: tag table", "describe: both", "it: runif",
        "before: <anonymous>@8", "after: named hook", "context: ctx", "specify: spec",
      ].sort(),
    );
  });

  it("gives two callbacks that start on one line two ids, and a title with dots and spaces an id with neither", () => {
    const src = 'it("a. b", () => x()); it("a. b", () => y());\n';
    const { nodes } = extract("c.test.ts", src);
    const blocks = nodes.filter((n) => n.label === "Function" && n.properties.file === "c.test.ts");
    expect(blocks.map((n) => n.id)).toEqual(["c.test.ts#test@1:12", "c.test.ts#test@1:35"]);
    expect(new Set(blocks.map((n) => n.id)).size).toBe(2);
    for (const b of blocks) expect(b.id.slice("c.test.ts#".length)).not.toMatch(/[ .]/);
  });

  it("a block is never the target of a call, even when its name is the name of a real function", () => {
    // `describe("parseConfig", ...)` is the commonest title there is; a node named `parseConfig` would take the calls
    // to the real `parseConfig` (and show up as a second definition of it).
    const src = ['describe("parseConfig", () => { it("x", () => { parseConfig(); }); });'].join("\n");
    const { nodes, edges } = extract("d.test.ts", src);
    expect(namesIn(nodes, "d.test.ts")).not.toContain("parseConfig");
    expect(callsOf(nodes, edges)).toEqual([["it: x", "parseConfig"]]);
    // and the real function is the only node of that name in the whole fragment
    expect(nodes.filter((n) => n.label === "Function" && n.properties.name === "parseConfig")).toHaveLength(1);
  });

  it("records the call's first and last line as the block's range, and puts every block under the file's Module (DEFINES)", () => {
    const src = ['describe("s", () => {', '  it("multi",', "    () => {", "      x();", "    },", "  );", "});"].join("\n");
    const { nodes, edges } = extract("e.test.ts", src);
    const multi = nodes.find((n) => n.properties.name === "it: multi")!;
    expect([multi.properties.start_line, multi.properties.end_line]).toEqual([2, 6]);
    const defines = edges.filter((e) => e.label === "DEFINES" && e.from === "e.test.ts").map((e) => e.to);
    expect(defines).toContain(multi.id);
  });
});

describe("XSPEC-544 R2: nesting, hooks and named functions", () => {
  const src = [
    'describe("outer", () => {', // 1
    "  beforeEach(() => { setup(); });", // 2
    '  it("direct", () => { run(); });', // 3
    '  describe("inner", () => {', // 4
    '    it("deep", () => { x(); });', // 5
    "  });", // 6
    '  it("named", () => {', // 7
    "    function inner() { helperTarget(); }", // 8
    "    inner();", // 9
    "  });", // 10
    "  function sharedHelper() { y(); }", // 11
    "});", // 12
  ].join("\n");

  it("a call belongs to the innermost block around it; a hook is a block of its own; a named function keeps its own calls", () => {
    const { nodes, edges } = extract("f.test.ts", src);
    expect(callsOf(nodes, edges)).toEqual(
      [
        ["beforeEach: <anonymous>@2", "setup"],
        ["it: direct", "run"],
        ["it: deep", "x"],
        ["inner", "helperTarget"],
        ["it: named", "inner"],
        ["sharedHelper", "y"],
      ].sort(),
    );
    // the enclosing describes make no call of their own here: they are not callers of what their `it`s call
    const describeCalls = callsOf(nodes, edges).filter(([from]) => from.startsWith("describe:"));
    expect(describeCalls).toEqual([]);
  });

  it("a named function inside a block keeps the id it had before (the block does not become a scope of it)", () => {
    const { nodes } = extract("f.test.ts", src);
    const ids = nodes.filter((n) => n.label === "Function" && n.properties.file === "f.test.ts" && ["inner", "sharedHelper"].includes(String(n.properties.name))).map((n) => n.id).sort();
    expect(ids).toEqual(["f.test.ts#inner", "f.test.ts#sharedHelper"]);
  });
});

describe("XSPEC-544 R1/R3: only JavaScript-family files that are test files", () => {
  const callbackSource = 'it("x", () => { x(); });\n';

  it("a test file of another language is read as before (a Python test file, an RSpec block)", () => {
    const py = extractProject([{ path: "src/lib.ts", source: "export function x() {}" }, { path: "tests/test_a.py", source: "def test_a():\n    x()\n" }]);
    expect(py.fragment.nodes.filter((n) => n.label === "Function").map((n) => n.id).sort()).toEqual(["src/lib.ts#x", "tests/test_a.py#test_a"]);
    const rb = extractProject([{ path: "src/lib.ts", source: "export function x() {}" }, { path: "spec/a_spec.rb", source: 'it "x" do\n  x()\nend\n' }]);
    expect(rb.fragment.nodes.filter((n) => n.label === "Function").map((n) => n.id)).toEqual(["src/lib.ts#x"]);
  });

  it("a file that is not a test file by its path gets no blocks, in every JavaScript-family extension", () => {
    for (const path of ["src/a.ts", "src/a.tsx", "src/a.js", "src/a.jsx", "lib/a.mjs", "lib/a.cjs", "helpers/testing-utils.ts"]) {
      const { nodes } = extractProject([{ path, source: callbackSource }]).fragment;
      expect(nodes.filter((n) => n.label === "Function"), path).toEqual([]);
    }
  });

  it("every JavaScript-family test-file shape gets them (.test, .spec, test/ and __tests__/ directories, tsx, jsx, mjs)", () => {
    for (const path of ["a.test.ts", "a.spec.tsx", "a.test.js", "test/a.jsx", "src/__tests__/a.ts", "tests/unit/a.mjs", "a.spec.cjs"]) {
      const { nodes } = extractProject([{ path, source: callbackSource }]).fragment;
      expect(nodes.filter((n) => n.label === "Function").map((n) => n.properties.name), path).toEqual(["it: x"]);
    }
  });

  it("hasTestBlocks is true for exactly the JavaScript family", () => {
    expect(["javascript", "typescript", "tsx"].every((l) => hasTestBlocks(l as never))).toBe(true);
    expect(["python", "ruby", "go", "java", "dart", "csharp"].some((l) => hasTestBlocks(l as never))).toBe(false);
  });

  it("collectTestBlocks on a bare tree reads the same rules (a block list in document order)", async () => {
    const { parserFor } = await import("../src/code-graph/extractor.js");
    const tree = parserFor("typescript").parse('describe("d", () => { it("i", () => {}); });');
    const blocks = collectTestBlocks(tree.rootNode, "z.test.ts");
    expect(blocks.map((b) => b.name)).toEqual(["describe: d", "it: i"]);
    expect(blocks.every((b) => b.nested === false)).toBe(true);
  });
});
