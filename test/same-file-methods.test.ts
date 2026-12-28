// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { STATE_VERSION } from "../src/code-graph/incremental.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * A call ON a receiver in a file where several classes have a method of that name.
 *
 * egr's name index of a file keeps one definition per name, the last one, so `this.x()`, `new C().x()` and `o.x()`
 * were linked to the last class of the file, at the confidence of a same-file call. Now the receiver's class decides
 * (and what that class extends); where the class cannot be told, nothing is picked and the call is counted as
 * ambiguous.
 *
 * Every case goes through the built CLI: its own directory (`git init`ed), `egr index`, then `egr callees`. The last
 * class of each file is one that is never the right answer, so a match by name alone fails every positive case.
 */

let built: BuiltEgr;
let work: string;
let env: NodeJS.ProcessEnv;
let n = 0;

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-same-")));
  const home = join(work, "home");
  mkdirSync(home);
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n")) if (name.trim()) delete e[name.trim()];
  env = {
    ...e,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_GLOBAL: join(home, "empty-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CEILING_DIRECTORIES: work,
  };
});

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
  built?.cleanup?.();
});

interface Project {
  put(rel: string, content: string): void;
  index(...extra: string[]): string;
  /** The ids `egr callees <name>` lists, sorted. */
  callees(name: string): string[];
  egr(...args: string[]): { status: number | null; stdout: string; stderr: string };
  /** `egr` run from the project's own directory, where `affected-tests` reads git. */
  inProject(...args: string[]): { status: number | null; stdout: string; stderr: string };
  git(...args: string[]): void;
}

