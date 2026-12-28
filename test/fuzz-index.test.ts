// SPDX-License-Identifier: MIT
/**
 * Random, badly formed input through the real entry point: files are written to disk, the built `egr index`
 * (with and without `--docs`) reads them, and what it says and what the graph holds are read back.
 *
 * Each batch mixes well formed control files with files made from valid snippets plus random damage, and
 * asks for three things:
 *
 *  1. the run ends by itself, with exit status 0, inside its time limit;
 *  2. the control files are indexed in full (parsed cleanly, their call and their spec are in the graph);
 *  3. nothing is read partly or left out without being said: every file on disk is accounted for, by name.
 *
 * Reproducing: the seed is fixed. `EGR_FUZZ_SEED` overrides it and `EGR_FUZZ_RUNS` sets the number of
 * batches (default 30, about 16 files each). A failure prints the seed and the shrunk batch.
 *
 * Random damage on long snippets does not reach every shape: a file that is ONE definition and ends without a line
 * end has a syntax tree whose root covers exactly that definition. The last test here goes through those one by one.
 *
 * Not counted by design, and so not generated here: `.d.ts` files, directories egr never walks
 * (`node_modules` and the like), and a binary file (a NUL byte near the start) that is not source code.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import * as fc from "fast-check";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

const SEED = Number(process.env.EGR_FUZZ_SEED ?? 20261224);
const RUNS = Number(process.env.EGR_FUZZ_RUNS ?? 30);
/** One `egr index` of a batch takes under a second here; this is the line past which it counts as hung. */
const INDEX_LIMIT_MS = process.env.CI ? 120_000 : 60_000;
/** How long shrinking may go on after the first failing batch: each step is another index run. */
const SHRINK_LIMIT_MS = 30_000;
const POSIX = process.platform !== "win32";

type Lang = "ts" | "js" | "py" | "go" | "java" | "cs" | "md";
const LANGS: Lang[] = ["ts", "js", "py", "go", "java", "cs", "md"];

/** Valid starting points. `{N}` is the file's number, so names and ids do not collide between files. */
const SNIPPETS: Record<Lang, string[]> = {
  ts: [
    "import { x } from './y';\nexport interface S{N} { a: string }\nexport class K{N} implements S{N} {\n  a = `t ${1 + 2} t`;\n  run(): number { return this.helper(); }\n  private helper(): number { return /re[/]/.test(this.a) ? 1 : 0; }\n}\n",
    "// implements SPEC-1\nexport const fz{N} = async <T,>(v: T): Promise<T> => { await Promise.resolve(); return v; };\n/* block */\nfz{N}(1);\n",
  ],
  js: ["const m = require('node:fs');\nfunction fz{N}(a, b = {}) {\n  for (const k of Object.keys(b)) { if (a?.[k]) return `${k}`; }\n  return () => m.existsSync(a);\n}\nmodule.exports = { fz{N} };\n"],
  py: ["import os\nfrom . import x\n\nclass K{N}:\n    \"\"\"Doc.\"\"\"\n    def run(self):\n        return [self.helper(v) for v in os.listdir('.')]\n\n    def helper(self, v):\n        return f'{v!r}'  # c\n"],
  go: ["package main\n\nimport \"fmt\"\n\ntype K{N} struct{ a int }\n\nfunc (k *K{N}) Run() { fmt.Println(`raw`, fz{N}[int](k.a)) }\n\nfunc fz{N}[T any](v T) T { return v }\n"],
  java: ["package p;\nimport java.util.List;\n\npublic class K{N} {\n  /** doc */\n  public int run(List<String> xs) { return xs.stream().mapToInt(s -> helper(s)).sum(); }\n  static int helper(String s) { return \"\"\"\n    block\n    \"\"\".length(); }\n}\n"],
  cs: ["namespace P;\nusing System;\n\npublic record R{N}(int A);\npublic sealed class E{N} : Exception;\npublic class K{N} {\n  public string Run() => $\"{Helper(@\"v\")}\";\n  private static int Helper(string s) { return s.Length; }\n}\n"],
  md: [
    "---\nid: SPEC-F{N}\ntitle: Fuzzed {N}\nrelated:\n  - DEC-{N}\nstatus: draft\n---\n# SPEC-F{N} heading\n\nSee [[DEC-{N}]].\n\n```ts\nconst a = 1;\n```\n",
    "# DEC-{N}: a decision\n\n- status: accepted\n\n~~~\nfence\n~~~\n",
  ],
};

