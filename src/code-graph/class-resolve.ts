/**
 * Which method a call ON a receiver reaches, when the class can be told: `super.x()`, an inherited `this.x()` /
 * `self.x()`, `new C().x()`, `const o = new C(); o.x()`, `C.x()`.
 *
 * Which class a name means was settled where the file was read (`receiver-type.ts`): what arrives here is a
 * reference to one class definition of the file, or to a name one of its imports brings in. The method is looked up in
 * the class, then in what it extends, in the order Python's MRO gives (TypeScript / JavaScript have one parent, where
 * that order is simply the chain).
 *
 * A class this project does not define can define any method. So the search ends at the first such class in the order:
 * what stands behind it is not known to be reached, and nothing is picked. One kind of parent is let through: a class
 * that an expression makes (`extends mk()`, `class U(Base)` under `Base = declarative_base()`). Nothing says it is not
 * the project's, so the one method of the name that the project's classes have is taken for it, at the confidence of a
 * name match. And a class that is known, or known to be
 * none of the project's, is never answered with another class's method of the same name: only {@link Outcome}s that
 * say so may still be matched by name.
 *
 * Pure functions of {@link FileFacts}, like the rest of the cross-file resolution.
 */

import type { FileFacts } from "./extractor.js";
import { exportedBy, filesByTail, importedFrom, importOf, isByName, isOutsideImport, lookupStarImport, resolveImportedClass, type ClassImport, type ImportIndex } from "./import-resolve.js";
import { ARG_SEPARATOR, DECLARED_UNKNOWN, NAMED_TYPE, NO_METHOD, NOT_BY_NAME, OPEN_PARENT, REF_SEPARATOR, looksLikeClass, nameOfRef } from "./receiver-type.js";
import type { ImportBinding } from "./import-bindings.js";

interface ClassRef {
  file: FileFacts;
  key: string;
  /** Reached through a name only (a specifier egr does not resolve): what is found through it is no more than a name match. */
  weak?: true;
}

/** A class of the order that is not in the project (`outside`, by name) or that cannot be told (`null`). */
interface Unseen {
  outside: string | null;
  /** Made by an expression: see {@link ClassIndex.onlyMethod}. */
  open?: true;
}

type Step = ClassRef | Unseen;

const UNTOLD: Unseen = { outside: null };
const OPEN: Unseen = { outside: null, open: true };

const isClass = (s: Step): s is ClassRef => "key" in s;

const same = (a: Step, b: Step): boolean =>
  isClass(a) ? isClass(b) && a.file === b.file && a.key === b.key : !isClass(b) && a.outside === b.outside;

/** What a reference leads to. `open`: what an expression makes, with the project's classes it was handed. */
type Target = { kind: "class"; cls: ClassRef } | { kind: "outside"; name: string } | { kind: "open"; of: ClassRef[] } | { kind: "unknown" };

/** A method found for a class. */
interface Method {
  id: string;
  file: FileFacts;
  weak: boolean;
}

/**
 * What the class of a receiver says about a call:
 *
 *  - `link`: this method. `weak` when only names led there, or when only a subclass has it; `open` when it is the one
 *    method of the name, behind a parent an expression makes;
 *  - `none`: no function of the project is known to be meant, and the name must not decide;
 *  - `by-name`: the receiver's type says nothing about a class; one function of that name may be meant. `weak` when a
 *    type was written but is no class of the project; `notHere` when it is a class of some other file; `noMethod`
 *    when it cannot be a class's method.
 */
export type Outcome =
  | { kind: "link"; to: string; file: FileFacts; weak: boolean; open?: true }
  | { kind: "none" }
  | { kind: "by-name"; weak?: true; notHere?: true; noMethod?: true };

const NONE: Outcome = { kind: "none" };

/** A reference through `require` (`receiver-type.ts`). */
const REQUIRED = /^:?@[^|]*\|[^|]*\|=/;

/** One class: its methods, and those only some of its definitions have. */
interface FileClass {
  parents: string[];
  methods: Map<string, string>;
  maybe: ReadonlySet<string>;
}

interface FileClasses {
  classes: Map<string, FileClass>;
  /** Names of the module that are not simply the class of that key. */
  names: Map<string, string>;
  /** method name -> the distinct ids of the class methods of the file that carry it. */
  byMethod: Map<string, Set<string>>;
}

