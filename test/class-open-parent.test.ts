// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * A class that extends what an expression makes: `extends Mix(Base)`, `extends mk()`, `class U(Base)` under
 * `Base = declarative_base()`. The classes the expression is handed are looked through; behind them, the one method of
 * the name that the classes of the project have is taken for it, and none of several.
 *
 * Each answer is the whole list `egr callees` gives. "Only one" is told from a plain match by name with a function of
 * the same name that is no method of a class: by name alone there would be two, and no link.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-openparent-");
});
afterAll(() => egr?.cleanup());

const answers = (p: EgrProject, ...callers: string[]): Record<string, string[]> => Object.fromEntries(callers.map((c) => [c, p.callees(c)]));

describe("a parent an expression makes", () => {
  it("is looked through for the classes it was handed, TypeScript [open-handed-typescript]", () => {
    const p = egr.indexed({
      "base.ts": "export class Base { save() {} }\nexport class Meta { save() {} }\n",
      "zed.ts": "export class Zed { save() {} }\n",
      "a.ts": `import { Base } from "./base";
declare function Mix(...of: unknown[]): any;
export class A extends Mix(Base) { direct() { this.save(); } over() { super.save(); } }
export class B extends Mix(Mix(Base)) { nested() { this.save(); } }
export function typed(a: A) { a.save(); }
`,
      "b.js": `const Base = require("./c");
const Stamped = Mix(Base);
class C extends Stamped { named() { this.stamp(); } }
`,
      "c.js": "class Base { stamp() {} }\nmodule.exports = Base;\n",
      "d.js": "class Zed { stamp() {} }\nmodule.exports = Zed;\n",
    });
    const callers = ["direct", "over", "nested", "typed"];
    expect(answers(p, ...callers)).toEqual(Object.fromEntries(callers.map((c) => [c, ["base.ts#Base.save"]])));
    expect(p.callees("named")).toEqual(["c.js#Base.stamp"]);
  });

  it("is looked through for the classes it was handed, Python: not for the metaclass [open-handed-python]", () => {
    const p = egr.indexed({
      "base.py": "class Base:\n    def save(self): pass\n\n\nclass Meta(type):\n    def save(cls): pass\n",
      "zed.py": "class Zed:\n    def save(self): pass\n",
      "a.py": `from six import with_metaclass
from base import Base, Meta


class A(with_metaclass(Meta, Base)):
    def meta(self):
        self.save()


class B(Mix(Base)):
    def mixed(self):
        self.save()
`,
    });
    expect(answers(p, "meta", "mixed")).toEqual({ meta: ["base.py#Base.save"], mixed: ["base.py#Base.save"] });
  });

  it("else the one method of the name the classes of the project have [open-only-one]", () => {
    const p = egr.indexed({
      "model.py": "class Stamp:\n    def stamp(self): pass\n\n\nclass Repo:\n    def save(self): pass\n",
      // no methods: by name alone `stamp` and `save` would each have two
      "helpers.py": "def stamp(): pass\n\n\ndef save(): pass\n",
      "db.py": "Base = declarative_base()\n",
      "here.py": `from model import Stamp

Base = declarative_base()


class User(Base, Stamp):
    def same_file(self):
        self.stamp()
        self.save()


class Kid(make_base()):
    def called(self):
        self.save()

    def over(self):
        super().save()
`,
      "there.py": "from db import Base\n\n\nclass Order(Base):\n    def imported(self):\n        self.save()\n",
      "star.py": "from db import *\n\n\nclass Line(Base):\n    def starred(self):\n        self.save()\n",
    });
    const save = ["model.py#Repo.save"];
    expect(answers(p, "same_file", "called", "over", "imported", "starred")).toEqual({
      same_file: ["model.py#Repo.save", "model.py#Stamp.stamp"],
      called: save,
      over: save,
      imported: save,
      starred: save,
    });
  });

  it("the same in TypeScript and JavaScript: a call, a mixin's parameter, a value of another module [open-only-one-ecmascript]", () => {
    const p = egr.indexed({
      "repo.ts": "export class Repo { save() {} }\n",
      "helpers.ts": "export function save() {}\n",
      "made.ts": "export const Base = mk();\nconst Other = mk();\nexport default Other;\n",
      "made.js": "module.exports = mk();\nmodule.exports.Named = mk();\n",
      "a.ts": `import { Base } from "./made";
import Other from "./made";
export class A extends mk() { called() { this.save(); } }
export class B extends Base { imported() { this.save(); } }
export class C extends Other { asDefault() { this.save(); } }
export const Mixed = <T extends Ctor>(Parent: T) => class extends Parent { mixin() { this.save(); } };
`,
      "b.js": `const Whole = require("./made.js");
const { Named } = require("./made.js");
class D extends Whole { required() { this.save(); } }
class E extends Named { destructured() { this.save(); } }
`,
    });
    const callers = ["called", "imported", "asDefault", "mixin", "required", "destructured"];
    expect(answers(p, ...callers)).toEqual(Object.fromEntries(callers.map((c) => [c, ["repo.ts#Repo.save"]])));
  });

  it("none of two methods of the name, and never the caller's own through `super` [open-several]", () => {
    const p = egr.indexed({
      "repo.py": "class Repo:\n    def save(self): pass\n\n\nclass Other:\n    def save(self): pass\n",
      "a.py": "class Kid(make_base()):\n    def called(self):\n        self.save()\n\n\nclass Own(make_base()):\n    def load(self):\n        super().load()\n",
      "a.ts": "export class Repo2 { send() {} }\nexport class Zed2 { send() {} }\nexport class K extends mk() { sent() { this.send(); } }\n",
    });
    expect(answers(p, "called", "load", "sent")).toEqual({ called: [], load: [], sent: [] });
    expect(p.callers("save")).toEqual([]);
    expect(p.callers("send")).toEqual([]);
  });

  it("not a method of a class inside a function, but for a class in that function [open-local-class]", () => {
    const p = egr.indexed({
      "tz.py": `def build():
    class Text:
        def replace(self): pass

    class Kid(mk()):
        def inside(self):
            self.replace()

    return Text, Kid
`,
      "other.py": "from datetime import date\n\n\nclass Sub(mk(date)):\n    def outside(self):\n        self.replace()\n",
    });
    expect(answers(p, "inside", "outside")).toEqual({ inside: ["tz.py#build.Text.replace"], outside: [] });
  });

  it("the same in TypeScript and JavaScript [open-local-class-ecmascript]", () => {
    const p = egr.indexed({
      "tz.ts": `export function build() {
  class Text { replace() {} }
  class Kid extends mk() { inside() { this.replace(); } }
  return [Text, Kid];
}
`,
      "other.js": "class Sub extends mk() { outside() { this.replace(); } }\n",
    });
    expect(answers(p, "inside", "outside")).toEqual({ inside: ["tz.ts#build.Text.replace"], outside: [] });
  });

  it("is not every parent that cannot be told: two imports of a name, a package, a parameter that hides a class [open-not-these]", () => {
    const p = egr.indexed({
      "repo.py": "class Repo:\n    def save(self): pass\n",
      "helpers.py": "def save(): pass\n",
      "a.py": `try:
    from one import Base
except ImportError:
    from two import Base


class Twice(Base):
    def twice(self):
        self.save()
`,
      "b.py": "from repo import Repo\n\n\ndef build(Repo):\n    class Hidden(Repo):\n        def hidden(self):\n            self.save()\n",
    });
    expect(answers(p, "twice", "hidden")).toEqual({ twice: [], hidden: [] });
  });
});
