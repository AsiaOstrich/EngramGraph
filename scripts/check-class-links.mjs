#!/usr/bin/env node
// SPDX-License-Identifier: MIT
//
// Compares egr's method calls with what Python and TypeScript themselves say the receiver is.
//
// egr decides which class `x.send()` is sent to from the syntax tree alone. This script asks somebody else:
//   1. Every file: a method of a class defined inside a function can only be reached from inside that function.
//   2. Python: `class-links-oracle.py` works out the class with the standard library's `ast` and `symtable`.
//   3. TypeScript / JavaScript: the TypeScript checker says which declaration `x.send` is.
// An edge is wrong when every call of that method in the caller is one the other side can tell, and none of them
// reaches the edge's target. What the other side cannot tell is counted, never passed over.
//
// Two kinds of edge are counted apart and do not fail the run, because no class was read for them: those at the
// confidence of a bare name match (0.4), and those where egr could not tell the receiver's class and took the one
// function of the name in the file. To know which these are, the script runs egr's own source with a note taken of
// every answer of `ClassIndex.resolve`; with --dist there is no such note and every edge above 0.4 counts.
//
// Usage:
//   node scripts/check-class-links.mjs <dir> [<dir> ...]       check every source file below each directory
//     --limit <n>      only the first n files, sorted by path
//     --dist <dir>     ask a build of egr instead of the source here (to compare with an older one)
//     --max-show <n>   how many wrong edges to print (default 20)
//     --show-names     print the wrong edges that no class was read for as well
//     --json           machine-readable output
//   node scripts/check-class-links.mjs --self-test             check that the script itself can tell right from wrong
//
// Exit code: 0 no wrong edge | 1 wrong edges | 2 could not measure (no files, no Python, no build)

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const NAME_MATCH = 0.4;
const SKIPPED_DIRS = new Set(["node_modules", ".git", "dist", "coverage"]);
const JS_LIKE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(name);
  return at < 0 ? fallback : args.splice(at, 2)[1];
};
const flag = (name) => {
  const at = args.indexOf(name);
  if (at >= 0) args.splice(at, 1);
  return at >= 0;
};
const limit = Number(option("--limit", "0"));
const dist = option("--dist", undefined);
const maxShow = Number(option("--max-show", "20"));
const asJson = flag("--json");
const showNames = flag("--show-names");
const selfTest = flag("--self-test");

function cannotMeasure(why) {
  console.error(`check-class-links: could not measure: ${why}`);
  process.exit(2);
}

/** `caller\ntarget` of every link that egr made because it knew the receiver's class; `undefined` with --dist. */
let byClass;

async function loadEgr() {
  if (dist !== undefined) {
    const entry = join(resolve(dist), "index.js");
    if (!existsSync(entry)) cannotMeasure(`${entry} does not exist`);
    return (await import(pathToFileURL(entry).href)).extractProject;
  }
  // inside the repository, so that the packages egr imports are found; `dist-test-*` is ignored by git
  const repo = join(here, "..");
  const out = mkdtempSync(join(repo, "dist-test-links-"));
  try {
    const walk = (dir) => {
      mkdirSync(join(out, relative(repo, dir)), { recursive: true });
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name);
        if (e.isDirectory()) walk(path);
        else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) {
          const js = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: path }).outputText;
          writeFileSync(join(out, relative(repo, path)).replace(/\.ts$/, ".js"), js);
        }
      }
    };
    walk(join(repo, "src"));
    for (const own of ["package.json", "language-support.js"]) writeFileSync(join(out, own), readFileSync(join(repo, own)));
    const load = (path) => import(pathToFileURL(join(out, "src", "code-graph", path)).href);
    const { ClassIndex } = await load("class-resolve.js");
    const { extractProject } = await load("extractor.js");
    byClass = new Set();
    const resolveOnce = ClassIndex.prototype.resolve;
    const read = new Map();
    ClassIndex.prototype.resolve = function (f, callee, receiver, ...rest) {
      const outcome = resolveOnce.call(this, f, callee, receiver, ...rest);
      // the caller is not handed over: it is the next of the file's calls of this name on this receiver
      let at = read.get(f) ?? 0;
      while (at < f.calls.length && (f.calls[at][1] !== callee || f.calls[at][3] !== receiver)) at++;
      if (at === f.calls.length) throw new Error(`${f.path}: the calls are not resolved in the order they are kept`);
      read.set(f, at + 1);
      if (outcome.kind === "link") byClass?.add(`${f.calls[at][0]}\n${outcome.to}`);
      return outcome;
    };
    return extractProject;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function sourceFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory() && !SKIPPED_DIRS.has(e.name)) walk(path);
      else if (e.isFile() && (JS_LIKE.test(e.name) || e.name.endsWith(".py"))) out.push(relative(root, path).split(sep).join("/"));
    }
  };
  walk(root);
  out.sort();
  return limit > 0 ? out.slice(0, limit) : out;
}

