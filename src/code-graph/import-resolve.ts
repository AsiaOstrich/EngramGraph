/**
 * Pick one definition among several of the same name by what the CALLER's file imports (decision 736A).
 *
 * {@link resolveFacts} binds a call by its bare name: same file first, then the one definition in the whole batch,
 * else the call is dropped as ambiguous. Two functions named `render` in different files are therefore never
 * linked from any caller outside their own file, even when the caller says exactly which one it means
 * (`from a.util import render`). This module is what says it.
 *
 * It only ever CHOOSES AMONG the candidate ids it is handed (the definitions of that name). It does not invent a
 * link and it does not look at a call that already resolved. When the imports do not name exactly one candidate
 * — the module is not in the project, the name is imported twice from different places, the receiver is not an
 * imported module, the target is not a top-level definition — it returns `undefined` and the call stays
 * ambiguous. Not guessing is the point: a wrong edge is worse than a missing one.
 *
 * What counts as evidence, for a call `callee` made on `receiver` (see `tag-query-engine.ts`'s `receiverOf`):
 *
 *  - no receiver (`render()`): the file imported the name — `from a.util import render` /
 *    `import { render } from "./a"`. The module is found, the name followed through the module's own re-exports
 *    (`__init__.py`, a barrel `index.ts`) to the file that defines it;
 *  - a receiver that is an imported module (`import b.util as bu` + `bu.render()`, `from pkg import util` +
 *    `util.render()`, `import * as ns` + `ns.render()`): the module's definition of `callee`, followed the same way;
 *  - a receiver that is an imported class (`from m import Foo` + `Foo.make()`): `Foo`'s method of that name.
 *
 * Anything else — `self.render()`, `obj.render()`, `f().render()` — has no evidence here and stays ambiguous.
 *
 * Module -> file resolution is by path inside the batch only:
 *
 *  - Python relative imports (`.x`, `..p.q`) count from the importing file's directory; an absolute `a.b.c` is
 *    looked up by the dotted name each Python file answers to, computed from its own package root (the first
 *    directory from which every directory down to the file has an `__init__.py`) and from the index root. The
 *    package root, not the index root, because `egr index` is often pointed at a repository whose package sits
 *    under `src/`. Pointed at the package itself, the index root is a directory of that dotted name, which no path below
 *    it shows ({@link belowRoot});
 *  - TypeScript / JavaScript: only relative specifiers (`./x`, `../y.js`), tried as the file itself, with each
 *    TypeScript / JavaScript extension, and as `<dir>/index.<ext>`. A package name or a `tsconfig` path alias is not
 *    resolved: a function stays ambiguous (documented limit). For a class, {@link filesByTail} says which files of the
 *    project such a specifier can name.
 *
 * Everything here is a pure function of the facts, so an incremental run that resolves the previous and the new
 * facts gets the same answer a full run would.
 */

import { posix } from "node:path";

import type { FileFacts } from "./extractor.js";
import { importFamilyOf, type ImportBinding, type ImportFamily } from "./import-bindings.js";
import { nodeModule } from "./not-the-projects.js";

/** The per-batch lookup tables the resolution reads; build once per {@link resolveFacts} call. */
export interface ImportIndex {
  byPath: Map<string, FileFacts>;
  /** Python dotted module name -> the Python files that answer to it. */
  pythonModules: Map<string, FileFacts[]>;
  fnIds: Map<FileFacts, Set<string>>;
  /** The names that mean a class in the file's module itself: not a class inside another class or a function. */
  classNames: Map<FileFacts, Set<string>>;
  /** Every name a TypeScript / JavaScript file of the batch exports (`FileFacts.exports`). */
  exported: Set<string>;
  /** What modules give under a name that is not simply their own (`FileFacts.exportRefs`). */
  given: Map<FileFacts, Given>;
  /**
   * Every directory name and file stem a Python file of the batch sits under or carries (`src/pkg/_models.py` ->
   * `src`, `pkg`, `_models`). An absolute import whose first segment is none of these cannot name a module of this
   * project, however the project's packages are laid out (see {@link isOutsideModule}).
   */
  pythonNames: Set<string>;
  /** The names of the directories down to the index root, when that is itself a Python package (it holds an `__init__.py`). */
  rootPackage?: readonly string[];
  /** Last path segment, without extension -> the TypeScript / JavaScript files a specifier that ends so can name. Built when first asked for. */
  ecmaByStem?: Map<string, Array<{ stem: string; file: FileFacts }>>;
}

interface Given {
  /** A CommonJS module: what `require` gives of it is what it assigns to `exports`. */
  commonjs: boolean;
  /** name (`=`: `module.exports`) -> the reference it stands for, read in the module. */
  refs: Map<string, string>;
  /** Modules whose exports are all among this one's. */
  stars: string[];
}

