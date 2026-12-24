// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { extractProject } from "../src/index.js";
import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * Which class a name means depends on where it is read: two functions can each have a class `Client`, and a parameter,
 * a variable, an import inside a function or a type parameter can hide one. Every case indexes a small project with
 * the built CLI and asks `egr callees` for the calls of one function.
 *
 * How the cases are made: the wrong answer is the file's LAST class with the method and, where no edge is right, its
 * only one. A file with two methods of the name would leave the call unlinked whatever was read, and hide the mistake.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-scope-");
});
afterAll(() => egr?.cleanup());

/** The ids of the methods named `method` that `caller` calls. */
const sent = (p: EgrProject, caller: string, method = "send"): string[] => p.callees(caller).filter((id) => id.endsWith(`.${method}`) || id.endsWith(`#${method}`));

const CLIENT_PY = "class Client:\n    def send(self):\n        return 1\n";
const CLIENT_TS = "export class Client { send() { return 1; } }\n";

describe("two classes of one name in one file", () => {
  const files = {
    "client.py": CLIENT_PY,
    "tests/test_client.py": `from client import Client


def test_real():
    c = Client()
    return c.send()


def test_with_double():
    class Client:
        def send(self):
            return 0

    return Client().send()
`,
  };

  it("egr callers lists the test of the real class, and not the one that has a double of the same name [scope-entry-callers]", () => {
    const p = egr.indexed(files);
    expect(p.callers("send", "--file", "client.py")).toEqual(["tests/test_client.py#test_real"]);
    expect(p.callers("send", "--file", "tests/test_client.py")).toEqual(["tests/test_client.py#test_with_double"]);
    expect(sent(p, "test_real")).toEqual(["client.py#Client.send"]);
    expect(sent(p, "test_with_double")).toEqual(["tests/test_client.py#test_with_double.Client.send"]);
  });

  it("two functions each have their own [scope-two-functions]", () => {
    const p = egr.indexed({
      "m.py": `def one():
    class Client:
        def send(self):
            return 1

    return Client().send()


def two():
    class Client:
        def send(self):
            return 2

    c = Client()

    def inner():
        return c.send()

    return inner()
`,
    });
    expect(sent(p, "one")).toEqual(["m.py#one.Client.send"]);
    expect(sent(p, "inner")).toEqual(["m.py#two.Client.send"]);
  });

  it("the same in TypeScript, in functions, in the callbacks of tests and in a block [scope-typescript]", () => {
    const p = egr.indexed({
      "client.ts": CLIENT_TS,
      "client.test.ts": `import { Client } from "./client";
export function real() { const c = new Client(); return c.send(); }
export function one() { class Client { send() { return 1; } } return new Client().send(); }
export function block(on: boolean) { if (on) { class Client { send() { return 2; } } return new Client().send(); } return new Client().send(); }
it("real", () => { new Client().send(); });
it("double", () => { class Client { send() { return 0; } } new Client().send(); });
`,
    });
    expect(sent(p, "real")).toEqual(["client.ts#Client.send"]);
    expect(sent(p, "one")).toEqual(["client.test.ts#one.Client.send"]);
    expect(sent(p, "block")).toEqual(["client.test.ts#block.Client.send", "client.ts#Client.send"]);
    expect(sent(p, "it: real")).toEqual(["client.ts#Client.send"]);
    expect(sent(p, "it: double")).toEqual(["client.test.ts#Client.send"]);
  });

  it("nested classes of one name keep their own parents [scope-nested-parents]", () => {
    const p = egr.indexed({
      "m.py": `class P1:
    def load(self):
        return 1


class P2:
    def load(self):
        return 2


class A:
    class Conf(P1):
        def via_a(self):
            return self.load()


class B:
    class Conf(P2):
        def via_b(self):
            return self.load()


class Zed:
    def load(self):
        return 0
`,
    });
    expect(sent(p, "via_a", "load")).toEqual(["m.py#P1.load"]);
    expect(sent(p, "via_b", "load")).toEqual(["m.py#P2.load"]);
  });

  it("a class of the module and one in a function keep their own parents; a class body's names are seen by the classes in it [scope-module-and-function-parents]", () => {
    const p = egr.indexed({
      "m.py": `class P1:
    def load(self):
        return 1


class Conf(P1):
    def via_module(self):
        return self.load()


def build():
    class P2:
        def load(self):
            return 2

    class Conf(P2):
        def via_local(self):
            return self.load()

    return Conf()


class Outer:
    class P1:
        def load(self):
            return 3

    class Kid(P1):
        def via_body(self):
            return self.load()

    def method(self, x: P1):
        return x.load()

    def inside(self):
        return P1().load()
`,
    });
    expect(sent(p, "via_module", "load")).toEqual(["m.py#P1.load"]);
    expect(sent(p, "via_local", "load")).toEqual(["m.py#build.P2.load"]);
    expect(sent(p, "via_body", "load")).toEqual(["m.py#Outer.P1.load"]);
    expect(sent(p, "method", "load")).toEqual(["m.py#Outer.P1.load"]);
    // a method's body does not see the names of the class body
    expect(sent(p, "inside", "load")).toEqual(["m.py#P1.load"]);
  });
});

