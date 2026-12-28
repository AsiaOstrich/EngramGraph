// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { stripContent } from "../src/cli/anchor.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * `egr anchor <path>` and `egr anchor --strip <path>`.
 *
 * Every test drives the BUILT CLI as a child process on a throwaway project: it indexes it, runs the command, and reads the
 * files back as bytes. Nothing here calls the command's own functions, except the two unit checks at the end that are
 * labelled as such.
 *
 * A block is written as `<leader> egr:anchor v1 begin` ... `<leader> egr:anchor v1 end <hash>`. This file never has such a
 * line of its own: the markers are built from parts, so that anchoring egr's own tests (the self-measurement does) is not
 * a case of a file full of real-looking blocks.
 */

const RYU = createRequire(import.meta.url).resolve("ryugraph");
const MARK = ["egr:anchor", "v1"].join(" ");
const BEGIN = (leader: string): string => `${leader} ${MARK} begin`;
const END = (leader: string, hash: string): string => `${leader} ${MARK} end ${hash}`;

let built: BuiltEgr;
const made: string[] = [];

beforeAll(() => {
  built = buildEgr();
});
afterAll(() => {
  built.cleanup();
  for (const d of made) {
    try {
      chmodRecursive(d);
    } catch {
      /* best effort */
    }
    rmSync(d, { recursive: true, force: true });
  }
});

function chmodRecursive(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) chmodRecursive(p);
    else chmodSync(p, 0o644);
  }
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, ...extra };
}

interface Proj {
  root: string;
  proj: string;
  db: string;
}

function egr(p: Proj, args: string[], env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [built.cli, ...args], {
    encoding: "utf8",
    env: cleanEnv({ ENGRAM_DB: p.db, ...env }),
    cwd: p.root,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Write `files` under a new project directory (backdated, so the index run that follows is later than every file) and index it. */
function makeProject(files: Record<string, string | Buffer>): Proj {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-anchor-")));
  made.push(root);
  const proj = join(root, "proj");
  const db = join(root, "db", "graph.db");
  mkdirSync(dirname(db), { recursive: true });
  for (const [rel, data] of Object.entries(files)) {
    const f = join(proj, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, data);
    const t = new Date(Date.now() - 60_000);
    utimesSync(f, t, t);
  }
  const p = { root, proj, db };
  const r = egr(p, ["index", proj]);
  expect(r.status, r.stderr).toBe(0);
  return p;
}

function reindex(p: Proj): void {
  const r = egr(p, ["index", p.proj, "--incremental"]);
  expect(r.status, r.stderr).toBe(0);
}

/** Every file under `dir` as bytes, by relative path. */
function readTree(dir: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const f = join(d, e.name);
      if (e.isDirectory()) walk(f);
      // `/`-separated on every platform, as the tests name the files (on POSIX `sep` is `/` and nothing changes).
      else out.set(relative(dir, f).split(sep).join("/"), readFileSync(f));
    }
  };
  walk(dir);
  return out;
}

function expectSameTree(actual: Map<string, Buffer>, expected: Map<string, Buffer>): void {
  expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
  for (const [k, v] of expected) expect(actual.get(k)!.equals(v), `${k} differs`).toBe(true);
}

// ── the project every "real" test uses ───────────────────────────────────────────────────────────────────────────────

const LATIN1_GO = Buffer.concat([Buffer.from("// caf"), Buffer.from([0xe9]), Buffer.from("\nfunc goOne() int { return goTwo() }\nfunc goTwo() int { return 1 }\n")]);
const BOM_C = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("int c_one(void) { return c_two(); }\nint c_two(void) { return 1; }\n")]);
// Windows does not allow a control character in a file name, so no path there can hold ESC; the other two it can.
const ESC_IN_NAMES = process.platform !== "win32";
const EVIL_NAME = `evil\u2028${ESC_IN_NAMES ? "\u001b" : ""}[2J\u202ename.ts`;
// A file whose name holds the two words the indexer reads as "this file implements that spec".
const TRAP_DIR = "src/implements XSPEC-9 notes";