const ECMA_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** @param root the directory the paths of `facts` are relative to, when it is known */
export function buildImportIndex(facts: readonly FileFacts[], root?: string): ImportIndex {
  const byPath = new Map<string, FileFacts>();
  const fnIds = new Map<FileFacts, Set<string>>();
  const classNames = new Map<FileFacts, Set<string>>();
  const given = new Map<FileFacts, Given>();
  for (const f of facts) {
    if (f.exportRefs) {
      const own: Given = { commonjs: false, refs: new Map(), stars: [] };
      for (const [name, ref] of f.exportRefs) {
        if (name === "?") own.commonjs = true;
        else if (name === "*") own.stars.push(ref);
        else own.refs.set(name, ref);
      }
      given.set(f, own);
    }
    byPath.set(f.path, f);
    fnIds.set(f, new Set(f.fnIds));
    // a class with a plain name as its key is the module's (`receiver-type.ts`, ClassFact)
    const own = (f.classes ?? []).map(([key]) => key).filter((key) => !/[.~&]/.test(key));
    classNames.set(f, new Set([...own, ...(f.classNames ?? []).map(([name]) => name)]));
  }

  // Python: which directories are packages, then the dotted names each file answers to.
  const pythonFiles = facts.filter((f) => f.language === "python");
  const packageDirs = new Set<string>();
  for (const f of pythonFiles) if (posix.basename(f.path) === "__init__.py") packageDirs.add(posix.dirname(f.path));
  const pythonModules = new Map<string, FileFacts[]>();
  const pythonNames = new Set<string>();
  for (const f of pythonFiles) for (const part of f.path.replace(/\.py$/, "").split("/")) if (part !== "" && part !== ".") pythonNames.add(part);
  const add = (key: string, f: FileFacts): void => {
    const list = pythonModules.get(key);
    if (!list) pythonModules.set(key, [f]);
    else if (!list.includes(f)) list.push(f);
  };
  for (const f of pythonFiles) {
    const stem = f.path.replace(/\.py$/, "");
    const isInit = posix.basename(stem) === "__init__";
    // the module's own dotted path: `src/beta/inner/sub.py` -> src, beta, inner, sub; `src/alpha/__init__.py` -> src, alpha
    const parts = (isInit ? posix.dirname(stem) : stem).split("/").filter((p) => p !== "" && p !== ".");
    if (parts.length === 0) continue;
    // From the index root: the dotted path of the file as it sits.
    add(parts.join("."), f);
    // From the package root: step up while the directory is itself a package. The directories that must be packages
    // are all of `parts` for an `__init__.py` (its own directory is the package) and all but the last otherwise.
    const chain = isInit ? parts : parts.slice(0, -1);
    let start = chain.length;
    while (start > 0 && packageDirs.has(chain.slice(0, start).join("/"))) start -= 1;
    if (start > 0) add(parts.slice(start).join("."), f);
  }
  const rootPackage = root !== undefined && packageDirs.has(".") ? root.split(/[\\/]/).filter((p) => p !== "") : [];
  const exported = new Set<string>();
  for (const f of facts) for (const name of f.exports ?? []) exported.add(name);
  return { byPath, pythonModules, fnIds, classNames, given, exported, pythonNames, ...(rootPackage.length > 0 ? { rootPackage } : {}) };
}

// -- spec -> file ---------------------------------------------------------------------------------------------------

/**
 * What an absolute Python module name names below the index root, when the root is a package and the name starts with it:
 * `pkg.base` -> `base`, `pkg` -> `""` for the root `.../pkg`; `pkg.inner.x` -> `x` for the root `.../pkg/inner`. Decided by
 * the root's path and the files alone, which an incremental run knows for both sides of its difference.
 */
function belowRoot(ix: ImportIndex, spec: string): string | undefined {
  const root = ix.rootPackage;
  if (!root) return undefined;
  const parts = spec.split(".");
  for (let n = Math.min(parts.length, root.length); n > 0; n--) {
    if (root.slice(-n).every((dir, i) => dir === parts[i])) return parts.slice(n).join(".");
  }
  return undefined;
}