describe("a parent from outside the project", () => {
  it("what stands before it is sure, what stands behind it is a guess [parent-outside-order]", () => {
    const p = egr.indexed({
      "m.py": `from ext import Ext


class Root:
    def rooted(self):
        return 1


class First(Root):
    def save(self):
        return 1


class Behind(Ext, First):
    def via_super_behind(self):
        return super().save()

    def via_self_behind(self):
        return self.save()


class Before(First, Ext):
    def via_super_before(self):
        return super().save()

    def via_grandparent(self):
        return self.rooted()
`,
    });
    // `Ext` may have a `save` of its own: the project's is a guess
    expect(sent(p, "via_super_behind", "save")).toEqual(["m.py#First.save"]);
    expect(sent(p, "via_self_behind", "save")).toEqual(["m.py#First.save"]);
    expect(sent(p, "via_super_before", "save")).toEqual(["m.py#First.save"]);
    expect(sent(p, "via_grandparent", "rooted")).toEqual(["m.py#Root.rooted"]);
  });

  it("a parent that an expression makes leaves only the first parent sure [parent-untold-order]", () => {
    const p = egr.indexed({
      "m.py": `def make_base():
    return object


class Root:
    def rooted(self):
        return 1


class First(Root):
    def save(self):
        return 1


class Kid(First, make_base()):
    def via_first(self):
        return self.save()

    def via_root(self):
        return self.rooted()


class Zed:
    def rooted(self):
        return 0
`,
    });
    expect(sent(p, "via_first", "save")).toEqual(["m.py#First.save"]);
    // what `make_base()` gives may bring its own `rooted`: with two of the name in the project, none is picked
    expect(sent(p, "via_root", "rooted")).toEqual([]);
  });

  it("no unrelated class of the file answers for it [parent-outside-unrelated]", () => {
    const p = egr.indexed({
      "m.py": `from ext import Ext


class A(Ext):
    def via_self(self):
        return self.save()

    def via_super(self):
        return super().save()


class B:
    def save(self):
        return 0
`,
      "m.ts": `import { Ext } from "ext";
export class A extends Ext { tsSelf() { return this.save(); } tsSuper() { return super.save(); } }
export class G extends Error { tsGlobal() { return this.save(); } }
export class B { save() { return 0; } }
`,
    });
    for (const caller of ["via_self", "via_super", "tsSelf", "tsSuper", "tsGlobal"]) expect(sent(p, caller, "save"), caller).toEqual([]);
  });

  it("`object`, `ABC`, `Generic` and `Protocol` bring no methods and end nothing [parent-empty]", () => {
    const p = egr.indexed({
      "m.py": `import abc
from typing import Generic, TypeVar

T = TypeVar("T")


class Mixin(object):
    def save(self):
        return 1


class Kid(abc.ABC, Generic[T], Mixin):
    def via_self(self):
        return self.save()


class Zed:
    def save(self):
        return 0
`,
    });
    expect(sent(p, "via_self", "save")).toEqual(["m.py#Mixin.save"]);
  });

  it("`TestCase` is looked past for a name it does not have, and answers itself for one it has [parent-test-case]", () => {
    const p = egr.indexed({
      "m.py": `import unittest


class Checks:
    def check_all(self):
        return 1

    def setUp(self):
        return 1

    def assertEqual(self, a, b):
        return 1

    def assertSame(self):
        return 1


class T(unittest.TestCase, Checks):
    def via_check(self):
        return self.check_all()

    def via_setup(self):
        return super().setUp()

    def via_assert(self):
        return self.assertEqual(1, 1)

    def via_own_assert(self):
        return self.assertSame()


class Zed:
    def check_all(self):
        return 0
`,
    });
    expect(sent(p, "via_check", "check_all")).toEqual(["m.py#Checks.check_all"]);
    expect(sent(p, "via_setup", "setUp")).toEqual([]);
    expect(sent(p, "via_assert", "assertEqual")).toEqual([]);
    expect(sent(p, "via_own_assert", "assertSame")).toEqual(["m.py#Checks.assertSame"]);
  });

  it("a base class and a mixin reach what only their subclass brings; two different answers give none [parent-through-subclass]", () => {
    const p = egr.indexed({
      "m.py": `from unittest import TestCase


class Checks(TestCase):
    def via_template(self):
        return self.make()

    def via_two(self):
        return self.pick()


class KidOne(Checks):
    def make(self):
        return 1

    def pick(self):
        return 1


class KidTwo(Checks):
    def pick(self):
        return 2


class Unrelated:
    def close(self):
        return 0


class Mixin:
    def setup(self):
        return super().setup()

    def via_none(self):
        return self.close()


class Base:
    def setup(self):
        return 1


class Whole(Mixin, Base):
    pass
`,
    });
    expect(sent(p, "via_template", "make")).toEqual(["m.py#KidOne.make"]);
    expect(sent(p, "via_two", "pick")).toEqual([]);
    expect(sent(p, "setup", "setup")).toEqual(["m.py#Base.setup"]);
    // `Mixin` has no `close`, nor has a class that extends it: by the method's name alone
    expect(sent(p, "via_none", "close")).toEqual(["m.py#Unrelated.close"]);
  });
});