/** egr's functions by id, with every line a definition of that id starts on, and its CALLS edges. */
function egrGraph(extractProject, root, files) {
  const { fragment } = extractProject(files.map((path) => ({ path, source: readFileSync(join(root, path), "utf8") })));
  const functions = new Map();
  const classes = new Set();
  for (const n of fragment.nodes) {
    if (n.label === "Class") classes.add(n.id);
    if (n.label !== "Function") continue;
    const p = n.properties;
    const lines = Array.isArray(p.definition_lines) && p.definition_lines.length > 0 ? p.definition_lines : [p.start_line];
    functions.set(n.id, { lines, start: p.start_line, end: p.end_line });
  }
  const edges = fragment.edges.filter((e) => e.label === "CALLS").map((e) => ({ from: e.from, to: e.to, confidence: e.properties.confidence }));
  return { functions, classes, edges };
}

const fileOf = (id) => id.slice(0, id.indexOf("#"));
const pathOf = (id) => id.slice(id.indexOf("#") + 1);
const methodOf = (id) => id.slice(Math.max(id.lastIndexOf("."), id.indexOf("#")) + 1);

/** The function around the class an id's method belongs to, when there is one. */
function functionAround(graph, id) {
  const parts = pathOf(id).split(".");
  if (parts.length < 3 || !graph.classes.has(`${fileOf(id)}#class:${parts.at(-2)}`)) return undefined;
  for (let i = parts.length - 2; i > 0; i--) {
    const outer = `${fileOf(id)}#${parts.slice(0, i).join(".")}`;
    if (graph.functions.has(outer)) return outer;
  }
  return undefined;
}

function pythonSites(root, files) {
  const py = files.filter((f) => f.endsWith(".py"));
  if (py.length === 0) return { sites: new Map(), unparsed: [] };
  const r = spawnSync("python3", ["-I", join(here, "class-links-oracle.py")], { input: JSON.stringify({ root, files: py }), encoding: "utf8", maxBuffer: 1 << 30 });
  if (r.status !== 0) cannotMeasure(`python3 exited ${r.status}: ${(r.stderr || String(r.error)).slice(-600)}`);
  const out = JSON.parse(r.stdout);
  const sites = new Map();
  for (const [file, caller, method, line, verdict, reached] of out.sites) {
    const key = `${file}#${caller}\n${method}`;
    if (!sites.has(key)) sites.set(key, []);
    sites.get(key).push({ line, verdict, reached: new Set(reached.map(([f, l]) => `${f}:${l}`)) });
  }
  return { sites, unparsed: out.unparsed };
}