function resolvePythonModule(ix: ImportIndex, from: FileFacts, spec: string): FileFacts | undefined {
  const dots = /^\.*/.exec(spec)![0].length;
  const rest = spec.slice(dots);
  if (dots > 0) {
    let base = posix.dirname(from.path);
    for (let i = 1; i < dots; i++) base = posix.dirname(base);
    const stem = rest === "" ? base : posix.join(base, rest.replace(/\./g, "/"));
    const norm = posix.normalize(stem);
    const init = ix.byPath.get(`${norm === "." ? "" : `${norm}/`}__init__.py`);
    // `from . import x` names the package itself, never a sibling module that happens to share its directory's name
    return rest === "" ? init : (ix.byPath.get(`${norm}.py`) ?? init);
  }
  const below = belowRoot(ix, rest);
  if (below !== undefined) {
    const stem = below.replace(/\./g, "/");
    const own = below === "" ? ix.byPath.get("__init__.py") : (ix.byPath.get(`${stem}.py`) ?? ix.byPath.get(`${stem}/__init__.py`));
    if (own && own !== from) return own;
  }
  const hits = (ix.pythonModules.get(rest) ?? []).filter((h) => h !== from);
  if (hits.length <= 1) return hits[0];
  // Several files answer to this name: the nearest one to the importer wins, a tie wins nothing.
  const near = (h: FileFacts): number => {
    const a = from.path.split("/");
    const b = h.path.split("/");
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };
  const best = Math.max(...hits.map(near));
  const top = hits.filter((h) => near(h) === best);
  return top.length === 1 ? top[0] : undefined;
}

function resolveEcmaModule(ix: ImportIndex, from: FileFacts, spec: string): FileFacts | undefined {
  if (!spec.startsWith(".")) return undefined; // a package or a path alias: not in this project's file set by name
  const base = posix.normalize(posix.join(posix.dirname(from.path), spec));
  const candidates: string[] = [];
  // `./x.js` is how TypeScript names `./x.ts`
  const swap: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
  const ext = posix.extname(base);
  if (ECMA_EXTENSIONS.includes(ext)) {
    candidates.push(base);
    for (const alt of swap[ext] ?? []) candidates.push(base.slice(0, -ext.length) + alt);
  }
  for (const e of ECMA_EXTENSIONS) candidates.push(base + e);
  for (const e of ECMA_EXTENSIONS) candidates.push(posix.join(base, `index${e}`));
  for (const c of candidates) {
    const hit = ix.byPath.get(c);
    if (hit) return hit;
  }
  return undefined;
}

/** Whether a TypeScript / JavaScript import names its module by a package name or a path alias, not by a path. */
export function isByName(spec: string): boolean {
  return !spec.startsWith(".");
}

/**
 * The files of the project a package name or a path alias can stand for: what follows its first segment (`@/lib/base`,
 * `@app/lib/base`, `src/lib/base` -> `lib/base`) is the end of the file's path, or of its directory's for an `index`
 * file. Nothing says so for sure, the alias is in a configuration egr does not read. A name of one segment (`react`) can
 * stand for none.
 */
export function filesByTail(ix: ImportIndex, spec: string): FileFacts[] {
  const tail = spec.split("/").slice(1).join("/").replace(/\.[cm]?[jt]sx?$/, "");
  if (tail === "") return [];
  if (!ix.ecmaByStem) {
    ix.ecmaByStem = new Map();
    for (const file of ix.byPath.values()) {
      if (importFamilyOf(file.language) !== "ecmascript") continue;
      const stem = file.path.replace(/\.[cm]?[jt]sx?$/, "").replace(/(?<=[^/])\/index$/, "");
      const last = posix.basename(stem);
      const list = ix.ecmaByStem.get(last);
      if (list) list.push({ stem, file });
      else ix.ecmaByStem.set(last, [{ stem, file }]);
    }
  }
  return (ix.ecmaByStem.get(posix.basename(tail)) ?? []).filter((f) => f.stem === tail || f.stem.endsWith(`/${tail}`)).map((f) => f.file);
}

function resolveModule(ix: ImportIndex, from: FileFacts, spec: string): FileFacts | undefined {
  const family = importFamilyOf(from.language);
  if (family === "python") return resolvePythonModule(ix, from, spec);
  if (family === "ecmascript") return resolveEcmaModule(ix, from, spec);
  return undefined;
}

/** `pkg` + `sub` -> `pkg.sub`; `.` + `x` -> `.x`; `.p` + `x` -> `.p.x` */
function joinSpec(spec: string, name: string): string {
  return /\.$/.test(spec) ? spec + name : `${spec}.${name}`;
}

// -- what a module exports ------------------------------------------------------------------------------------------

/** Where an exported name ends up. `ref`: the module does not define it under that name; read the reference in `file`. */
type Exported = { kind: "def"; file: FileFacts; name: string; ref?: string } | { kind: "module"; file: FileFacts };

/** The module a reference takes as a whole (`module.exports = require("./x")`), as written. */
function wholeModule(ref: string | undefined): string | undefined {
  const [local, spec, name, rest] = ref?.split("|") ?? [];
  return local?.startsWith("@") && name === "=" && rest === "" ? spec : undefined;
}

const MAX_REEXPORT_DEPTH = 6;

