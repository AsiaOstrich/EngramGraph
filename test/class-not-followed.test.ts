// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * A class whose definition an import does not lead to: a path alias, a package name, a default export passed on, a class
 * inside a class. Either something else says which class it is, or no method is picked.
 *
 * Every project has a class that has nothing to do with the call and a method of the same name (`Zed`, `Store`, ...).
 * Without it the call would be linked by the method's name alone, and the test would pass whatever was read. Each answer
 * is the whole list `egr callees` gives.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-notfollowed-");
});
afterAll(() => egr?.cleanup());

const answers = (p: EgrProject, ...callers: string[]): Record<string, string[]> => Object.fromEntries(callers.map((c) => [c, p.callees(c)]));

const ZED = "export class Zed { save() { return 0; } query() { return 0; } }\n";

describe("a class brought in by a path alias or a package name", () => {
  it("is the project's one class of that name: as a parent, as a type, constructed, and called on itself [alias-one-class]", () => {
    const p = egr.indexed({
      "src/lib/base.ts": "export class Base { save() { return 1; } }\n",
      "src/lib/client.ts": "export class Client { query() { return 1; } static open() { return 1; } }\nclass Last { query() { return 0; } static open() { return 0; } }\n",
      "src/lib/index.ts": "export * from './base';\n",
      "src/zed.ts": ZED,
      "src/a.ts": `import { Base } from "@/lib/base";
import { Client } from "@app/lib/client";
import * as lib from "~/lib";
export class A extends Base { go() { this.save(); } over() { super.save(); } }
export class N extends lib.Base { viaNamespace() { return this.save(); } }
export function typed(c: Client) { return c.query(); }
export function made() { return new Client().query(); }
export function itself() { return Client.open(); }
`,
    });
    expect(answers(p, "go", "over", "viaNamespace", "typed", "made", "itself")).toEqual({
      go: ["src/lib/base.ts#Base.save"],
      over: ["src/lib/base.ts#Base.save"],
      viaNamespace: ["src/lib/base.ts#Base.save"],
      typed: ["src/lib/client.ts#Client.query"],
      made: ["src/lib/client.ts#Client.query"],
      itself: ["src/lib/client.ts#Client.open"],
    });
    expect(p.callers("save", "--file", "src/lib/base.ts")).toEqual(["src/a.ts#A.go", "src/a.ts#A.over", "src/a.ts#N.viaNamespace"]);
    expect(p.callers("save", "--file", "src/zed.ts")).toEqual([]);
  });

  it("is the project's one class of that name where the import's path says nothing about its file [package-name-one-class]", () => {
    const p = egr.indexed({
      "packages/core/src/base.ts": "export class Base { save() { return 1; } }\n",
      "packages/zed/src/zed.ts": ZED,
      "packages/app/src/a.ts": 'import { Base } from "@org/core";\nexport class A extends Base { inherited() { this.save(); } }\nexport function typed(b: Base) { b.save(); }\n',
      "packages/app/src/b.ts": 'import { Base as Parent } from "@org/core";\nexport class B extends Parent { renamed() { this.save(); } }\n',
    });
    const callers = ["inherited", "typed", "renamed"];
    expect(answers(p, ...callers)).toEqual(Object.fromEntries(callers.map((c) => [c, ["packages/core/src/base.ts#Base.save"]])));
  });

  it("two classes of the name: the one the file gives that the import's path ends like; no such file, or two, none [alias-two-classes]", () => {
    const p = egr.indexed({
      "src/lib/base.ts": "export class Base { save() { return 1; } }\n",
      "src/old/index.ts": "export { Base } from './legacy';\n",
      "src/old/legacy.ts": "export class Base { save() { return 2; } }\n",
      "x/same.ts": "export { Base } from '../src/lib/base';\n",
      "y/same.ts": "export { Base } from '../src/old/legacy';\n",
      "src/zed.ts": ZED,
      "src/a.ts": 'import { Base } from "@/lib/base";\nexport class A extends Base { byPath() { this.save(); } }\n',
      "src/b.ts": 'import { Base } from "@/old";\nexport class B extends Base { byIndex() { this.save(); } }\n',
      "src/c.ts": 'import { Base } from "@app/core";\nexport class C extends Base { noFile() { this.save(); } }\nexport function typedNoFile(b: Base) { b.save(); }\n',
      "src/d.ts": 'import { Base } from "@/same";\nexport class D extends Base { twoFiles() { this.save(); } }\n',
    });
    expect(answers(p, "byPath", "byIndex", "noFile", "typedNoFile", "twoFiles")).toEqual({
      byPath: ["src/lib/base.ts#Base.save"],
      byIndex: ["src/old/legacy.ts#Base.save"],
      noFile: [],
      typedNoFile: [],
      twoFiles: [],
    });
  });

  it("no class of the name: it is not the project's, and its method is not the one another class has [alias-no-class]", () => {
    // each method exists once in the project, so the name alone would link every one of these
    const p = egr.indexed({
      "src/store.ts": "export class Store { setState() { return 1; } }\n",
      "src/bus.ts": "export class Bus { emit() { return 1; } }\n",
      "src/repo.ts": "export class Repo { save() { return 1; } }\n",
      "src/view.tsx": 'import { Component } from "react";\nimport React from "react";\nexport class View extends Component { named() { this.setState({}); } }\nexport class Page extends React.Component { dotted() { this.setState({}); } }\nexport function typed(c: Component) { c.setState({}); }\n',
      "src/emitter.ts": 'import { EventEmitter } from "events";\nexport class Emitter extends EventEmitter { imported() { this.emit("x"); } }\nexport function made() { new EventEmitter().emit("x"); }\nexport function itself() { EventEmitter.emit("x"); }\n',
      "src/required.js": 'const EventEmitter = require("events");\nclass Emitter extends EventEmitter { required() { this.emit("x"); } }\nmodule.exports = Emitter;\n',
      "src/a.ts": 'import { Base } from "@/lib/base";\nexport class A extends Base { alias() { this.save(); } }\nexport function typedAlias(b: Base) { b.save(); }\n',
    });
    const callers = ["named", "dotted", "typed", "imported", "made", "itself", "required", "alias", "typedAlias"];
    expect(answers(p, ...callers)).toEqual(Object.fromEntries(callers.map((c) => [c, []])));
    expect(p.callers("setState")).toEqual([]);
    expect(p.callers("emit")).toEqual([]);
    expect(p.callers("save")).toEqual([]);
  });

  it("Python: a parent from outside the project, and a method of the name in a class that has nothing to do with it [outside-parent-python]", () => {
    const p = egr.indexed({
      "b.py": "class B:\n    def save(self):\n        return 1\n",
      "a.py": "from ext import Ext\n\n\nclass A(Ext):\n    def go(self):\n        return self.save()\n\n    def over(self):\n        return super().save()\n\n\ndef typed(e: Ext):\n    return e.save()\n",
    });
    expect(answers(p, "go", "over", "typed")).toEqual({ go: [], over: [], typed: [] });
    expect(p.callers("save")).toEqual([]);
  });

  it("an interface from a file of the project still leads by the method's name [alias-interface]", () => {
    const p = egr.indexed({
      "src/types.ts": "export interface Store { load(): void }\n",
      "src/disk.ts": 'import type { Store } from "./types";\nexport class Disk implements Store { load() {} }\nexport class Zed { save() {} }\n',
      "src/use.ts": 'import type { Store } from "@/types";\nexport function use(s: Store) { s.load(); }\n',
    });
    expect(answers(p, "use")).toEqual({ use: ["src/disk.ts#Disk.load"] });
  });
});