/** Bytes that tend to break a reader: bad UTF-8, NUL and control characters, BOM, line ends, bidi controls. */
const PIECES: number[][] = [
  [0xff], [0xfe, 0xff], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0x80],
  [0x00], [0x01], [0x07], [0x1b, 0x5b, 0x32, 0x4a], [0x7f], [0x0c], [0x0b],
  [0xef, 0xbb, 0xbf], [0x0d], [0x0d, 0x0a], [0x0a], [0x5c],
  [...Buffer.from("\u202e\u2066\u2069\u2028\u2029\u200d\ufeff中é😀")],
];

/** Openers that are then never closed. */
const OPENERS = ['"', "'", "`", "/*", '"""', "'''", "<!--", '@"', '$"{', "```", "~~~", "---\n", "${", "#if X\n", "<<EOF\n", "[[", "---\nid: [\n  : :\n\t- {\n"];

type Op =
  | { op: "truncate"; at: number }
  | { op: "delete"; at: number; len: number }
  | { op: "repeat"; at: number; len: number; times: number }
  | { op: "insert"; at: number; bytes: number[] }
  | { op: "eol"; eol: string; every: number }
  | { op: "longLine"; at: number; unit: string; len: number }
  | { op: "nest"; at: number; open: string; depth: number; close: boolean }
  | { op: "open"; at: number; token: string }
  | { op: "splice"; at: number; from: Lang };

/** A position as a share of the text, in thousandths, so that shrinking moves it to the start. */
const at = fc.nat(1000);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constant("truncate" as const), at }),
  fc.record({ op: fc.constant("delete" as const), at, len: fc.integer({ min: 1, max: 120 }) }),
  fc.record({ op: fc.constant("repeat" as const), at, len: fc.integer({ min: 1, max: 60 }), times: fc.integer({ min: 1, max: 40 }) }),
  fc.record({ op: fc.constant("insert" as const), at, bytes: fc.oneof(fc.constantFrom(...PIECES), fc.array(fc.nat(255), { minLength: 1, maxLength: 24 })) }),
  fc.record({ op: fc.constant("eol" as const), eol: fc.constantFrom("\r\n", "\r"), every: fc.integer({ min: 1, max: 3 }) }),
  // A long line that is one token (a name, blank space) may be very long. A long run of many tokens is kept short:
  // in broken C# the grammar's own error recovery takes time in the square of it (40 s for 120,000 characters of `,1`).
  fc.record({ op: fc.constant("longLine" as const), at, unit: fc.constantFrom("a", " "), len: fc.constantFrom(9_000, 40_000, 120_000) }),
  fc.record({ op: fc.constant("longLine" as const), at, unit: fc.constantFrom("x+", "é", '"', ",1"), len: fc.constant(9_000) }),
  fc.record({ op: fc.constant("nest" as const), at, open: fc.constantFrom("(", "[", "{", "<"), depth: fc.integer({ min: 20, max: 1500 }), close: fc.boolean() }),
  fc.record({ op: fc.constant("open" as const), at, token: fc.constantFrom(...OPENERS) }),
  fc.record({ op: fc.constant("splice" as const), at, from: fc.constantFrom(...LANGS) }),
);

const CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

