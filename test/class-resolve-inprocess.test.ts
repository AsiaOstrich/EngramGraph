// SPDX-License-Identifier: MIT
import { describe, expect, it } from "vitest";

import { extractProject } from "../src/code-graph/extractor.js";

/**
 * The rules for the class of a receiver, asked of `extractProject` itself with the confidence of each edge, which the
 * command line does not print. class-not-followed.test.ts and class-receiver-forms.test.ts ask the built CLI.
 */

/** `caller -> callee confidence` of every call edge, by the names after the file's `#`. */
function calls(files: Record<string, string>, root?: string): string[] {
  const { fragment } = extractProject(Object.entries(files).map(([path, source]) => ({ path, source })), root === undefined ? {} : { root });
  return fragment.edges
    .filter((e) => e.label === "CALLS")
    .map((e) => `${e.from.split("#")[1]} -> ${e.to} ${String(e.properties?.confidence)}`)
    .sort();
}

describe("the confidence and the target of a call on a receiver", () => {
  it("a class by a path alias, a package name and a relative import [confidence-of-import]", () => {
    const files = {
      "src/lib/base.ts": "export default class Base { save() {} static open() {} }\nexport class Only { run() {} }\n",
      "src/lib/named.ts": 'export { default as Base } from "./base";\n',
      "src/old/base.ts": "export class Base { save() {} }\n",
      "src/zed.ts": "export class Zed { save() {} run() {} open() {} setState() {} }\n",
      "src/a.ts": 'import { Base } from "@/lib/named";\nexport class A extends Base { byPath() { this.save(); } }\n',
      "src/b.ts": 'import { Only as O } from "@org/core";\nexport function byName(o: O) { o.run(); }\n',
      "src/c.ts": 'import Base from "./lib/base";\nexport class C extends Base { relative() { super.save(); } }\nexport function itself() { Base.open(); }\n',
      "src/d.ts": 'import { Base } from "@org/core";\nexport function several(b: Base) { b.save(); }\n',
      "src/e.ts": 'import { Component } from "react";\nexport class E extends Component { outside() { this.setState(); } }\n',
    };
    expect(calls(files)).toEqual([
      "A.byPath -> src/lib/base.ts#Base.save 0.4",
      "C.relative -> src/lib/base.ts#Base.save 0.7",
      "byName -> src/lib/base.ts#Only.run 0.4",
      "itself -> src/lib/base.ts#Base.open 0.7",
    ]);
  });

  it("scripts share their classes, a module does not [scripts-share-classes]", () => {
    const zed = "class Zed { draw() {} }\n";
    expect(calls({ "shape.js": "class Shape { draw() {} }\n", "zed.js": zed, "main.js": "function main() { new Shape().draw(); }\n" })).toEqual(["main -> shape.js#Shape.draw 0.4"]);
    expect(calls({ "shape.js": "export class Shape { draw() {} }\n", "zed.js": zed, "main.js": "function main() { new Shape().draw(); }\n" })).toEqual([]);
  });

  it("Python: several parents in Python's order, what lies behind one from outside, and a mixin's subclasses [python-order]", () => {
    expect(
      calls({
        "a.py": `from abc import ABC
from ext import Ext


class Root:
    def who(self): pass
    def late(self): pass


class Left(Root):
    pass


class Right(Root):
    def who(self): pass


class Both(Left, Right):
    def diamond(self): self.who()
    def second(self): super().who()


class Known(ABC, Root):
    def past_abc(self): self.late()


class Hidden(Ext, Root):
    def past_ext(self): self.late()


class Mixin:
    def template(self): self.hook()


class Uses(Mixin):
    def hook(self): pass


class Zed:
    def who(self): pass
    def late(self): pass
`,
      }),
    ).toEqual([
      "Both.diamond -> a.py#Right.who 0.8",
      "Both.second -> a.py#Right.who 0.8",
      "Hidden.past_ext -> a.py#Root.late 0.4",
      "Known.past_abc -> a.py#Root.late 0.8",
      "Mixin.template -> a.py#Uses.hook 0.4",
    ]);
  });

  it("Python: `typing` says nothing about the object, neither in a type nor called on itself; another module from outside does [python-typing]", () => {
    expect(
      calls({
        "a.py": `from typing import Hashable
from ext import Other


def typed(r: Hashable): r.save()
def itself(): Hashable.save()
def typed_other(r: Other): r.save()
def other_itself(): Other.save()


class Repo:
    def save(self): pass
`,
      }),
    ).toEqual(["itself -> a.py#Repo.save 0.4", "typed -> a.py#Repo.save 0.4"]);
  });

  it("Python: fields, walrus, comprehension, match and global names [python-writes]", () => {
    expect(
      calls({
        "a.py": `from typing import Self


class Repo:
    def save(self): pass
    def chain(self) -> Self: pass


class Zed:
    def save(self): pass


class Holder:
    kept: "Repo"

    def __init__(self, given: Repo):
        self.given = given
        self.made = Repo()
        self.twice = Repo()
        self.twice = Zed()

    def of_kept(self): self.kept.save()
    def of_given(self): self.given.save()
    def of_made(self): self.made.save()
    def of_twice(self): self.twice.save()


def walrus():
    if (r := Repo()):
        r.save()


def looped(rs: list):
    r = Repo()
    for r in rs:
        r.save()


def matched(x):
    r = Repo()
    match x:
        case r:
            r.save()


shared = Zed()


def writes_global():
    global shared
    shared = Repo()


def reads_global():
    shared.save()


def in_comprehension(r: Repo, rs: list):
    [r for r in rs]
    r.save()
`,
      }).filter((c) => c.includes("save")),
    ).toEqual([
      "Holder.of_given -> a.py#Repo.save 0.8",
      "Holder.of_kept -> a.py#Repo.save 0.8",
      "Holder.of_made -> a.py#Repo.save 0.8",
      "in_comprehension -> a.py#Repo.save 0.8",
      "walrus -> a.py#Repo.save 0.8",
    ]);
  });

  it("TypeScript: generics, aliases, namespaces and what `this` is in a function [typescript-receivers]", () => {
    expect(
      calls({
        "a.ts": `export class Repo { save() {} }
export class Zed { save() {} }
type Alias = Repo;
interface Shape { save(): void }
export function byAlias(r: Alias) { r.save(); }
export function bounded<T extends Repo>(r: T) { r.save(); }
export function free<Repo>(r: Repo) { r.save(); }
export function byShape(r: Shape) { r.save(); }
export function thrown() { try { free(1); } catch (e) { e.save(); } }
export class User {
  constructor(private readonly repo: Repo, other: Zed) { this.other = other; }
  other;
  viaParameter() { this.repo.save(); }
  viaField() { this.other.save(); }
  arrow() { [1].forEach(() => this.repo.save()); }
  plain() { [1].forEach(function () { this.repo.save(); }); }
}
export const literal = { save() {}, go() { this.save(); } };
`,
      }).filter((c) => c.includes(".save")),
    ).toEqual([
      "User.arrow -> a.ts#Repo.save 0.8",
      "User.viaField -> a.ts#Zed.save 0.8",
      "User.viaParameter -> a.ts#Repo.save 0.8",
      "bounded -> a.ts#Repo.save 0.8",
      "byAlias -> a.ts#Repo.save 0.8",
    ]);
  });

  it("0.4 for the one method of the name behind a parent an expression makes [confidence-of-open-parent]", () => {
    expect(
      calls({
        "repo.py": "class Repo:\n    def save(self): pass\n",
        "base.py": "class Base:\n    def load(self): pass\n",
        "a.py": "from base import Base\n\n\nclass Kid(Mix(Base)):\n    def go(self):\n        self.load()\n        self.save()\n",
      }),
    ).toEqual(["Kid.go -> base.py#Base.load 0.4", "Kid.go -> repo.py#Repo.save 0.4"]);
  });

  it("the index root is a package: the same edges as from the directory above [root-in-process]", () => {
    const inside = { "__init__.py": "", "base.py": "class Base:\n    def save(self): pass\n", "zed.py": "class Zed:\n    def save(self): pass\n", "a.py": "import pkg.base\nfrom pkg.base import Base\n\n\ndef go(): Base().save()\n\n\ndef dotted(): pkg.base.Base().save()\n" };
    const above = Object.fromEntries(Object.entries(inside).map(([path, source]) => [`pkg/${path}`, source]));
    const expected = ["dotted -> base.py#Base.save 0.7", "go -> base.py#Base.save 0.7"];
    expect(calls(inside, "/work/pkg")).toEqual(expected);
    expect(calls(above, "/work").map((c) => c.replace("pkg/", ""))).toEqual(expected);
    // without the root nothing says that `pkg` is the project
    expect(calls(inside)).toEqual([]);
  });
});