describe("an annotation and another value", () => {
  it("TypeScript: the annotated class once the variable or field is written again [annotation-typescript]", () => {
    const p = egr.indexed({
      "m.ts": `export class Base { send() { return 1; } }
export class Kid extends Base { send() { return 2; } }
export function again(make: () => Base) { let c: Base = new Kid(); c = make(); return c.send(); }
export function once() { const c: Base = new Kid(); return c.send(); }
export function param(c: Base) { c = new Kid(); return c.send(); }
export class Holder {
  private c: Base = new Kid();
  swap(c: Base) { this.c = c; }
  viaField() { return this.c.send(); }
}
`,
    });
    expect(sent(p, "again")).toEqual(["m.ts#Base.send"]);
    expect(sent(p, "once")).toEqual(["m.ts#Kid.send"]);
    expect(sent(p, "param")).toEqual(["m.ts#Base.send"]);
    expect(sent(p, "viaField")).toEqual(["m.ts#Base.send"]);
  });

  it("Python: the same, for a variable and for self.field [annotation-python]", () => {
    const p = egr.indexed({
      "m.py": `class Base:
    def send(self):
        return 1


class Kid(Base):
    def send(self):
        return 2


def again(other):
    c: Base = Kid()
    c = other
    return c.send()


def once():
    c: Base = Kid()
    return c.send()


class Holder:
    def __init__(self):
        self.c: Base = Kid()

    def swap(self, c):
        self.c = c

    def via_field(self):
        return self.c.send()
`,
    });
    expect(sent(p, "again")).toEqual(["m.py#Base.send"]);
    expect(sent(p, "once")).toEqual(["m.py#Kid.send"]);
    expect(sent(p, "via_field")).toEqual(["m.py#Base.send"]);
  });

  it("Python: a field annotated in the class body [annotation-dataclass]", () => {
    const p = egr.indexed({
      "m.py": `from dataclasses import dataclass, field
from typing import ClassVar, Optional


class Repo:
    def save(self):
        return 1


@dataclass
class Service:
    repo: Repo
    spare: Optional[Repo] = None
    made: Repo = field(default_factory=Repo)
    shared: ClassVar[Repo]

    def via_repo(self):
        return self.repo.save()

    def via_spare(self):
        return self.spare.save()

    def via_made(self):
        return self.made.save()

    def via_shared(self):
        return self.shared.save()


class Zed:
    def save(self):
        return 0
`,
    });
    for (const caller of ["via_repo", "via_spare", "via_made", "via_shared"]) expect(sent(p, caller, "save"), caller).toEqual(["m.py#Repo.save"]);
  });
});

