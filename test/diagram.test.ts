// SPDX-License-Identifier: MIT
// implements EGR-SPEC-001
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * `egr diagram` draws the calls between directories, and says for each arrow whether an import backs it. Every test
 * here goes in through the built `egr index` and `egr diagram` and reads what was printed.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-diagram-");
});
afterAll(() => egr?.cleanup());

interface Edge {
  from: string;
  to: string;
  functionPairs: number;
  importEvidence: string;
  evidenceCounts: Record<string, number>;
  basisTotal: number;
  basis: Array<Record<string, unknown>>;
}
interface Json {
  nodes: Array<{ directory: string }>;
  edges: Edge[];
  omitted: { testFiles: number; testCalls: number; nodesOverLimit: string[]; callsOutsidePath: number };
  incomplete: { unlinkedCallSites: { ambiguous: number; outsideFunctions: number; recorded: boolean }; filesFailed: number; filesPartial: number };
}

function run(p: EgrProject, ...args: string[]): { stdout: string; stderr: string } {
  const r = p.egr("diagram", ...args);
  expect(r.status, r.stderr).toBe(0);
  return { stdout: r.stdout, stderr: r.stderr };
}
const json = (p: EgrProject, ...args: string[]): Json => JSON.parse(run(p, "--json", ...args).stdout) as Json;
/** `from>to` -> the evidence of the arrow. */
const arrows = (j: Json): Record<string, string> => Object.fromEntries(j.edges.map((e) => [`${e.from}>${e.to}`, e.importEvidence]));

/** The arrow lines of the Mermaid text, as `from> to [line style] label`, with node ids replaced by their labels. */
function drawn(text: string): string[] {
  const label = new Map<string, string>();
  for (const m of text.matchAll(/^ {2}(n\d+)\["(.*)"\]$/gm)) label.set(m[1]!, m[2]!);
  return [...text.matchAll(/^ {2}(n\d+) (-->|-\.->)\|"(.*)"\| (n\d+)$/gm)].map((m) => `${label.get(m[1]!)} ${m[2]} ${label.get(m[4]!)} : ${m[3]}`);
}

