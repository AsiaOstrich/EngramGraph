// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * How the class of a receiver is written down: wrapped in another type, not at all, in a block that hides the variable
 * outside it. `Zed` has nothing to do with any call and has the same methods, so that a match by the method's name alone
 * gives nothing or the wrong one. Each answer is the whole list `egr callees` gives.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-forms-");
});
afterAll(() => egr?.cleanup());

const answers = (p: EgrProject, ...callers: string[]): Record<string, string[]> => Object.fromEntries(callers.map((c) => [c, p.callees(c)]));
/** Every caller in `callers` with the same answer. */
const all = (callers: string[], answer: string[]): Record<string, string[]> => Object.fromEntries(callers.map((c) => [c, answer]));

describe("a type that wraps the class", () => {
  const REPO_PY = "class Repo:\n    def save(self):\n        return 1\n\n    def only(self):\n        return 1\n\n\nclass Zed:\n    def save(self):\n        return 0\n";

  it("Python: Union with None or a plain value, Type, Self, written bare or through the module [wrapped-python]", () => {
    const p = egr.indexed({
      "r.py": REPO_PY,
      "a.py": `import typing
import typing as t
from dataclasses import dataclass
from typing import Annotated, Self, Type, Union

from r import Repo


def union_none(r: Union[Repo, None]):
    return r.save()


def union_str(r: Union[str, Repo, None]):
    return r.save()


def bar_str(r: Repo | str):
    return r.save()


def through_module(r: typing.Union[Repo, None]):
    return r.save()


def through_alias(r: t.Optional[Repo]):
    return r.save()


def nested(r: Annotated[Union[Repo, None], "x"]):
    return r.save()


def of_type(r: Type[Repo]):
    return r.save()


def of_builtin_type(r: type[Repo]):
    return r.save()


@dataclass
class Holder:
    repo: Union[Repo, None]

    def in_field(self):
        return self.repo.save()


class Own:
    def save(self):
        return 2

    def of_self(self, other: Self):
        return other.save()
`,
    });
    const callers = ["union_none", "union_str", "bar_str", "through_module", "through_alias", "nested", "of_type", "of_builtin_type", "in_field"];
    expect(answers(p, ...callers)).toEqual(all(callers, ["r.py#Repo.save"]));
    expect(answers(p, "of_self")).toEqual({ of_self: ["a.py#Own.save"] });
  });

  it("Python: Any and object say no more than no annotation; two classes, or a container, are not one class [annotation-says-nothing]", () => {
    const p = egr.indexed({
      "r.py": REPO_PY,
      "own.py": "class Any:\n    def save(self):\n        return 3\n",
      "a.py": `import typing
from typing import Any, Iterable, Union

from r import Repo, Zed


def none(r):
    r.only()
    r.save()


def any_(r: Any):
    r.only()
    r.save()


def any_module(r: typing.Any):
    r.only()
    r.save()


def object_(r: object):
    r.only()
    r.save()


def two(r: Union[Repo, Zed]):
    r.save()


def container(r: Iterable):
    r.only()


def plain(r: str | bytes):
    r.only()
`,
      "b.py": "from own import Any\n\n\ndef own_any(r: Any):\n    r.save()\n",
    });
    // `only` is one method of the project, `save` is three
    expect(answers(p, "none", "any_", "any_module", "object_")).toEqual(all(["none", "any_", "any_module", "object_"], ["r.py#Repo.only"]));
    // what is annotated with a name of `typing` can be an object of the project, a `str` cannot
    expect(answers(p, "two", "container", "plain")).toEqual({ two: [], container: ["r.py#Repo.only"], plain: [] });
    expect(answers(p, "own_any")).toEqual({ own_any: ["own.py#Any.save"] });
  });

  it("TypeScript: the utility types and the mock types that keep the class's methods [wrapped-typescript]", () => {
    const p = egr.indexed({
      "repo.ts": "export class Repo { save() { return 1; } only() { return 1; } }\nexport class Zed { save() { return 0; } }\n",
      "a.ts": `import type { Mocked } from "vitest";
import { Repo } from "./repo";
type Frozen = Readonly<Repo>;
export function readonly_(r: Readonly<Repo>) { r.save(); }
export function partial(r: Partial<Repo>) { r.save(); }
export function required(r: Required<Repo>) { r.save(); }
export function nonNullable(r: NonNullable<Repo | null>) { r.save(); }
export function nested(r: Readonly<Partial<Repo>>) { r.save(); }
export function mocked(r: Mocked<Repo>) { r.save(); }
export function jestMocked(r: jest.Mocked<Repo>) { r.save(); }
export function alias(r: Frozen) { r.save(); }
export function noClass(r: Readonly<string[]>) { r.only(); }
export function part(r: NonNullable<Repo["save"]>) { r.only(); }
export function orString(r: Repo | string) { r.save(); }
export class Holder { constructor(private a: Readonly<Repo>) {} b: Partial<Repo> = {}; inParameter() { this.a.save(); } inField() { this.b.save(); } }
export class Zed { save() { return 0; } }
`,
      "own.ts": "import { Repo } from './repo';\nclass Partial<T> { save(x?: T) { return 5; } }\nexport function ownPartial(r: Partial<Repo>) { r.save(); }\nclass Zed { save() { return 0; } }\n",
    });
    const callers = ["readonly_", "partial", "required", "nonNullable", "nested", "mocked", "jestMocked", "alias", "orString", "inParameter", "inField"];
    expect(answers(p, ...callers)).toEqual(all(callers, ["repo.ts#Repo.save"]));
    // around no class, a utility type says as little as the type in it: `r: string[]` goes by the method's name as well
    expect(answers(p, "noClass", "part")).toEqual({ noClass: ["repo.ts#Repo.only"], part: ["repo.ts#Repo.only"] });
    expect(answers(p, "ownPartial")).toEqual({ ownPartial: ["own.ts#Partial.save"] });
  });
});