/** The binding of `local` in `f`, `null` when there is none, `"conflict"` when the file binds it to two different things. */
function bindingOf(f: FileFacts, local: string): ImportBinding | null | "conflict" {
  let found: ImportBinding | null = null;
  for (const b of f.bindings ?? []) {
    if (b[0] !== local) continue;
    if (found && (found[1] !== b[1] || found[2] !== b[2])) return "conflict";
    found = b;
  }
  return found;
}

/**
 * What `name` is, as seen from module file `m`: a function or class it defines at the top level, a module it
 * re-exports or contains, or whatever one of its re-exports leads to. `undefined` when it cannot be told apart.
 *
 * @param classes the name is wanted as a class: also what the module exports under it in other words
 *                (`FileFacts.exportRefs`). A call of a function by its bare name is not resolved through those.
 */
function lookupExport(ix: ImportIndex, m: FileFacts, name: string, depth = 0, seen: Set<FileFacts> = new Set(), classes = false): Exported | undefined {
  if (depth > MAX_REEXPORT_DEPTH || seen.has(m)) return undefined;
  seen.add(m);
  const id = moduleIdOfFacts(m);
  const given = classes ? ix.given.get(m) : undefined;
  // `export { Wrapped as Client }` is what an importer gets, also where the module has a `class Client` of its own
  const said = given?.refs.get(name);
  if (said !== undefined) return { kind: "def", file: m, name, ref: said };
  if (ix.fnIds.get(m)!.has(`${id}#${name}`) || ix.classNames.get(m)!.has(name)) return { kind: "def", file: m, name };
  // `import C from "./c"` of a CommonJS module takes what it exports
  const whole = name === "default" && m.defaultExport === undefined ? given?.refs.get("=") : undefined;
  if (whole !== undefined) return { kind: "def", file: m, name, ref: whole };
  // the module's default export: what it defines itself, or an import it passes on (`import C from "./c"; export default C`)
  if (name === "default" && m.defaultExport !== undefined) return lookupExport(ix, m, m.defaultExport, depth + 1, new Set([...seen].filter((f) => f !== m)), classes);

  const b = bindingOf(m, name);
  if (b === "conflict") return undefined;
  if (b && b[0] !== "*") {
    const target = resolveModule(ix, m, b[1]);
    if (b[2] === "") return target ? { kind: "module", file: target } : undefined; // `import x as name`
    if (target) {
      const via = lookupExport(ix, target, b[2], depth + 1, new Set(seen), classes);
      if (via) return via;
    }
    // `from pkg import sub`: `sub` can be a module rather than a name inside pkg
    const sub = resolveModule(ix, m, joinSpec(b[1], b[2]));
    return sub ? { kind: "module", file: sub } : undefined;
  }

  // a Python package names its own submodules: `pkg/__init__.py` + `pkg/name.py`
  if (importFamilyOf(m.language) === "python" && posix.basename(m.path) === "__init__.py") {
    const sub = ix.byPath.get(posix.join(posix.dirname(m.path), `${name}.py`)) ?? ix.byPath.get(posix.join(posix.dirname(m.path), name, "__init__.py"));
    if (sub) return { kind: "module", file: sub };
  }

  // `from x import *` / `export * from "./x"`: exactly one star source may lead somewhere, else nothing is claimed
  const stars = (m.bindings ?? []).filter((s) => s[0] === "*");
  const hits: Exported[] = [];
  for (const spec of [...stars.map((s) => s[1]), ...(given?.stars ?? [])]) {
    const target = resolveModule(ix, m, spec);
    if (!target) continue;
    const via = lookupExport(ix, target, name, depth + 1, new Set(seen), classes);
    if (via) hits.push(via);
  }
  const first = hits[0];
  if (first && hits.every((h) => h.file === first.file && h.kind === first.kind && (h.kind === "module" || (first.kind === "def" && h.name === first.name)))) return first;
  return undefined;
}

function moduleIdOfFacts(f: FileFacts): string {
  return f.moduleId ?? f.path;
}

// -- imported from outside the project ------------------------------------------------------------------------------

/**
 * True when Python module `spec`, as imported by `from`, is certainly not a file of this project: an absolute name
 * (no leading dot) that resolves to no file of the batch AND whose first segment is no directory or file name of
 * any Python file of the batch, nor the index root's own when that is a package (`urllib.parse`, `base64`, `json` in a project that has no `urllib` / `base64` /
 * `json` anywhere). A relative import, or an absolute one whose first segment the project does use (a namespace
 * package without `__init__.py`, a `sys.path` layout this resolver does not model), is not claimed: those may be
 * the project's own modules, and dropping a call to one would lose a true caller.
 *
 * Python only. A TypeScript / JavaScript specifier that is not relative can still be the project's own code (a
 * `tsconfig` path alias, a workspace package), so no claim is made for it.
 */
