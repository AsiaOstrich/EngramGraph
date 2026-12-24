/**
 * Which method a call ON a receiver reaches, when the class can be told: `super.x()`, an inherited `this.x()` /
 * `self.x()`, `new C().x()`, `const o = new C(); o.x()`, `C.x()`.
 *
 * Which class a name means was settled where the file was read (`receiver-type.ts`): what arrives here is a
 * reference to one class definition of the file, or to a name one of its imports brings in. The method is looked up in
 * the class, then in what it extends, in the order Python's MRO gives (TypeScript / JavaScript have one parent, where
 * that order is simply the chain).
 *
 * THE RULE for a call no method is found for: it is left without an edge only where something says that no function of
 * the project is meant, and every such place says what ({@link NoLinkReason}). Not being able to tell is not that: a class
 * that has no such method (a namespace or `Object.assign` may have given it one), a parent that cannot be read, a name
 * nothing in the file binds, a default import of a package. There the call goes by the method's name, at the lowest
 * confidence, as it does where no receiver is read at all. What counts:
 *
 *  - the class, or the receiver itself, comes from a module that is certainly not the project's: Python's own and
 *    installed ones ({@link isOutsideImport}), Node.js's ({@link isNodeModule});
 *  - it is a class of the language (`not-the-projects.ts`);
 *  - it is imported by its name from a package, and nothing the project exports is called so.
 *
 * A parent of that kind can define any method, so what stands behind it in the order is a guess (0.4), and without
 * anything there the call has no edge. A parent an expression makes (`extends mk()`, `class U(Base)` under
 * `Base = declarative_base()`) may be the project's: the one method of the name that the project's classes have is taken
 * for it, at the confidence of a name match as well.
 *
 * An `instanceof` or `isinstance` that holds at the call takes such a reason back where it names a class of the project
 * (`e: Error`, `if (e instanceof ApiError) e.toProblem()`): the call goes by the method's name again. One that names a class
 * of the language or of a package takes nothing back.
 *
 * Pure functions of {@link FileFacts}, like the rest of the cross-file resolution.
 */

import type { FileFacts } from "./extractor.js";
import { exportedBy, filesByTail, importedFrom, importOf, isByName, isNodeModule, isOutsideImport, lookupStarImport, resolveImportedClass, type ClassImport, type ImportIndex } from "./import-resolve.js";
import { ARG_SEPARATOR, DECLARED_UNKNOWN, NAMED_TYPE, NARROWED, NO_CLASS, NOT_ONE_CLASS, OPEN_PARENT, REF_SEPARATOR, looksLikeClass, nameOfRef } from "./receiver-type.js";
import type { ImportBinding } from "./import-bindings.js";
import { isLanguageClass } from "./not-the-projects.js";

/**
 * Why a call on a receiver has no edge although a function of the name may exist.
 *
 *  - `outside-module`     the receiver or its class comes from a module that is certainly not the project's;
 *  - `language-class`     its class is one of the language's own;
 *  - `package-name`       its class is imported by name from a package, and the project exports nothing of that name;
 *  - `return-type`        its type is `ReturnType<typeof f>`: what `f` gives is not read;
 *  - `outside-parent`     the class extends one that is not the project's, and nothing behind that has the method;
 *  - `some-definitions`   the class is defined more than once, and only some of the definitions have the method;
 *  - `super-unread`       `super.x()` where there is no class to start above;
 *  - `open-parent-none`, `open-parent-several`, `open-parent-local`   an expression makes the parent, and the project's
 *                         classes have no method of the name, several, or one only the function around it can reach.
 */
export type NoLinkReason =
  | "outside-module"
  | "language-class"
  | "package-name"
  | "return-type"
  | "outside-parent"
  | "some-definitions"
  | "super-unread"
  | "open-parent-none"
  | "open-parent-several"
  | "open-parent-local";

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
type Target = { kind: "class"; cls: ClassRef } | { kind: "outside"; name: string; why: NoLinkReason } | { kind: "open"; of: ClassRef[] } | { kind: "unknown" };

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
 *  - `none`: no function of the project is meant, and `why` says how that is known;
 *  - `by-name`: the receiver's type says nothing about a class; one function of that name may be meant. `weak` when a
 *    type was written but is no class of the project; `notHere` when it is a class of some other file; `noClass`
 *    for a field or an object literal's own (`NO_CLASS`). `narrowed` when a guard says which class it is: these are the
 *    methods it has, and another function of the name is not meant.
 */
