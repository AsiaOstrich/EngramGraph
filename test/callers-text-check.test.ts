// SPDX-License-Identifier: MIT
// implements EGR-SPEC-002 (R1)
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { formatTextCheck, textCheck } from "../src/cli/callers-text-check.js";
import { cmdIndex } from "../src/cli/run.js";
import { manifestPathForDb, readManifest } from "../src/code-graph/parse-manifest.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { buildEgr } from "./helpers/build-cli.js";
import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";
import { makeGrammarlessEgr } from "./helpers/grammarless-egr.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * `egr callers <name> --text-check`: the lines that say `name(` and have no link in the graph. Every test indexes its
 * own project with the built CLI and reads what `egr callers` prints.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-textcheck-");
});
afterAll(() => egr?.cleanup());

interface Out {
  graph: Array<{ id: string }>;
  textCheck: {
    matches: Array<{ file: string; line: number; changedSinceIndex: boolean }>;
    total: number;
    notListed: { onSomething: number; importedFromOutside: number; linkedToAnotherDefinition: number };
    searched: { files: number; changedSinceIndex: number; missing: number };
  };
}

function printed(p: EgrProject, ...args: string[]): string {
  const r = p.egr(...args);
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}
const json = (p: EgrProject, name: string, ...extra: string[]): Out => JSON.parse(printed(p, "callers", name, "--text-check", "--json", ...extra)) as Out;
const places = (o: Out): string[] => o.textCheck.matches.map((m) => `${m.file}:${m.line}`);
const projectDir = (p: EgrProject): string => join(dirname(p.db), "proj");
/** A change the index has not read: a file time clearly after the run. */
function edit(p: EgrProject, rel: string, content: string): void {
  p.put(rel, content);
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(projectDir(p), rel), later, later);
}

const HEADER = 'text check: lines that say "alpha(" and have no link in the graph. Text matches, NOT verified callers (each can be another thing of the same name):';
const tail = (files: number, changed = 0): string =>
  `  searched ${files} indexed file(s), ${changed} of them changed since the index. Not found: files added since, not indexed or excluded; calls under another name or without parentheses.`;

const BASIC = {
  "a.ts": "export function alpha() {\n  return 1;\n}\nexport function beta() {\n  return alpha();\n}\n",
  "top.ts": 'import { alpha } from "./a";\n\nalpha();\n',
};

