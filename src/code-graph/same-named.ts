// SPDX-License-Identifier: MIT
// implements EGR-SPEC-003 (R1, R2)
/**
 * Which of several methods of one name in ONE file a call means, for C#, Java, PHP and Ruby.
 *
 * egr does not read what a variable holds in these languages, and a file's functions are kept by bare name, the last one
 * winning. That is right where a file has one function of the name. Where two classes of the file each have a `Save`,
 * every call of `Save` in the file went to the last one: `A.Run` calling its own `Save` was drawn as calling `B.Save`.
 *
 * The rule applies only there: two or more functions of the name that have a body (an interface's or an abstract
 * declaration beside its one implementation changes nothing). It answers from what is written in the file:
 *
 *  - a call on the object or class the caller is in (`this.`, `$this->`, `self::`, `static::`, `self.`, or nothing before
 *    the name where the language means the same): the method of that class, else of the class it extends, in this file;
 *    without a receiver in C# and Java, also of the classes around it. Where something outside the file can have the
 *    method first (a parent class elsewhere, a trait or a mixed-in module), the search stops there without an answer;
 *  - a call on the parent (`base.`, `super.`, `parent::`): the same, from the class it extends;
 *  - a call on a class of this file by its name (`A.Save()`, `A::save()`);
 *  - no receiver and no such method: a function of the file that is in no class (PHP, where this is the only meaning; Ruby);
 *  - anything else (`a.Save()`, a class that extends one of another file): not told, and no edge is drawn.
 */

import type Parser from "tree-sitter";

import { extentOf, type CallSiteCapture, type QualifiedClass, type QualifiedFunction } from "./tag-query-engine.js";
import type { SupportedLanguage } from "./types.js";

/** `null`: the file does not say which. `undefined`: the rule does not apply, the call goes by name as ever. */
export type SameNamedTarget = string | null | undefined;

/** A name, every function of the file that has it, and the one among them that is in no class. */
export type SameNamedGroup = [name: string, ids: string[], free?: string];

export interface SameNamed {
  /** The names the rule applies to, each with every function that has it. */
  names: SameNamedGroup[];
  target(call: CallSiteCapture): SameNamedTarget;
}

const LANGUAGES: ReadonlySet<SupportedLanguage> = new Set<SupportedLanguage>(["csharp", "java", "php", "ruby"]);
const NONE: SameNamed = { names: [], target: () => undefined };

/** What names the caller's own object or class, and its parent, in each language: elsewhere the same word is a variable. */
const OWN: Partial<Record<SupportedLanguage, readonly string[]>> = { csharp: ["this"], java: ["this"], php: ["$this", "self", "static"], ruby: ["self"] };
const PARENT: Partial<Record<SupportedLanguage, string>> = { csharp: "base", java: "super", php: "parent" };
/** The field that holds what a call is made on, by the node that holds the name. */
const ON: Record<string, string> = {
  member_access_expression: "expression",
  method_invocation: "object",
  member_call_expression: "object",
  nullsafe_member_call_expression: "object",
  scoped_call_expression: "scope",
  call: "receiver",
};
/** The body of an object made on the spot (`new X() { ... }`, `new class { ... }`), and what holds it. */
const ANONYMOUS = new Set(["object_creation_expression", "anonymous_class"]);
const ANONYMOUS_BODY = new Set(["class_body", "declaration_list"]);
/** What puts methods into a class from elsewhere: PHP's `use T;`, Ruby's `include`, `extend` and `prepend`. */
const MIXES = /^(?:include|extend|prepend)$/;
const DECLARES = ["variable_declarator", "parameter", "formal_parameter", "property_declaration", "foreach_statement", "enhanced_for_statement"];

