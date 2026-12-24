// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";
import { STATE_VERSION } from "../src/code-graph/incremental.js";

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

  // The one rule where no second method of the name can stand by: what is at stake is whether the name may be matched
  // at all. So each case is a pair, with the interface and without it.
  it("an interface the project exports, taken by a package name, still leads by the method's name [interface-by-package]", () => {
    const disk = 'export class Disk { load() {} flush() {} close() {} }\n';
    const use = `import type { Store } from "@org/core";
import type Sink from "@org/core";
import type { Door } from "@org/core";
export function named(s: Store) { s.load(); }
export function byDefault(s: Sink) { s.flush(); }
export function renamed(d: Door) { d.close(); }
`;
    const p = egr.indexed({
      "packages/core/src/types.ts": "export interface Store { load(): void }\nexport default interface Sink { flush(): void }\ninterface Gate { close(): void }\nexport type { Gate as Door };\n",
      "packages/disk/src/disk.ts": disk,
      "packages/app/src/use.ts": use,
    });
    expect(answers(p, "named", "byDefault", "renamed")).toEqual({
      named: ["packages/disk/src/disk.ts#Disk.load"],
      byDefault: ["packages/disk/src/disk.ts#Disk.flush"],
      renamed: ["packages/disk/src/disk.ts#Disk.close"],
    });
    // no interface of the names, or one no other file can import: somebody else's types; but a default import has no name
    // the project could be asked for, so nothing says that it is
    p.put("packages/core/src/types.ts", "interface Store { load(): void }\nexport const other = 1;\n");
    p.index("--incremental");
    expect(answers(p, "named", "byDefault", "renamed")).toEqual({ named: [], byDefault: ["packages/disk/src/disk.ts#Disk.flush"], renamed: [] });
  });

  it("a parent from a package that the project exports an interface of the name of cannot be told, one it exports nothing for is not the project's [interface-not-a-parent]", () => {
    const p = egr.indexed({
      "src/types.ts": "export interface Component { render(): void }\n",
      "src/store.ts": "export class Store { setState() {} }\n",
      "src/view.ts": 'import { Component } from "react";\nexport class View extends Component { go() { this.setState(); } }\n',
    });
    expect(answers(p, "go")).toEqual({ go: ["src/store.ts#Store.setState"] });
    p.put("src/types.ts", "export interface Other { render(): void }\n");
    p.index("--incremental");
    expect(answers(p, "go")).toEqual({ go: [] });
    expect(p.callers("setState")).toEqual([]);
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

  it("Python: a file that imports its own class to run itself [imports-itself]", () => {
    const own = "class Live:\n    def refresh(self):\n        return 1\n\n\nclass Zed:\n    def refresh(self):\n        return 0\n\n\ndef run(live: Live):\n    return live.refresh()\n\n\n";
    const p = egr.indexed({
      "pkg/__init__.py": "",
      "pkg/live.py": `${own}if __name__ == "__main__":\n    from .live import Live\n    run(Live())\n`,
      // another file's class: which of the two is meant is not known
      "pkg/other.py": `${own.replace("def run", "def elsewhere")}if __name__ == "__main__":\n    from .live import Live\n`,
    });
    expect(answers(p, "run", "elsewhere")).toEqual({ run: ["pkg/live.py#Live.refresh"], elsewhere: [] });
  });

  it("Python: a class inside an imported class [nested-in-imported]", () => {
    const p = egr.indexed({
      "m.py": "class Outer:\n    class Mgr:\n        def save(self):\n            return 1\n\n\nclass Zed:\n    def save(self):\n        return 0\n",
      "a.py": "from m import Outer\n\n\nclass A(Outer.Mgr):\n    def go(self):\n        return self.save()\n\n\ndef made():\n    return Outer.Mgr().save()\n",
    });
    expect(answers(p, "go", "made")).toEqual({ go: ["m.py#Outer.Mgr.save"], made: ["m.py#Outer.Mgr.save"] });
  });
});

