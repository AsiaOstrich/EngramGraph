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
    expect(answers(p, "two", "container", "plain")).toEqual({ two: [], container: [], plain: [] });
    expect(answers(p, "own_any")).toEqual({ own_any: ["own.py#Any.save"] });
  });

  it("TypeScript: the utility types and the mock types that keep the class's methods [wrapped-typescript]", () => {
    const p = egr.indexed({
      "repo.ts": "export class Repo { save() { return 1; } }\nexport class Zed { save() { return 0; } }\n",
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
export function orString(r: Repo | string) { r.save(); }
export class Holder { constructor(private a: Readonly<Repo>) {} b: Partial<Repo> = {}; inParameter() { this.a.save(); } inField() { this.b.save(); } }
export class Zed { save() { return 0; } }
`,
      "own.ts": "import { Repo } from './repo';\nclass Partial<T> { save(x?: T) { return 5; } }\nexport function ownPartial(r: Partial<Repo>) { r.save(); }\nclass Zed { save() { return 0; } }\n",
    });
    const callers = ["readonly_", "partial", "required", "nonNullable", "nested", "mocked", "jestMocked", "alias", "orString", "inParameter", "inField"];
    expect(answers(p, ...callers)).toEqual(all(callers, ["repo.ts#Repo.save"]));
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