/** Each caller calls `send` on something a name that also names a class leads to, and the class is not what it means. */
interface Hidden {
  id: string;
  what: string;
  files: Record<string, string>;
  /** No edge to a `send` may come of it. */
  callers: string[];
  /** What the name means cannot be told, so the call goes by the method's name: caller -> the one `send` there is. */
  byName?: Record<string, string>;
  /** Another function that means the class itself: its edge has to stay. */
  still?: [string, string];
}

const HIDDEN: Hidden[] = [
  {
    id: "hidden-python-bindings",
    what: "Python: a parameter, a variable, an import in the function, a def in the function, a loop variable, a type parameter",
    files: {
      "m.py": `${CLIENT_PY}

def by_param(Client):
    return Client().send()


def by_variable(get_factory):
    Client = get_factory()
    return Client().send()


def by_import():
    from fakes import Client
    return Client().send()


def by_import_var():
    from fakes import Client
    c = Client()
    return c.send()


def by_import_static():
    from fakes import Client
    return Client.send()


def by_def():
    def Client():
        return None

    return Client().send()


def by_loop(kinds):
    for Client in kinds:
        Client().send()


def by_type_param[Client](c: Client):
    return c.send()


def real():
    return Client().send()
`,
    },
    callers: ["by_import", "by_import_var", "by_import_static"],
    byName: { by_param: "m.py#Client.send", by_variable: "m.py#Client.send", by_def: "m.py#Client.send", by_loop: "m.py#Client.send", by_type_param: "m.py#Client.send" },
    still: ["real", "m.py#Client.send"],
  },
  {
    id: "hidden-typescript-bindings",
    what: "TypeScript: a parameter, a variable, a destructured name, a variable in a block, a function, a type parameter",
    files: {
      "m.ts": `${CLIENT_TS}export function byParam(Client: any) { return new Client().send(); }
export function byVariable(makeClass: any) { const Client = makeClass(); return new Client().send(); }
export function byVariableStatic(makeClass: any) { const Client = makeClass(); return Client.send(); }
export function byPattern(lib: any) { const { Client } = lib; const c = new Client(); return c.send(); }
export function byInner() { function Client(this: any) {} return new (Client as any)().send(); }
export function byFunction() { function Client() {} return Client.send(); }
export function byTypeParam<Client extends { send(): void }>(c: Client) { return c.send(); }
export function byBlock(on: boolean, lib: any) { if (on) { const { Client } = lib; new Client().send(); } }
export function real() { return new Client().send(); }
export function afterBlock(on: boolean, lib: any) { if (on) { const Client = lib.make(); Client.other(); } return new Client().send(); }
`,
    },
    callers: [],
    byName: { byParam: "m.ts#Client.send", byVariable: "m.ts#Client.send", byVariableStatic: "m.ts#Client.send", byPattern: "m.ts#Client.send", byFunction: "m.ts#Client.send", byTypeParam: "m.ts#Client.send", byBlock: "m.ts#Client.send" },
    still: ["afterBlock", "m.ts#Client.send"],
  },
  {
    id: "hidden-type-checking-import",
    what: "Python: a type imported for the checker only, from outside, and another function's class of that name",
    files: {
      "m.py": `from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ext import Repo


def typed(r: "Repo"):
    return r.send()


def other():
    class Repo:
        def send(self):
            return 0

    return Repo()
`,
    },
    callers: ["typed"],
  },
  {
    id: "hidden-import-type",
    what: "TypeScript: `import type`, or an interface of the module, and another function's class of that name",
    files: {
      "a.ts": `import type { Repo } from "./types";
export function typedImport(r: Repo) { return r.send(); }
export function other() { class Repo { send() { return 0; } } return new Repo(); }
`,
      "types.ts": "export interface Repo { send(): number }\n",
      "b.ts": `interface Shape { send(): number }
export function typedInterface(r: Shape) { return r.send(); }
export function another() { class Shape { send() { return 0; } } return new Shape(); }
`,
    },
    callers: ["typedImport", "typedInterface"],
  },
  {
    id: "hidden-unbound-annotation",
    what: "a name the module does not have, and a function's class of that name",
    files: {
      "m.py": `from __future__ import annotations


def typed(r: Repo):
    return r.send()


def other():
    class Repo:
        def send(self):
            return 0

    return Repo()
`,
      "m.ts": `export function typedTs(r: Repo) { return r.send(); }
export function otherTs() { class Repo { send() { return 0; } } return new Repo(); }
`,
    },
    callers: ["typed", "typedTs"],
  },
  {
    id: "hidden-reexport",
    what: "an imported name that is another class's inner class in the module, which brings the name from outside",
    files: {
      "m.py": "from ext import Client\n\n\nclass Outer:\n    class Client:\n        def send(self):\n            return 0\n",
      "use.py": "from m import Client\n\n\ndef use():\n    return Client().send()\n",
    },
    callers: ["use"],
  },
  {
    id: "hidden-object-literal",
    what: "`this` in a method of an object literal is not the class around it",
    files: {
      "m.ts": `export class Repo { send() { return 1; } }
export class Holder {
  repo = new Repo();
  make(repo: any) { return { repo, viaLiteral() { return this.repo.send(); } }; }
  real() { return [1].map(() => this.repo.send()); }
}
`,
      "own.ts": `export class Holder {
  send() { return 1; }
  make() { return { viaOwn() { return (this as any).send(); }, viaThis() { return this.send(); } }; }
}
`,
    },
    callers: [],
    byName: { viaLiteral: "m.ts#Repo.send", viaThis: "own.ts#Holder.send" },
    still: ["real", "m.ts#Repo.send"],
  },
  {
    id: "hidden-rebound",
    what: "a class whose name is given another value, or brought in by an import as well",
    files: {
      "a.py": `def wrap(c):
    return c


${CLIENT_PY}

Client = wrap(Client)


def rebound():
    return Client().send()
`,
      "b.py": `try:
    from fast import Client
except ImportError:
    class Client:
        def send(self):
            return 0


def fallback():
    return Client().send()
`,
      "use.py": "from a import Client\n\n\ndef through_import():\n    return Client().send()\n",
      "use2.py": "from b import Client\n\n\ndef through_fallback():\n    return Client().send()\n",
    },
    callers: ["through_import", "through_fallback"],
    byName: { rebound: "a.py#Client.send", fallback: "b.py#Client.send" },
  },
  {
    id: "hidden-not-found",
    what: "a class that is no class of the project",
    files: {
      "m.py": `from ext import Client
import other


def imported():
    return Client().send()


def imported_var():
    c = Client()
    return c.send()


def typed(c: Client):
    return c.send()


def dotted():
    return other.Client().send()


def builtin(x):
    return str(x).send()


def raised():
    return ValueError().send()


class Zed:
    def send(self):
        return 0
`,
      "m.ts": `import { Client } from "ext";
export function importedTs() { return new Client().send(); }
export function globalTs() { const m = new Map(); return m.send(); }
export function globalTyped(m: Map<string, string>) { return m.send(); }
export class Zed { send() { return 0; } }
`,
    },
    callers: ["imported", "imported_var", "typed", "dotted", "builtin", "raised", "importedTs", "globalTs", "globalTyped"],
  },
];