/** A longer line of parents than this is not followed. */
const MAX_PARENTS_DEEP = 200;

/** Parents that bring no method a call could mean: with one of them the order is as known as without. */
const EMPTY_PARENTS = new Set(["object", "abc.ABC", "typing.Generic", "typing.Protocol", "typing_extensions.Generic", "typing_extensions.Protocol"]);

/**
 * What `unittest.TestCase` brings itself. It is the one parent from outside that stands before a class of the project
 * all the time (`class T(TestCase, ChecksMixin)`), and it is known which names it answers to (Python 3.15, with those
 * older versions had): any other is looked up behind it.
 */
const TEST_CASE = /^unittest\.(case\.|async_case\.)?(TestCase|IsolatedAsyncioTestCase)$/;
const TEST_CASE_HAS = new Set(
  `
    _addDuration _addExpectedFailure _addUnexpectedSuccess _assertNotWarns _baseAssertEqual _callAsync _callCleanup
    _callMaybeAsync _callSetUp _callTearDown _callTestMethod _classSetupFailed _class_cleanups _cleanups
    _diffThreshold _formatMessage _getAssertEqualityFunc _outcome _setupAsyncioRunner _subtest _tail_type_check
    _tearDownAsyncioRunner _testMethodDoc _testMethodName _truncateMessage _type_equality_funcs addAsyncCleanup
    addClassCleanup addCleanup addTypeEqualityFunc assertAlmostEqual assertAlmostEquals assertCountEqual
    assertDictContainsSubset assertDictEqual assertEndsWith assertEqual assertEquals assertFalse assertGreater
    assertGreaterEqual assertHasAttr assertIn assertIs assertIsInstance assertIsNone assertIsNot assertIsNotNone
    assertIsSubclass assertItemsEqual assertLess assertLessEqual assertListEqual assertLogs assertMultiLineEqual
    assertNoLogs assertNotAlmostEqual assertNotAlmostEquals assertNotEndsWith assertNotEqual assertNotEquals
    assertNotHasAttr assertNotIn assertNotIsInstance assertNotIsSubclass assertNotRegex assertNotRegexpMatches
    assertNotStartsWith assertRaises assertRaisesRegex assertRaisesRegexp assertRegex assertRegexpMatches
    assertSequenceEqual assertSetEqual assertStartsWith assertTrue assertTupleEqual assertWarns assertWarnsRegex
    assert_ asyncSetUp asyncTearDown countTestCases debug defaultTestResult doClassCleanups doCleanups
    enterAsyncContext enterClassContext enterContext fail failIf failIfAlmostEqual failIfEqual failUnless
    failUnlessAlmostEqual failUnlessEqual failUnlessRaises failureException id longMessage loop_factory maxDiff run
    setUp setUpClass shortDescription skipTest subTest tearDown tearDownClass
`.trim().split(/\s+/),
);

/** Whether a method `name` may be the one of a class that is not in the project, or cannot be told. */
const mayAnswer = (step: Unseen, name: string): boolean => step.outside === null || !TEST_CASE.test(step.outside) || TEST_CASE_HAS.has(name) || name.startsWith("__");

/** The C3 merge of several parents' orders; where no consistent order exists, what is settled so far stands. */
function merge(lines: Step[][]): Step[] {
  const out: Step[] = [];
  let pending = [...lines, lines.map((l) => l[0]!)].filter((l) => l.length > 0);
  while (pending.length > 0) {
    const next = pending.map((l) => l[0]!).find((head) => !pending.some((l) => l.slice(1).some((c) => same(c, head))));
    if (!next) break;
    out.push(next);
    pending = pending.map((l) => (same(l[0]!, next) ? l.slice(1) : l)).filter((l) => l.length > 0);
  }
  return out;
}

export class ClassIndex {
  private readonly files = new Map<FileFacts, FileClasses>();
  private readonly orders = new Map<FileFacts, Map<string, Step[] | null>>();
  /** file -> class key -> every class of the project that has it in its order. */
  private subclasses: Map<FileFacts, Map<string, ClassRef[]>> | undefined;
  /** class name -> the classes of that name the modules of the project have. */
  private moduleClasses: Map<string, ClassRef[]> | undefined;
  private methodIds: Set<string> | undefined;
  /** family and method name -> the class methods of the project that carry it, by id. */
  private allMethods: Map<string, Map<string, FileFacts>> | undefined;