describe("a method bound in the constructor", () => {
  it("`this.run = this.run.bind(this)` leaves `run` the method it was, inherited or not [bind-in-constructor]", () => {
    const p = egr.indexed({
      "base.ts": "export class Base { run() { return 1; } }\nexport class Zed { run() { return 0; } }\n",
      "a.ts": `import { Base } from "./base";
export class A extends Base {
  constructor() { super(); this.run = this.run.bind(this); }
  inherited() { this.run(); }
}
`,
      "b.js": `class Base { run() { return 1; } }
class B extends Base {
  constructor() { super(); this.run = this.run.bind(this); }
  sameFile() { this.run(); }
}
class C {
  constructor() { this.run = this.run.bind(this); }
  run() { return 2; }
  own() { this.run(); }
}
class D extends Base {
  constructor(other) { super(); this.run = other.run.bind(other); }
  somebodyElses() { this.run(); }
}
class Zed { run() { return 0; } }
`,
    });
    expect(answers(p, "inherited", "sameFile", "own", "somebodyElses")).toEqual({
      inherited: ["base.ts#Base.run"],
      sameFile: ["b.js#Base.run"],
      own: ["b.js#C.run"],
      somebodyElses: [],
    });
  });
});

describe("a variable a block declares again", () => {
  it("is the outer one outside that block, and the block's own inside it [block-hides-variable]", () => {
    const p = egr.indexed({
      "a.ts": "export class A { run() { return 1; } }\n",
      "b.ts": "export class B { run() { return 2; } }\n",
      "zed.ts": "export class Zed { run() { return 0; } }\n",
      "use.ts": `import { A } from "./a";
import { B } from "./b";
const client = new A();
export function ofModule(q: boolean) { if (q) { const client = new B(); console.log(client); } client.run(); }
export function ofParameter(c: A, q: boolean) { if (q) { const c = new B(); console.log(c); } c.run(); }
export function inside(c: A, q: boolean) { if (q) { const c = new B(); c.run(); } }
export function inLoop(c: A) { for (const c = new B(); ;) { c.run(); break; } }
export function afterLoop(c: A) { for (const c = new B(); ;) { console.log(c); break; } c.run(); }
export function inCase(c: A, n: number) { switch (n) { case 1: const c = new B(); console.log(c); break; default: c.run(); } }
export function afterSwitch(c: A, n: number) { switch (n) { case 1: const c = new B(); console.log(c); } c.run(); }
export function inTry() { const c = new A(); try { const c = new B(); console.log(c); } catch { c.run(); } }
export function inCallback(c: A) { [1].forEach(() => { { const c = new B(); console.log(c); } c.run(); }); }
export function unpacked(c: A, o: { c: B }) { { const { c } = o; console.log(c); } c.run(); }
export function unpackedInside(c: A, o: { c: unknown }) { { const { c } = o; c.run(); } }
export function writtenInBlock(q: boolean) { let c: A | B = new A(); if (q) { c = new B(); } c.run(); }
export function varInBlock(q: boolean) { var c = new A(); if (q) { var c = new B(); } c.run(); }
`,
      // the outer one is no `let` or `const`
      "once/parameter.ts": `import { A } from "../a";
import { B } from "../b";
export function onlyParameter(p: A, q: boolean) { if (q) { const p = new B(); console.log(p); } p.run(); }
export const onlyArrow = (s, q: boolean) => { if (q) { const s = new B(); console.log(s); } s.run(); };
export function onlyFunction(q: boolean) { if (q) { const helper = new B(); } helper.run(); }
function helper() {}
export function onlyLoop(q: A[]) { for (const x of q) { { const x = new B(); console.log(x); } x.run(); } }
export function onlyInBlock() { { const alone = new B(); console.log(alone); } alone.run(); }
export function onlyCaught() { try { console.log(); } catch (e) { { const e = new B(); console.log(e); } e.run(); } }
`,
    });
    const a = ["a.ts#A.run"];
    const b = ["b.ts#B.run"];
    expect(answers(p, "ofModule", "ofParameter", "inside", "inLoop", "afterLoop", "inCase", "afterSwitch", "inTry", "inCallback", "unpacked", "unpackedInside", "writtenInBlock", "varInBlock")).toEqual({
      ofModule: a,
      ofParameter: a,
      inside: b,
      inLoop: b,
      afterLoop: a,
      inCase: b,
      afterSwitch: a,
      inTry: a,
      inCallback: a,
      unpacked: a,
      unpackedInside: [],
      // two classes: which one is not known
      writtenInBlock: [],
      varInBlock: [],
    });
    expect(answers(p, "onlyParameter")).toEqual({ onlyParameter: a });
    const notB = ["onlyInBlock", "onlyArrow", "onlyFunction", "onlyLoop", "onlyCaught"];
    expect(answers(p, ...notB)).toEqual(all(notB, []));
    expect(p.callers("run", "--file", "zed.ts")).toEqual([]);
  }, 120_000);
});