function isOutsideModule(ix: ImportIndex, from: FileFacts, spec: string): boolean {
  if (importFamilyOf(from.language) !== "python") return false;
  if (spec === "" || spec.startsWith(".")) return false;
  if (resolvePythonModule(ix, from, spec) !== undefined) return false;
  return belowRoot(ix, spec) === undefined && !ix.pythonNames.has(spec.split(".")[0]!);
}

/**
 * True when the file's own imports say the called thing comes from outside the project, so no function of the
 * project can be the callee whatever its name:
 *
 *  - a bare call `f()` where the file binds `f` with `from <outside> import f` (or `... import g as f`);
 *  - a call on a whole module the file binds from outside, `import json` + `json.dumps()`,
 *    `import os.path` + `os.path.join()`, `import base64 as b` + `b.b64encode()`.
 *
 * A name taken FROM an outside module and then called on (`from flask import current_app` +
 * `current_app.f()`) is not claimed: that name may be an object whose class the project defines.
 * A name the file binds twice to different things (`bindingOf`'s "conflict") is not claimed either.
 */
export function isImportedFromOutside(ix: ImportIndex, from: FileFacts, receiver: string | undefined, callee: string): boolean {
  if (importFamilyOf(from.language) !== "python" || !from.bindings?.length) return false;
  if (receiver === undefined) {
    const b = bindingOf(from, callee);
    if (!b || b === "conflict" || b[0] === "*" || b[2] === "") return false;
    return isOutsideModule(ix, from, b[1]);
  }
  if (receiver.startsWith("?")) return false;
  const b = bindingOf(from, receiver.split(".")[0]!);
  if (!b || b === "conflict" || b[0] === "*" || b[2] !== "") return false;
  return isOutsideModule(ix, from, b[1]);
}

/** An import that brings a class in: from where, the name asked of the module, and what the class is called. */
export interface ClassImport {
  spec: string;
  /** `"default"` for a default export, `""` for the whole module. `ns.C` asks for `C`. */
  asked: string;
  /** `asked`, but for a default export, which has no name, the file's own for it; `undefined` for a whole module. */
  called: string | undefined;
  /** The names taken from the module, `N` and `C` for `N.C`; none for its default export or all of it, which have no name in it. */
  names: string[];
}

export function importOf(from: FileFacts, name: string, exact?: ImportBinding): ClassImport | undefined {
  const [head, ...rest] = name.split(".");
  const b = exact ?? bindingOf(from, head!);
  if (!b || b === "conflict") return undefined;
  // `require("events")` takes the module as a whole (`=`), which a default import does as well
  const asked = rest.at(-1) ?? (b[2].startsWith("=") ? b[2].slice(1) || "default" : b[2]);
  return { spec: b[1], asked, called: asked === "" ? undefined : asked === "default" ? b[0] : asked, names: [b[2].replace(/^=/, ""), ...rest].filter((n) => n !== "" && n !== "default") };
}

/** A definition of a module: see {@link Exported} for `ref`. */
export interface Definition {
  file: FileFacts;
  name: string;
  ref?: string;
}

const definitionOf = (hit: Exported | undefined): Definition | undefined =>
  hit?.kind === "def" ? { file: hit.file, name: hit.name, ...(hit.ref !== undefined ? { ref: hit.ref } : {}) } : undefined;

/** The class or function a module of the project gives under a name; the one it exports as its default for `"default"`. */
export function exportedBy(ix: ImportIndex, module: FileFacts, name: string): Definition | undefined {
  return definitionOf(lookupExport(ix, module, name, 0, new Set(), true));
}

/**
 * Whether an import names one of Node.js's own modules (`node:fs`, `events`), which is no file of the project. Without
 * `node:`, a file of the project that the path can stand for comes first (`events.ts` where `baseUrl` is set).
 */
export function isNodeModule(ix: ImportIndex, spec: string): boolean {
  const known = nodeModule(spec);
  if (known !== "usual") return known === "certain";
  return filesByTail(ix, spec).length === 0 && filesByTail(ix, `./${spec}`).length === 0;
}

/** What `require` of a module gives under `name`; `=` for all of it. */
function lookupRequired(ix: ImportIndex, m: FileFacts, name: string, seen: Set<FileFacts> = new Set()): Exported | undefined {
  if (seen.has(m) || seen.size > MAX_REEXPORT_DEPTH) return undefined;
  seen.add(m);
  const given = ix.given.get(m);
  const said = given?.refs.get(name);
  if (said !== undefined) return { kind: "def", file: m, name, ref: said };
  if (name === "=") return undefined;
  if (!given?.commonjs) return lookupExport(ix, m, name, 0, new Set(), true);
  for (const spec of [...given.stars, wholeModule(given.refs.get("="))]) {
    const target = spec === undefined ? undefined : resolveModule(ix, m, spec);
    const via = target ? lookupRequired(ix, target, name, seen) : undefined;
    if (via) return via;
  }
  return undefined;
}