function richFiles(): Record<string, string | Buffer> {
  return {
    // CRLF everywhere, a tab-indented method, a final newline.
    "src/crlf.ts": "export function crlfOne(): number {\r\n\treturn crlfTwo();\r\n}\r\n\r\nexport function crlfTwo(): number {\r\n\treturn 1;\r\n}\r\n\r\nexport class Box {\r\n\tmeasure(): number {\r\n\t\treturn crlfTwo();\r\n\t}\r\n}\r\n",
    // No final newline, and a file that is one line long with the definition on its last (only) line.
    "src/py/no_eol.py": "def py_one():\n    return py_two()\n\n\ndef py_two():\n    return 1",
    "src/py/lone.py": "def lone(): return py_two()",
    // A byte order mark in front of the first definition; a byte that is not UTF-8.
    "src/bom.c": BOM_C,
    "src/latin1.go": LATIN1_GO,
    // Lines that look like markers: a block whose hash is wrong, and a begin that never ends.
    "src/fake.ts": `${BEGIN("//")}\n// calls: nothing\n${END("//", "00000000")}\nconst s = "x";\nexport function fakeOne(): number {\n  return crlfTwo();\n}\n${BEGIN("//")}\n`,
    // A language the command does not write into.
    "src/page.php": "<?php\nfunction phpOne() { return phpTwo(); }\nfunction phpTwo() { return 1; }\n",
    // A definition whose first line is inside a template literal.
    "src/tpl.ts": "export function tplOuter(): string {\n  return `ok`;\n}\nexport const holder = {\n  run() { return `\n    ${(() => { const f = function nestedNamed() { return crlfTwo(); }; return f(); })()}\n  `; },\n};\n",
    // Names that must not reach the file as they are.
    // Its name is printed by --strip (it holds a line that looks like a marker), so the terminal half of the escaping is exercised.
    [`src/${EVIL_NAME}`]: `export function evilFn(): number {\n  return 1;\n}\n${BEGIN("//")}\n`,
    // Test callbacks are named by their line: the file must be left alone, and a call from one still shows in `called-by`.
    "src/lib.ts": "export function onlyInTest(): number {\n  return 1;\n}\n",
    "src/spec/helpers.test.ts": "function helperInTest(): number {\n  return crlfTwo();\n}\nbeforeAll(() => {\n  helperInTest();\n});\ndescribe(\"outer\", () => {\n  it(`first\nsecond`, () => {\n    onlyInTest();\n  });\n});\n",
    "src/callsEvil.ts": "export function callsEvil(): number {\n  return evilFn();\n}\n",
    [`${TRAP_DIR}/util.ts`]: "export function trapTarget(): number {\n  return 1;\n}\n",
    "src/trap.ts": "export function trapCaller(): number {\n  return trapTarget();\n}\n",
  };
}

const ANCHORED = ["src/lib.ts", "src/crlf.ts", "src/py/no_eol.py", "src/py/lone.py", "src/bom.c", "src/latin1.go", "src/fake.ts", "src/callsEvil.ts", "src/trap.ts", `${TRAP_DIR}/util.ts`];