/** Every `x.m()` of the JS-like files, with the lines of the declaration the checker finds for `m`. */
function typescriptSites(root, files) {
  const mine = files.filter((f) => JS_LIKE.test(f));
  const sites = new Map();
  const above = new Map();
  if (mine.length === 0) return { sites, above };
  const program = ts.createProgram(
    mine.map((f) => join(root, f)),
    { allowJs: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve, strict: true },
  );
  const checker = program.getTypeChecker();
  const known = new Set(mine);
  const place = (node) => {
    const source = node.getSourceFile();
    const file = relative(root, source.fileName).split(sep).join("/");
    return known.has(file) ? `${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}` : undefined;
  };
  const isFunction = (d) => ts.isMethodDeclaration(d) || ts.isGetAccessor(d) || ts.isSetAccessor(d) || ts.isFunctionDeclaration(d);
  const holdsFunction = (d) => (ts.isPropertyDeclaration(d) || ts.isPropertyAssignment(d) || ts.isVariableDeclaration(d)) && d.initializer !== undefined && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer));
  const judge = (call) => {
    let symbol = checker.getSymbolAtLocation(call.expression.name);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    const declarations = symbol?.declarations ?? [];
    if (declarations.length === 0) return { verdict: "unknown", reached: new Set() };
    const reached = new Set();
    for (const d of declarations) {
      const at = place(d);
      if (at === undefined) continue; // the standard library or a package
      if (!isFunction(d) && !holdsFunction(d)) return { verdict: "unknown", reached: new Set() }; // an interface, a type
      reached.add(at);
      if (d.initializer) reached.add(place(d.initializer));
      if (d.name) reached.add(place(d.name));
    }
    return { verdict: "told", reached };
  };
  const visit = (file, source) => (node) => {
    const called = ts.isCallExpression(node) ? (ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression) : undefined;
    if (called && ts.isIdentifier(called)) {
      const key = `${file}\n${called.text}`;
      if (!sites.has(key)) sites.set(key, []);
      // `send()` is not sent to an object, but can be why an edge is there
      const said = called === node.expression ? { verdict: "unknown", reached: new Set() } : judge(node);
      sites.get(key).push({ line: source.getLineAndCharacterOfPosition(called.getStart(source)).line + 1, ...said });
    }
    // for a method that overrides one: where the overridden ones are
    if (ts.isClassLike(node)) {
      const type = checker.getTypeAtLocation(node);
      const own = node.members.filter((m) => (isFunction(m) || holdsFunction(m)) && m.name);
      const seen = new Set();
      const climb = (t) => {
        for (const base of t.isClassOrInterface?.() ? (checker.getBaseTypes(t) ?? []) : []) {
          if (seen.has(base)) continue;
          seen.add(base);
          for (const m of own) {
            for (const d of base.getProperty(m.name.getText())?.declarations ?? []) {
              const at = place(d);
              if (at) above.set(place(m), (above.get(place(m)) ?? new Set()).add(at));
            }
          }
          climb(base);
        }
      };
      climb(type);
    }
    ts.forEachChild(node, visit(file, source));
  };
  for (const file of mine) {
    const source = program.getSourceFile(join(root, file));
    if (source) visit(file, source)(source);
  }
  return { sites, above };
}

function check(extractProject, root) {
  const files = sourceFiles(root);
  if (files.length === 0) cannotMeasure(`no source file below ${root}`);
  const graph = egrGraph(extractProject, root, files);
  const python = pythonSites(root, files);
  const script = typescriptSites(root, files);
  const result = { root, files: files.length, edges: graph.edges.length, toLocalClass: 0, agreed: 0, guesses: { agreed: 0, wrong: [] }, notJudged: 0, notJudgedByClass: 0, notRead: python.unparsed, missing: [], wrong: [], wrongByName: [] };
  const reachedByEdge = new Set();
  for (const e of graph.edges) {
    const around = functionAround(graph, e.to);
    if (around) {
      result.toLocalClass++;
      if (e.from !== around && !e.from.startsWith(`${around}.`)) {
        result.wrong.push({ rule: "local-class", ...e });
        continue;
      }
    }
    const file = fileOf(e.from);
    const isPython = file.endsWith(".py");
    const method = methodOf(e.to);
    const caller = graph.functions.get(e.from);
    const sites = isPython ? python.sites.get(`${e.from}\n${method}`) : script.sites.get(`${file}\n${method}`)?.filter((s) => caller && s.line >= caller.start && s.line <= caller.end);
    const targets = (graph.functions.get(e.to)?.lines ?? []).map((l) => `${fileOf(e.to)}:${l}`);
    const reaches = (s) => targets.some((t) => s.reached.has(t) || [...(script.above.get(t) ?? [])].some((o) => s.reached.has(o)));
    const agreed = sites?.some(reaches) ?? false;
    if (agreed) for (const t of targets) reachedByEdge.add(`${e.from}\n${t}`);
    if (!sites || sites.length === 0 || (!agreed && sites.some((s) => s.verdict === "unknown"))) {
      result.notJudged++;
      if (byClass?.has(`${e.from}\n${e.to}`)) result.notJudgedByClass++;
    }
    else if (e.confidence <= NAME_MATCH) {
      if (agreed) result.guesses.agreed++;
      else result.guesses.wrong.push(e);
    }
    else if (agreed) result.agreed++;
    else {
      const read = byClass === undefined || byClass.has(`${e.from}\n${e.to}`);
      (read ? result.wrong : result.wrongByName).push({ rule: isPython ? "python" : "typescript", ...e, expected: [...new Set(sites.flatMap((s) => [...s.reached]))] });
    }
  }
  // The other way round, for Python: what the oracle can tell and egr has no edge for (information, not a failure).
  // A function that calls itself has no edge in the graph.
  for (const [key, sites] of python.sites) {
    const from = key.slice(0, key.indexOf("\n"));
    const self = graph.functions.get(from)?.lines.map((l) => `${fileOf(from)}:${l}`);
    if (self) for (const s of sites) if (s.reached.size > 0 && !self.some((t) => s.reached.has(t)) && ![...s.reached].some((t) => reachedByEdge.has(`${from}\n${t}`))) result.missing.push({ from, method: key.slice(key.indexOf("\n") + 1), line: s.line, expected: [...s.reached] });
  }
  return result;
}