/** `require("./x")` bound as `binding`, then `.a.b`: the definition of the project meant. */
function resolveRequired(ix: ImportIndex, from: FileFacts, [, spec, taken]: ImportBinding, rest: string[]): Definition | undefined {
  const module = resolveModule(ix, from, spec);
  if (!module) return undefined;
  const [first = "=", ...more] = [taken.slice(1), ...rest].filter((key) => key !== "");
  const hit = lookupRequired(ix, module, first);
  if (more.length === 0) return definitionOf(hit);
  // `Outer.Inner`, where `Outer` is a class
  if (hit?.kind === "def") return hit.ref === undefined ? { file: hit.file, name: [hit.name, ...more].join(".") } : undefined;
  return hit ? definitionOf(lookupExport(ix, hit.file, more.join("."), 0, new Set(), true)) : undefined;
}

/** `spec.name` of what `name` is bound to in `from`, for a name an import binds: `unittest.TestCase` either way it was imported. */
export function importedFrom(from: FileFacts, name: string, exact?: ImportBinding): string | undefined {
  const [head, ...rest] = name.split(".");
  const b = exact ?? bindingOf(from, head!);
  if (!b || b === "conflict") return undefined;
  return [b[1], ...(b[2] === "" ? [] : [b[2] === "default" ? b[0] : b[2]]), ...rest].join(".");
}

/**
 * True when `name` is brought in by an import that certainly leads out of the project (see {@link isOutsideModule}),
 * directly or through modules of the project that only pass it on.
 */
export function isOutsideImport(ix: ImportIndex, from: FileFacts, name: string, exact?: ImportBinding, depth = 0): boolean {
  const b = exact ?? bindingOf(from, name.split(".")[0]!);
  if (!b || b === "conflict") return false;
  if (isOutsideModule(ix, from, b[1])) return true;
  const via = b[2] === "" || b[2] === "default" || depth >= MAX_REEXPORT_DEPTH ? undefined : resolveModule(ix, from, b[1]);
  return !!via && via !== from && lookupExport(ix, via, b[2]) === undefined && isOutsideImport(ix, via, b[2], undefined, depth + 1);
}

/**
 * What a name that nothing else in the file binds means through its star imports: the definition, `undefined` when they
 * do not say, `"none"` when there is no star import that could bring it.
 */
export function lookupStarImport(ix: ImportIndex, from: FileFacts, name: string): Definition | undefined | "none" {
  if (!from.bindings?.some((b) => b[0] === "*") || importFamilyOf(from.language) !== "python") return "none";
  const hit = name.includes(".") ? undefined : lookupExport(ix, from, name, 0, new Set(), true);
  return hit?.kind === "def" && hit.file !== from ? definitionOf(hit) : undefined;
}

// -- an imported class -----------------------------------------------------------------------------------------------

/**
 * The class a name means through the file's imports: `C` (`from m import C`, `import { C } from "./m"`,
 * `import C from "./m"`) or `ns.C` (`import * as ns`, `import m`). The caller checks that the definition found is a class.
 *
 * @param exact the import to go through, for a file that imports the name twice, differently
 */
export function resolveImportedClass(ix: ImportIndex, from: FileFacts, name: string, exact?: ImportBinding): Definition | undefined {
  if (exact?.[2].startsWith("=")) return resolveRequired(ix, from, exact, name.split(".").slice(1));
  if (!from.bindings?.length) return undefined;
  const segments = name.split(".");
  const last = segments.pop()!;
  const head = exact ?? bindingOf(from, segments[0] ?? last);
  if (!head || head === "conflict" || head[0] === "*") return undefined;
  if (segments.length === 0) {
    const target = head[2] === "" ? undefined : resolveModule(ix, from, head[1]);
    return definitionOf(target ? lookupExport(ix, target, head[2], 0, new Set(), true) : undefined);
  }
  let module: FileFacts | undefined;
  if (head[2] === "") module = resolveModule(ix, from, [head[1], ...segments.slice(1)].join("."));
  else if (segments.length === 1) {
    const target = resolveModule(ix, from, head[1]);
    const via = target ? lookupExport(ix, target, head[2], 0, new Set(), true) : undefined;
    // `Outer.Inner`, where `Outer` is a class
    if (via?.kind === "def") return via.ref === undefined ? { file: via.file, name: `${via.name}.${last}` } : undefined;
    module = via?.kind === "module" ? via.file : head[2] === "default" ? undefined : resolveModule(ix, from, joinSpec(head[1], head[2]));
  }
  return definitionOf(module ? lookupExport(ix, module, last, 0, new Set(), true) : undefined);
}