describe("egr anchor", () => {
  it("strip removes every anchor it wrote and leaves the file byte-identical", () => {
    const p = makeProject(richFiles());
    const before = readTree(p.proj);

    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    const anchored = readTree(p.proj);
    // The anchors are really there, in every file that has something to say (and a block is a whole begin..end).
    for (const f of ANCHORED) {
      const text = anchored.get(f)!.toString("latin1");
      expect(text, `${f} has no block`).toContain(`${MARK} begin`);
      expect(anchored.get(f)!.equals(before.get(f)!), `${f} was not changed`).toBe(false);
    }

    const s = egr(p, ["anchor", "--strip", p.proj]);
    expect(s.status, s.stderr).toBe(0);
    expect(s.stdout).toMatch(/strip: \d+ block\(s\) removed from \d+ file\(s\)/);
    // The whole project, byte for byte: CRLF, the missing final newline, the BOM, the tabs, the byte that is not UTF-8, the
    // lines that only look like markers.
    expectSameTree(readTree(p.proj), before);
  });

  it("writes a block above the definition, with the relations the graph holds and none it does not", () => {
    const p = makeProject({
      "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n",
      "src/b.ts": "export class Beta {\n  run(): number {\n    return 1;\n  }\n}\nexport function beta(): number {\n  return new Beta().run();\n}\n",
    });
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    const aText = readFileSync(join(p.proj, "src/a.ts"), "utf8");
    const bText = readFileSync(join(p.proj, "src/b.ts"), "utf8");
    // alpha calls beta (another file, so the path is named); the block is directly above the definition line.
    expect(aText).toMatch(new RegExp(`${BEGIN("//")}\\n// calls: beta \\(src/b\\.ts\\)\\n// file-defines: alpha\\n${END("//", "[0-9a-f]{8}")}\\nexport function alpha`));
    // beta is called by alpha and calls run; run sits in the class Beta.
    expect(bText).toContain("// called-by: alpha (src/a.ts)");
    expect(bText).toContain("// in-class: Beta");
    // No inheritance and no import line is invented: the graph holds neither for these files.
    expect(aText + bText).not.toMatch(/extends|inherit|file-imports|file-imported-by/);
  });

  it("refuses a graph that is behind its files, names the cure, and writes nothing", () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n", "src/b.ts": "export function beta(): number {\n  return 1;\n}\n" });
    // A file edited after the index: its lines are no longer the graph's lines.
    writeFileSync(join(p.proj, "src/b.ts"), "// a new first line\nexport function beta(): number {\n  return 1;\n}\n");
    const before = readTree(p.proj);
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status).toBe(1);
    expect(a.stderr).toMatch(/refused/);
    expect(a.stderr).toMatch(/index is behind: 1 file\(s\) changed/);
    expect(a.stderr).toContain("egr index <dir> --incremental");
    expect(a.stdout).toBe("");
    expectSameTree(readTree(p.proj), before);
  });

  it("refuses a graph whose last index run did not end well", () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n", "src/b.ts": "export function beta(): number {\n  return 1;\n}\n" });
    const manifestPath = join(p.root, "db", "graph.parse-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { indexAttempts?: Record<string, unknown> };
    manifest.indexAttempts = { [p.proj]: { status: "failed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), error: "boom from the test", egrVersion: "0" } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const before = readTree(p.proj);
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status).toBe(1);
    expect(a.stderr).toMatch(/last index run of .* failed: boom from the test/);
    expectSameTree(readTree(p.proj), before);
  });

  it.skipIf(process.getuid?.() === 0)("puts every file back and exits 1 when a write fails half way", () => {
    const files = {
      "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n",
      "src/b.ts": "export function beta(): number {\n  return gamma();\n}\n",
      "src/c.ts": "export function gamma(): number {\n  return 1;\n}\n",
    };
    const p = makeProject(files);
    const before = readTree(p.proj);
    // Files are written in path order: a.ts is written, b.ts refuses, c.ts is never reached.
    chmodSync(join(p.proj, "src/b.ts"), 0o444);
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status).toBe(1);
    expect(a.stderr).toContain("could not write src/b.ts");
    expect(a.stderr).toMatch(/1 file\(s\) put back as they were \(src\/a\.ts\)/);
    // The file that refused was never changed, so it is neither "put back" nor reported as impossible to put back.
    expect(a.stderr).not.toContain("COULD NOT");
    expectSameTree(readTree(p.proj), before);
    // The file that had been written is back with its original times too, so the graph is not made "behind" by an undone write.
    const t = statSync(join(p.proj, "src/a.ts")).mtimeMs;
    expect(Date.now() - t).toBeGreaterThan(30_000);
    // And the failure left the file permissions as they were.
    expect(statSync(join(p.proj, "src/b.ts")).mode & 0o777).toBe(0o444);
  });

  it("writes the file's own line ending and indent, CRLF and tabs included", () => {
    const p = makeProject(richFiles());
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    const text = readFileSync(join(p.proj, "src/crlf.ts"), "latin1");
    // Every line feed of the file, ours included, is still preceded by a carriage return, and there is no bare one.
    expect(text.split("\n").length - 1).toBe(text.split("\r\n").length - 1);
    expect(text).toContain(`\t${BEGIN("//")}\r\n`);
    expect(text).toContain(`${BEGIN("//")}\r\n// calls: crlfTwo\r\n`);
    // A file with no final newline keeps having none, and the definition on its only line gets its block above it.
    const lone = readFileSync(join(p.proj, "src/py/lone.py"), "latin1");
    expect(lone.endsWith("def lone(): return py_two()")).toBe(true);
    expect(lone.startsWith(`${BEGIN("#")}\n# calls: py_two (src/py/no_eol.py)\n`)).toBe(true);
    // A byte order mark stays the first thing in the file.
    const bom = readFileSync(join(p.proj, "src/bom.c"));
    expect([...bom.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bom.subarray(3, 3 + BEGIN("//").length).toString()).toBe(BEGIN("//"));
  });

  it("running it again gives the same files, after the graph has been brought up to date", () => {
    const p = makeProject(richFiles());
    expect(egr(p, ["anchor", p.proj]).status).toBe(0);
    const first = readTree(p.proj);

    // The graph is now behind (the files changed, and their lines moved): a second run is refused, nothing is touched.
    const refused = egr(p, ["anchor", p.proj]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/index is behind/);
    expectSameTree(readTree(p.proj), first);

    // After the index has read the anchored files, the graph's lines are the anchored file's lines: the old blocks are taken out
    // first and the same ones are written back at the same places.
    reindex(p);
    const again = egr(p, ["anchor", p.proj]);
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).toMatch(/block\(s\) of an earlier run were taken out first/);
    expectSameTree(readTree(p.proj), first);
  });

  it("leaves a file in a language it does not write into as it is, and says so", () => {
    const p = makeProject(richFiles());
    const before = readTree(p.proj).get("src/page.php")!;
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    expect(a.stdout).toMatch(/src\/page\.php \[unsupported-language\]/);
    expect(readTree(p.proj).get("src/page.php")!.equals(before)).toBe(true);
  });

  it("does not take a line that merely looks like a marker for a block of its own, and says which lines they are", () => {
    const p = makeProject(richFiles());
    const before = readTree(p.proj).get("src/fake.ts")!;
    expect(egr(p, ["anchor", p.proj]).status).toBe(0);
    const s = egr(p, ["anchor", "--strip", p.proj]);
    expect(s.status, s.stderr).toBe(0);
    expect(readTree(p.proj).get("src/fake.ts")!.equals(before)).toBe(true);
    // The fake lines were 1 (begin), 3 (end with a wrong hash) and 8 (a begin that never ends), plus the one in the evil-named file.
    expect(s.stdout).toMatch(/4 line\(s\) look like a marker/);
    expect(s.stdout).toContain("src/fake.ts:1");
    expect(s.stdout).toContain("src/fake.ts:3");
    expect(s.stdout).toContain("src/fake.ts:8");
  });

  it("writes no raw control character, line terminator or override from a path, and none reaches the terminal", () => {
    const p = makeProject(richFiles());
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    const text = readFileSync(join(p.proj, "src/callsEvil.ts"), "utf8");
    expect(text).toContain("// calls: evilFn (src/evil");
    // The comment is still ONE line: the call, then the definition, as before.
    expect(text.split("\n").filter((l) => l.startsWith("// calls:")).length).toBe(1);
    expect(text).not.toMatch(/[\u2028\u2029\u202e\u001b]/);
    expect(text).toContain("\\u2028");
    if (ESC_IN_NAMES) expect(text).toContain("\\x1b");
    expect(text).toContain("\\u202e");
    // The definition is where it was: nothing was swallowed by the comment.
    expect(text.trimEnd().split("\n").slice(-3)).toEqual(["export function callsEvil(): number {", "  return evilFn();", "}"]);
    expect(a.stdout + a.stderr).not.toMatch(/\u001b/);
    // The name IS printed by --strip (the fake marker in that file is listed), and what reaches the terminal is the written-out form.
    const s = egr(p, ["anchor", "--strip", p.proj]);
    expect(s.status, s.stderr).toBe(0);
    // Without ESC (Windows) the written-out character of the name is the right-to-left override; the terminal rule leaves
    // U+2028 as it is.
    expect(s.stdout).toContain(ESC_IN_NAMES ? "\\x1b[2J" : "[2J\\u202ename.ts");
    expect(s.stdout + s.stderr).not.toMatch(/\u001b/);
  });

  it("leaves a file of test callbacks alone and says why: their ids are their lines, and a block would rename them", () => {
    const p = makeProject(richFiles());
    const before = readTree(p.proj).get("src/spec/helpers.test.ts")!;
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    expect(a.stdout).toMatch(/src\/spec\/helpers\.test\.ts \[test-blocks\]/);
    expect(readTree(p.proj).get("src/spec/helpers.test.ts")!.equals(before)).toBe(true);
    // A call from one of those callbacks is still shown on the function it tests, its title as the index names it.
    expect(readFileSync(join(p.proj, "src/lib.ts"), "utf8")).toMatch(/\/\/ called-by: it: first second \(src\/spec\/helpers\.test\.ts\)\n/);
  });

  it("a graph another process holds open for writing is refused, with exit 1 and no file touched", async () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n", "src/b.ts": "export function beta(): number {\n  return 1;\n}\n" });
    const before = readTree(p.proj);
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const {Database,Connection}=require(${JSON.stringify(RYU)});
         try {
           const db=new Database(${JSON.stringify(p.db)});
           const c=new Connection(db);
           c.query("RETURN 1").then(()=>process.stdout.write("held\\n")).catch((e)=>{console.error(String(e));process.exit(3);});
           setInterval(()=>{},1000);
         } catch(e){console.error(String(e));process.exit(3);}`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise<void>((res, rej) => {
        const t = setTimeout(() => rej(new Error("lock holder did not start")), 20_000);
        holder.stdout!.on("data", (d) => {
          if (String(d).includes("held")) {
            clearTimeout(t);
            res();
          }
        });
        holder.on("exit", (c) => rej(new Error(`lock holder exited ${c}`)));
      });
      const r = egr(p, ["anchor", p.proj]);
      expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(1);
      expect(r.stderr).toMatch(/Could not set lock|another process has this graph open/);
      expectSameTree(readTree(p.proj), before);
    } finally {
      holder.kill();
    }
  }, 120_000);

  it("leaves a definition that starts inside a template literal alone, and says so", () => {
    const p = makeProject(richFiles());
    const before = readTree(p.proj).get("src/tpl.ts")!;
    const a = egr(p, ["anchor", p.proj]);
    expect(a.status, a.stderr).toBe(0);
    expect(a.stdout).toMatch(/src\/tpl\.ts f \[unsafe-position\]/);
    // The file is untouched where a comment line would have become part of the string.
    const after = readTree(p.proj).get("src/tpl.ts")!.toString();
    expect(after).toContain("run() { return `\n    ${(() => { const f = function");
    // The safe definitions of the same file did get their blocks (so the skip is the one definition, not the file).
    expect(after).toContain(`${MARK} begin`);
    expect(after.split("\n").filter((l) => l.includes("${(() =>")).length).toBe(1);
    expect(before.length).toBeLessThan(readTree(p.proj).get("src/tpl.ts")!.length);
  });

  it("does not change the graph, line numbers aside, and a path that spells 'implements <spec id>' does not make an IMPLEMENTS edge", async () => {
    const p = makeProject(richFiles());
    const dump = async (): Promise<{ nodes: unknown[]; edges: unknown[]; lines: unknown[] }> => {
      const c = GraphConnection.open(p.db, { readOnly: true });
      try {
        const nodes: unknown[] = [];
        for (const [label, cols] of [
          ["Function", "n.id AS id, n.name AS name, n.file AS file, n.confidence AS confidence, n.provider AS provider"],
          ["Class", "n.id AS id, n.name AS name, n.file AS file, n.provider AS provider"],
          ["Module", "n.id AS id, n.path AS path"],
          ["Spec", "n.id AS id, n.title AS title, n.status AS status, n.origin AS origin"],
        ] as const) {
          nodes.push(await c.query(`MATCH (n:${label}) RETURN ${cols} ORDER BY id`));
        }
        const edges: unknown[] = [];
        for (const [rel, from, to] of [["CALLS", "Function", "Function"], ["IMPORTS", "Module", "Module"], ["DEFINES", "Module", "Function"], ["IMPLEMENTS", "Module", "Spec"]] as const) {
          const extra = rel === "CALLS" ? ", r.call_count AS count, r.confidence AS confidence, r.provider AS provider" : "";
          edges.push(await c.query(`MATCH (a:${from})-[r:${rel}]->(b:${to}) RETURN a.id AS src, b.id AS dst${extra} ORDER BY src, dst`));
        }
        const lines = await c.query(`MATCH (n:Function) RETURN n.id AS id, n.start_line AS s, n.end_line AS e ORDER BY id`);
        return { nodes, edges, lines };
      } finally {
        await c.close();
      }
    };
    const before = await dump();
    expect(egr(p, ["anchor", p.proj]).status).toBe(0);
    reindex(p);
    const after = await dump();
    expect(after.nodes).toEqual(before.nodes);
    expect(after.edges).toEqual(before.edges);
    // The line numbers are the one thing that moved: that is what the index has to take over.
    expect(after.lines).not.toEqual(before.lines);
    // The trap: neither the spec the path spells, nor an edge to it.
    expect((after.edges as unknown[][])[3]).toEqual([]); // IMPLEMENTS
    expect((after.nodes as unknown[][])[3]).toEqual([]); // Spec
    expect(readFileSync(join(p.proj, "src/trap.ts"), "utf8")).toContain("calls: trapTarget (src/implement");
  });

  it("--direction called-by writes only who calls the function, and --dry-run writes nothing but reports both sizes", () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n", "src/b.ts": "export function beta(): number {\n  return 1;\n}\n" });
    const before = readTree(p.proj);
    const dry = egr(p, ["anchor", p.proj, "--dry-run", "--json"]);
    expect(dry.status, dry.stderr).toBe(0);
    const r = JSON.parse(dry.stdout) as { dryRun: boolean; bytesAddedBoth: number; bytesAddedCalledByOnly: number; sourceBytes: number };
    expect(r.dryRun).toBe(true);
    expect(r.bytesAddedBoth).toBeGreaterThan(r.bytesAddedCalledByOnly);
    expect(r.bytesAddedCalledByOnly).toBeGreaterThan(0);
    expectSameTree(readTree(p.proj), before);

    const a = egr(p, ["anchor", p.proj, "--direction", "called-by"]);
    expect(a.status, a.stderr).toBe(0);
    const aText = readFileSync(join(p.proj, "src/a.ts"), "utf8");
    const bText = readFileSync(join(p.proj, "src/b.ts"), "utf8");
    // alpha is called by nobody, so it has no block at all in this mode; beta has one line.
    expect(aText).toBe("export function alpha(): number {\n  return beta();\n}\n");
    expect(bText).toMatch(new RegExp(`^${BEGIN("//")}\\n// called-by: alpha \\(src/a\\.ts\\)\\n${END("//", "[0-9a-f]{8}")}\\nexport function beta`));
    expect(bText).not.toMatch(/calls:|file-defines|in-class/);
    // The dry run said the truth about what was written.
    const written = readTree(p.proj).get("src/b.ts")!.length - before.get("src/b.ts")!.length;
    expect(written).toBe(r.bytesAddedCalledByOnly);
  });

  it("--strip needs no graph: it still works when the graph is gone", () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n", "src/b.ts": "export function beta(): number {\n  return 1;\n}\n" });
    const before = readTree(p.proj);
    expect(egr(p, ["anchor", p.proj]).status).toBe(0);
    expect(readTree(p.proj).get("src/a.ts")!.equals(before.get("src/a.ts")!)).toBe(false);
    rmSync(join(p.root, "db"), { recursive: true, force: true });
    expect(existsSync(p.db)).toBe(false);
    const s = egr(p, ["anchor", "--strip", p.proj]);
    expect(s.status, s.stderr).toBe(0);
    expectSameTree(readTree(p.proj), before);
  });

  it("answers a bad invocation with exit 1 and writes nothing", () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return beta();\n}\n", "src/b.ts": "export function beta(): number {\n  return 1;\n}\n" });
    const before = readTree(p.proj);
    expect(egr(p, ["anchor"]).status).toBe(1);
    expect(egr(p, ["anchor", "--strip"]).status).toBe(1);
    const bad = egr(p, ["anchor", p.proj, "--direction", "sideways"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/--direction must be/);
    const none = egr(p, ["anchor", join(p.root, "nowhere")]);
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(/does not exist/);
    expectSameTree(readTree(p.proj), before);
  });

  it("a path with no indexed file under it is an error, not a success that did nothing", () => {
    const p = makeProject({ "src/a.ts": "export function alpha(): number {\n  return 1;\n}\n" });
    mkdirSync(join(p.proj, "empty"));
    const r = egr(p, ["anchor", join(p.proj, "empty")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no indexed file under/);
  });
});