function damage(text: Buffer, op: Op, n: number): Buffer {
  const pos = "at" in op ? Math.floor((op.at / 1000) * text.length) : 0;
  const put = (piece: Buffer): Buffer => Buffer.concat([text.subarray(0, pos), piece, text.subarray(pos)]);
  switch (op.op) {
    case "truncate":
      return text.subarray(0, pos);
    case "delete":
      return Buffer.concat([text.subarray(0, pos), text.subarray(pos + op.len)]);
    case "repeat":
      return put(Buffer.concat(Array<Buffer>(op.times).fill(text.subarray(pos, pos + op.len))));
    case "insert":
      return put(Buffer.from(op.bytes));
    case "eol": {
      let line = 0;
      return Buffer.from(text.toString("latin1").replace(/\n/g, () => (++line % op.every === 0 ? op.eol : "\n")), "latin1");
    }
    case "longLine":
      return put(Buffer.from(op.unit.repeat(Math.ceil(op.len / op.unit.length))));
    case "nest":
      return put(Buffer.from(op.open.repeat(op.depth) + "1" + (op.close ? CLOSE[op.open]!.repeat(op.depth) : "")));
    case "open":
      return put(Buffer.from(op.token));
    case "splice":
      return put(Buffer.from(SNIPPETS[op.from][0]!.replaceAll("{N}", `${n}x`)));
  }
}

type Content =
  | { kind: "damaged"; snippet: number; ops: Op[] }
  | { kind: "bytes"; bytes: number[] }
  /** A link to nothing: a file that is listed and cannot be read. */
  | { kind: "dangling" };

const contentArb: fc.Arbitrary<Content> = fc.oneof(
  { weight: 14, arbitrary: fc.record({ kind: fc.constant("damaged" as const), snippet: fc.nat(3), ops: fc.array(opArb, { maxLength: 4 }) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("bytes" as const), bytes: fc.constantFrom<number[]>([], [0xef, 0xbb, 0xbf], [0], [0, 0, 0, 0], [0x0d, 0x0a]) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("bytes" as const), bytes: fc.array(fc.nat(255), { maxLength: 600 }) }) },
  ...(POSIX ? [{ weight: 1, arbitrary: fc.record({ kind: fc.constant("dangling" as const) }) }] : []),
);

/** Characters for file and directory names; the ones a POSIX filesystem takes and Windows does not are POSIX only. */
const NAME_CHARS = ["a", "Z", "0", " ", ".", "-", "_", "#", "%", "&", "'", "(", ")", "[", "]", "{", "}", "$", "!", "@", "=", "+", ",", ";", "~", "^", "中", "é", "😀", "\u202e", "\u200d", ...(POSIX ? ['"', "\\", "\n", "\t", ":", "*", "?", "<", ">", "|"] : [])];
const nameArb = fc.array(fc.constantFrom(...NAME_CHARS), { maxLength: 8 }).map((c) => c.join(""));

interface FileSpec {
  lang: Lang;
  name: string;
  dir: string | null;
  content: Content;
}
const fileArb: fc.Arbitrary<FileSpec> = fc.record({ lang: fc.constantFrom(...LANGS), name: nameArb, dir: fc.option(nameArb), content: contentArb });
const batchArb = fc.record({ docs: fc.boolean(), files: fc.array(fileArb, { minLength: 4, maxLength: 12, size: "max" }) });
type Batch = typeof batchArb extends fc.Arbitrary<infer T> ? T : never;

/** `<number>_<name>.<ext>`: the number keeps two names apart even where the filesystem ignores case or Unicode form. */
function pathOf(f: FileSpec, i: number): string {
  const base = `f${i}_${f.name}.${f.lang}`;
  return f.dir === null ? base : `d${i}_${f.dir}/${base}`;
}

function bytesOf(f: FileSpec, i: number): Buffer | null {
  if (f.content.kind === "dangling") return null;
  if (f.content.kind === "bytes") return Buffer.from(f.content.bytes);
  const snippets = SNIPPETS[f.lang];
  let text: Buffer = Buffer.from(snippets[f.content.snippet % snippets.length]!.replaceAll("{N}", String(i)));
  for (const op of f.content.ops) text = damage(text, op, i);
  return text;
}

