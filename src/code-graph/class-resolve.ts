/**
 * Which method a call ON a receiver reaches, when the class can be told: `super.x()`, an inherited `this.x()` /
 * `self.x()`, `new C().x()`, `const o = new C(); o.x()`, `C.x()`.
 *
 * The class is looked up where the language would look: the file itself, then what the file imports
 * (`import-resolve.ts`). The method is looked up in the class, then in what it extends, in the order Python's
 * MRO gives (TypeScript / JavaScript have one parent, where that order is simply the chain). A class that cannot
 * be found, a method no visible class of the chain defines, and a cycle all give no answer: nothing is picked.
 *
 * Pure functions of {@link FileFacts}, like the rest of the cross-file resolution.
 */

import type { FileFacts } from "./extractor.js";
import { resolveImportedClass, type ImportIndex } from "./import-resolve.js";
import { DECLARED_UNKNOWN } from "./receiver-type.js";
import { OWN_RECEIVERS, SUPER_RECEIVER } from "./tag-query-engine.js";

interface ClassRef {
  file: FileFacts;
  name: string;
}

/** What one file's classes are: their methods by name, and what each extends. */
interface FileClasses {
  methods: Map<string, Map<string, string>>;
  parents: Map<string, string[]>;
  /** method id -> the abstract class holding it (whose id does not say so). */
  abstractOwner: Map<string, string>;
  /** method name -> the distinct ids of the class methods of the file that carry it. */
  byMethod: Map<string, Set<string>>;
}

/** A longer line of parents than this is not followed. */
const MAX_PARENTS_DEEP = 200;

/** The C3 merge of several parents' orders; where no consistent order exists, what is settled so far stands. */
function merge(lines: ClassRef[][]): ClassRef[] {
  const same = (a: ClassRef, b: ClassRef): boolean => a.file === b.file && a.name === b.name;
  const out: ClassRef[] = [];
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
  private readonly orders = new Map<FileFacts, Map<string, ClassRef[] | null>>();

  constructor(private readonly imports: ImportIndex) {}

  private classesOf(f: FileFacts): FileClasses {
    let found = this.files.get(f);
    if (found) return found;
    found = { methods: new Map(), parents: new Map(), abstractOwner: new Map(), byMethod: new Map() };
    const prefix = `${f.moduleId ?? f.path}#`;
    const add = (cls: string, method: string, id: string): void => {
      let methods = found!.methods.get(cls);
      if (!methods) found!.methods.set(cls, (methods = new Map()));
      if (!methods.has(method)) methods.set(method, id);
      let ids = found!.byMethod.get(method);
      if (!ids) found!.byMethod.set(method, (ids = new Set()));
      ids.add(id);
    };
    const names = new Set<string>();
    for (const id of f.classIds) names.add(id.slice(id.indexOf("#class:") + "#class:".length));
    for (const id of f.fnIds) {
      if (!id.startsWith(prefix)) continue;
      const segments = id.slice(prefix.length).split(".");
      const owner = segments[segments.length - 2];
      if (owner !== undefined && names.has(owner)) add(owner, segments[segments.length - 1]!, id);
    }
    for (const [name, parents, abstractMethods] of f.heritage ?? []) {
      found.parents.set(name, parents);
      if (!abstractMethods) continue;
      if (!found.methods.has(name)) found.methods.set(name, new Map());
      for (const [method, id] of abstractMethods) {
        add(name, method, id);
        found.abstractOwner.set(id, name);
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

  /** The class `name` means in file `f`: its own class of that name, else the one it imports. */
  private lookup(f: FileFacts, name: string): ClassRef | undefined {
    const own = this.classesOf(f);
    const has = (file: FileFacts, cls: string): boolean => {
      const classes = this.classesOf(file);
      return classes.methods.has(cls) || classes.parents.has(cls) || this.imports.classIds.get(file)!.has(`${file.moduleId ?? file.path}#class:${cls}`);
    };
    if (own.methods.has(name) || own.parents.has(name) || has(f, name)) return { file: f, name };
    const hit = resolveImportedClass(this.imports, f, name);
    return hit && has(hit.file, hit.name) ? hit : undefined;
  }

  /**
   * The order the methods of `ref` are looked up in: the class, then what it extends (C3, as Python does it for
   * several parents). `null` when the inheritance loops, so that no order exists. Kept per class: without that,
   * a lattice of parents is walked once per path through it.
   */
  private order(ref: ClassRef, depth = 0): ClassRef[] | null {
    let known = this.orders.get(ref.file);
    if (!known) this.orders.set(ref.file, (known = new Map()));
    const cached = known.get(ref.name);
    if (cached !== undefined) return cached;
    if (depth > MAX_PARENTS_DEEP) return null;
    known.set(ref.name, null); // met again while its parents are read: a loop
    const sequences: ClassRef[][] = [];
    for (const parent of this.classesOf(ref.file).parents.get(ref.name) ?? []) {
      // `class X extends X` of an import: the file's own name is not its parent
      const found = parent === ref.name ? resolveImportedClass(this.imports, ref.file, parent) : this.lookup(ref.file, parent);
      if (!found) continue;
      const line = this.order(found, depth + 1);
      if (!line) return null;
      sequences.push(line);
    }
    const out: ClassRef[] = [ref, ...(sequences.length === 1 ? sequences[0]! : merge(sequences))];
    known.set(ref.name, out);
    return out;
  }

  /** The class the caller is written in. */
  private enclosingClass(f: FileFacts, from: string): ClassRef | undefined {
    const prefix = `${f.moduleId ?? f.path}#`;
    if (!from.startsWith(prefix)) return undefined;
    const classes = this.classesOf(f);
    const segments = from.slice(prefix.length).split(".");
    for (let i = segments.length - 1; i >= 0; i--) {
      const abstract = classes.abstractOwner.get(`${prefix}${segments.slice(0, i + 1).join(".")}`);
      if (abstract !== undefined) return { file: f, name: abstract };
      if (i < segments.length - 1 && this.imports.classIds.get(f)!.has(`${prefix}class:${segments[i]}`)) return { file: f, name: segments[i]! };
    }
    return undefined;
  }

  /**
   * The method the call reaches by its receiver's class, or `undefined` when the class does not tell.
   *
   * @param receiverType the class read for the receiver (`receiver-type.ts`), `?` when it is declared but unknown
   */
  resolve(f: FileFacts, from: string, callee: string, receiver: string, receiverType: string | undefined): { to: string; file: FileFacts } | undefined {
    let start: ClassRef | undefined;
    let skipFirst = false;
    if (receiver === SUPER_RECEIVER || OWN_RECEIVERS.has(receiver)) {
      start = this.enclosingClass(f, from);
      skipFirst = receiver === SUPER_RECEIVER;
    } else if (receiverType !== undefined) {
      if (receiverType !== DECLARED_UNKNOWN) start = this.lookup(f, receiverType);
    } else if (receiver !== DECLARED_UNKNOWN) {
      start = this.lookup(f, receiver); // `C.x()`
    }
    if (!start) return undefined;
    const order = this.order(start) ?? [start]; // a looping class still has its own methods
    for (const ref of skipFirst ? order.slice(1) : order) {
      const to = this.classesOf(ref.file).methods.get(ref.name)?.get(callee);
      if (to !== undefined) return { to, file: ref.file };
    }
    return undefined;
  }
}
