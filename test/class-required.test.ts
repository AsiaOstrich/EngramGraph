// SPDX-License-Identifier: MIT
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { STATE_VERSION } from "../src/code-graph/incremental.js";
import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * A class that is brought in by `require`, or exported under another name, is the class it was written as.
 *
 * Every project has classes that have nothing to do with the call and a method of the same name (`Zed`, `Last`).
 * Without them the call would be linked by the method's name alone, and the test would pass whatever was read. Each
 * answer is the whole list `egr callees` gives.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-required-");
});
afterAll(() => egr?.cleanup());

const answers = (p: EgrProject, ...callers: string[]): Record<string, string[]> => Object.fromEntries(callers.map((c) => [c, p.callees(c)]));
const each = (callers: string[], to: string): Record<string, string[]> => Object.fromEntries(callers.map((c) => [c, [to]]));

const ZED = "class Zed { save() { return 0; } query() { return 0; } }\nmodule.exports = { Zed };\n";

describe("a class brought in by require", () => {
  it("is the class the module exports as a whole: as a parent, constructed, held in a variable and called on itself [required-whole]", () => {
    const p = egr.indexed({
      "base.js": "class Base { save() { return 1; } static open() { return 1; } }\nmodule.exports = Base;\nmodule.exports.default = Base;\n",
      "zed.js": "class Zed { save() { return 0; } open() { return 0; } }\nmodule.exports = Zed;\n",
      "a.js": `const Base = require("./base");
class A extends Base { go() { this.save(); } over() { super.save(); } }
function made() { return new Base().save(); }
function held() { const b = new Base(); return b.save(); }
function itself() { return Base.open(); }
module.exports = A;
`,
      "b.js": `function lazy() { const Base = require("./base"); return new Base().save(); }
class Inline extends require("./base") { inline() { this.save(); } }
let Later = require("./base.js");
class L extends Later { declared() { this.save(); } }
`,
    });
    const callers = ["go", "over", "made", "held", "lazy", "inline", "declared"];
    expect(answers(p, ...callers)).toEqual(each(callers, "base.js#Base.save"));
    expect(p.callees("itself")).toEqual(["base.js#Base.open"]);
    expect(p.callers("save", "--file", "zed.js")).toEqual([]);
  });

  it("is the one exported under the name it is taken by [required-named]", () => {
    const p = egr.indexed({
      "lib/impl.js": "class Impl { save() { return 1; } }\nclass Last { save() { return 0; } }\nexports.Base = Impl;\nmodule.exports.Other = class Named { query() { return 1; } };\n",
      "lib/object.js": "class Shape { save() { return 2; } }\nclass Last { save() { return 0; } }\nmodule.exports = { Shape, Renamed: Shape };\n",
      "zed.js": ZED,
      "a.js": `const { Base } = require("./lib/impl");
const { Base: Parent } = require("./lib/impl");
const One = require("./lib/impl").Base;
const lib = require("./lib/impl");
const { Shape } = require("./lib/object");
const { Renamed } = require("./lib/object");
class A extends Base { destructured() { this.save(); } }
class B extends Parent { renamed() { this.save(); } }
class C extends One { property() { this.save(); } }
class D extends lib.Base { dotted() { this.save(); } }
class E extends require("./lib/impl").Base { inlined() { this.save(); } }
class F extends lib.Other { expression() { this.query(); } }
class G extends Shape { fromObject() { this.save(); } }
class H extends Renamed { fromKey() { this.save(); } }
`,
    });
    const impl = ["destructured", "renamed", "property", "dotted", "inlined"];
    expect(answers(p, ...impl)).toEqual(each(impl, "lib/impl.js#Impl.save"));
    expect(p.callees("fromObject")).toEqual(["lib/object.js#Shape.save"]);
    expect(p.callees("fromKey")).toEqual(["lib/object.js#Shape.save"]);
    expect(p.callees("expression")).toEqual(["lib/impl.js#Named.query"]);
  });

  it("is found through the forms a compiler writes: a class expression, `exports.default`, a module passed on [required-forms]", () => {
    const p = egr.indexed({
      "expression.js": "module.exports = class Expressed { save() { return 1; } };\n",
      "anonymous.js": "module.exports = class { query() { return 1; } };\n",
      "core.js": `"use strict";
exports.Core = exports.Extra = void 0;
class Core { add() { return 1; } }
class Extra { extra() { return 1; } }
exports.default = Core;
exports.Extra = Extra;
`,
      "barrel.js": 'module.exports = require("./core");\n',
      "star.js": 'const tslib = require("tslib");\ntslib.__exportStar(require("./core"), exports);\n',
      "zed.js": "class Zed { save() {} query() {} add() {} extra() {} }\nmodule.exports = { Zed };\n",
      "a.js": `const Expressed = require("./expression");
const Anonymous = require("./anonymous");
const core_1 = require("./core");
const barrel_1 = require("./barrel");
const star_1 = require("./star");
class A extends Expressed { expressed() { this.save(); } }
class B extends Anonymous { anonymous() { this.query(); } }
class C extends core_1.default { byDefault() { this.add(); } }
class D extends barrel_1.Extra { passedOn() { this.extra(); } }
class E extends star_1.Extra { starred() { this.extra(); } }
`,
    });
    expect(p.callees("expressed")).toEqual(["expression.js#Expressed.save"]);
    expect(p.callees("anonymous")).toEqual(["anonymous.js#query"]);
    expect(p.callees("byDefault")).toEqual(["core.js#Core.add"]);
    expect(p.callees("passedOn")).toEqual(["core.js#Extra.extra"]);
    expect(p.callees("starred")).toEqual(["core.js#Extra.extra"]);
  });

  it("an `import` of a CommonJS module takes what it exports [required-imported]", () => {
    const p = egr.indexed({
      "base.js": "class Base { save() { return 1; } }\nclass Extra { query() { return 1; } }\nmodule.exports = Base;\nmodule.exports.Named = Extra;\n",
      "zed.js": ZED,
      "a.mjs": 'import Base from "./base.js";\nimport { Named } from "./base.js";\nexport class A extends Base { byDefault() { this.save(); } }\nexport class B extends Named { byName() { this.query(); } }\n',
    });
    expect(answers(p, "byDefault", "byName")).toEqual({ byDefault: ["base.js#Base.save"], byName: ["base.js#Extra.query"] });
  });

  it("a package brought in by require is no class of the project unless one has its name [required-package]", () => {
    const p = egr.indexed({
      "bus.js": "class Bus { emit() { return 1; } }\nmodule.exports = Bus;\n",
      "packages/core/base.js": "class Base { save() { return 1; } }\nmodule.exports = { Base };\n",
      "zed.js": "class Zed { save() {} }\nmodule.exports = Zed;\n",
      "a.js": `const { Base } = require("@org/core");
class A extends Base { byName() { this.save(); } }
function inside() {
  const EventEmitter = require("events");
  class Emitter extends EventEmitter { lazy() { this.emit("x"); } }
  return new Emitter();
}
`,
    });
    // `Zed.save` makes the name alone ambiguous; `Bus.emit` is the only `emit` of the project
    expect(answers(p, "byName", "lazy")).toEqual({ byName: ["packages/core/base.js#Base.save"], lazy: [] });
    expect(p.callers("emit")).toEqual([]);
  });

  it("what is not known to be a class is read as before [required-not-a-class]", () => {
    const p = egr.indexed({
      "util.js": "function render() {}\nexports.render = render;\n",
      "shared.js": "class Parser { parse() { return 1; } }\nmodule.exports = new Parser();\n",
      "made.js": "function build() {}\nmodule.exports = build();\n",
      "a.js": `const util = require("./util");
const shared = require("./shared");
const Made = require("./made");
const Gone = require("./not-there");
function viaUtil() { util.render(); }
function viaShared() { shared.parse(); }
function viaMade() { new Made().parse(); }
function viaGone() { const g = new Gone(); g.parse(); }
`,
    });
    expect(answers(p, "viaUtil", "viaShared", "viaMade", "viaGone")).toEqual({
      viaUtil: ["util.js#render"],
      viaShared: ["shared.js#Parser.parse"],
      viaMade: ["shared.js#Parser.parse"],
      viaGone: ["shared.js#Parser.parse"],
    });
  });
});