describe("a name that is not the class of that name", () => {
  for (const c of HIDDEN) {
    it(`${c.what} [${c.id}]`, () => {
      const p = egr.indexed(c.files);
      for (const caller of c.callers) expect(sent(p, caller), caller).toEqual([]);
      const { fragment } = extractProject(Object.entries(c.files).map(([path, source]) => ({ path, source })));
      for (const [caller, to] of Object.entries(c.byName ?? {})) {
        expect(sent(p, caller), caller).toEqual([to]);
        // `egr callees` does not print that this is a match of the name alone
        expect(fragment.edges.filter((e) => e.to === to && /[^#.]+$/.exec(e.from)?.[0] === caller).map((e) => e.properties?.confidence), caller).toEqual([0.4]);
      }
      if (c.still) expect(sent(p, c.still[0])).toEqual([c.still[1]]);
    });
  }

  it("a class defined in both arms of an `if`: the method both have is one function of the graph, one only an arm has is not picked [hidden-two-arms]", () => {
    const p = egr.indexed({
      "m.py": `import sys

if sys.platform == "win32":
    class Client:
        def send(self):
            return 1

        def only_here(self):
            return 1
else:
    class Client:
        def send(self):
            return 2


def both():
    return Client().send()


def one_arm():
    return Client().only_here()
`,
    });
    expect(sent(p, "both")).toEqual(["m.py#Client.send"]);
    expect(sent(p, "one_arm", "only_here")).toEqual([]);
  });

  it("`self` in a function inside a method is that function's own when it has one, else the method's [hidden-inner-self]", () => {
    const p = egr.indexed({
      "m.py": `class Holder:
    def make(self):
        def own_self(self):
            return self.push()

        def outer_self():
            return self.push()

        return own_self, outer_self

    def push(self):
        return 1


class Other:
    def push(self):
        return 2
`,
    });
    expect(sent(p, "own_self", "push")).toEqual([]);
    expect(sent(p, "outer_self", "push")).toEqual(["m.py#Holder.push"]);
  });

  it("a function named like a class, with a function inside [hidden-function-named-like-class]", () => {
    const p = egr.indexed({
      "m.py": `def Client():
    def send():
        return 0

    return send


def make():
    class Client:
        pass

    return Client().send()


def call():
    return Client().send()
`,
    });
    expect(sent(p, "make")).toEqual([]);
    expect(sent(p, "call")).toEqual([]);
  });

  it("an interface can still lead by name to the one class of the file with the method, marked as a name match [named-type-by-name]", () => {
    const p = egr.indexed({
      "m.ts": `export interface Shape { area(): number }
export class Square implements Shape { area() { return 4; } }
export function typed(s: Shape) { return s.area(); }
`,
    });
    expect(sent(p, "typed", "area")).toEqual(["m.ts#Square.area"]);
  });
});

describe("names that do mean a class", () => {
  it("another name of a class, a class expression, a second import of the name, a star import [names-aliases]", () => {
    const p = egr.indexed({
      "a.py": `${CLIENT_PY}\n\nAlias = Client\n`,
      "b.py": CLIENT_PY,
      "use.py": `def first():
    from a import Client
    return Client().send()


def second():
    from b import Client
    return Client().send()


def alias():
    from a import Alias
    return Alias().send()
`,
      "star.py": "from a import *\n\n\ndef star():\n    return Client().send()\n",
      "extended.py": "from a import Client\n\n\nclass Client(Client):\n    def extra(self):\n        return self.send()\n\n\ndef own():\n    return Client().extra()\n",
      "zed.ts": `const Client = class { send() { return 1; } };
export function expression() { return new Client().send(); }
export class Zed { send() { return 0; } }
`,
    });
    expect(sent(p, "first")).toEqual(["a.py#Client.send"]);
    expect(sent(p, "second")).toEqual(["b.py#Client.send"]);
    expect(sent(p, "alias")).toEqual(["a.py#Client.send"]);
    expect(sent(p, "star")).toEqual(["a.py#Client.send"]);
    expect(sent(p, "extra")).toEqual(["a.py#Client.send"]);
    expect(sent(p, "own", "extra")).toEqual(["extended.py#Client.extra"]);
    // an unnamed class is not in its method's id
    expect(sent(p, "expression")).toEqual(["zed.ts#send"]);
  });

  it("Python: a method under a second name in the class body [names-method-alias]", () => {
    const p = egr.indexed({
      "m.py": `class Other:
    def check(self):
        return 1


class A:
    def visit_for(self):
        return 1

    visit_async_for = visit_for
    check = Other.check

    def via_own(self):
        return self.visit_async_for()

    def via_other(self):
        return self.check()


class Zed:
    def check(self):
        return 0

    def visit_async_for(self):
        return 0
`,
    });
    expect(p.callees("via_own")).toEqual(["m.py#A.visit_for"]);
    expect(p.callees("via_other")).toEqual(["m.py#Other.check"]);
  });

  it("TypeScript: a class through a package name or a path alias is the project's only one of the name, as a name match [names-alias-path]", () => {
    const p = egr.indexed({
      "lib/client.ts": CLIENT_TS,
      "use.ts": `import { Client } from "@app/client";
export function use(c: Client) { return c.send(); }
export function made() { return new Client().send(); }
export class Zed { send() { return 0; } }
`,
    });
    expect(sent(p, "use")).toEqual(["lib/client.ts#Client.send"]);
    expect(sent(p, "made")).toEqual(["lib/client.ts#Client.send"]);
    p.put("lib2/client.ts", CLIENT_TS);
    p.index();
    expect(sent(p, "made")).toEqual([]);
  });

  it("what a field holds is not read: the call goes by the name, to the file's last function called so [names-field-function]", () => {
    const fn = "def handler():\n    return 1\n";
    const a = "class A:\n    def __init__(self):\n        self.handler = handler\n\n    def via_field(self):\n        return self.handler()\n";
    const b = "class B:\n    def handler(self):\n        return 0\n";
    const p = egr.indexed({ "m.py": [a, b, fn].join("\n\n") });
    expect(sent(p, "via_field", "handler")).toEqual(["m.py#handler"]);
    // a known limit, as in 0.18.0: with the method last, it is taken for what the field holds
    p.put("m.py", [fn, a, b].join("\n\n"));
    p.index("--incremental");
    expect(sent(p, "via_field", "handler")).toEqual(["m.py#B.handler"]);
  });
});

describe("how sure an edge says it is", () => {
  it("0.8 and 0.7 for a method of the receiver's class, 0.4 when only a name or a subclass led there [confidence-of-class-links]", () => {
    const { fragment } = extractProject([
      { path: "a.py", source: CLIENT_PY },
      {
        path: "use.py",
        source: `from a import Client


class Base:
    def template(self):
        return self.hook()

    def own(self):
        return self.template()


class Kid(Base):
    def hook(self):
        return 1


def imported():
    return Client().send()
`,
      },
      { path: "lib/shape.ts", source: "export class Square { area() { return 4; } }\n" },
      {
        path: "use.ts",
        source: `import { Square } from "@app/shape";
interface Shape { edge(): number }
class Line { edge() { return 1; } }
export function alias(s: Square) { return s.area(); }
export function typed(s: Shape) { return s.edge(); }
`,
      },
    ]);
    const edges = fragment.edges.filter((e) => e.label === "CALLS").map((e) => [e.from, e.to, e.properties?.confidence]);
    expect(edges).toEqual(
      expect.arrayContaining([
        ["use.py#Base.own", "use.py#Base.template", 0.8],
        ["use.py#imported", "a.py#Client.send", 0.7],
        ["use.py#Base.template", "use.py#Kid.hook", 0.4],
        ["use.ts#alias", "lib/shape.ts#Square.area", 0.4],
        ["use.ts#typed", "use.ts#Line.edge", 0.4],
      ]),
    );
  });
});

describe("--incremental gives what a rebuild gives", () => {
  const same = (p: EgrProject, callers: string[]): void => {
    const incremental = callers.map((c) => p.callees(c));
    p.index("--clean");
    expect(callers.map((c) => p.callees(c))).toEqual(incremental);
  };

  it("the function around a local class gets another name [incremental-outer-renamed]", () => {
    const file = (outer: string): string => `def ${outer}():
    class Client:
        def send(self):
            return 0

    def use():
        return Client().send()

    return use


class Client:
    def send(self):
        return 1
`;
    const p = egr.project({ "m.py": file("before"), "other.py": "from m import Client\n\n\ndef far():\n    return Client().send()\n" });
    p.index();
    expect(sent(p, "use")).toEqual(["m.py#before.Client.send"]);
    p.put("m.py", file("after"));
    expect(p.index("--incremental")).toContain("incremental: 1 file(s) parsed");
    expect(sent(p, "use")).toEqual(["m.py#after.Client.send"]);
    expect(sent(p, "far")).toEqual(["m.py#Client.send"]);
    same(p, ["use", "far"]);
  });

  it("an import that hides the class is added and taken out again [incremental-hiding-import]", () => {
    const file = (line: string): string => `${CLIENT_PY}

def use():
${line}    return Client().send()
`;
    const p = egr.project({ "m.py": file(""), "real.py": CLIENT_PY });
    p.index();
    expect(sent(p, "use")).toEqual(["m.py#Client.send"]);
    p.put("m.py", file("    from fakes import Client\n"));
    p.index("--incremental");
    expect(sent(p, "use")).toEqual([]);
    same(p, ["use"]);
    p.put("m.py", file("    from real import Client\n"));
    p.index("--incremental");
    expect(sent(p, "use")).toEqual(["real.py#Client.send"]);
    p.put("m.py", file(""));
    p.index("--incremental");
    expect(sent(p, "use")).toEqual(["m.py#Client.send"]);
    same(p, ["use"]);
  });

  it("a class of another file gets a parent from outside [incremental-parent-outside]", () => {
    const p = egr.project({
      "base.py": "class Root:\n    def save(self):\n        return 1\n\n\nclass Base(Root):\n    pass\n",
      "kid.py": "from base import Base\n\n\nclass Kid(Base):\n    def go(self):\n        return self.save()\n",
    });
    p.index();
    expect(sent(p, "go", "save")).toEqual(["base.py#Root.save"]);
    const base = (parents: string): string => `from ext import Ext\n\n\nclass Root:\n    def save(self):\n        return 1\n\n\nclass Base(${parents}):\n    pass\n`;
    p.put("base.py", base("Ext"));
    expect(p.index("--incremental")).toContain("incremental: 1 file(s) parsed");
    expect(sent(p, "go", "save")).toEqual([]);
    same(p, ["go"]);
    // with a class of the project behind the one from outside
    p.put("base.py", base("Ext, Root"));
    expect(p.index("--incremental")).toContain("incremental: 1 file(s) parsed");
    expect(sent(p, "go", "save")).toEqual(["base.py#Root.save"]);
    same(p, ["go"]);
  });
});