export type Outcome =
  | { kind: "link"; to: string; file: FileFacts; weak: boolean; open?: true }
  | { kind: "none"; why: NoLinkReason }
  | { kind: "by-name"; weak?: true; notHere?: true; noClass?: true; narrowed?: { to: readonly string[]; why: NoLinkReason } };

const none = (why: NoLinkReason): Outcome => ({ kind: "none", why });

/** Matched by the method's name at the lowest confidence: what was read says neither which class it is nor that it is none. */
const BY_NAME: Outcome = { kind: "by-name", weak: true };

/** Python's `typing`: what is annotated with its names (`Callable`, `Iterable`, a protocol) can be an object of the project. */
const TYPING = /^typing(_extensions)?\./;

/**
 * Why a class's order gives no method: a parent made by an expression comes first (`open`), only some definitions of a
 * class have it, no class behind a parent from outside has it, or nothing is known against it (`untold`: a parent that
 * cannot be read, a class without such a method, a line of parents that is not followed to its end).
 */
type Miss = "open" | "some-definitions" | "outside-parent" | "untold";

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

/** Whether a class from outside is known to have the method `name`, or known not to. */
const testCaseHas = (step: Unseen, name: string): boolean | undefined =>
  step.outside === null || !TEST_CASE.test(step.outside) ? undefined : TEST_CASE_HAS.has(name) || (name.startsWith("__") ? undefined : false);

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
   * such a file, the class is somebody else's (`import { Component } from "react"`), unless the project exports anything
   * of the name (`import type { Store } from "@org/core"`, an interface, a namespace, a type). A default import or that of
   * a whole module says no name the project could be asked for, so nothing is told.
   */
  private byItsName({ spec, asked, called, names }: ClassImport, depth: number): Target {
    const named = called === undefined ? [] : this.classesNamed(called);
    if (named.length === 1) return { kind: "class", cls: { ...named[0]!, weak: true } };
    const files = filesByTail(this.imports, spec);
    const hit = files.length === 1 && asked !== "" ? exportedBy(this.imports, files[0]!, asked) : undefined;
    const target = hit?.ref !== undefined ? this.follow(hit.file, hit.ref, depth + 1) : undefined;
    if (target?.kind === "open") return target;
    const cls = target ? (target.kind === "class" ? target.cls : undefined) : hit && this.ofModule(hit.file, hit.name, depth);
    if (cls) return { kind: "class", cls: { ...cls, weak: true } };
    if (named.length > 0 || files.length > 0 || names.length === 0 || names.some((n) => this.imports.exported.has(n))) return { kind: "unknown" };
    return { kind: "outside", name: `${spec}.${called ?? ""}`, why: "package-name" };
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
        // nothing in the file binds the name: one of another script, a class of the language, or one that is declared
        // where egr does not look (`declare global`, a `.d.ts`)
        const scripts = f.language === "python" ? [] : this.classesNamed(name).filter((c) => c.file.script);
        if (scripts.length === 1) return { kind: "class", cls: { ...scripts[0]!, weak: true } };
        if (scripts.length > 1) return { kind: "unknown" };
        if (f.language !== "python" && name === "ReturnType") return { kind: "outside", name, why: "return-type" };
        return isLanguageClass(f.language, name) ? { kind: "outside", name, why: "language-class" } : { kind: "unknown" };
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
    if (from !== undefined && (EMPTY_PARENTS.has(from) || isOutsideImport(this.imports, f, name, binding))) return { kind: "outside", name: from, why: "outside-module" };
    const by = f.language === "python" ? undefined : importOf(f, name, binding);
    if (!by || !isByName(by.spec)) return { kind: "unknown" };
    return isNodeModule(this.imports, by.spec) ? { kind: "outside", name: from ?? by.spec, why: "outside-module" } : this.byItsName(by, depth);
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
   * The method `name` of a class, the first in its order, or why there is none. Found behind a parent from outside the
   * project, which may have one of its own, it is `weak`.
   *
   * @param after look only behind this class of the order (`super()`)
   */
  private method(cls: ClassRef, name: string, after?: ClassRef): Method | Miss {
    const order = this.order(cls) ?? [cls]; // a class whose line loops or is too long still has its own methods
    let behind = false;
    for (const step of after ? order.slice(order.findIndex((s) => same(s, after)) + 1) : order) {
      if (!isClass(step)) {
        if (step.open) return "open";
        if (step.outside === null) return "untold";
        const has = testCaseHas(step, name);
        if (has === true) return "outside-parent";
        if (has === undefined) behind = true;
        continue;
      }
      const c = this.classesOf(step.file).classes.get(step.key);
      const id = c?.methods.get(name);
      if (id !== undefined) return { id, file: step.file, weak: behind || (step.weak ?? cls.weak) === true };
      if (c?.maybe.has(name)) return "some-definitions";
    }
    return behind ? "outside-parent" : "untold";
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
      if (found.length > 1) return none("open-parent-several");
    }
    const [to, file] = found[0] ?? [];
    if (to === undefined || file === undefined) return none("open-parent-none");
    const around = this.functionAround(file, to);
    if (around !== undefined && !(cls.file === file && cls.key.startsWith(`${around}.`))) return none("open-parent-local");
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
    if (m === "open") return this.onlyMethod(cls, name);
    return m === "untold" ? BY_NAME : none(m);
  }

  // -- the call ------------------------------------------------------------------------------------------------------

  /**
   * What the receiver of a call says about it.
   *
   * @param receiver what the callee is called on, as written; `above` when that is `super`
   * @param type     what was read for it (`receiver-type.ts`); `undefined` when it is no variable, field or class of the
   *                 file, so that only an import can tell (`C.x()`)
   */
  resolve(f: FileFacts, callee: string, receiver: string, type: string | undefined, above: boolean): Outcome {
    const [declared, narrowed] = type?.split(NARROWED) ?? [];
    const outcome = this.asDeclared(f, callee, receiver, declared, above);
    return outcome.kind === "none" && narrowed !== undefined ? this.asNarrowed(f, callee, narrowed.split(ARG_SEPARATOR), outcome.why) : outcome;
  }

  /**
   * What a guard makes of a call its receiver's declared class leaves without an edge. Only a class of the project says
   * anything, and only what a receiver typed by it would say: where that is no edge either (`err.toString()` on a class
   * that extends `Error`), the guard changes nothing.
   */
  private asNarrowed(f: FileFacts, callee: string, refs: readonly string[], why: NoLinkReason): Outcome {
    const to: string[] = [];
    for (const ref of refs) {
      const target = this.follow(f, ref);
      if (target.kind !== "class") continue;
      const outcome = this.onClass(target.cls, callee, false, true);
      if (outcome.kind === "by-name") return BY_NAME;
      if (outcome.kind === "link") to.push(outcome.to);
    }
    return to.length > 0 ? { kind: "by-name", weak: true, narrowed: { to, why } } : none(why);
  }

  private asDeclared(f: FileFacts, callee: string, receiver: string, type: string | undefined, above: boolean): Outcome {
    switch (type) {
      case DECLARED_UNKNOWN:
        return { kind: "by-name" };
      case NOT_ONE_CLASS:
        return above ? none("super-unread") : BY_NAME;
      case NAMED_TYPE:
        return BY_NAME;
      case NO_CLASS:
        return { kind: "by-name", noClass: true };
    }
    const itself = type === undefined || type.startsWith("^");
    const orSubclass = type?.startsWith(":") === true;
    const ref = type === undefined ? receiver : itself || orSubclass ? type.slice(1) : type;
    const target = this.follow(f, ref);
    if (target.kind === "class") return this.onClass(target.cls, callee, above, orSubclass);
    if (above) return none("super-unread");
    if (itself) {
      // `import * as fs from "node:fs"` + `fs.x()`
      if (target.kind === "outside" && target.why === "outside-module" && f.language !== "python") return none(target.why);
      // what `require` gave and nothing tells is as open as any variable
      if (type !== undefined || !looksLikeClass(receiver) || importedFrom(f, receiver) === undefined) return type !== undefined && target.kind === "outside" ? BY_NAME : { kind: "by-name" };
      // `from m import Client` + `Client.x()`: whatever `Client` is, it is not in this file. From a package, it may be an
      // object, a namespace or a module of the project's: only Python's modules from outside are known not to be.
      return target.kind === "outside" && target.why === "outside-module" && !TYPING.test(target.name) ? none(target.why) : { kind: "by-name", notHere: true };
    }
    if (REQUIRED.test(ref) && !(target.kind === "outside" && target.why === "outside-module")) return target.kind === "outside" ? BY_NAME : { kind: "by-name" };
    // Python: `make().x()`, where `make` is brought in by an import, says nothing about what it gives
    if (f.language === "python" && !orSubclass && !ref.startsWith("*") && !looksLikeClass(nameOfRef(ref))) return { kind: "by-name" };
    if (target.kind === "outside" && !TYPING.test(target.name)) return none(target.why);
    return orSubclass ? BY_NAME : { kind: "by-name", weak: true, notHere: true };
  }
}