describe("a class exported under another name", () => {
  it("is the class it was written as, for whoever imports that name [exported-alias]", () => {
    const p = egr.indexed({
      "impl.ts": `class Impl { save() {} }
class Second { query() {} }
class Third { open() {} }
export { Impl as Base2, Second as default };
const Base = Third;
export { Base };
`,
      "anonymous.ts": "export default class { add() {} }\n",
      "index.ts": "export { Base2 as Renamed } from './impl';\n",
      "zed.ts": "export class Zed { save() {} query() {} open() {} add() {} }\n",
      "a.ts": `import { Base2, Base } from "./impl";
import Second from "./impl";
import Unnamed from "./anonymous";
import { Renamed } from ".";
export class A extends Base2 { aliased() { this.save(); } }
export class B extends Second { asDefault() { this.query(); } }
export class C extends Base { variable() { this.open(); } }
export class D extends Renamed { twice() { this.save(); } }
export class E extends Unnamed { unnamed() { this.add(); } }
export function typed(b: Base2) { b.save(); }
`,
    });
    expect(answers(p, "aliased", "asDefault", "variable", "twice", "typed")).toEqual({
      aliased: ["impl.ts#Impl.save"],
      asDefault: ["impl.ts#Second.query"],
      variable: ["impl.ts#Third.open"],
      twice: ["impl.ts#Impl.save"],
      typed: ["impl.ts#Impl.save"],
    });
    expect(p.callees("unnamed")).toEqual(["anonymous.ts#add"]);
  });

  it("is that class although the module has another one of the exported name [exported-alias-over-local]", () => {
    const p = egr.indexed({
      "client.ts": `class Client { send() {} }
class Wrapped { send() {} }
export { Wrapped as Client };
export function raw() { return new Client().send(); }
`,
      "client.js": "class Client { post() {} }\nclass Wrapped { post() {} }\nexports.Client = Wrapped;\n",
      "a.ts": 'import { Client } from "./client";\nexport function use(c: Client) { c.send(); }\nexport function made() { new Client().send(); }\n',
      "b.js": 'const { Client } = require("./client.js");\nfunction required() { new Client().post(); }\n',
    });
    expect(answers(p, "use", "made", "raw", "required")).toEqual({
      use: ["client.ts#Wrapped.send"],
      made: ["client.ts#Wrapped.send"],
      raw: ["client.ts#Client.send"],
      required: ["client.js#Wrapped.post"],
    });
  });
});