// Unit checks of the one function the rest relies on. Labelled as such: the behaviour is proven through the CLI above.
describe("stripContent (unit)", () => {
  const block = (leader: string, inner: string[], hashOverride?: string): string => {
    // Computed by hand here, not with the code under test: sha256 of the trimmed key lines joined by "\n", first 8 hex digits.
    const hash = hashOverride ?? createHash("sha256").update(inner.map((l) => `${leader} ${l}`).join("\n")).digest("hex").slice(0, 8);
    return [BEGIN(leader), ...inner.map((l) => `${leader} ${l}`), END(leader, hash)].join("\n") + "\n";
  };

  it("removes an intact block and nothing else, whatever the indentation", () => {
    const b = block("//", ["calls: x"]);
    const indented = b.split("\n").map((l) => (l ? `\t${l}` : l)).join("\n");
    expect(stripContent(`a\n${b}b\n`).content).toBe("a\nb\n");
    expect(stripContent(`a\n${indented}b\n`).content).toBe("a\nb\n");
    expect(stripContent(`a\n${b}b\n`).blocks).toBe(1);
  });

  it("keeps a block whose hash, key or leader is wrong", () => {
    const wrongHash = block("//", ["calls: x"], "deadbeef");
    expect(stripContent(wrongHash).content).toBe(wrongHash);
    expect(stripContent(wrongHash).lookalikes).toEqual([1, 3]);
    const unknownKey = block("//", ["frobs: x"]);
    expect(stripContent(unknownKey).content).toBe(unknownKey);
    const mixed = block("//", ["calls: x"]).replace("// calls", "# calls");
    expect(stripContent(mixed).content).toBe(mixed);
  });
});