const SELF_TEST = {
  "client.py": "class Client:\n    def send(self):\n        return 1\n",
  "use.py": `from client import Client


def real():
    c = Client()
    return c.send()


def shadowed(Client):
    return Client().send()


def double():
    class Client:
        def send(self):
            return 0

    return [Client().send() for _ in range(2)]
`,
  "a.ts": `export class Client { send() { return 1; } }
export function real() { return new Client().send(); }
export function double() {
  class Client { send() { return 0; } }
  return new Client().send();
}
`,
};
const SELF_TEST_RIGHT = [
  ["use.py#real", "client.py#Client.send"],
  ["use.py#double", "use.py#double.Client.send"],
  ["a.ts#real", "a.ts#Client.send"],
  ["a.ts#double", "a.ts#double.Client.send"],
];
const SELF_TEST_WRONG = [
  ["use.py#real", "use.py#double.Client.send"],
  ["use.py#shadowed", "client.py#Client.send"],
  ["use.py#double", "client.py#Client.send"],
  ["a.ts#real", "a.ts#double.Client.send"],
  ["a.ts#double", "a.ts#Client.send"],
];

/** Edges known to be right and wrong go through the same comparison; each has to come out as what it is. */
function runSelfTest(extractProject) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "egr-class-links-")));
  try {
    for (const [name, content] of Object.entries(SELF_TEST)) writeFileSync(join(root, name), content);
    const withEdges = (pairs) => (input) => {
      const r = extractProject(input);
      r.fragment.edges = pairs.map(([from, to]) => ({ label: "CALLS", from, to, properties: { confidence: 0.8 } }));
      return r;
    };
    byClass = undefined; // the edges are made here, not by egr
    const right = check(withEdges(SELF_TEST_RIGHT), root);
    const wrong = check(withEdges(SELF_TEST_WRONG), root);
    const ok = right.wrong.length === 0 && right.agreed === SELF_TEST_RIGHT.length && wrong.wrong.length === SELF_TEST_WRONG.length;
    console.log(`self-test: ${right.agreed}/${SELF_TEST_RIGHT.length} right edges accepted, ${wrong.wrong.length}/${SELF_TEST_WRONG.length} wrong edges found: ${ok ? "ok" : "FAILED"}`);
    if (!ok) console.log(JSON.stringify({ right, wrong }, null, 2));
    return ok ? 0 : 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const extractProject = await loadEgr();
if (selfTest) process.exit(runSelfTest(extractProject));
if (args.length === 0) cannotMeasure("name at least one directory");

const results = args.map((dir) => check(extractProject, realpathSync(resolve(dir))));
if (asJson) console.log(JSON.stringify(results, null, 2));
else {
  for (const r of results) {
    console.log(`${r.root}: ${r.files} files, ${r.edges} calls, ${r.toLocalClass} to a class inside a function`);
    console.log(`  told by the other side: ${r.agreed} right, ${r.wrong.length} WRONG; ${r.notJudged} not told (${r.notJudgedByClass} of them linked by class)`);
    console.log(`  no class read: ${r.wrongByName.length} of the name in the file but not meant; at ${NAME_MATCH}: ${r.guesses.agreed} right, ${r.guesses.wrong.length} not`);
    console.log(`  Python calls the other side can tell and egr has no edge for: ${r.missing.length}`);
    if (r.notRead.length > 0) console.log(`  files the Python side could not read: ${r.notRead.join("; ")}`);
    for (const w of [...r.wrong, ...(showNames ? r.wrongByName : [])].slice(0, maxShow)) console.log(`  WRONG [${w.rule}] ${w.from} -> ${w.to} (${w.confidence})${w.expected ? ` expected ${w.expected.join(", ") || "none"}` : ""}`);
  }
}
process.exit(results.some((r) => r.wrong.length > 0) ? 1 : 0);