/** Every line of the output is one of these: nothing from a directory name can add a line of another kind. */
const MERMAID_LINE = /^(%% [^{].*|flowchart LR| {2}n\d+\["[^"\[\]<>`]*(?:[\[\]][^"<>`]*)*"\]| {2}n\d+ (?:-->|-\.->)\|"[^"|]*"\| n\d+| {2}empty\["[^"]*"\])$/;

const TWO = {
  "src/a/x.ts": 'import { fromB } from "../b/y";\nexport function inA() { return fromB(); }\n',
  "src/b/y.ts": "export function fromB() { return 1; }\n",
};

describe("egr diagram draws the calls between directories", () => {
  it("one arrow from the caller's directory to the callee's, none back [diagram-arrow]", () => {
    const p = egr.indexed(TWO);
    const { stdout, stderr } = run(p);
    expect(drawn(stdout)).toEqual(["src/a --> src/b : 1"]);
    expect(stdout.split("\n")).toContain("flowchart LR");
    expect(stdout).toContain("%% nodes: 2");
    expect(stdout).toContain("%% arrows: 1");
    expect(stderr).toBe("");
    const j = json(p);
    expect(j.edges).toHaveLength(1);
    expect(j.edges[0]).toMatchObject({ from: "src/a", to: "src/b", functionPairs: 1, importEvidence: "yes", basisTotal: 1 });
    expect(j.edges[0]!.basis[0]).toEqual({
      callerFunction: "inA",
      callerFile: "src/a/x.ts",
      callerDefinitionLine: 2,
      calleeFunction: "fromB",
      calleeFile: "src/b/y.ts",
      calleeDefinitionLine: 1,
      importEvidence: "yes",
    });
  });

  it("leaves test code out and says so; --include-tests draws it [diagram-tests]", () => {
    const p = egr.indexed({
      "src/b/y.ts": "export function fromB() { return 1; }\n",
      "test/one.test.ts": 'import { fromB } from "../src/b/y";\nexport function check() { return fromB(); }\n',
    });
    const plain = run(p);
    expect(drawn(plain.stdout)).toEqual([]);
    expect(plain.stdout).not.toMatch(/\["test"\]/);
    expect(plain.stdout).toContain("%% test code left out: 1 file(s), 1 call(s) (--include-tests draws them)");
    expect(json(p).omitted).toMatchObject({ testFiles: 1, testCalls: 1 });
    const all = run(p, "--include-tests");
    expect(drawn(all.stdout)).toEqual(["test --> src/b : 1"]);
    expect(all.stdout).not.toContain("test code left out");
  });

  it("prints the same bytes twice [diagram-stable]", () => {
    const p = egr.indexed(TWO);
    expect(run(p).stdout).toBe(run(p).stdout);
    expect(run(p, "--json").stdout).toBe(run(p, "--json").stdout);
  });

  it("escapes directory names so that each line stays one Mermaid statement [diagram-escape]", () => {
    const win = process.platform === "win32";
    // Windows takes neither a double quote nor < > in a name
    const odd = win ? ["with space", "br[ack]et", "中文", "ha#sh", "pc%%{x}", "back`tick", "do$$llar", "am&p"] : ["with space", 'qu"ote', "br[ack]et", "中文", "ha#sh", "pc%%{x}", "back`tick", "do$$llar", "a<b>"];
    const files: Record<string, string> = { "lib/y.ts": "export function fromLib() { return 1; }\n" };
    odd.forEach((name, i) => {
      files[`${name}/x.ts`] = `import { fromLib } from "../lib/y";\nexport function f${i}() { return fromLib(); }\n`;
    });
    const { stdout } = run(egr.indexed(files));
    for (const line of stdout.trimEnd().split("\n")) expect(line).toMatch(MERMAID_LINE);
    const labels = [...stdout.matchAll(/^ {2}n\d+\["(.*)"\]$/gm)].map((m) => m[1]);
    for (const expected of ["with space", "br[ack]et", "中文", "ha#35;sh", "pc#37;#37;{x}", "back#96;tick", "do#36;#36;llar"]) expect(labels).toContain(expected);
    expect(labels).toContain(win ? "am#amp;p" : "qu#quot;ote");
    if (!win) expect(labels).toContain("a#lt;b#gt;");
  });

  it("--depth takes that many directory levels, counted below --path [diagram-depth]", () => {
    const p = egr.indexed({
      "src/a/deep/x.ts": 'import { fromB } from "../../b/y";\nexport function inA() { return fromB(); }\n',
      "src/b/y.ts": "export function fromB() { return 1; }\n",
      "other/z.ts": 'import { fromB } from "../src/b/y";\nexport function z() { return fromB(); }\n',
    });
    expect(drawn(run(p, "--depth", "1").stdout)).toEqual(["other --> src : 1"]);
    expect(drawn(run(p, "--depth", "3").stdout)).toContain("src/a/deep --> src/b : 1");
    const under = run(p, "--path", "src", "--depth", "1").stdout;
    expect(drawn(under)).toEqual(["src/a --> src/b : 1"]);
    expect(under).toContain("%% calls with one end outside --path, not drawn: 1");
    expect(json(p, "--path", "src").omitted.callsOutsidePath).toBe(1);
    // a path written the Windows way names the same directory
    expect(drawn(run(p, "--path", ".\\src\\", "--depth", "1").stdout)).toEqual(["src/a --> src/b : 1"]);
    const none = p.egr("diagram", "--path", "nope");
    expect(none.status).toBe(1);
    expect(none.stderr).toContain('no indexed file is under "nope"');
    const bad = p.egr("diagram", "--depth", "0");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("--depth must be a positive integer");
  });

  it("does not draw what --exclude kept out of the graph [diagram-exclude]", () => {
    const p = egr.project({ ...TWO, "gen/g.ts": 'import { fromB } from "../src/b/y";\nexport function g() { return fromB(); }\n' });
    p.index("--exclude", "gen/");
    expect(drawn(run(p).stdout)).toEqual(["src/a --> src/b : 1"]);
  });
});

describe("egr diagram says what backs each arrow", () => {
  it("solid with an import, dotted when the name is all there is [diagram-evidence]", () => {
    const p = egr.indexed({
      ...TWO,
      "src/c/z.ts": "export function inC() { return fromB(); }\n",
    });
    expect(drawn(run(p).stdout)).toEqual(["src/a --> src/b : 1", "src/c -.-> src/b : 1, no import"]);
    expect(arrows(json(p))).toEqual({ "src/a>src/b": "yes", "src/c>src/b": "no" });
  });

  it("an arrow with one imported pair among several says how many, and lists them first [diagram-partial]", () => {
    const p = egr.indexed({
      "src/a/x.ts": 'import { fromB } from "../b/y";\nexport function zz() { return fromB(); }\n',
      "src/a/n1.ts": "export function a1() { return fromB(); }\n",
      "src/a/n2.ts": "export function a2() { return fromB(); }\n",
      "src/a/n3.ts": "export function a3() { return fromB(); }\n",
      "src/b/y.ts": "export function fromB() { return 1; }\n",
    });
    expect(drawn(run(p).stdout)).toEqual(["src/a --> src/b : 4, 1 with import"]);
    const [e] = json(p).edges;
    expect(e).toMatchObject({ functionPairs: 4, basisTotal: 4, evidenceCounts: { yes: 1, no: 3 } });
    expect(e!.basis).toHaveLength(3);
    expect(e!.basis[0]).toMatchObject({ callerFunction: "zz", importEvidence: "yes" });
  });

  it("follows a re-export to the file imported, and only to that one [diagram-barrel]", () => {
    const p = egr.indexed({
      "src/lib/one/a.ts": "export function alpha() { return 1; }\n",
      "src/lib/two/b.ts": "export function beta() { return 1; }\n",
      "src/lib/index.ts": 'export * from "./one/a";\nexport * from "./two/b";\n',
      // imports `alpha` through the barrel, and calls `beta` without importing it
      "src/app/x.ts": 'import { alpha } from "../lib";\nexport function run() { alpha(); beta(); }\n',
      // the whole barrel in hand
      "src/all/y.ts": 'import * as lib from "../lib";\nexport function all() { lib.beta(); }\n',
    });
    expect(arrows(json(p, "--depth", "3"))).toEqual({
      "src/app>src/lib/one": "yes",
      "src/app>src/lib/two": "no",
      "src/all>src/lib/two": "yes",
    });
  });

  it("a path alias is a possibility, not an import [diagram-alias]", () => {
    const p = egr.indexed({
      "src/web/page.ts": 'import { fmt } from "@/shared/fmt";\nexport function page() { return fmt(); }\n',
      "src/shared/fmt.ts": "export function fmt() { return 1; }\n",
    });
    expect(drawn(run(p).stdout)).toEqual(["src/web -.-> src/shared : 1, import possible"]);
    expect(arrows(json(p))).toEqual({ "src/web>src/shared": "possible" });
  });

  it("reads Python imports: from, a dotted module, through __init__ [diagram-python]", () => {
    const p = egr.indexed({
      "lib/__init__.py": "",
      "lib/util.py": "def helper():\n    return 1\n",
      "deep/__init__.py": "",
      "deep/mod.py": "def inner():\n    return 1\n",
      "pkg/__init__.py": "from .impl.core import exposed\n",
      "pkg/impl/__init__.py": "",
      "pkg/impl/core.py": "def exposed():\n    return 1\n",
      "one/a.py": "from lib.util import helper\n\n\ndef a():\n    return helper()\n",
      "two/b.py": "import deep.mod\n\n\ndef b():\n    return deep.mod.inner()\n",
      "three/c.py": "from pkg import exposed\n\n\ndef c():\n    return exposed()\n",
      "four/d.py": "def d():\n    return helper()\n",
    });
    expect(arrows(json(p, "--depth", "3"))).toEqual({
      "one>lib": "yes",
      "two>deep": "yes",
      "three>pkg/impl": "yes",
      "four>lib": "no",
    });
  });

  it("is not applicable where the language needs no import, never 'no import' [diagram-na]", () => {
    const p = egr.indexed({
      "go/a/a.go": "package a\n\nfunc Caller() int { return Callee() }\n",
      "go/b/b.go": "package b\n\nfunc Callee() int { return 1 }\n",
    });
    expect(drawn(run(p).stdout)).toEqual(["go/a -.-> go/b : 1, import n/a"]);
    expect(arrows(json(p))).toEqual({ "go/a>go/b": "not-applicable" });
  });

  it("takes a C include that names the file as the import [diagram-include]", () => {
    const p = egr.indexed({
      "app/main.c": '#include "../inc/util.h"\nint main(void) { return twice(1) + other(1); }\n',
      "inc/util.h": "static inline int twice(int a) { return a * 2; }\nint other(int a);\n",
      "impl/util.c": "int other(int a) { return a; }\n",
    });
    expect(arrows(json(p))).toEqual({ "app>inc": "yes", "app>impl": "not-applicable" });
  });

  it("follows the imports through --incremental: taken out, then put back [diagram-incremental]", () => {
    const p = egr.indexed(TWO);
    p.put("src/a/x.ts", "export function inA() { return fromB(); }\n");
    p.index("--incremental");
    expect(arrows(json(p))).toEqual({ "src/a>src/b": "no" });
    p.put("src/a/x.ts", TWO["src/a/x.ts"]);
    expect(p.index("--incremental")).toContain("incremental: 1 file(s) parsed");
    expect(arrows(json(p))).toEqual({ "src/a>src/b": "yes" });
  });

  it("parses every file again from the state of a build that kept no dotted imports [diagram-state]", () => {
    const p = egr.indexed({
      "deep/__init__.py": "",
      "deep/mod.py": "def inner():\n    return 1\n",
      "two/b.py": "import deep.mod\n\n\ndef b():\n    return deep.mod.inner()\n",
    });
    const statePath = p.db.replace(/\.db$/, ".incremental-state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { version: number; roots: Record<string, { files: Record<string, { dottedImports?: string[] }> }> };
    for (const root of Object.values(state.roots)) for (const file of Object.values(root.files)) delete file.dottedImports;
    state.version = 10;
    writeFileSync(statePath, JSON.stringify(state));
    p.index("--incremental");
    expect(arrows(json(p))).toEqual({ "two>deep": "yes" });
  });

  it("without a manifest every arrow is unknown, and stderr says to index again [diagram-no-manifest]", () => {
    const p = egr.indexed(TWO);
    rmSync(p.db.replace(/\.db$/, ".parse-manifest.json"));
    const r = run(p);
    expect(drawn(r.stdout)).toEqual(["src/a -.-> src/b : 1, import unknown"]);
    expect(r.stdout).toContain("%% files that did not parse: not recorded");
    expect(r.stderr).toContain('1 arrow(s) have no record of imports (import unknown, not "no import"); run "egr index <dir>" again');
  });

  it("an old graph without the record says to index again, and calls nothing 'no import' [diagram-old-graph]", () => {
    const p = egr.project({ ...TWO, "gen/g.ts": "export function g() { return 1; }\n" });
    p.index("--exclude", "gen/");
    const manifestPath = p.db.replace(/\.db$/, ".parse-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { runs: Record<string, { importEvidence?: unknown }> };
    for (const run_ of Object.values(manifest.runs)) delete run_.importEvidence;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const text = run(p);
    expect(drawn(text.stdout)).toEqual(["src/a -.-> src/b : 1, import unknown"]);
    expect(text.stderr).toContain("this graph has no record of imports for");
    expect(text.stderr).toMatch(/run: egr index .*proj.* --exclude .*gen/);
    const j = run(p, "--json");
    expect(j.stderr).toContain("this graph has no record of imports for");
    expect(arrows(JSON.parse(j.stdout) as Json)).toEqual({ "src/a>src/b": "unknown" });

    // nothing changed on disk: the incremental run still writes the record
    p.index("--incremental", "--exclude", "gen/");
    expect(run(p).stderr).toBe("");
    expect(arrows(json(p))).toEqual({ "src/a>src/b": "yes" });
  });
});

describe("egr diagram says where it is not complete", () => {
  it("counts in comments under the picture what it could not link or parse [diagram-footer]", () => {
    const p = egr.indexed({
      ...TWO,
      "src/c/one.ts": "export function same() { return 1; }\n",
      "src/d/two.ts": "export function same() { return 2; }\n",
      "src/e/use.ts": "export function use() { return same(); }\nsame();\n",
      "src/f/broken.ts": "export function broken( {\n",
    });
    const { stdout } = run(p);
    expect(stdout).toContain("%% call sites of a project function with no arrow, in the whole graph: 2 (1 name shared by several functions, 1 outside any function)");
    expect(stdout).toContain("%% files that did not parse, in the whole graph: 0 failed, 1 partly");
    expect(stdout).toContain("%% only calls are drawn");
    expect(json(p).incomplete).toMatchObject({ unlinkedCallSites: { ambiguous: 1, outsideFunctions: 1, recorded: true }, filesFailed: 0, filesPartial: 1 });
  });

  it("warns on stderr that the index is behind, and keeps stdout the picture [diagram-stale]", () => {
    const p = egr.indexed(TWO);
    p.put("src/b/y.ts", "export function fromB() { return 2; }\n");
    for (const args of [[], ["--json"]]) {
      const r = run(p, ...args);
      expect(r.stderr).toContain("index is behind");
      expect(r.stdout).not.toContain("behind");
    }
  });

  it("draws 40 of 60 directories and says what it left out [diagram-limit]", () => {
    const files: Record<string, string> = {};
    const name = (i: number): string => `d${String(i).padStart(2, "0")}`;
    // d00 is called by every other one; d40..d59 are the ones with the fewest calls
    for (let i = 0; i < 60; i++) {
      const calls = i === 0 ? [] : i < 40 ? [0, ...(i > 1 ? [1] : [])] : [0];
      files[`${name(i)}/f.ts`] = `${calls.map((c) => `import { f${c} } from "../${name(c)}/f";\n`).join("")}export function f${i}() { ${calls.map((c) => `f${c}();`).join(" ")} }\n`;
    }
    const p = egr.indexed(files);
    const { stdout } = run(p);
    expect([...stdout.matchAll(/^ {2}n\d+\["/gm)]).toHaveLength(40);
    expect(stdout).toContain("%% 20 directories left out (40 are drawn, those with the most calls); lower --depth or narrow with --path");
    const j = json(p);
    expect(j.nodes).toHaveLength(40);
    expect(j.omitted.nodesOverLimit).toEqual(Array.from({ length: 20 }, (_, i) => name(40 + i)));
    expect(stdout).toContain(`%% left out: ${j.omitted.nodesOverLimit.join(", ")}`);
  });

  it("says why there is no arrow when every file is in one directory, exit 0 [diagram-empty]", () => {
    const p = egr.indexed({
      "src/x.ts": 'import { y } from "./y";\nexport function x() { return y(); }\n',
      "src/y.ts": "export function y() { return 1; }\n",
    });
    const { stdout, stderr } = run(p);
    expect(stdout).toContain('empty["no arrows: no call crosses a directory at depth 2"]');
    for (const line of stdout.trimEnd().split("\n")) expect(line).toMatch(MERMAID_LINE);
    expect(stderr).toContain("no arrows: no call crosses a directory at depth 2");
    expect(json(p)).toMatchObject({ nodes: [], edges: [] });
  });

  it("keeps two indexed directories apart when their directory names are the same [diagram-roots]", () => {
    const side = (name: string): Record<string, string> => ({
      [`${name}/src/a/x.ts`]: `import { ${name}Fn } from "../b/y";\nexport function ${name}In() { return ${name}Fn(); }\n`,
      [`${name}/src/b/y.ts`]: `export function ${name}Fn() { return 1; }\n`,
    });
    const p = egr.project({ ...side("one"), ...side("two") });
    p.indexDir("one");
    p.indexDir("two");
    expect(Object.keys(arrows(json(p))).sort()).toEqual(["proj/one/src/a>proj/one/src/b", "proj/two/src/a>proj/two/src/b"]);
  });

  it("is in --help, and takes no argument [diagram-help]", () => {
    const p = egr.indexed(TWO);
    expect(p.egr("--help").stdout).toContain("diagram [--depth N] [--path <dir>] [--include-tests] [--json]");
    const r = p.egr("diagram", "src");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--path");
  });
});