  constructor(private readonly imports: ImportIndex) {}

  private classesOf(f: FileFacts): FileClasses {
    let found = this.files.get(f);
    if (found) return found;
    found = { classes: new Map(), names: new Map(f.classNames ?? []), byMethod: new Map() };
    const prefix = `${f.moduleId ?? f.path}#`;
    for (const [key, parents, methods, maybe] of f.classes ?? []) {
      const own = new Map(methods.map((m) => (typeof m === "string" ? [m, `${prefix}${key}.${m}`] : m)));
      found.classes.set(key, { parents, methods: own, maybe: new Set(maybe) });
      for (const [name, id] of own) {
        let ids = found.byMethod.get(name);
        if (!ids) found.byMethod.set(name, (ids = new Set()));
        ids.add(id);
      }
    }
    this.files.set(f, found);
    return found;
  }

  /** The method names two or more classes of `f` share, each with the ids that carry it. */
  *sharedMethods(f: FileFacts): Iterable<[string, ReadonlySet<string>]> {
    for (const [name, ids] of this.classesOf(f).byMethod) if (ids.size >= 2) yield [name, ids];
  }

  /** How many different class methods of `f` are called `method`. */
  methodsNamed(f: FileFacts, method: string): number {
    return this.classesOf(f).byMethod.get(method)?.size ?? 0;
  }

  /** Whether `id` is the method of a class (of a language whose classes are read). */
  isMethod(id: string): boolean {
    if (!this.methodIds) {
      this.methodIds = new Set();
      for (const f of this.imports.byPath.values()) for (const ids of this.classesOf(f).byMethod.values()) for (const m of ids) this.methodIds.add(m);
    }
    return this.methodIds.has(id);
  }

  // -- what a reference leads to -------------------------------------------------------------------------------------

  /** The class a name of the module `f` itself stands for. */
  private ofModule(f: FileFacts, name: string, depth: number): ClassRef | undefined {
    const own = this.classesOf(f);
    const ref = own.names.get(name);
    if (ref !== undefined) {
      const target = depth < 6 ? this.follow(f, ref, depth + 1) : undefined;
      return target?.kind === "class" ? target.cls : undefined;
    }
    return own.classes.has(name) ? { file: f, key: name } : undefined;
  }

  /** The TypeScript / JavaScript classes called `name` that the modules of the project have. */
  private classesNamed(name: string): readonly ClassRef[] {
    if (!this.moduleClasses) {
      this.moduleClasses = new Map();
      for (const f of this.imports.byPath.values()) {
        if (f.language === "python") continue;
        for (const key of this.classesOf(f).classes.keys()) {
          if (!/^[\w$]+$/.test(key)) continue;
          const list = this.moduleClasses.get(key);
          if (list) list.push({ file: f, key });
          else this.moduleClasses.set(key, [{ file: f, key }]);
        }
      }
    }
    return this.moduleClasses.get(name) ?? [];
  }

  /**
   * What a class taken from a package name or a path alias is (TypeScript, JavaScript). Nothing here says whether such a
   * module is one of the project's, so the class's own name has to: the project's one class of that name may well be it.
   * Of several, the one the file that the specifier ends like gives. When the project has neither a class of the name nor
   * such a file, the class is somebody else's (`import { Component } from "react"`), unless the project exports an
   * interface of the name: then nothing is told (`import type { Store } from "@org/core"`).
   */
  private byItsName({ spec, asked, called }: ClassImport, depth: number): Target {
    const named = called === undefined ? [] : this.classesNamed(called);
    if (named.length === 1) return { kind: "class", cls: { ...named[0]!, weak: true } };
    const files = filesByTail(this.imports, spec);
    const hit = files.length === 1 && asked !== "" ? exportedBy(this.imports, files[0]!, asked) : undefined;
    const target = hit?.ref !== undefined ? this.follow(hit.file, hit.ref, depth + 1) : undefined;
    if (target?.kind === "open") return target;
    const cls = target ? (target.kind === "class" ? target.cls : undefined) : hit && this.ofModule(hit.file, hit.name, depth);
    if (cls) return { kind: "class", cls: { ...cls, weak: true } };
    const own = named.length > 0 || files.length > 0 || (called !== undefined && this.imports.interfaces.has(called));
    return own ? { kind: "unknown" } : { kind: "outside", name: `${spec}.${called ?? ""}` };
  }