function project(files: Record<string, string>): Project {
  const dir = join(work, `p${++n}`);
  const proj = join(dir, "proj");
  mkdirSync(proj, { recursive: true });
  const childEnv = { ...env, ENGRAM_DB: join(dir, "g.db") };
  execFileSync("git", ["init", "-q", proj], { env: childEnv });
  const egr = (...args: string[]) => runEgr(built.cli, args, { env: childEnv, cwd: dir });
  const put = (rel: string, content: string): void => {
    const full = join(proj, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  for (const [rel, content] of Object.entries(files)) put(rel, content);
  return {
    put,
    egr,
    inProject: (...args) => runEgr(built.cli, args, { env: childEnv, cwd: proj }),
    git: (...args) => void execFileSync("git", ["-C", proj, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { env: childEnv }),
    index: (...extra) => {
      const r = egr("index", proj, ...extra);
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    },
    callees: (name) => {
      const r = egr("callees", name, "--json");
      expect(r.status, r.stderr).toBe(0);
      return (JSON.parse(r.stdout) as Array<{ id: string }>).map((x) => x.id).sort();
    },
  };
}

const indexed = (files: Record<string, string>): Project & { summary: string } => {
  const p = project(files);
  return { ...p, summary: p.index() };
};

const ambiguousOf = (summary: string): number => Number(/ambiguous (\d+)/.exec(summary)![1]);

describe("TypeScript: the receiver's class decides among methods of one file", () => {
  const classes = `export class Root { rooted() { return 1; } }
export class Base extends Root { shared() { return 2; } }
export class Mid extends Base {}
export class Other { shared() { return 8; } rooted() { return 9; } }
`;
  const last = `export class Zed { shared() { return 0; } rooted() { return 0; } }
`;

  it("this.x() reaches the method the class inherits, through several levels", () => {
    const p = indexed({ "a.ts": `${classes}export class Kid extends Mid { viaThis() { return this.shared(); } viaRoot() { return this.rooted(); } }\n${last}` });
    expect(p.callees("viaThis")).toEqual(["a.ts#Base.shared"]);
    expect(p.callees("viaRoot")).toEqual(["a.ts#Root.rooted"]);
  });

  it("super.x() goes to the parent, not to the class itself", () => {
    const p = indexed({ "a.ts": `${classes}export class Kid extends Mid { shared() { return super.shared(); } }\n${last}` });
    const r = p.egr("callees", "shared", "--file", "a.ts", "--json");
    expect(r.status, r.stderr).toBe(0);
    expect((JSON.parse(r.stdout) as Array<{ id: string }>).map((x) => x.id)).toEqual(["a.ts#Base.shared"]);
  });

  it("new C().x(), a variable, a typed parameter, a union with null, a cast and C.x() use the class", () => {
    const p = indexed({
      "a.ts": `${classes}export function viaNew() { return new Other().shared(); }
export function viaVar() { const o = new Other(); return o.shared(); }
export function viaTyped(o: Other) { return o.shared(); }
export function viaNullable(o: Other | null) { return o?.shared(); }
export function viaCast(o: unknown) { return (o as Other).shared(); }
export function viaStatic() { return Other.shared(); }
export function viaAssigned() { let o; o = new Other(); return o.shared(); }
const single = new Other();
export function viaModuleConst() { return single.shared(); }
${last}`,
    });
    for (const caller of ["viaNew", "viaVar", "viaTyped", "viaNullable", "viaCast", "viaStatic", "viaAssigned", "viaModuleConst"]) {
      expect(p.callees(caller), caller).toContain("a.ts#Other.shared");
      expect(p.callees(caller).filter((id) => id.endsWith(".shared")), caller).toEqual(["a.ts#Other.shared"]);
    }
  });

  it("this.f.x() uses the class of the field: annotation, constructor property, assignment", () => {
    const p = indexed({
      "a.ts": `${classes}export class Holder {
  private a: Other;
  b = new Base();
  constructor(private readonly c: Other) { this.d = new Base(); }
  d;
  viaAnnotated() { return this.a.shared(); }
  viaInit() { return this.b.shared(); }
  viaProperty() { return this.c.shared(); }
  viaAssigned() { return this.d.shared(); }
}
${last}`,
    });
    expect(p.callees("viaAnnotated")).toEqual(["a.ts#Other.shared"]);
    expect(p.callees("viaInit")).toEqual(["a.ts#Base.shared"]);
    expect(p.callees("viaProperty")).toEqual(["a.ts#Other.shared"]);
    expect(p.callees("viaAssigned")).toEqual(["a.ts#Base.shared"]);
  });

  it("a variable written with two classes, or with something unreadable, is not guessed", () => {
    const p = indexed({
      "a.ts": `${classes}export function twoClasses(c: boolean) { let o = new Other(); if (c) o = new Base(); return o.shared(); }
export function unreadable(make: () => unknown) { let o = new Other(); o = make(); return o.shared(); }
export function shadowed() { const o = new Other(); return [1].map((o) => o.shared()); }
export function unknown(o) { return o.shared(); }
${last}`,
    });
    for (const caller of ["twoClasses", "unreadable", "shadowed", "unknown"]) {
      expect(p.callees(caller).filter((id) => id.endsWith(".shared")), caller).toEqual([]);
    }
    expect(ambiguousOf(p.summary)).toBe(4);
  });

  it("an unlinked call shows up in what affected-tests says it cannot see", () => {
    const p = project({
      "a.ts": `export class A { run() { return 1; } }
export class B { run() { return 2; } }
export function helper(x) { return x.run(); }
`,
      "a.test.ts": `import { helper } from "./a";
export function testHelper() { return helper(null); }
`,
    });
    p.git("add", "-A");
    p.git("commit", "-qm", "one");
    p.put("a.ts", `export class A { run() { return 11; } }
export class B { run() { return 2; } }
export function helper(x) { return x.run(); }
`);
    expect(ambiguousOf(p.index())).toBe(1);
    const r = p.inProject("affected-tests", "HEAD", "--json");
    expect(r.status, r.stderr).toBe(0);
    const reasons = (JSON.parse(r.stdout) as { reasons: Array<{ kind: string; detail: string }> }).reasons;
    expect(reasons.find((x) => x.kind === "ambiguous-call-sites")?.detail).toMatch(/1 call site\(s\) of the name `run` were not linked/);
  });

  it("one method of the name in the file is linked as before", () => {
    const p = indexed({ "a.ts": `export class A { only() { return 1; } }\nexport function f(x) { return x.only(); }\nexport function g() { const m = new Map(); return m.only(); }\n` });
    expect(p.callees("f")).toEqual(["a.ts#A.only"]);
    // the class of `m` is written down and is not `A`: no name match
    expect(p.callees("g")).toEqual([]);
  });

  it("an imported module as the receiver still picks its own function among methods of the file", () => {
    const p = indexed({
      "util.ts": `export function render() { return 1; }\n`,
      "page.ts": `import * as util from "./util";
export class A { render() { return 2; } }
export class B { render() { return 3; } }
export function page() { return util.render(); }
`,
    });
    expect(p.callees("page")).toEqual(["util.ts#render"]);
  });

  it("the single-file API follows the same rules", async () => {
    const { extractCodeGraph } = await import("../src/code-graph/index.js");
    const source = `${classes}export function viaNew() { return new Other().shared(); }
export function unknown(o) { return o.shared(); }
${last}`;
    const calls = extractCodeGraph(source, { filePath: "a.ts" }).edges.filter((e) => e.label === "CALLS" && e.to.endsWith(".shared"));
    expect(calls.map((e) => [e.from, e.to])).toEqual([["a.ts#viaNew", "a.ts#Other.shared"]]);
  });

  it("inheritance that loops ends and links nothing", () => {
    const p = indexed({
      "a.ts": `export class A extends B { go() { return this.shared(); } }
export class B extends A {}
export class C { shared() { return 1; } }
export class D { shared() { return 2; } }
`,
    });
    expect(p.callees("go")).toEqual([]);
    expect(ambiguousOf(p.summary)).toBe(1);
  });

  it("a default import of a parent or of a receiver's class is followed", () => {
    const p = indexed({
      "base.ts": `export default class Base { shared() { return 2; } }
export class Zed { shared() { return 0; } }
`,
      "kid.ts": `import Base from "./base";
export class Kid extends Base { viaThis() { return this.shared(); } }
export function viaNew() { return new Base().shared(); }
`,
    });
    expect(p.callees("viaThis")).toEqual(["base.ts#Base.shared"]);
    expect(p.callees("viaNew")).toEqual(["base.ts#Base.shared"]);
  });

  it("a parent and a receiver's class imported from another file are followed, abstract parents too", () => {
    const p = indexed({
      "base.ts": `export class Base { shared() { return 2; } }
export abstract class Shape { area() { return 0; } twice() { return this.area() * 2; } }
`,
      "kid.ts": `import { Base, Shape } from "./base";
import * as lib from "./base";
export class Kid extends Base { viaThis() { return this.shared(); } viaSuper() { return super.shared(); } }
export class Square extends Shape { size() { return this.area(); } }
export class Dotted extends lib.Base { viaDotted() { return this.shared(); } }
export function viaImportedNew() { return new Base().shared(); }
export class Other { shared() { return 8; } area() { return 1; } }
export class Zed { shared() { return 0; } area() { return 0; } }
`,
    });
    for (const caller of ["viaThis", "viaSuper", "viaDotted", "viaImportedNew"]) expect(p.callees(caller), caller).toEqual(["base.ts#Base.shared"]);
    // an abstract class is not captured as a class, so its method ids carry no class name
    expect(p.callees("size")).toEqual(["base.ts#area"]);
    expect(p.callees("twice")).toEqual(["base.ts#area"]);
  });
});

describe("JavaScript", () => {
  it("inherited this, super, new and a variable", () => {
    const p = indexed({
      "a.js": `export class Base { shared() { return 2; } }
export class Other { shared() { return 8; } }
export class Kid extends Base { viaThis() { return this.shared(); } viaSuper() { return super.shared(); } }
export function viaNew() { return new Other().shared(); }
export function viaVar() { const o = new Other(); return o.shared(); }
export function viaUnknown(o) { return o.shared(); }
export class Zed { shared() { return 0; } }
`,
    });
    expect(p.callees("viaThis")).toEqual(["a.js#Base.shared"]);
    expect(p.callees("viaSuper")).toEqual(["a.js#Base.shared"]);
    expect(p.callees("viaNew")).toContain("a.js#Other.shared");
    expect(p.callees("viaVar")).toContain("a.js#Other.shared");
    expect(p.callees("viaUnknown")).toEqual([]);
    expect(ambiguousOf(p.summary)).toBe(1);
  });
});

describe("Python", () => {
  const files = {
    "pkg/__init__.py": "",
    "pkg/base.py": `class Imported:
    def far(self):
        return 1
`,
    "pkg/a.py": `from typing import Optional
from .base import Imported


class Base:
    def shared(self):
        return 2


class Other:
    def shared(self):
        return 8


class Kid(Base, Imported):
    def via_self(self):
        return self.shared()

    @classmethod
    def via_cls(cls):
        return cls.shared()

    def via_super(self):
        return super().shared()

    def via_imported(self):
        return self.far()


def via_new():
    return Other().shared()


def via_var():
    o = Other()
    return o.shared()


def via_typed(o: Other):
    return o.shared()


def via_optional(o: Optional[Other] = None):
    return o.shared()


def via_quoted(o: "Other"):
    return o.shared()


class Holder:
    def __init__(self):
        self.repo = Other()

    def via_field(self):
        return self.repo.shared()


def two_classes(flag):
    o = Other()
    if flag:
        o = Base()
    return o.shared()


def unknown(o):
    return o.shared()


class Zed:
    def shared(self):
        return 0

    def far(self):
        return 0


class Zed2:
    def far(self):
        return 0
`,
  };

  it("self, cls and super() reach the inherited method, in the file or imported", () => {
    const p = indexed(files);
    for (const caller of ["via_self", "via_cls", "via_super"]) expect(p.callees(caller), caller).toEqual(["pkg/a.py#Base.shared"]);
    expect(p.callees("via_imported")).toEqual(["pkg/base.py#Imported.far"]);
  });

  it("a construction, a variable, an annotation and a field use the class", () => {
    const p = indexed(files);
    for (const caller of ["via_new", "via_var", "via_typed", "via_optional", "via_quoted", "via_field"]) {
      expect(p.callees(caller).filter((id) => id.endsWith(".shared")), caller).toEqual(["pkg/a.py#Other.shared"]);
    }
  });

  it("a reassigned or unknown receiver is not guessed", () => {
    const p = indexed(files);
    for (const caller of ["two_classes", "unknown"]) expect(p.callees(caller).filter((id) => id.endsWith(".shared")), caller).toEqual([]);
    expect(ambiguousOf(p.summary)).toBeGreaterThanOrEqual(2);
  });

  it("several parents are searched in Python's order", () => {
    const p = indexed({
      "m.py": `class Top:
    def x(self):
        return 0


class Left(Top):
    pass


class Right(Top):
    def x(self):
        return 2


class Bottom(Left, Right):
    def go(self):
        return self.x()


class Zed:
    def x(self):
        return 9
`,
    });
    expect(p.callees("go")).toEqual(["m.py#Right.x"]);
  });
});

/**
 * No receiver is read for these languages (Go methods of one file share an id), so nothing changed for them; each case
 * here is a link that was right before and has to stay.
 */
describe("a call from another file, to a name two classes of one file share", () => {
  const TWO = "export class A { shared() { return 1; } only() { return 3; } }\nexport class B { shared() { return 2; } }\n";

  it("TypeScript: nothing is picked for a receiver without a class, nor for a bare call", () => {
    const p = indexed({
      "a.ts": TWO,
      "b.ts": [
        'import { A } from "./a.js";',
        "export function untyped(o: any) { return o.shared(); }",
        "export function bare() { return shared(); }",
        "export function typed(o: A) { return o.shared(); }",
        "export function single(o: any) { return o.only(); }",
        "",
      ].join("\n"),
    });
    expect(p.callees("untyped")).toEqual([]);
    expect(p.callees("bare")).toEqual([]);
    expect(ambiguousOf(p.summary)).toBe(2);
    // the class says which, and a name one class has is linked as before
    expect(p.callees("typed")).toEqual(["a.ts#A.shared"]);
    expect(p.callees("single")).toEqual(["a.ts#A.only"]);
  });

  it("Python: the same", () => {
    const p = indexed({
      "a.py": "class A:\n    def shared(self): return 1\nclass B:\n    def shared(self): return 2\n",
      "b.py": "from a import A\ndef untyped(o): return o.shared()\ndef typed(o: A): return o.shared()\n",
    });
    expect(p.callees("untyped")).toEqual([]);
    expect(p.callees("typed")).toEqual(["a.py#A.shared"]);
    expect(ambiguousOf(p.summary)).toBe(1);
  });

  it("an abstract method is no second candidate: the one class that implements it is linked", () => {
    const p = indexed({
      "a.ts": "export abstract class Shape { abstract area(): number; }\nexport class Square extends Shape { area() { return 4; } }\n",
      "b.ts": "export function untyped(o: any) { return o.area(); }\n",
    });
    expect(p.callees("untyped")).toEqual(["a.ts#Square.area"]);
  });
});

describe("other languages keep what they linked", () => {
  const cases: Array<[string, string, string, string, string[]]> = [
    ["Go", "a.go", `package a\n\ntype A struct{}\n\nfunc (a *A) Run() int { return 1 }\n\nfunc (a *A) Start() int { return a.Run() }\n`, "Start", ["a.go#Run"]],
    ["PHP", "a.php", `<?php\nclass A { public function shared() { return 1; } }\nclass B { public function shared() { return 2; } public function go() { return $this->shared(); } }\n`, "go", ["a.php#B.shared"]],
    ["C#", "a.cs", `class A { int Shared() { return 1; } }\nclass B { int Shared() { return 2; } int Go() { return this.Shared(); } }\n`, "Go", ["a.cs#B.Shared"]],
    ["Java", "A.java", `class A { int shared() { return 1; } }\nclass B { int shared() { return 2; } int go() { return this.shared(); } }\n`, "go", ["A.java#B.shared"]],
    ["Ruby", "a.rb", `class A\n  def shared\n    1\n  end\nend\nclass B\n  def shared\n    2\n  end\n  def go\n    self.shared\n  end\nend\n`, "go", ["a.rb#B.shared"]],
  ];
  it.each(cases)("%s", (_lang, file, source, caller, expected) => {
    expect(indexed({ [file]: source }).callees(caller)).toEqual(expected);
  });
});

describe("--incremental gives what a rebuild gives", () => {
  const kid = `import { Base } from "./base";
export class Kid extends Base { viaThis() { return this.shared(); } }
export function viaVar() { const o = new Base(); return o.shared(); }
export class Other { shared() { return 8; } }
export class Zed { shared() { return 0; } }
`;

  it("a state an older egr wrote is not diffed against: every file is parsed again", () => {
    const p = project({ "base.ts": `export class Base { shared() { return 2; } }\n` });
    p.index();
    const state = join(work, `p${n}`, "g.incremental-state.json");
    writeFileSync(state, readFileSync(state, "utf8").replace(/"version":\d+/, '"version":5'));
    // diffing that state with the new rules would leave the older egr's edges in the graph
    expect(p.index("--incremental")).toContain(`state version 5, now ${STATE_VERSION}`);
  });

  it("a change to what the parent extends moves the calls of an unchanged file", () => {
    const p = project({
      "base.ts": `export class Base { shared() { return 2; } }\n`,
      "root.ts": `export class Root { shared() { return 1; } }\n`,
      "kid.ts": kid,
    });
    p.index();
    expect(p.callees("viaThis")).toEqual(["base.ts#Base.shared"]);

    // the method moves to a class the parent now extends: only base.ts changes
    p.put("base.ts", `import { Root } from "./root";\nexport class Base extends Root {}\n`);
    expect(p.index("--incremental")).toContain("incremental: 1 file(s) parsed");
    expect(p.callees("viaThis")).toEqual(["root.ts#Root.shared"]);
    expect(p.callees("viaVar")).toContain("root.ts#Root.shared");

    // the parent stops extending it: nothing tells which of the file's two `shared` is meant
    p.put("base.ts", `export class Base {}\n`);
    p.index("--incremental");
    expect(p.callees("viaThis")).toEqual([]);
    const incremental = ["viaThis", "viaVar"].map((c) => p.callees(c));
    p.index("--clean");
    expect(["viaThis", "viaVar"].map((c) => p.callees(c))).toEqual(incremental);
  });
});