/** Well formed files that must come through whatever stands next to them: a caller and its callee per language. */
const CONTROLS: Array<{ path: string; text: string; caller: string; callee: string }> = [
  { path: "ctl_ts.ts", caller: "ctlTsCaller", callee: "ctlTsHelper", text: "export function ctlTsHelper(): number { return 1; }\nexport function ctlTsCaller(): number { return ctlTsHelper(); }\n" },
  { path: "ctl_js.js", caller: "ctlJsCaller", callee: "ctlJsHelper", text: "export function ctlJsHelper() { return 1; }\nexport function ctlJsCaller() { return ctlJsHelper(); }\n" },
  { path: "ctl_py.py", caller: "ctl_py_caller", callee: "ctl_py_helper", text: "def ctl_py_helper():\n    return 1\n\ndef ctl_py_caller():\n    return ctl_py_helper()\n" },
  { path: "ctl_go.go", caller: "ctlGoCaller", callee: "ctlGoHelper", text: "package main\n\nfunc ctlGoHelper() int { return 1 }\n\nfunc ctlGoCaller() int { return ctlGoHelper() }\n" },
  { path: "CtlJava.java", caller: "ctlJavaCaller", callee: "ctlJavaHelper", text: "public class CtlJava {\n  static int ctlJavaHelper() { return 1; }\n  static int ctlJavaCaller() { return ctlJavaHelper(); }\n}\n" },
  { path: "CtlCs.cs", caller: "CtlCsCaller", callee: "CtlCsHelper", text: "public class CtlCs {\n  static int CtlCsHelper() { return 1; }\n  static int CtlCsCaller() { return CtlCsHelper(); }\n}\n" },
];
const CONTROL_SPEC = { path: "ctl.md", text: "---\nid: SPEC-9001\ntitle: Control spec\nstatus: draft\n---\n# Control spec\n" };
/** Always broken, so that a damaged file reported as clean cannot go unnoticed. */
const BROKEN = { path: "ctl_broken.ts", text: "export function ((((( {{{{ ;;;\n" };
/**
 * A member chain long enough to overflow the stack while its receiver is read: today this is the input that makes
 * extraction throw, so it is what shows that a file that threw is still reported. It is only required to be accounted for.
 */
const DEEP = { path: "ctl_deep.ts", text: `export function deep(a: any) { a${".b".repeat(8000)}.c(); }\n` };

interface IndexJson {
  code: { files: number; skippedLanguages: unknown[]; skippedUnrecognized: unknown[] };
  unindexedCode: { count: number };
  knowledge?: { docsScanned: number; docsUnresolved: string[]; conflicts: Array<{ setAside?: Array<{ path: string }> }> };
  parseHealth: { total: number; clean: number; partial: number; failed: number };
  unreadableFiles?: Array<{ path: string }>;
}
interface ManifestFile { path: string; errorNodes: number; failed?: string; functions: number }

let egr: BuiltEgr;
beforeAll(() => {
  egr = buildEgr();
}, 120_000);
afterAll(() => egr?.cleanup());

const env = (db: string): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  ENGRAM_DB: db,
});

const posix = (p: string): string => p.split("\\").join("/");
const sorted = (xs: string[]): string[] => [...xs].sort();