/** The plain name of a class as written, type arguments aside (`Z` for `Z<T>`), or `null` for a qualified one (`N.Z`). */
function plainName(written: string): string | null {
  return /^([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:[<(].*)?$/su.exec(written)?.[1] ?? null;
}

interface Parents {
  /** The class it extends: its name, `null` when it is written in a way that names no class of this file. */
  extended?: string | null;
  /** Interfaces whose methods with a body it has (Java). */
  interfaces: string[];
  /** Methods come from a trait or module, before or after its own. */
  mixed: boolean;
}

function parentsOf(language: SupportedLanguage, cls: Parser.SyntaxNode, isInterface: (name: string) => boolean): Parents {
  const child = (type: string): Parser.SyntaxNode | undefined => cls.namedChildren.find((c) => c.type === type);
  const body = cls.childForFieldName("body")?.namedChildren ?? [];
  if (language === "csharp") {
    // the class comes first in the list, and only the custom of the `I` tells an interface of another file
    const first = child("base_list")?.namedChildren[0]?.text;
    if (first === undefined) return { interfaces: [], mixed: false };
    const name = plainName(first);
    const interfaceName = name ?? /([\p{L}_][\p{L}\p{N}_]*)\s*(?:<.*)?$/su.exec(first)?.[1] ?? "";
    if (name !== null && isInterface(name)) return { interfaces: [], mixed: false };
    return /^I\p{Lu}/u.test(interfaceName) ? { interfaces: [], mixed: false } : { extended: name, interfaces: [], mixed: false };
  }
  const clause = language === "php" ? child("base_clause") : cls.childForFieldName("superclass");
  const written = clause?.namedChildren[0]?.text;
  const listed = language === "java" ? (cls.childForFieldName("interfaces") ?? child("extends_interfaces"))?.namedChildren[0]?.namedChildren ?? [] : [];
  return {
    ...(written !== undefined ? { extended: plainName(written) } : {}),
    interfaces: listed.map((n) => plainName(n.text)).filter((n) => n !== null),
    mixed: language === "php" ? body.some((n) => n.type === "use_declaration") : language === "ruby" && body.some((n) => n.type === "call" && MIXES.test(n.childForFieldName("method")?.text ?? "")),
  };
}

/** What the name is called on; `null` when it is no plain call on one thing. */
function receiverText(name: Parser.SyntaxNode): string | undefined | null {
  const holder = name.parent;
  if (!holder) return undefined;
  // `this::save` as an argument
  if (holder.type === "method_reference") return holder.firstChild?.text ?? null;
  // PHP's `$save`: a variable, which is no function's name
  if (holder.type === "variable_name") return null;
  const field = ON[holder.type];
  const on = field === undefined ? null : holder.childForFieldName(field);
  if (on === null || on.id === name.id) return undefined;
  // `A.super.save()`
  return on.type !== "super" && holder.children.some((c) => c.type === "super") ? null : on.text;
}

/** The nearest object made on the spot whose body holds `at`, inside `cls`. */
function anonymousAround(at: Parser.SyntaxNode, cls: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  for (let inner = at, n = at.parent; n && n.id !== cls.id; inner = n, n = n.parent) if (ANONYMOUS.has(n.type) && ANONYMOUS_BODY.has(inner.type)) return n;
  return undefined;
}

/** True for a function that a name alone calls: PHP's and Ruby's, declared in no class. */
function isFree(language: SupportedLanguage, fn: QualifiedFunction): boolean {
  return fn.owner === undefined && fn.node.type === (language === "php" ? "function_definition" : language === "ruby" ? "method" : "");
}

/** Whether a call has nothing before the name, in a language where that says something of a call into another file. */
export function isBareCall(language: SupportedLanguage, call: CallSiteCapture): boolean {
  return (language === "php" || language === "ruby") && call.nameNode !== undefined && receiverText(call.nameNode) === undefined;
}

export function sameNamed(language: SupportedLanguage, functions: readonly QualifiedFunction[], classes: readonly QualifiedClass[]): SameNamed {
  if (!LANGUAGES.has(language) || classes.length < 1) return NONE;
  const byName = new Map<string, Set<string>>();
  for (const fn of functions) {
    // Ruby has no declaration without a body, and gives an empty one no node
    if (fn.nested || (language !== "ruby" && !fn.node.childForFieldName("body"))) continue;
    const ids = byName.get(fn.name) ?? new Set();
    byName.set(fn.name, ids.add(fn.id));
  }
  const names = [...byName].filter(([, ids]) => ids.size >= 2);
  if (names.length === 0) return NONE;

  const shared = new Set(names.map(([name]) => name));
  const pathOf = new Map(classes.map((c) => [c.node.id, c.path]));
  const methods = new Map<string, Map<string, string>>();
  const free = new Map<string, string>();
  for (const fn of functions) {
    if (fn.nested || !shared.has(fn.name)) continue;
    if (isFree(language, fn)) free.set(fn.name, fn.id);
    const owner = fn.owner && pathOf.get(fn.owner.id);
    // a method of `Object o = new Z() { ... }` carries the id of the class around it and is not that class's
    if (owner === undefined || anonymousAround(fn.node, fn.owner!)) continue;
    methods.set(owner, (methods.get(owner) ?? new Map<string, string>()).set(fn.name, fn.id));
  }
  // The classes of the file by their own name; a name two of them have says neither.
  const named = new Map<string, string | null>();
  for (const c of classes) named.set(c.name, named.has(c.name) && named.get(c.name) !== c.path ? null : c.path);
  const interfaceNames = new Set(classes.filter((c) => c.node.type === "interface_declaration").map((c) => c.name));
  const parents = new Map<string, Parents[]>();
  for (const c of classes) parents.set(c.path, [...(parents.get(c.path) ?? []), parentsOf(language, c.node, (n) => interfaceNames.has(n))]);

  // Each of these answers with a function, with `null` (something else can have it: stop) or `undefined` (it has none).
  const inClass = (path: string, name: string, seen: ReadonlySet<string> = new Set()): SameNamedTarget => {
    if (seen.has(path)) return undefined;
    const own = methods.get(path)?.get(name);
    // Ruby's `prepend` comes before the class's own
    if (own !== undefined) return language === "ruby" && parents.get(path)?.some((p) => p.mixed) ? null : own;
    return above(path, name, new Set([...seen, path]));
  };
  const above = (path: string, name: string, seen: ReadonlySet<string> = new Set([path])): SameNamedTarget => {
    const all = parents.get(path) ?? [];
    if (all.some((p) => p.mixed)) return null;
    for (const { extended } of all) {
      if (extended === undefined) continue;
      const cls = extended === null ? undefined : named.get(extended);
      const found = cls ? inClass(cls, name, seen) : null;
      if (found !== undefined) return found;
    }
    for (const i of all.flatMap((p) => p.interfaces)) {
      const cls = named.get(i);
      const found = cls ? inClass(cls, name, seen) : undefined;
      if (found !== undefined) return found;
    }
    return undefined;
  };
  /** The classes around a call, the innermost first. */
  const around = (at: Parser.SyntaxNode): QualifiedClass[] => {
    const own = extentOf(at);
    return classes.filter((c) => extentOf(c.node).start <= own.start && own.end <= extentOf(c.node).end).sort((a, b) => extentOf(b.node).start - extentOf(a.node).start);
  };
  let declared: Set<string> | undefined;
  /** C# and Java: a field, a parameter or a variable of the file has the name, so `Repo.Save()` need not be the class. */
  const isVariable = (name: string): boolean => {
    declared ??= new Set(classes[0]!.node.tree.rootNode.descendantsOfType(DECLARES).map((n) => (n.childForFieldName("name") ?? n.childForFieldName("left"))?.text ?? ""));
    return declared.has(name);
  };

  return {
    names: names.map(([name, ids]) => (free.has(name) ? [name, [...ids], free.get(name)!] : [name, [...ids]])),
    target(call) {
      if (!shared.has(call.name)) return undefined;
      const written = call.nameNode ? receiverText(call.nameNode) : undefined;
      if (written === null) return null;
      const scopes = around(call.node);
      const own = scopes[0];
      if (written === undefined) {
        const reach = language === "php" ? [] : language === "ruby" ? scopes.slice(0, 1) : scopes;
        for (const cls of reach) {
          // what the object made on the spot extends is not looked up
          if (anonymousAround(call.node, cls.node)) return null;
          const found = inClass(cls.path, call.name);
          if (found !== undefined) return found;
        }
        return free.get(call.name) ?? null;
      }
      // PHP reads its keywords and class names in any case; only the keywords are followed here
      const on = language === "php" ? written.replace(/^(?:self|static|parent)$/i, (w) => w.toLowerCase()) : written;
      const isOwn = OWN[language]?.includes(on) === true;
      if (isOwn || PARENT[language] === on) {
        if (!own || anonymousAround(call.node, own.node)) return null;
        return (isOwn ? inClass(own.path, call.name) : above(own.path, call.name)) ?? null;
      }
      const cls = named.get(on);
      if (!cls || ((language === "csharp" || language === "java") && isVariable(on))) return null;
      return inClass(cls, call.name) ?? null; // not told: no edge
    },
  };
}