// -- which modules a file has in hand --------------------------------------------------------------------------------

/**
 * True when the file imports the module `target`, itself or through modules that pass it on (`export * from`,
 * `export { x } from`), or by a path alias that can stand for it. A yes keeps a link, so doubt answers yes.
 */
export function importsModule(ix: ImportIndex, from: FileFacts, target: FileFacts): boolean {
  const seen = new Set<FileFacts>();
  const reaches = (module: FileFacts, spec: string, depth: number): boolean => {
    if (isByName(spec)) return filesByTail(ix, spec).includes(target);
    const next = resolveModule(ix, module, spec);
    if (!next) return false;
    if (next === target) return true;
    if (seen.has(next) || depth >= MAX_REEXPORT_DEPTH) return false;
    seen.add(next);
    const passed = new Set(next.exports ?? []);
    return (next.bindings ?? []).some((b) => (b[0] === "*" || passed.has(b[0])) && reaches(next, b[1], depth + 1));
  };
  return (from.bindings ?? []).some((b) => reaches(from, b[1], 0)) || (from.loads ?? []).some((spec) => reaches(from, spec, 0));
}

// -- what backs a link between two files -----------------------------------------------------------------------------

/**
 * What the source says about a call from one file into another (EGR-SPEC-001 R2).
 *
 *  - `yes`: the file imports the other one, by a path or a module name that resolves to it, itself or through modules
 *    that pass the name on;
 *  - `possible`: something could stand for it and the source alone does not say: a path alias or a package name whose end
 *    is the file's path, a name that cannot be traced through a module that also passes the file on, a Python
 *    `import a.b` that does not resolve to one file;
 *  - `no`: the language needs an import for this and none was found;
 *  - `not-applicable`: the language needs none (Java, Go, C#, ...), or its imports are not read by egr.
 */
export type ImportEvidence = "yes" | "possible" | "no" | "not-applicable";

/** Whether `target` is `module` or something `module` passes on whole: `export * from`, `export { x } from`, a package `__init__.py`. */
function passesOn(ix: ImportIndex, module: FileFacts, target: FileFacts, seen: Set<FileFacts> = new Set(), depth = 0): boolean {
  if (module === target) return true;
  if (seen.has(module) || depth >= MAX_REEXPORT_DEPTH) return false;
  seen.add(module);
  const python = importFamilyOf(module.language) === "python";
  const package_ = python && posix.basename(module.path) === "__init__.py";
  const passed = new Set(module.exports ?? []);
  return (module.bindings ?? []).some((b) => {
    if (!(b[0] === "*" || package_ || (!python && passed.has(b[0])))) return false;
    const next = resolveModule(ix, module, b[1]);
    if (next && passesOn(ix, next, target, seen, depth + 1)) return true;
    const sub = python && b[2] !== "" && b[2] !== "*" ? resolveModule(ix, module, joinSpec(b[1], b[2])) : undefined;
    return !!sub && passesOn(ix, sub, target, seen, depth + 1);
  });
}

/** Whether a Python module name that did not resolve can still be `target`: `a.b` and a file `.../a/b.py`. */
function couldName(target: FileFacts, spec: string): boolean {
  if (spec.startsWith(".") || !spec.includes(".")) return false;
  const stem = target.path.replace(/\.py$/, "").replace(/\/__init__$/, "");
  const tail = spec.replace(/\./g, "/");
  return stem === tail || stem.endsWith(`/${tail}`);
}

/** See {@link ImportEvidence}. Unlike {@link importsModule}, a doubt is not answered `yes`. */
export function importEvidenceOf(ix: ImportIndex, from: FileFacts, target: FileFacts): ImportEvidence {
  const family = importFamilyOf(from.language);
  if (family === undefined || importFamilyOf(target.language) !== family) return "not-applicable";
  let possible = false;
  /** One import statement: the module as written, and the name taken from it (`""` / `"*"`: the whole module). */
  const asked = (spec: string, name: string): boolean => {
    if (family === "ecmascript" && isByName(spec)) {
      possible ||= filesByTail(ix, spec).some((hit) => passesOn(ix, hit, target));
      return false;
    }
    // `from pkg import sub` names a module of the package
    if (family === "python" && name !== "" && name !== "*" && resolveModule(ix, from, joinSpec(spec, name)) === target) return true;
    const module = resolveModule(ix, from, spec);
    if (!module) {
      possible ||= family === "python" && (couldName(target, spec) || (ix.pythonModules.get(spec) ?? []).includes(target));
      return false;
    }
    if (module === target) return true;
    if (name === "" || name === "*") return passesOn(ix, module, target);
    const hit = lookupExport(ix, module, name, 0, new Set(), true);
    if (!hit) {
      possible ||= passesOn(ix, module, target);
      return false;
    }
    return hit.kind === "module" ? passesOn(ix, hit.file, target) : hit.file === target;
  };
  for (const b of from.bindings ?? []) if (asked(b[1], b[2].startsWith("=") ? "" : b[2])) return "yes";
  for (const spec of from.loads ?? []) if (asked(spec, "")) return "yes";
  // `import a.b` is bound as `a` alone; the whole dotted name is kept apart
  for (const spec of from.dottedImports ?? []) if (asked(spec, "")) return "yes";
  return possible ? "possible" : "no";
}