describe("egr callers --text-check", () => {
  it("lists a call at the top of a module, which the callers list does not hold, and leaves that list as it is [tc-toplevel]", () => {
    const p = egr.indexed(BASIC);
    const plain = printed(p, "callers", "alpha");
    expect(plain).toContain("  beta (a.ts)");
    expect(plain).not.toContain("top.ts");
    expect(printed(p, "callers", "alpha", "--text-check")).toBe(`${plain}${HEADER}\n  top.ts:3\n${tail(2)}\n`);
  });

  it("says there is no other line when only comments and strings say alpha( [tc-comments]", () => {
    const p = egr.indexed({
      "a.ts": "export function alpha() {\n  return 1;\n}\n",
      "b.ts": '// alpha() once\n/* and alpha() again,\n alpha() here */\nexport const s = "alpha()";\nexport const t = `alpha()`;\nexport const r = /alpha()/;\n',
      "c.py": '"""alpha() in a docstring"""\n# alpha()\nx = "alpha()"\n',
    });
    expect(printed(p, "callers", "alpha", "--text-check")).toBe(`callers(alpha):\n  (none)\n${HEADER}\n  no other line to list in the files searched; that does not show that nothing else calls it\n${tail(3)}\n`);
  });

  it("keeps a call inside ${...} and inside an f-string, and one after a comment that ends with a period [tc-code-in-text]", () => {
    const p = egr.indexed({
      "a.ts": "export function alpha() {\n  return 1;\n}\n",
      "b.ts": 'import { alpha } from "./a";\nexport const s = `v ${alpha()}`;\n// Call it.\nalpha();\nconst all = [...alpha()];\n',
      "c.py": 'x = f"v {alpha()}"\n',
    });
    expect(places(json(p, "alpha"))).toEqual(["b.ts:2", "b.ts:4", "b.ts:5", "c.py:1"]);
  });

  it("prints the same bytes as before without the flag [tc-unchanged]", () => {
    const p = egr.indexed(BASIC);
    const note = '⚠ 1 more call site(s) of the name "alpha" were not linked to a function, so their callers are not listed; search the source for the name to find them.';
    expect(printed(p, "callers", "alpha")).toBe(`callers(alpha):\n  beta (a.ts)\n  ${note}\n`);
    expect(printed(p, "callers", "alpha", "--json")).toBe(`${JSON.stringify([{ id: "a.ts#beta", name: "beta", file: "a.ts" }], null, 2)}\n`);
  });

  it("only counts a call on something, over a line break too [tc-receiver]", () => {
    const p = egr.indexed({
      "a.ts": "export function alpha() {\n  return 1;\n}\n",
      "b.ts": "declare const x: any;\nx.alpha();\nx?.alpha();\nx\n  .alpha();\nalpha();\n",
    });
    const o = json(p, "alpha");
    expect(places(o)).toEqual(["b.ts:6"]);
    expect(o.textCheck.notListed.onSomething).toBe(3);
    expect(printed(p, "callers", "alpha", "--text-check")).toContain("  not listed: 3 call(s) written on something (x.alpha(, A::alpha()");
  });

  it("gives the total and lists 20 of more [tc-limit]", () => {
    const p = egr.indexed({
      "a.ts": "export function alpha() {\n  return 1;\n}\n",
      "b.ts": 'import { alpha } from "./a";\n' + "alpha();\n".repeat(25),
    });
    const o = json(p, "alpha");
    expect(o.textCheck.total).toBe(25);
    expect(places(o)).toEqual(Array.from({ length: 20 }, (_, i) => `b.ts:${i + 2}`));
    expect(printed(p, "callers", "alpha", "--text-check")).toContain("  b.ts:21\n  ... 25 lines in all, 20 shown\n");
  });

  it("marks a file changed since the index [tc-changed]", () => {
    const p = egr.indexed(BASIC);
    edit(p, "top.ts", 'import { alpha } from "./a";\n\n\nalpha();\n');
    expect(printed(p, "callers", "alpha", "--text-check")).toContain(`\n  top.ts:4  [changed since index]\n${tail(2, 1)}\n`);
    expect(json(p, "alpha").textCheck.matches).toEqual([{ file: "top.ts", line: 4, changedSinceIndex: true }]);
  });

  it("does not report a listed caller whose lines have moved since the index [tc-moved]", () => {
    const p = egr.indexed(BASIC);
    edit(p, "a.ts", "\n\n\n\n\n\nexport function alpha() {\n  return 1;\n}\nexport function beta() {\n  return alpha();\n}\n");
    expect(places(json(p, "alpha"))).toEqual(["top.ts:3"]);
  });

  it("goes on when an indexed file is gone, and says so [tc-gone]", () => {
    const p = egr.indexed(BASIC);
    p.remove("top.ts");
    const out = printed(p, "callers", "alpha", "--text-check");
    expect(out).toContain("  no other line to list in the files searched; that does not show that nothing else calls it\n");
    expect(out).toContain("  1 indexed file(s) are gone and were not searched\n");
    expect(json(p, "alpha").textCheck.searched).toMatchObject({ files: 1, missing: 1 });
  });

  it("gives --json an object whose fields are not named callers [tc-json]", () => {
    const p = egr.indexed(BASIC);
    const o = JSON.parse(printed(p, "callers", "alpha", "--text-check", "--json")) as Record<string, unknown>;
    expect(Object.keys(o)).toEqual(["graph", "textCheck"]);
    expect(Object.keys(o.textCheck as object)).not.toContain("callers");
    expect(o.graph).toEqual(JSON.parse(printed(p, "callers", "alpha", "--json")));
    expect((o.textCheck as Out["textCheck"]).matches).toEqual([{ file: "top.ts", line: 3, changedSinceIndex: false }]);
  });

  it("searches every index root of the graph [tc-roots]", () => {
    const p = egr.project({
      "one/a.ts": "export function alpha() {\n  return 1;\n}\nalpha();\n",
      "two/b.ts": "declare function alpha(): void;\nalpha();\n",
    });
    p.indexDir("one");
    p.indexDir("two");
    const o = json(p, "alpha");
    expect(places(o)).toEqual(["a.ts:4", "b.ts:2"]);
    expect(o.textCheck.searched.files).toBe(2);
  });

  it("reads a name with $ as itself, not as part of a longer one [tc-dollar]", () => {
    const p = egr.indexed({
      "a.js": "export function $get() {\n  return 1;\n}\nexport function a$get2() {}\n",
      "b.js": 'import { $get, a$get2 } from "./a";\n$get();\na$get2();\nx$get();\n',
    });
    expect(places(json(p, "$get"))).toEqual(["b.js:2"]);
  });

  it("answers an unknown function as without the flag [tc-unknown]", () => {
    const p = egr.indexed(BASIC);
    const plain = p.egr("callers", "nosuch");
    const checked = p.egr("callers", "nosuch", "--text-check");
    expect(plain.status).toBe(1);
    expect(checked).toMatchObject({ status: 1, stdout: "", stderr: plain.stderr });
    const callees = p.egr("callees", "alpha", "--text-check");
    expect(callees.status).toBe(1);
    expect(callees.stderr).toContain("--text-check is an option of callers only");
  });

  it("counts, and does not list, a call of a name the file imports from outside the project [tc-outside]", () => {
    const p = egr.indexed({
      "lib.ts": "export class P {\n  join(a: string) {\n    return a;\n  }\n}\n",
      "use.ts": 'import { join } from "node:path";\nexport const x = join("a", "b");\nexport function f() {\n  return join("a");\n}\n',
      "own.ts": 'import { P } from "./lib";\njoin("a");\n',
      "shadow.ts": 'import { join } from "path";\nexport function g(join: (s: string) => string) {\n  return 1;\n}\njoin("a");\n',
      "o.py": "from os.path import join\nx = join('a', 'b')\n",
      "q.py": "def h():\n    from os.path import join\n    return 1\n\n\njoin('a')\n",
    });
    const o = json(p, "join");
    expect(places(o)).toEqual(["own.ts:2", "q.py:6", "shadow.ts:5"]);
    expect(o.textCheck.notListed.importedFromOutside).toBe(3);
  });

  it("does not report a call the graph links to another definition, when --file asks about one [tc-other-definition]", () => {
    const p = egr.indexed({
      "a.ts": "export function alpha() {\n  return 1;\n}\nexport function one() {\n  return alpha();\n}\n",
      "b.ts": "export function alpha() {\n  return 2;\n}\nexport function two() {\n  return alpha();\n}\n",
    });
    const o = json(p, "alpha", "--file", "a.ts");
    expect(o.graph.map((c) => c.id)).toEqual(["a.ts#one"]);
    expect(places(o)).toEqual([]);
    expect(o.textCheck.notListed.linkedToAnotherDefinition).toBe(1);
  });

  it("says nothing was searched when the index has no file list, and names a root that is not there [tc-nothing]", () => {
    const p = egr.indexed(BASIC);
    renameSync(projectDir(p), `${projectDir(p)}-moved`);
    const moved = printed(p, "callers", "alpha", "--text-check");
    expect(moved).toContain("  nothing was searched: no indexed file could be read\n");
    expect(moved).toContain(`  index root not on this machine, not searched: ${projectDir(p)}\n`);
    rmSync(p.db.replace(/\.db$/, ".parse-manifest.json"));
    expect(printed(p, "callers", "alpha", "--text-check")).toContain("  nothing was searched: this graph has no list of indexed files; run `egr index <dir>` again\n");
  });

  it("tells a call in a linked function from another one on the same line [tc-same-line]", () => {
    const p = egr.indexed({
      "a.ts": "export function alpha() {\n  return 1;\n}\n",
      "b.ts": 'import { alpha } from "./a"; // 中文與表情 🦩🦩 位置\nexport function p() { alpha(); } export function q() { return 1; }\nexport const k = () => alpha(); alpha();\nexport class C { m() { return alpha(); } n = alpha(); }\nexport function r() {\n  alpha();\n} alpha();\n',
    });
    const out = json(p, "alpha");
    expect(out.graph.map((c) => c.id).sort()).toEqual(["b.ts#C.m", "b.ts#k", "b.ts#p", "b.ts#r"]);
    // line 2 has only the linked call; 3, 4 and 7 have one more, outside the function
    expect(places(out)).toEqual(["b.ts:3", "b.ts:4", "b.ts:7"]);
  });

  it("lists the matches as they are, and says so, when a file cannot be parsed here [tc-unparsed]", () => {
    const p = egr.indexed({ "a.ts": "export function alpha() {\n  return 1;\n}\n", "b.ts": "// alpha()\n" });
    const built = buildEgr();
    try {
      const dir = join(dirname(p.db), "grammarless");
      mkdirSync(dir);
      const bare = makeGrammarlessEgr(dir, built, { absent: ["tree-sitter-typescript"] });
      // git's own variables (set inside a hook) stay out of the child
      const env: NodeJS.ProcessEnv = { ...process.env, ENGRAM_DB: p.db, HOME: dir, USERPROFILE: dir };
      for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n")) if (name.trim()) delete env[name.trim()];
      const r = runEgr(bare.cli, ["callers", "alpha", "--text-check"], { env, cwd: dir });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("  a.ts:1\n  b.ts:1\n");
      expect(r.stdout).toContain("  2 file(s) could not be parsed here: their lines are listed as they are, comments, strings and definitions included\n");
    } finally {
      built.cleanup();
    }
  });

  it("leaves out definitions, comments and strings in every language it reads [tc-languages]", () => {
    const files: Record<string, string> = {
      "t.ts": 'export function alpha(): number { return 1; }\ninterface I { alpha(): void; }\nabstract class K { abstract alpha(): void; }\n// alpha()\nconst s = "alpha()";\nalpha();\n',
      "j.js": 'function alpha() {}\nconst o = { alpha() {} };\n// alpha()\nconst s = "alpha()";\nalpha();\n',
      "p.py": 'def alpha():\n    pass\n\n\n# alpha()\ns = "alpha()"\nalpha()\n',
      "g.go": 'package m\n\ntype I interface {\n\talpha() int\n}\n\nfunc alpha() int { return 1 }\n\n// alpha()\nvar s = "alpha()"\nvar v = alpha()\n',
      "J.java": 'class J {\n  static int alpha() { return 1; }\n  // alpha()\n  String s = "alpha()";\n  int v = alpha();\n}\n',
      "k.kt": 'fun alpha(): Int = 1\n// alpha()\n/* alpha() */\nval s = "alpha()"\nval v = alpha()\n',
      "C.cs": 'class C {\n  static int alpha() { return 1; }\n  // alpha()\n  string s = "alpha()";\n  int v = alpha();\n}\n',
      "c.c": 'int alpha(void);\nint alpha(void) { return 1; }\n// alpha()\nchar *s = "alpha()";\nint v = alpha();\n',
      "m.c": "#define alpha(x) (x)\n",
      "d.cpp": 'struct D { int alpha(); };\nint D::alpha() { return 1; }\n// alpha()\nconst char *s = R"(alpha())";\nint v = alpha();\n',
      "r.rs": 'fn alpha() -> i32 { 1 }\ntrait T { fn alpha(); }\n// alpha()\nstatic S: &str = "alpha()";\nstatic V: i32 = alpha();\n',
      "u.rb": 'def alpha(x = 1)\nend\n# alpha()\ns = "alpha()"\nalpha()\n',
      "h.php": '<?php\nfunction alpha() {}\n// alpha()\n$s = "alpha()";\nalpha();\n',
      "d.dart": "int alpha() { return 1; }\n// alpha()\n/// alpha()\nfinal s = 'alpha()';\nfinal v = alpha();\n",
      "w.swift": 'func alpha() -> Int { return 1 }\n// alpha()\n/* alpha() */\nlet s = "alpha()"\nlet v = alpha()\n',
      "x.sh": 'alpha() { echo 1; }\n# alpha()\necho "alpha()"\n',
    };
    const p = egr.indexed(files);
    const o = json(p, "alpha");
    expect(o.textCheck.searched.files).toBe(Object.keys(files).length);
    expect(places(o)).toEqual(["C.cs:5", "J.java:5", "c.c:5", "d.cpp:5", "d.dart:5", "g.go:11", "h.php:5", "j.js:5", "k.kt:5", "p.py:7", "r.rs:5", "t.ts:6", "u.rb:5", "w.swift:5"]);
  });
});

