// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R3)
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * XSPEC-560 R3: a function of a minified file (`*.min.*`) and a function with a one-character name do not take the top
 * places of `explore` and `god-nodes`; they are pushed down and the answer says why, unless the topic is that symbol or
 * that file. Everything here runs the built `egr`.
 */

const src = (...lines: string[]): string => lines.join("\n") + "\n";

/** Ten functions calling `$`: what makes a bundled library's helper the most connected function of a project. */
const MIN_BUNDLE = src("function $(a){return a}", ..."ABCDEFGHIJ".split("").map((l) => `function load${l}(a){return $(a)}`));
const PROJECT = { "js/bootstrap.bundle.min.js": MIN_BUNDLE, "src/pageLoader.js": src("export function pageLoader(list) { return list; }") };

/** Only the one-character rule applies: an ordinary file. */
const ONE_CHAR = {
  "src/helpers.js": src("function t(a){return a}", ..."ABCDEFGHIJ".split("").map((l) => `function load${l}(a){return t(a)}`)),
  "src/pageLoader.js": src("export function pageLoader(list) { return list; }"),
};

/** Only the minified rule applies: a long name, in a minified file. */
const MIN_LONG_NAME = {
  "js/vendor.min.js": src("function shared(a){return a}", ..."ABCDEFGHIJ".split("").map((l) => `function load${l}(a){return shared(a)}`)),
  "src/pageLoader.js": src("export function pageLoader(list) { return list; }"),
};

/** Classes: a minified one and a project's own with a generic name (which is not pushed down as a function would be). */
const CLASSES = {
  "js/widget.min.js": src("class H{render(){return 1}}", "class WidgetPanel{draw(){return 2}}"),
  "src/widget.js": src("export class Config {}", "export class Widget {}"),
};

interface Sym {
  name: string;
  rank: number;
  noise?: string;
}

let projects: EgrProjects;
let bundle: EgrProject;
let oneChar: EgrProject;
let longName: EgrProject;
let classes: EgrProject;

beforeAll(() => {
  projects = egrProjects("egr-xspec560-r3-");
  bundle = projects.indexed(PROJECT);
  oneChar = projects.indexed(ONE_CHAR);
  longName = projects.indexed(MIN_LONG_NAME);
  classes = projects.indexed(CLASSES);
});
afterAll(() => projects.cleanup());

function json<T>(p: EgrProject, ...args: string[]): T {
  const r = p.egr(...args, "--json");
  if (r.status !== 0) throw new Error(`egr ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout) as T;
}
const symbols = (p: EgrProject, topic: string): Sym[] => json<{ symbols: Sym[] }>(p, "explore", topic).symbols;
const at = (s: Sym[], name: string): number => s.findIndex((x) => x.name === name);
const of = (s: Sym[], name: string): Sym => {
  const found = s.find((x) => x.name === name);
  if (!found) throw new Error(`${name} is not in ${s.map((x) => x.name).join(", ")}`);
  return found;
};

describe("XSPEC-560 R3: minified files and one-character names do not take the top places", () => {
  it("R3: explore puts pageLoader above the `$` of a minified bundle and says why `$` is pushed down", () => {
    const s = symbols(bundle, "which pages load");
    expect(at(s, "pageLoader")).toBe(0);
    expect(at(s, "$")).toBeGreaterThan(at(s, "pageLoader"));
    expect(of(s, "$").noise).toBe("minified-file");
    expect(of(s, "loadA").noise).toBe("minified-file");
    expect(of(s, "pageLoader").noise).toBeUndefined();
    const text = bundle.egr("explore", "which pages load").stdout;
    expect(text).toContain("(pushed down: minified-file)");
  });

  it("R3: a one-character name in an ordinary file is pushed down as such", () => {
    const s = symbols(oneChar, "which pages load");
    expect(at(s, "pageLoader")).toBe(0);
    expect(of(s, "t").noise).toBe("single-char-name");
    expect(of(s, "loadA").noise).toBeUndefined();
  });

  it("R3: a longer name in a minified file is pushed down as minified", () => {
    const s = symbols(longName, "which pages load");
    expect(at(s, "pageLoader")).toBe(0);
    expect(of(s, "shared").noise).toBe("minified-file");
  });

  it("R3: a topic that is the minified file pushes nothing of it down", () => {
    for (const topic of ["bootstrap.bundle.min.js", "what is in js/bootstrap.bundle.min.js?", "`bootstrap.bundle.min`"]) {
      const s = symbols(bundle, topic);
      expect(at(s, "$"), topic).toBe(0);
      expect(of(s, "$").noise, topic).toBeUndefined();
      expect(of(s, "loadA").noise, topic).toBeUndefined();
    }
  });

  it("R3: a topic that only shares words with the minified file's path still pushes it down", () => {
    for (const topic of ["js loading", "the bundle that loads", "min bootstrap"]) {
      expect(of(symbols(bundle, topic), "$").noise, topic).toBe("minified-file");
    }
  });

  it("R3: a topic that names the one-character function does not push it down", () => {
    expect(of(symbols(bundle, "what calls $ when pages load"), "$").noise).toBeUndefined();
    expect(of(symbols(oneChar, "callers of t() that load"), "t").noise).toBeUndefined();
    expect(of(symbols(oneChar, "which t load"), "t").noise).toBeUndefined();
    // Another function of the same file is not the one asked about.
    expect(of(symbols(bundle, "what calls $ when pages load"), "loadA").noise).toBe("minified-file");
  });

  it("R3: a topic that is a function of a minified file does not push that function down, a sentence with its word does", () => {
    expect(of(symbols(longName, "shared"), "shared").noise).toBeUndefined();
    expect(of(symbols(longName, "`shared` callers"), "shared").noise).toBeUndefined();
    expect(of(symbols(longName, "shared pages"), "shared").noise).toBe("minified-file");
  });

  it("R3: god-nodes pushes down the same two kinds and says why", () => {
    const rows = json<Sym[]>(bundle, "god-nodes", "--limit", "50");
    expect(at(rows, "$")).toBeGreaterThan(at(rows, "pageLoader"));
    expect(of(rows, "$").noise).toBe("minified-file");
    const plain = json<Sym[]>(oneChar, "god-nodes", "--limit", "50");
    expect(at(plain, "t")).toBeGreaterThan(at(plain, "pageLoader"));
    expect(of(plain, "t").noise).toBe("single-char-name");
  });

  it("R3: a class of a minified file is listed after the project's classes and marked, in explore and god-nodes", () => {
    const s = symbols(classes, "widget");
    expect(of(s, "WidgetPanel").noise).toBe("minified-file");
    // `H` is matched by the file's path only, like `Config`: pushed down, it takes no class place from the project's.
    expect(at(s, "Config")).toBeGreaterThanOrEqual(0);
    expect(at(s, "H")).toBe(-1);
    expect(of(s, "Widget").noise).toBeUndefined();
    expect(at(s, "Widget")).toBeLessThan(at(s, "WidgetPanel"));
    const rows = json<Sym[]>(classes, "god-nodes", "--limit", "50");
    expect(of(rows, "WidgetPanel").noise).toBe("minified-file");
    expect(of(rows, "H").noise).toBe("minified-file");
    expect(of(rows, "Config").noise).toBeUndefined();
    expect(of(rows, "Widget").noise).toBeUndefined();
  });
});