describe("the index root is itself a Python package", () => {
  const files = {
    "mypkg/__init__.py": "",
    "mypkg/base.py": "class Base:\n    def save(self):\n        return 1\n\n\ndef helper():\n    return 1\n",
    "mypkg/zed.py": "class Zed:\n    def save(self):\n        return 0\n\n\ndef helper():\n    return 0\n\n\nclass Made:\n    def only(self):\n        return 1\n",
    "mypkg/sub/__init__.py": "from mypkg.base import Base\n",
    "mypkg/sub/deep.py": "from mypkg.sub import Base\nimport mypkg.base\n\n\ndef passed_on():\n    return Base().save()\n\n\ndef dotted():\n    return mypkg.base.Base().save()\n",
    "mypkg/a.py": `from mypkg.base import Base, helper
from mypkg.generated import Made
from otherpkg.base import Base as Foreign


class A(Base):
    def go(self):
        return self.save()

    def over(self):
        return super().save()


class F(Foreign):
    def foreign(self):
        return self.save()


def made():
    b = Base()
    return b.save()


def typed(b: Base):
    return b.save()


def bare():
    return helper()


def no_such_file(m: Made):
    return m.only()
`,
  };
  const callers = ["go", "over", "made", "typed", "passed_on", "dotted", "bare", "foreign", "no_such_file"];
  const expected = (dir: string): Record<string, string[]> => {
    const saved = [`${dir}base.py#Base.save`];
    return { go: saved, over: saved, made: saved, typed: saved, passed_on: saved, dotted: saved, bare: [`${dir}base.py#helper`], foreign: [],
      // a module of the package that was not indexed: the class is the project's, so the method's name still counts
      no_such_file: [`${dir}zed.py#Made.only`] };
  };

  it("its absolute imports of itself are followed, as when the directory above is indexed [package-root]", () => {
    const inside = egr.project(files);
    inside.indexDir("mypkg");
    expect(answers(inside, ...callers)).toEqual(expected(""));
    expect(inside.callers("save", "--file", "base.py")).toEqual(["a.py#A.go", "a.py#A.over", "a.py#made", "a.py#typed", "sub/deep.py#dotted", "sub/deep.py#passed_on"]);
    expect(inside.callers("save", "--file", "zed.py")).toEqual([]);
    const above = egr.indexed(files);
    expect(answers(above, ...callers)).toEqual(expected("mypkg/"));
  });

  it("a package inside a package, which its files name in full [package-root-nested]", () => {
    const p = egr.project({
      "pip/__init__.py": "",
      "pip/_internal/__init__.py": "",
      "pip/_internal/base.py": "class Base:\n    def save(self):\n        return 1\n",
      "pip/_internal/zed.py": "class Zed:\n    def save(self):\n        return 0\n",
      "pip/_internal/a.py": "from pip._internal.base import Base\nfrom pip._vendor.base import Base as Vendored\n\n\ndef made():\n    return Base().save()\n\n\ndef vendored():\n    return Vendored().save()\n",
    });
    p.indexDir("pip/_internal");
    expect(answers(p, "made", "vendored")).toEqual({ made: ["base.py#Base.save"], vendored: [] });
  });

  it("an incremental index gives what a new one gives, when a module moves and when the root stops being a package [package-root-incremental]", () => {
    const p = egr.project(files);
    p.indexDir("mypkg");
    const steps: Array<[string, (q: EgrProject) => void]> = [
      ["the method moves to a parent in another module", (q) => {
        q.put("mypkg/root.py", "class Root:\n    def save(self):\n        return 3\n");
        q.put("mypkg/base.py", "from mypkg.root import Root\n\n\nclass Base(Root):\n    pass\n");
      }],
      ["the root is no package", (q) => q.remove("mypkg/__init__.py")],
      ["the root is one again", (q) => q.put("mypkg/__init__.py", "")],
    ];
    const seen: Array<Record<string, string[]>> = [];
    steps.forEach(([what, step], i) => {
      step(p);
      expect(p.indexDir("mypkg", "--incremental"), what).toContain("incremental");
      const fresh = egr.project(files);
      for (const [, before] of steps.slice(0, i + 1)) before(fresh);
      fresh.indexDir("mypkg");
      const now = answers(p, ...callers);
      expect(now, what).toEqual(answers(fresh, ...callers));
      seen.push(now);
    });
    expect(seen.map((s) => s.go)).toEqual([["root.py#Root.save"], [], ["root.py#Root.save"]]);
  }, 120_000);
});

