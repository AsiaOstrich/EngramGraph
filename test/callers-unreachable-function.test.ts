// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STATE_VERSION } from "../src/code-graph/incremental.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * A call goes to the one function of the project with its name, except where the languages rule that function out:
 * another language, or a function no other file has a name for. Each case here has the link that must go and, beside
 * it, one that looks the same and must stay.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-unreachable-");
});
afterAll(() => egr?.cleanup());

describe("a call is not linked across languages that do not call each other", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "tool.py": "def run_tool(lib):\n    format_row(1)\n    lib.add_one(2)\n",
      "rows.ts": "export function format_row(n: number) { return n; }\nexport function render_row(n: number) { return n; }\n",
      "add.c": "int add_one(int x) { return x + 1; }\n",
      "page.js": "export function page() { return render_row(1); }\n",
      "Main.java": "class Main { void start() { greet(); } }\n",
      "Greet.kt": 'fun greet() { println("hi") }\n',
    });
  });

  it("Python does not call a TypeScript function [reach-language]", () => {
    expect(p.callers("format_row")).toEqual([]);
    // counted as a call that leaves the project, not as one that may still be this function's
    expect(p.egr("callers", "format_row", "--json").stderr).toBe("");
  });

  it("JavaScript calls TypeScript, Java calls Kotlin, and Python calls into a C library it holds [reach-language-kept]", () => {
    expect(p.callers("render_row")).toEqual(["page.js#page"]);
    expect(p.callers("greet")).toEqual(["Main.java#Main.start"]);
    expect(p.callers("add_one")).toEqual(["tool.py#run_tool"]);
  });
});

describe("a bare call is not linked to a method of another file", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "src/paths.ts": "export class Paths {\n  join(a: string) { return a; }\n  get raw() { return 1; }\n  only(a: string) { return this.join(a); }\n  taken() { return 1; }\n  given() { return 1; }\n  picked() { return 1; }\n  shared() { return 1; }\n  stored() { return 1; }\n  split() { return 1; }\n  keyedBy() { return 1; }\n}\n",
      "src/node.ts": 'import { join } from "node:path";\nexport function viaNode() { return join("a"); }\n',
      "src/bare.js": 'import { join } from "path";\nexport function viaPath() { return join("a"); }\n',
      "src/arg.ts": "export function passes(raw: string) { return String(raw).concat(raw) + keep(raw); }\nfunction keep(x: string) { return x; }\n",
      "src/literal.ts": "export function literal(raw: () => string) { return [{ raw }, raw()]; }\n",
      "src/on.ts": 'import { Paths } from "./paths";\nexport function onObject(p: Paths) { return p.join("a"); }\n',
      "src/untyped.js": "export function untyped(p) { return p.only(1); }\n",
      "src/taken.ts": 'import { Paths } from "./paths";\nexport function takes() { const { taken } = new Paths(); return taken(); }\n',
      "src/given.ts": "export function isGiven({ given }: { given: () => number }) { return given(); }\n",
      "src/picked.ts": "export function picks(p: { picked: () => number }) { const picked = p.picked; return picked(); }\n",
      "src/typed.ts": "type Held = { stored: () => number };\nexport function typed(p: Held) { const stored: () => number = p.stored; return stored(); }\nexport function broken(p: { split: () => number }) {\n  const split =\n    p.split;\n  return split();\n}\nexport function keyed(p: { keyedBy: () => number }) { const keyedBy = p[\"keyedBy\"]; return keyedBy(); }\n",
      "src/shared.ts": 'import { Paths } from "./paths";\nexport const { shared } = new Paths();\n',
      "src/uses-shared.ts": 'import { shared } from "./shared";\nexport function usesShared() { return shared(); }\n',
      "py/box.py": "class Box:\n    def fill(self):\n        return 1\n    def drain(self):\n        return 2\n    def clean(self):\n        return 3\n",
      "py/use.py": "def bare(fill):\n    return fill()\n\ndef held(box):\n    drain = box.drain\n    return drain()\n\ndef asked(box):\n    clean = getattr(box, 'clean', None)\n    return clean()\n",
      "py/pen.py": "class Pen:\n    def left(self):\n        return 1\n\n_pen = Pen()\nfor _name in ('left',):\n    globals()[_name] = getattr(_pen, _name)\n",
      "py/draw.py": "from pen import *\n\ndef draw():\n    return left()\n",
      "py/other.py": "from os.path import *\n\ndef other(left):\n    return left()\n",
      "java/Base.java": "class Base { void ready() { } }\n",
      "java/Child.java": "class Child extends Base { void go() { ready(); } }\n",
    });
  });

  it("a name from node:path, or a parameter, is not the method that shares it [reach-method]", () => {
    expect(p.callers("join")).not.toContain("src/node.ts#viaNode");
    expect(p.callers("join")).not.toContain("src/bare.js#viaPath");
    expect(p.callers("raw")).toEqual([]);
    expect(p.callers("fill")).toEqual([]);
  });

  it("a call on an object still reaches it, and so does a Java call of what a class inherits [reach-method-kept]", () => {
    expect(p.callers("join")).toContain("src/on.ts#onObject");
    expect(p.callers("join")).toContain("src/paths.ts#Paths.only");
    expect(p.callers("only")).toEqual(["src/untyped.js#untyped"]);
    expect(p.callers("ready")).toEqual(["java/Child.java#Child.go"]);
  });

  it("a method taken off its object under its own name is still called [reach-method-taken]", () => {
    expect(p.callers("taken")).toEqual(["src/taken.ts#takes"]);
    expect(p.callers("given")).toEqual(["src/given.ts#isGiven"]);
    expect(p.callers("picked")).toEqual(["src/picked.ts#picks"]);
    expect(p.callers("stored")).toEqual(["src/typed.ts#typed"]);
    expect(p.callers("split")).toEqual(["src/typed.ts#broken"]);
    expect(p.callers("keyedBy")).toEqual(["src/typed.ts#keyed"]);
    expect(p.callers("drain")).toEqual(["py/use.py#held"]);
    expect(p.callers("clean")).toEqual(["py/use.py#asked"]);
  });

  it("a method that a module of the project hands on by import is still called [reach-method-imported]", () => {
    expect(p.callers("shared")).toEqual(["src/uses-shared.ts#usesShared"]);
    // `from pen import *`: the module made its object's methods into functions
    expect(p.callers("left")).toEqual(["py/draw.py#draw"]);
  });
});