/**
 * True when the file binds `name` by an import of a module that is, or by its name can be, one of the project's files; or,
 * in Python, takes everything `target` has (`from turtle import *`), which can be methods of an object it made.
 */
export function importsFromProject(ix: ImportIndex, from: FileFacts, target: FileFacts, name: string): boolean {
  if (from.language === "python" && (from.bindings ?? []).some(([local, spec]) => local === "*" && resolveModule(ix, from, spec) === target)) return true;
  return (from.bindings ?? []).some(([local, spec]) => local === name && (resolveModule(ix, from, spec) !== undefined || (importFamilyOf(from.language) === "ecmascript" && isByName(spec) && filesByTail(ix, spec).length > 0)));
}

// -- the call -------------------------------------------------------------------------------------------------------

/**
 * The one candidate definition the caller's imports name for this call, or `undefined`.
 *
 * @param from       the file the call is in
 * @param receiver   `undefined` for a bare call, else the dotted text of what it is called on (`"?"` when unplain)
 * @param callee     the bare name called
 * @param candidates ids of every definition that carries `callee`; the result is always one of them
 */
export function resolveByImport(
  ix: ImportIndex,
  from: FileFacts,
  receiver: string | undefined,
  callee: string,
  candidates: ReadonlySet<string>,
): string | undefined {
  const family: ImportFamily | undefined = importFamilyOf(from.language);
  if (family === undefined || !from.bindings?.length) return undefined;
  const pick = (id: string): string | undefined => (candidates.has(id) ? id : undefined);

  if (receiver === undefined) {
    const b = bindingOf(from, callee);
    if (!b || b === "conflict" || b[0] === "*" || b[2] === "" || b[2] === "default") return undefined;
    if (b[2] !== callee) return undefined; // `import foo as bar; bar()` names a different function than any `bar`
    const target = resolveModule(ix, from, b[1]);
    if (!target) return undefined;
    const hit = lookupExport(ix, target, b[2]);
    return hit?.kind === "def" ? pick(`${moduleIdOfFacts(hit.file)}#${hit.name}`) : undefined;
  }

  if (receiver === "?") return undefined;
  const segments = receiver.split(".");
  const head = bindingOf(from, segments[0]!);
  if (!head || head === "conflict" || head[0] === "*") return undefined;
  const rest = segments.slice(1);

  // Which module (or class) does the receiver name?
  let module: FileFacts | undefined;
  let cls: { file: FileFacts; name: string } | undefined;
  if (head[2] === "") {
    // the whole module is bound: `import a.b as x`, `import a.b` (local `a`), `import * as ns`
    if (family === "python") module = resolveModule(ix, from, rest.length > 0 ? `${head[1]}.${rest.join(".")}` : head[1]);
    else if (rest.length === 0) module = resolveModule(ix, from, head[1]);
  } else if (head[2] !== "default" && rest.length === 0) {
    // `from m import X`: X is a module, or a class of the module
    const target = resolveModule(ix, from, head[1]);
    const hit = target ? lookupExport(ix, target, head[2]) : undefined;
    if (hit?.kind === "module") module = hit.file;
    else if (hit?.kind === "def") cls = { file: hit.file, name: hit.name };
    else module = resolveModule(ix, from, joinSpec(head[1], head[2]));
  } else if (head[2] !== "default" && family === "python") {
    // `from pkg import sub` + `sub.inner.f()`
    module = resolveModule(ix, from, `${joinSpec(head[1], head[2])}.${rest.join(".")}`);
  }

  if (module) {
    const hit = lookupExport(ix, module, callee);
    return hit?.kind === "def" ? pick(`${moduleIdOfFacts(hit.file)}#${hit.name}`) : undefined;
  }
  if (cls) return pick(`${moduleIdOfFacts(cls.file)}#${cls.name}.${callee}`);
  return undefined;
}