  private follow(f: FileFacts, ref: string, depth = 0): Target {
    // modules that export each other's exports
    if (depth > 8) return { kind: "unknown" };
    if (ref.startsWith("#")) return { kind: "class", cls: { file: f, key: ref.slice(1) } };
    if (ref.startsWith(OPEN_PARENT)) {
      const handed = ref.slice(1).split(ARG_SEPARATOR).filter((arg) => arg !== "");
      return { kind: "open", of: handed.map((arg) => this.follow(f, arg, depth + 1)).flatMap((t) => (t.kind === "class" ? [t.cls] : [])) };
    }
    if (/^[?!~{]/.test(ref)) return { kind: "unknown" };
    const name = nameOfRef(ref);
    if (ref.startsWith("*")) {
      const star = lookupStarImport(this.imports, f, name);
      if (star === "none") {
        // nothing in the file binds the name: a class of the language, or, for a script, one of another script
        const scripts = f.language === "python" ? [] : this.classesNamed(name).filter((c) => c.file.script);
        return scripts.length === 1 ? { kind: "class", cls: { ...scripts[0]!, weak: true } } : { kind: "outside", name };
      }
      if (star?.ref !== undefined) return this.follow(star.file, star.ref, depth + 1);
      const cls = star ? this.ofModule(star.file, star.name, depth) : undefined;
      return cls ? { kind: "class", cls } : { kind: "unknown" };
    }
    let binding: ImportBinding | undefined;
    if (ref.startsWith("@")) {
      const [local, spec, imported] = ref.slice(1).split(REF_SEPARATOR) as [string, string, string];
      binding = [local, spec, imported];
    }
    const hit = resolveImportedClass(this.imports, f, name, binding);
    if (hit?.ref !== undefined) return this.follow(hit.file, hit.ref, depth + 1);
    if (hit) {
      const cls = this.ofModule(hit.file, hit.name, depth);
      return cls ? { kind: "class", cls } : { kind: "unknown" };
    }
    const from = importedFrom(f, name, binding);
    if (from !== undefined && (EMPTY_PARENTS.has(from) || isOutsideImport(this.imports, f, name, binding))) return { kind: "outside", name: from };
    const by = f.language === "python" ? undefined : importOf(f, name, binding);
    return by && isByName(by.spec) ? this.byItsName(by, depth) : { kind: "unknown" };
  }

  // -- the order the methods are looked up in -------------------------------------------------------------------------

  /**
   * The class, then what it extends (C3, as Python does it for several parents). `null` when the inheritance loops, so
   * that no order exists. Kept per class: without that, a lattice of parents is walked once per path through it.
   *
   * A parent from outside the project takes its place in the order as one step. No class of the project can stand
   * behind it unnoticed: what Python's own `TestCase` extends is not in the project either, so `class T(Mixin, TestCase)`
   * has all of `Mixin`'s line before it. Of a parent that cannot be told not even that is known, and only the class
   * and its first parent keep their place.
   */
  private order(ref: ClassRef, depth = 0): Step[] | null {
    let known = this.orders.get(ref.file);
    if (!known) this.orders.set(ref.file, (known = new Map()));
    const cached = known.get(ref.key);
    if (cached !== undefined) return cached;
    if (depth > MAX_PARENTS_DEEP) return null;
    known.set(ref.key, null); // met again while its parents are read: a loop
    const lines: Step[][] = [];
    for (const parent of this.classesOf(ref.file).classes.get(ref.key)?.parents ?? []) {
      const target = this.follow(ref.file, parent);
      if (target.kind === "class") {
        const line = this.order(target.cls, depth + 1);
        if (!line) return null;
        lines.push(target.cls.weak ? line.map((s) => (isClass(s) ? { ...s, weak: true as const } : s)) : line);
      } else if (target.kind === "open") {
        // the classes it was handed, then whatever else the expression brings
        const handed: Step[][] = [];
        for (const cls of target.of) {
          const line = this.order(cls, depth + 1);
          if (!line) return null;
          handed.push(line.map((s) => (isClass(s) ? { ...s, weak: true as const } : s)));
        }
        lines.push([...merge(handed), OPEN]);
      } else if (target.kind === "unknown") lines.push([UNTOLD]);
      else if (!EMPTY_PARENTS.has(target.name)) lines.push([{ outside: target.name }]);
    }
    let out: Step[] = [{ file: ref.file, key: ref.key }];
    if (lines.length === 1) out.push(...lines[0]!);
    else if (lines.length > 1 && lines.some((l) => l.some((s) => !isClass(s) && s.outside === null))) {
      const first = lines[0]![0]!;
      const hidden = lines.flat().some((s) => !isClass(s) && s.outside === null && !s.open) ? UNTOLD : OPEN;
      out = [...out, ...(isClass(first) ? [first] : []), hidden, ...lines.flat().filter((s) => isClass(s) && !same(s, first))];
    } else if (lines.length > 1) out.push(...merge(lines));
    known.set(ref.key, out);
    return out;
  }

  /**
   * The method `name` of a class: the first in its order, `undefined` when none is sure to be the one, and `"open"` when
   * the search ends at a parent an expression makes.
   *
   * @param after look only behind this class of the order (`super()`)
   */
  private method(cls: ClassRef, name: string, after?: ClassRef): Method | "open" | undefined {
    const order = this.order(cls) ?? [cls]; // a looping class still has its own methods
    for (const step of after ? order.slice(order.findIndex((s) => same(s, after)) + 1) : order) {
      if (!isClass(step)) {
        if (mayAnswer(step, name)) return step.open ? "open" : undefined;
        continue;
      }
      const c = this.classesOf(step.file).classes.get(step.key);
      const id = c?.methods.get(name);
      if (id !== undefined) return { id, file: step.file, weak: (step.weak ?? cls.weak) === true };
      if (c?.maybe.has(name)) return undefined;
    }
    return undefined;
  }

  /**
   * The method `name` as a class that extends `cls` has it, when all that have one have the same: `self` in a method of
   * `cls`, and an object typed `cls`, can be of that class. So a base class or a mixin reaches what only its subclass
   * defines, or what the subclass takes from its other parent (`above`: what follows `cls` in the subclass's order,
   * where a mixin's `super()` goes).
   */
  private throughSubclass(cls: ClassRef, name: string, above: boolean): { id: string; file: FileFacts } | undefined {
    if (!this.subclasses) {
      this.subclasses = new Map();
      for (const f of this.imports.byPath.values()) {
        for (const key of this.classesOf(f).classes.keys()) {
          if (key.endsWith("&")) continue; // stands for classes that are here themselves
          for (const step of this.order({ file: f, key })?.slice(1) ?? []) {
            if (!isClass(step)) continue;
            let keys = this.subclasses.get(step.file);
            if (!keys) this.subclasses.set(step.file, (keys = new Map()));
            const list = keys.get(step.key);
            if (list) list.push({ file: f, key });
            else keys.set(step.key, [{ file: f, key }]);
          }
        }
      }
    }
    let found: { id: string; file: FileFacts } | undefined;
    for (const sub of this.subclasses.get(cls.file)?.get(cls.key) ?? []) {
      const m = this.method(sub, name, above ? cls : undefined);
      if (typeof m !== "object") continue;
      if (found && found.id !== m.id) return undefined;
      found = m;
    }
    return found;
  }

  /**
   * The one method called `name` that the classes of the project (of the same language family) have, leaving out what
   * `cls` defines itself; `none` when there is no such method or there are several, and when its class is inside a
   * function that `cls` is not in: nothing outside that function gets to it.
   */
  private onlyMethod(cls: ClassRef, name: string): Outcome {
    if (!this.allMethods) {
      this.allMethods = new Map();
      for (const f of this.imports.byPath.values()) {
        for (const [method, ids] of this.classesOf(f).byMethod) {
          const key = `${f.language === "python"} ${method}`;
          let known = this.allMethods.get(key);
          if (!known) this.allMethods.set(key, (known = new Map()));
          for (const id of ids) known.set(id, f);
        }
      }
    }
    const own = new Set(this.classesOf(cls.file).classes.get(cls.key)?.methods.values());
    const found: Array<[string, FileFacts]> = [];
    for (const entry of this.allMethods.get(`${cls.file.language === "python"} ${name}`) ?? []) {
      if (own.has(entry[0])) continue;
      found.push(entry);
      if (found.length > 1) return NONE;
    }
    const [to, file] = found[0] ?? [];
    if (to === undefined || file === undefined) return NONE;
    const around = this.functionAround(file, to);
    if (around !== undefined && !(cls.file === file && cls.key.startsWith(`${around}.`))) return NONE;
    return { kind: "link", to, file, weak: true, open: true };
  }

  /** The id path of the function the class of a method is defined in, `undefined` for a class of the module or of a class. */
  private functionAround(f: FileFacts, method: string): string | undefined {
    const path = method.slice(method.indexOf("#") + 1).split(".").slice(0, -1);
    for (let n = path.length - 1; n > 0; n--) {
      const outer = path.slice(0, n).join(".");
      if (this.imports.fnIds.get(f)!.has(`${f.moduleId ?? f.path}#${outer}`)) return outer;
    }
    return undefined;
  }

  /**
   * A call of `name` on an object of a class that is known.
   *
   * @param above     through `super`
   * @param orBelow   the object can be of a subclass
   */
  private onClass(cls: ClassRef, name: string, above = false, orBelow = false): Outcome {
    const m = this.method(cls, name, above ? cls : undefined);
    if (typeof m === "object") return { kind: "link", to: m.id, file: m.file, weak: m.weak };
    const sub = above || orBelow ? this.throughSubclass(cls, name, above) : undefined;
    if (sub) return { kind: "link", to: sub.id, file: sub.file, weak: true };
    return m === "open" ? this.onlyMethod(cls, name) : NONE;
  }

  // -- the call ------------------------------------------------------------------------------------------------------

  /** `const C = require("./c")` + `C.x()`: the class itself, as `C.x()` on an imported name. */
  private ofRequired(f: FileFacts, callee: string, receiver: string, ref: string): Outcome {
    const target = this.follow(f, ref);
    if (target.kind === "class") return this.onClass(target.cls, callee);
    return target.kind === "outside" && looksLikeClass(receiver) ? NONE : { kind: "by-name" };
  }

  /**
   * What the receiver of a call says about it.
   *
   * @param receiver what the callee is called on, as written; `above` when that is `super`
   * @param type     what was read for it (`receiver-type.ts`); `undefined` when it is no variable, field or class of the
   *                 file, so that only an import can tell (`C.x()`)
   */
  resolve(f: FileFacts, callee: string, receiver: string, type: string | undefined, above: boolean): Outcome {
    switch (type) {
      case DECLARED_UNKNOWN:
        return { kind: "by-name" };
      case NOT_BY_NAME:
        return NONE;
      case NAMED_TYPE:
        return { kind: "by-name", weak: true };
      case NO_METHOD:
        return { kind: "by-name", noMethod: true };
    }
    if (type?.startsWith("^")) return this.ofRequired(f, callee, receiver, type.slice(1));
    if (type === undefined) {
      const target = this.follow(f, receiver);
      if (target.kind === "class") return this.onClass(target.cls, callee);
      // `from m import Client` + `Client.x()`: whatever `Client` is, it is not in this file
      if (!looksLikeClass(receiver) || importedFrom(f, receiver) === undefined) return { kind: "by-name" };
      return target.kind === "outside" ? NONE : { kind: "by-name", notHere: true };
    }
    const orSubclass = type.startsWith(":");
    const ref = orSubclass ? type.slice(1) : type;
    const target = this.follow(f, ref);
    if (target.kind === "class") return this.onClass(target.cls, callee, above, orSubclass);
    if (above) return NONE;
    // what `require` gave and nothing tells is as open as any variable
    if (REQUIRED.test(ref)) return target.kind === "outside" ? NONE : { kind: "by-name" };
    // Python: `make().x()`, where `make` is brought in by an import, says nothing about what it gives
    if (f.language === "python" && !orSubclass && !ref.startsWith("*") && !looksLikeClass(nameOfRef(ref))) return { kind: "by-name" };
    if (target.kind === "outside") return NONE;
    if (orSubclass) return { kind: "by-name", weak: true };
    return { kind: "by-name", weak: true, notHere: true };
  }
}