describe("a bare call is not linked to a function inside a function of another file", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "a.test.ts": 'describe("a", () => {\n  const stamp = () => 1;\n  it("b", () => { stamp(); });\n});\n',
      "other.ts": "export function other() { return stamp(); }\n",
      // a function in a callback that is handed out, and taken apart where its module is imported
      "fixtures.ts": "export const fixtures = register(() => {\n  function seed() { return 1; }\n  return { seed };\n});\n",
      "use.ts": 'import { fixtures } from "./fixtures";\nexport function use() { const { seed } = fixtures(); return seed(); }\n',
    });
  });

  it("another file's bare call of the name is not its caller [reach-inner]", () => {
    expect(p.callers("stamp")).not.toContain("other.ts#other");
    // its own file still calls it
    expect(p.callers("stamp").every((id) => id.startsWith("a.test.ts#"))).toBe(true);
    expect(p.callers("stamp")).toHaveLength(1);
  });

  it("stays where the module hands the function out and the caller imports it [reach-inner-kept]", () => {
    expect(p.callers("seed")).toEqual(["use.ts#use"]);
  });
});

describe("a call is not linked to a function an ES module keeps to itself", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "keep.ts": [
        'import { join } from "node:path";',
        "function push(a: string[], b: string) { return join(...a, b); }",
        "function tidy() { return 1; }",
        "export function keep() { push([], tidy().toString()); }",
      ].join("\n"),
      "list.ts": "export function collect(items: string[]) { items.push('x'); tidy(); return Date.now(); }\n",
      "clock.ts": "export {};\nconst now = () => 1;\nnow();\n",
    });
  });

  it("neither a method call of the same name nor a bare one [reach-unexported]", () => {
    expect(p.callers("push")).toEqual(["keep.ts#keep"]);
    expect(p.callers("tidy")).toEqual(["keep.ts#keep"]);
    expect(p.callers("now")).toEqual([]);
    // none of them is left as "may be this function": `callers` says nothing about unlinked calls
    expect(p.egr("callers", "push", "--json").stderr).toBe("");
  });
});

describe("a call on a receiver stays where the file has the module in hand", () => {
  const helper = (name: string): string => `function ${name}() { return 1; }\nexport const api_${name} = { ${name} };\n`;
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "lib/direct.ts": helper("direct"),
      "lib/barrel.ts": helper("barrelled"),
      "lib/index.ts": 'export * from "./barrel";\n',
      "lib/lazy.ts": helper("lazy"),
      "lib/aliased.ts": helper("aliased"),
      "lib/table.ts": helper("tabled"),
      "one.ts": 'import { api_direct } from "./lib/direct";\nexport function one() { api_direct.direct(); }\n',
      "two.ts": 'import * as lib from "./lib";\nexport function two() { lib.api_barrelled.barrelled(); }\n',
      "three.ts": 'export async function three() { const m = await import("./lib/lazy"); m.api_lazy.lazy(); }\n',
      "four.ts": 'import { api_aliased } from "@app/lib/aliased";\nexport function four() { api_aliased.aliased(); }\n',
      "five.cjs": 'function five() { const t = require("./lib/table"); t.api_tabled.tabled(); }\n',
      "far.ts": "export function far(x: any) { x.direct(); x.barrelled(); x.lazy(); x.aliased(); x.tabled(); }\n",
    });
  });

  it("imported directly, through a barrel, by import(), by a path alias or by require [reach-receiver-kept]", () => {
    expect(p.callers("direct")).toEqual(["one.ts#one"]);
    expect(p.callers("barrelled")).toEqual(["two.ts#two"]);
    expect(p.callers("lazy")).toEqual(["three.ts#three"]);
    expect(p.callers("aliased")).toEqual(["four.ts#four"]);
    expect(p.callers("tabled")).toEqual(["five.cjs#five"]);
  });
});