describe("what is known not to be the project's, when the project changes around an unchanged call", () => {
  /** Each step changes other files only, and has to give what a rebuild gives. */
  const steps = (p: EgrProject, caller: string, ...changes: Array<[() => void, string[]]>): void => {
    for (const [change, expected] of changes) {
      change();
      expect(p.index("--incremental")).toContain("incremental: ");
      expect(answers(p, caller)).toEqual({ [caller]: expected });
      p.index("--clean");
      expect(answers(p, caller)).toEqual({ [caller]: expected });
    }
  };

  it("a module of Node.js, until the project has a file of that name [node-module-own-file]", () => {
    const p = egr.indexed({
      "src/bus.ts": "export class Bus { emit() {} }\n",
      "src/a.ts": 'import { EventEmitter } from "events";\nexport function typed(e: EventEmitter) { e.emit(); }\n',
    });
    expect(answers(p, "typed")).toEqual({ typed: [] });
    steps(
      p,
      "typed",
      [() => p.put("src/events.ts", "export class EventEmitter { emit() {} }\n"), ["src/events.ts#EventEmitter.emit"]],
      [() => p.put("src/a.ts", 'import { EventEmitter } from "node:events";\nexport function typed(e: EventEmitter) { e.emit(); }\n'), []],
      [() => p.put("src/a.ts", 'import { EventEmitter } from "events";\nexport function typed(e: EventEmitter) { e.emit(); }\n'), ["src/events.ts#EventEmitter.emit"]],
      [() => p.remove("src/events.ts"), []],
    );
  });

  it("a name from a package, once the project exports something of that name [package-name-exported]", () => {
    const p = egr.indexed({
      "src/impl.ts": "export class Impl { save() {} }\n",
      "src/a.ts": 'import { Store } from "@org/core";\nexport function typed(s: Store) { s.save(); }\n',
    });
    expect(answers(p, "typed")).toEqual({ typed: [] });
    const saved = ["src/impl.ts#Impl.save"];
    steps(
      p,
      "typed",
      [() => p.put("src/types.ts", 'import { Impl } from "./impl";\nexport type Store = Impl;\n'), saved],
      [() => p.put("src/types.ts", 'import { Impl } from "./impl";\ntype Store = Impl;\n'), []],
      [() => p.put("src/types.ts", "export const Store = make();\n"), saved],
      [() => p.remove("src/types.ts"), []],
    );
  });

  it("a state of the version before, which kept interfaces only, is read again without being asked [state-version-7]", () => {
    const p = egr.indexed({
      "src/impl.ts": "export class Impl { save() {} }\n",
      "src/types.ts": 'import { Impl } from "./impl";\nexport type Store = Impl;\n',
      "src/a.ts": 'import { Store } from "@org/core";\nexport function typed(s: Store) { s.save(); }\n',
    });
    const statePath = p.db.replace(/\.db$/, "") + ".incremental-state.json";
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { version: number; roots: Record<string, { files: Record<string, { exports?: string[] }> }> };
    expect(state.version).toBe(STATE_VERSION);
    const files = Object.values(state.roots).flatMap((r) => Object.values(r.files));
    expect(files.flatMap((f) => f.exports ?? []).sort()).toEqual(["Impl", "Store", "typed"]);
    for (const f of files) delete f.exports;
    writeFileSync(statePath, JSON.stringify({ ...state, version: 7 }));
    p.put("src/other.ts", "export const other = 1;\n");
    expect(p.index("--incremental")).toContain(`older egr (state version 7, now ${STATE_VERSION}), so every file is parsed again`);
    expect(answers(p, "typed")).toEqual({ typed: ["src/impl.ts#Impl.save"] });
  });
});