describe("where a block may not go", () => {
  const JSX = [
    "function Row(p: { n: number }) { return p.n; }",
    "export function List() {",
    "  return (",
    "    <ul>",
    "      {wrap({ item(n: number) { return Row({ n }); } })}",
    "    </ul>",
    "  );",
    "}",
    "export function Code() {",
    "  return (",
    "    <ul>",
    "      {",
    "        wrap({ inner(n: number) { return Row({ n }); } })",
    "      }",
    "    </ul>",
    "  );",
    "}",
    "",
  ].join("\n");

  it("a definition on a line that is JSX text gets no block and is listed; one inside braces gets it [anchor-jsx-text]", () => {
    const p = makeProject({ "a.tsx": JSX });
    const r = egr(p, ["anchor", p.proj, "--json"]);
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(join(p.proj, "a.tsx"), "utf8");
    // Between <ul> and {wrap...: the line the block would have gone to is what the page shows.
    expect(text).toContain("    <ul>\n      {wrap({ item(");
    expect(text).toMatch(/egr:anchor v1 end [0-9a-f]{8}\n {8}wrap\(\{ inner/);
    expect(r.stdout).toContain('"unsafe-position"');
    expect(egr(p, ["anchor", "--strip", p.proj]).status).toBe(0);
    expect(readFileSync(join(p.proj, "a.tsx"), "utf8")).toBe(JSX);
  });

  it("a block goes above a comment that is about the next line, not between the two [anchor-next-line-directive]", () => {
    const src = [
      "// plain comment",
      "export function a() { return 1; }",
      "// @ts-expect-error old signature",
      "// eslint-disable-next-line no-unused-vars",
      "export function b() { return a(); }",
      "",
    ].join("\n");
    const p = makeProject({ "a.ts": src });
    expect(egr(p, ["anchor", p.proj]).status).toBe(0);
    const text = readFileSync(join(p.proj, "a.ts"), "utf8");
    expect(text).toContain("// @ts-expect-error old signature\n// eslint-disable-next-line no-unused-vars\nexport function b()");
    expect(text).toMatch(/end [0-9a-f]{8}\n\/\/ @ts-expect-error/);
    expect(text).toMatch(/^\/\/ plain comment\n\/\/ egr:anchor v1 begin/); // an ordinary comment is not moved around
    reindex(p);
    expect(egr(p, ["anchor", p.proj]).status).toBe(0);
    expect(readFileSync(join(p.proj, "a.ts"), "utf8")).toBe(text); // the second run writes the same bytes
    expect(egr(p, ["anchor", "--strip", p.proj]).status).toBe(0);
    expect(readFileSync(join(p.proj, "a.ts"), "utf8")).toBe(src);
  });
});