describe("--incremental gives what a rebuild gives", () => {
  it("a state an egr before this one wrote is not used: unchanged files get the edges it knew nothing of [incremental-older-state]", () => {
    const base = "class Base { save() { return 1; } }\n";
    const exported = `${base}module.exports = Base;\n`;
    const p = egr.project({
      "a.js": 'const Base = require("./base");\nclass A extends Base { go() { this.save(); } }\n',
      "base.js": base,
      "zed.js": "class Zed { save() {} }\nmodule.exports = Zed;\n",
    });
    p.index();
    expect(p.callees("go")).toEqual([]);

    // what a state of version 6 holds of `base.js` with its export: the file as it is, and nothing about the export
    p.put("base.js", exported);
    const statePath = p.db.replace(/\.db$/, "") + ".incremental-state.json";
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { version: number; roots: Record<string, { files: Record<string, { hash: string; exportRefs?: unknown }> }> };
    for (const root of Object.values(state.roots)) {
      root.files["base.js"]!.hash = createHash("sha256").update(exported).digest("hex");
      for (const facts of Object.values(root.files)) delete facts.exportRefs;
    }
    writeFileSync(statePath, JSON.stringify({ ...state, version: 6 }));

    const out = p.index("--incremental");
    expect(p.callees("go")).toEqual(["base.js#Base.save"]);
    expect(out).toContain(`older egr (state version 6, now ${STATE_VERSION}), so every file is parsed again`);
  });

  it("the module that is required appears, changes its export, is renamed and is removed [incremental-required]", () => {
    const base = (name: string): string => `class ${name} { save() { return 1; } }\nmodule.exports = ${name};\n`;
    const p = egr.project({
      "a.js": 'const Base = require("./base");\nclass A extends Base { go() { this.save(); } }\n',
      "zed.js": "class Zed { save() {} }\nmodule.exports = Zed;\n",
    });
    p.index();
    const step = (change: () => void, expected: string[]): void => {
      change();
      p.index("--incremental");
      expect(p.callees("go")).toEqual(expected);
      p.index("--clean");
      expect(p.callees("go")).toEqual(expected);
    };
    // a parent that cannot be found leaves the method's name, which one function of the project has
    expect(p.callees("go")).toEqual(["zed.js#Zed.save"]);
    step(() => p.put("base.js", base("Base")), ["base.js#Base.save"]);
    step(() => p.put("base.js", base("Other")), ["base.js#Other.save"]);
    step(() => {
      p.remove("base.js");
      p.put("base/index.js", base("Base"));
    }, ["base/index.js#Base.save"]);
    step(() => p.remove("base/index.js"), ["zed.js#Zed.save"]);
  });
});