async function checkBatch(batch: Batch): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "egr-fuzz-"));
  try {
    const repo = join(tmp, "repo");
    const db = join(tmp, "graph.db");
    const written: Array<{ path: string; bytes: Buffer | null }> = [];
    const write = (path: string, bytes: Buffer | null): void => {
      const full = join(repo, path);
      mkdirSync(dirname(full), { recursive: true });
      if (bytes === null) symlinkSync(join(tmp, "nothing-here"), full);
      else writeFileSync(full, bytes);
      written.push({ path, bytes });
    };
    for (const c of [...CONTROLS, CONTROL_SPEC, BROKEN, DEEP]) write(c.path, Buffer.from(c.text));
    batch.files.forEach((f, i) => write(pathOf(f, i), bytesOf(f, i)));

    // 1. It ends, and ends well (`runEgr` throws when the process has to be killed).
    const run = runEgr(egr.cli, ["index", repo, "--json", ...(batch.docs ? ["--docs"] : [])], { cwd: tmp, env: env(db), timeoutMs: INDEX_LIMIT_MS });
    expect(run.status, run.stderr.slice(-2000)).toBe(0);
    const out = JSON.parse(run.stdout) as IndexJson;
    const manifest = JSON.parse(readFileSync(db.replace(/\.db$/, ".parse-manifest.json"), "utf8")) as { runs: Record<string, { files: ManifestFile[] }> };
    const files = Object.values(manifest.runs).flatMap((r) => r.files);
    const byPath = new Map(files.map((f) => [f.path, f]));

    // 3. Every file on disk is accounted for, by name.
    // A name with a backslash in it (a POSIX name; on Windows it is the separator) is reported, not renamed.
    const refused = written.filter((w) => POSIX && w.path.includes("\\"));
    const readable = written.filter((w) => w.bytes !== null && !refused.includes(w));
    const dangling = written.filter((w) => w.bytes === null && !refused.includes(w));
    const isDoc = (w: { path: string }): boolean => w.path.endsWith(".md");
    const reported = (out.unreadableFiles ?? []).map((f) => f.path);
    expect(sorted(reported), "files reported as unreadable").toEqual(
      sorted([
        ...refused.map((w) => (w.path.includes("\\") ? refusedAt(w.path) : w.path)).filter((p, i, all) => all.indexOf(p) === i),
        ...dangling.filter((w) => !isDoc(w) || batch.docs).map((w) => w.path),
      ]),
    );
    expect(sorted(files.map((f) => f.path)), "source files in the parse record").toEqual(sorted(readable.filter((w) => !isDoc(w)).map((w) => w.path)));
    expect(out.code.skippedLanguages).toEqual([]);
    expect(out.code.skippedUnrecognized).toEqual([]);
    const h = out.parseHealth;
    expect({ files: out.code.files, total: h.total, parts: h.clean + h.partial + h.failed }).toEqual({ files: files.length, total: files.length, parts: files.length });
    expect({ partial: h.partial, failed: h.failed }).toEqual({
      partial: files.filter((f) => f.failed === undefined && f.errorNodes > 0).length,
      failed: files.filter((f) => f.failed !== undefined).length,
    });
    expect(byPath.get(BROKEN.path)!.errorNodes, "the broken control must not read as clean").toBeGreaterThan(0);

    // 2. The control files are whole, as recorded and as the graph holds them.
    for (const c of CONTROLS) {
      const f = byPath.get(c.path)!;
      expect({ path: f.path, errorNodes: f.errorNodes, failed: f.failed }).toEqual({ path: c.path, errorNodes: 0, failed: undefined });
    }
    const conn = GraphConnection.open(db, { readOnly: true });
    try {
      const calls = await conn.query("MATCH (a:Function)-[:CALLS]->(b:Function) RETURN a.id AS caller, b.id AS callee");
      for (const c of CONTROLS) {
        const edge = calls.filter((r) => String(r.caller).startsWith(`${c.path}#`) && String(r.caller).endsWith(c.caller));
        expect(edge.map((r) => String(r.callee).split(/[#.]/).pop()), c.path).toEqual([c.callee]);
      }

      // Documents: without --docs they are counted as not indexed; with it, each one is a node, unnamed or set aside.
      const docs = readable.filter(isDoc);
      if (!batch.docs) {
        // A binary file that is not source is left out of the count by design.
        expect(out.unindexedCode.count).toBe(docs.filter((w) => !w.bytes!.subarray(0, 8000).includes(0)).length);
      } else {
        expect(out.unindexedCode.count).toBe(0);
        const k = out.knowledge!;
        expect(k.docsScanned).toBe(docs.length);
        const nodes = [
          ...(await conn.query("MATCH (n:Spec) RETURN n.id AS id, n.path AS path")),
          ...(await conn.query("MATCH (n:Decision) RETURN n.id AS id, n.path AS path")),
        ];
        const owned = new Set(nodes.map((n) => String(n.path ?? "")));
        const unnamed = new Set(k.docsUnresolved);
        const aside = new Set(k.conflicts.flatMap((c) => (c.setAside ?? []).map((d) => d.path)));
        for (const d of docs) {
          const places = [owned.has(posix(realpathSync.native(join(repo, d.path)))), unnamed.has(d.path), aside.has(d.path)].filter(Boolean).length;
          expect(places, `document ${JSON.stringify(d.path)} must be a node, unnamed or set aside`).toBe(1);
        }
        expect(nodes.filter((n) => n.id === "SPEC-9001")).toHaveLength(1);
      }
    } finally {
      await conn.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The part of a refused path that is reported: up to the first name that holds a backslash. */
function refusedAt(path: string): string {
  const parts = path.split("/");
  return parts.slice(0, parts.findIndex((p) => p.includes("\\")) + 1).join("/");
}

it(
  "indexes randomly damaged files without hanging or losing one unsaid",
  async () => {
    let failedAt: number | undefined;
    const property = fc.asyncProperty(batchArb, async (batch) => {
      // Past the shrinking budget, the smallest batch found so far is the answer.
      if (failedAt !== undefined && Date.now() - failedAt > SHRINK_LIMIT_MS) return;
      try {
        await checkBatch(batch);
      } catch (err) {
        failedAt ??= Date.now();
        throw err;
      }
    });
    try {
      // The report carries the seed, the path to the failing batch, the shrunk batch itself and the assertion.
      await fc.assert(property, { seed: SEED, numRuns: RUNS, plugins: [fc.defaultReporter({ includeErrorInReport: true })] });
    } catch (err) {
      throw new Error(`fuzz failure; rerun with EGR_FUZZ_SEED=${SEED} EGR_FUZZ_RUNS=${RUNS}\n${err instanceof Error ? err.message : String(err)}`);
    }
  },
  // Room for one batch that hangs and one shrinking step that hangs too, so that the report still gets printed
  // before vitest ends the test; CI runners are many times slower than a laptop.
  Math.max(2 * INDEX_LIMIT_MS + SHRINK_LIMIT_MS + 120_000, RUNS * (process.env.CI ? 15_000 : 4_000)),
);

/** One definition per file, in every language whose scopes egr reads; each calls something the file does not define. */
const JS_SINGLE = [
  "function f(){ console.log(1) }",
  "async function f(){ m.x() }",
  "function* f(){ m.x() }",
  "for (const a of b) { function f(){ m.x() } }",
  "class A { go(){ missing.x() } }",
  "class A extends B { }",
  "class A extends B { go(){ this.x(); super.x(); new C().x() } }",
  "const f = () => { const v = new C(); v.x() }",
  "{ class A { go(){ v.x() } } }",
];
const TS_SINGLE = ["function f(a: Foo){ a.x() }", "abstract class A<T extends B> extends C<T> { constructor(private r: D){ super() } go(){ this.r.x() } }", "namespace N { class A { go(b: B){ b.x() } } }"];
const SINGLE: Record<string, string[]> = {
  js: JS_SINGLE,
  ts: [...JS_SINGLE, ...TS_SINGLE],
  tsx: [...JS_SINGLE, ...TS_SINGLE, "function F(){ return <div onClick={() => m.x()}/> }"],
  py: ["class A(B): pass", "def f():\n  m.x()", "async def f(a: B):\n  a.x()", "class A(B):\n  def go(self):\n    self.x(); super().x(); C().x()", "class A:\n  class B(C):\n    r: D\n    def go(self): self.r.x()"],
};
/** What three such small files may take: they take a third of a second here. */
const ONE_FILE_LIMIT_MS = process.env.CI ? 60_000 : 5_000;

it.each(Object.entries(SINGLE).flatMap(([ext, sources]) => sources.map((source): [string, string] => [ext, source])))(
  "a .%s file that is one definition without a line end is indexed: %j [single-definition]",
  (ext, source) => {
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-single-")));
    try {
      const home = join(tmp, "home");
      mkdirSync(home);
      const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config") };
      const repo = join(tmp, "repo");
      mkdirSync(repo);
      const leads = { plain: "", blank: "\n", blanks: "\n\n  \n" };
      for (const [name, lead] of Object.entries(leads)) writeFileSync(join(repo, `${name}.${ext}`), lead + source);
      const r = runEgr(egr.cli, ["index", repo, "--json"], { env: { ...env, ENGRAM_DB: join(tmp, "g.db") }, cwd: tmp, timeoutMs: ONE_FILE_LIMIT_MS });
      const h = (JSON.parse(r.stdout) as { parseHealth: { clean: number; partial: number; failed: number } }).parseHealth;
      expect({ status: r.status, clean: h.clean, partial: h.partial, failed: h.failed }).toEqual({ status: 0, clean: 3, partial: 0, failed: 0 });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  },
  2 * ONE_FILE_LIMIT_MS + 5_000,
);