describe("a bare call reaches an unexported function only as a value its module hands out", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "plugin.ts": "function findPlugin() { return 1; }\nexport const _testing = { findPlugin };\nfunction locate() { return 2; }\nexport function run() { return locate(); }\n",
      "plugin.test.ts": 'import { _testing } from "./plugin";\nconst { findPlugin } = _testing;\nexport function check() { findPlugin(); locate(); }\n',
    });
  });

  it("taken apart from an exported object it is, only called it is not [reach-handed-out]", () => {
    expect(p.callers("findPlugin")).toEqual(["plugin.test.ts#check"]);
    expect(p.callers("locate")).toEqual(["plugin.ts#run"]);
  });
});

describe("what another file can name is linked as before", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "exports.ts": [
        "function renamed() { return 1; }",
        "function fallback() { return 1; }",
        "function published() { return 1; }",
        "export { renamed as other };",
        "export default fallback;",
        "globalThis.published = published;",
        "export function declared() { return 1; }",
        "export const bound = () => 1;",
        "export const api = { method() { return 1; } };",
        "export class Box { open2() { return 1; } }",
        "export namespace Space { export function spaced() { return 1; } }",
      ].join("\n"),
      // a file that did not parse cleanly says nothing about what it keeps
      "broken.ts": "export {};\nfunction halfRead() { return 1; }\nconst = ;\n",
      // CommonJS, and a script: neither has a list of what it keeps
      "common.cjs": "function assigned() { return 1; }\nfunction loose() { return 1; }\nmodule.exports = { assigned };\n",
      "script.js": "function shared() { return 1; }\n",
      "caller.ts": "export function caller(x: any) { renamed(); fallback(); published(); declared(); bound(); assigned(); loose(); shared(); x.method(); x.open2(); x.spaced(); halfRead(); }\n",
    });
  });

  it("exports under any form, methods, namespaces, CommonJS, scripts and a half-read file [reach-exported-kept]", () => {
    for (const name of ["renamed", "fallback", "published", "declared", "bound", "assigned", "loose", "shared", "method", "open2", "spaced", "halfRead"]) {
      expect(p.callers(name), name).toEqual(["caller.ts#caller"]);
    }
  });
});

describe("a script hands a function around without any import saying so", () => {
  let p: EgrProject;
  beforeAll(() => {
    p = egr.indexed({
      "widget.js": "(function () {\n  function paint() { return 1; }\n  window.widget = { paint };\n})();\n",
      "page.js": "function onLoad() { widget.paint(); }\nfunction other() { paint(); }\n",
    });
  });

  it("a call on a receiver keeps its link, a bare call does not [reach-script]", () => {
    expect(p.callers("paint")).toEqual(["page.js#onLoad"]);
  });
});

describe("a graph indexed under the old rules", () => {
  it("is rebuilt in full by --incremental, and the link it should not hold goes [reach-incremental]", async () => {
    const p = egr.indexed({
      "keep.ts": "export function keep() { return push(); }\nfunction push() { return 1; }\n",
      "list.ts": "export function collect(items: string[]) { items.push('x'); }\n",
    });
    // what egr 0.19 wrote: the edge, and a state of version 9 (the last one before these rules)
    const conn = GraphConnection.open(p.db);
    await conn.execute(
      "MATCH (a:Function {id: $a}), (b:Function {id: $b}) CREATE (a)-[:CALLS {call_count: 1, confidence: 0.4, provider: 'tree-sitter'}]->(b)",
      { a: "list.ts#collect", b: "keep.ts#push" },
    );
    await conn.close();
    const state = join(dirname(p.db), "g.incremental-state.json");
    const saved = JSON.parse(readFileSync(state, "utf8")) as { version: number };
    writeFileSync(state, JSON.stringify({ ...saved, version: 9 }));
    expect(p.callers("push")).toEqual(["keep.ts#keep", "list.ts#collect"]);

    expect(p.index("--incremental")).toContain(`older egr (state version 9, now ${STATE_VERSION}), so every file is parsed again`);
    expect(p.callers("push")).toEqual(["keep.ts#keep"]);
  });
});