/**
 * The same functions on a graph indexed in this process: the coverage gate does not count what a child process runs.
 * The connection is not closed, on purpose (see `anchor-inprocess.test.ts`).
 */
describe("the text check, in this process", () => {
  let work: string;
  let proj: string;
  let conn: GraphConnection;
  let manifestPath: string;

  beforeAll(async () => {
    work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-textcheck-inproc-")));
    proj = join(work, "proj");
    mkdirSync(proj);
    const files: Record<string, string> = {
      "a.ts": "export function alpha() {\n  return 1;\n}\nexport function one() {\n  return alpha();\n}\n",
      "b.ts": "export function alpha() {\n  return 2;\n}\nexport function two() {\n  return alpha();\n}\n",
      "many.ts": 'import { alpha } from "./a";\n' + "alpha();\n".repeat(22),
      "on.ts": 'declare const x: any;\nx.alpha();\nx /* c */ .alpha();\n// alpha()\nconst s = `alpha() ${[...alpha()]}`;\n',
      "d.cpp": "struct D { int alpha(); };\nint D::alpha() { return 1; }\nint v = alpha();\n",
      "k.kt": "fun alpha(): Int = 1\nval v = alpha()\n",
      "lib.ts": "export class P {\n  join(a: string) {\n    return a;\n  }\n}\n",
      "use.ts": 'import { join } from "node:path";\nexport const x = join("a", "b");\n',
      "shadow.ts": 'import { join } from "path";\nexport function g(join: (s: string) => string) {\n  return 1;\n}\njoin("a");\n',
      "o.py": "from os.path import join\nx = join('a', 'b')\n",
      "q.py": "def h():\n    from os.path import join\n    return 1\n\n\njoin('a')\n",
    };
    const past = new Date(Date.now() - 60_000);
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(proj, name), text);
      utimesSync(join(proj, name), past, past);
    }
    const db = join(work, "graph.db");
    manifestPath = manifestPathForDb(db);
    conn = GraphConnection.open(db);
    await initSchema(conn);
    await cmdIndex(conn, { dir: proj, manifestPath });
  });
  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  const at = (c: { matches: Array<{ file: string; line: number }> }): string[] => c.matches.map((m) => `${m.file}:${m.line}`);

  it("lists what has no link, counts what it leaves out, and cuts the list at 20 [tc-inproc-list]", async () => {
    const check = await textCheck(conn, readManifest(manifestPath), "alpha", new Set(["a.ts#one"]));
    expect(check.total).toBe(25);
    expect(at(check)).toEqual(["d.cpp:3", "k.kt:2", ...Array.from({ length: 18 }, (_, i) => `many.ts:${i + 2}`)]);
    expect(check.notListed).toEqual({ onSomething: 2, importedFromOutside: 0, linkedToAnotherDefinition: 1 });
    const text = formatTextCheck(check);
    expect(text).toContain("  ... 25 lines in all, 20 shown");
    expect(text).toContain("  not listed: 2 call(s) written on something (x.alpha(, A::alpha()");
    expect(text).toContain('  not listed: 1 call(s) in functions the graph links to another definition of "alpha"');
    expect(text).toContain("  searched 11 indexed file(s), 0 of them changed since the index.");
  });

  it("only counts a name the file takes from outside the project [tc-inproc-outside]", async () => {
    const check = await textCheck(conn, readManifest(manifestPath), "join", new Set());
    expect(at(check)).toEqual(["q.py:6", "shadow.ts:5"]);
    expect(check.notListed.importedFromOutside).toBe(2);
    expect(formatTextCheck(check)).toContain('  not listed: 2 call(s) in files that import "join" from outside the project');
  });

  it("says when it had nothing to search, and marks what changed or went since the index [tc-inproc-state]", async () => {
    expect(formatTextCheck(await textCheck(conn, null, "alpha", new Set()))).toContain("  nothing was searched: this graph has no list of indexed files");
    const manifest = readManifest(manifestPath)!;
    const elsewhere = { ...manifest, runs: { [join(work, "elsewhere")]: Object.values(manifest.runs)[0]! } };
    const none = formatTextCheck(await textCheck(conn, elsewhere, "alpha", new Set()));
    expect(none).toContain("  nothing was searched: no indexed file could be read");
    expect(none).toContain(`  index root not on this machine, not searched: ${join(work, "elsewhere")}`);

    writeFileSync(join(proj, "k.kt"), "\nfun alpha(): Int = 1\nval v = alpha()\n");
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(proj, "k.kt"), later, later);
    rmSync(join(proj, "many.ts"));
    const check = await textCheck(conn, manifest, "alpha", new Set(["a.ts#one", "b.ts#two"]));
    expect(check.matches).toEqual([
      { file: "d.cpp", line: 3, changedSinceIndex: false },
      { file: "k.kt", line: 3, changedSinceIndex: true },
      { file: "on.ts", line: 5, changedSinceIndex: false },
    ]);
    expect(check.searched).toMatchObject({ files: 10, changedSinceIndex: 1, missing: 1 });
    const text = formatTextCheck(check);
    expect(text).toContain("  k.kt:3  [changed since index]");
    expect(text).toContain("  1 indexed file(s) are gone and were not searched");
    expect(formatTextCheck(await textCheck(conn, manifest, "nobody", new Set()))).toContain("  no other line to list in the files searched");
  });
});