describe("a class an import of the project's own leads to in steps", () => {
  it("a default export passed on by another file, under a name or as its default [default-through-barrel]", () => {
    const p = egr.indexed({
      "base.ts": "export default class Base { save() { return 1; } }\nclass Last { save() { return 0; } }\n",
      "named.ts": 'export { default as Base } from "./base";\n',
      "again.ts": 'export { default } from "./base";\n',
      "passed.ts": 'import Base from "./base";\nexport default Base;\n',
      "a.ts": 'import { Base } from "./named";\nexport class A extends Base { viaName() { this.save(); } }\n',
      "b.ts": 'import Base from "./again";\nexport class B extends Base { viaDefault() { this.save(); } }\n',
      "c.ts": 'import Base from "./passed";\nexport class C extends Base { viaImport() { this.save(); } }\n',
    });
    const saved = ["base.ts#Base.save"];
    expect(answers(p, "viaName", "viaDefault", "viaImport")).toEqual({ viaName: saved, viaDefault: saved, viaImport: saved });
  });

  it("Python: a class inside an imported class [nested-in-imported]", () => {
    const p = egr.indexed({
      "m.py": "class Outer:\n    class Mgr:\n        def save(self):\n            return 1\n\n\nclass Zed:\n    def save(self):\n        return 0\n",
      "a.py": "from m import Outer\n\n\nclass A(Outer.Mgr):\n    def go(self):\n        return self.save()\n\n\ndef made():\n    return Outer.Mgr().save()\n",
    });
    expect(answers(p, "go", "made")).toEqual({ go: ["m.py#Outer.Mgr.save"], made: ["m.py#Outer.Mgr.save"] });
  });
});
