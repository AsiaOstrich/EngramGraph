// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { NoLinkReason } from "../src/code-graph/class-resolve.js";
import { extractProject } from "../src/index.js";

/**
 * Every case of `fixtures/class-links` against what the published egr 0.18.0 gave for it: no right call may be lost,
 * and no wrong one may be new. See the README beside the cases.
 */

interface Case {
  case: string;
  files: Record<string, string>;
  want: string[];
  /** The `exit/*` cases: how many calls are left without an edge, by the reason given for it. */
  notLinked?: Partial<Record<NoLinkReason, number>>;
  note?: string;
}

const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/class-links/${name}`, import.meta.url), "utf8")) as T;
const cases = read<Case[]>("cases.json");
const before = read<Record<string, string[]>>("golden-0.18.0.json");

/** Cases that lose a right edge of 0.18.0, and why. The list may only get shorter: a case is added by whoever decides on the rule. */
const KNOWN_LOSSES: Record<string, string> = {
  "c1/function-cb-thisarg": "two methods of the name in the file, and nothing says which: the last one is no longer taken",
  "c2/reassign": "two methods of the name in the file, and nothing says which: the last one is no longer taken",
  "d6/L5": "two methods of the name in the file, and nothing says which: the last one is no longer taken",
  "c6/py-ns-pkg-root-above": "Python: the import names a package that stands above the index root, so it looks like somebody else's",
  "d2/Function": "`Function` is a class of the language",
  "d2/Protocol-ext": "Python: a type from a module outside the project, here a protocol a class of the project happens to meet",
  "d2/Mock": "Python: an object of a class from outside the project (`MagicMock`)",
  "d2/ReturnType": "`ReturnType<typeof f>` is not read, and a call on it is not matched by name",
  "d2/Awaited": "`Awaited<ReturnType<typeof f>>`: the same, inside `Awaited`",
  "d2/f-ReturnType": "`ReturnType<typeof f>` is not read, and a call on it is not matched by name",
  // ways to say of a receiver typed `Error` that it is a class of the project which are not read (`narrowing.ts`)
  "narrow/lost-type-predicate": "a function that is the guard (`e is ApiError`): what it says stands in its own declaration, mostly in another file",
  "narrow/lost-assert-call": "`assert(e instanceof ApiError)`: a call that only returns when it holds, which nothing in the call says",
  "narrow/lost-py-assert-is-instance": "`self.assertIsInstance(e, ApiError)`: the same in Python",
  "narrow/lost-saved-condition": "the condition is kept in a variable first",
  "narrow/lost-assigned": "no guard says it but `e = new ApiError()` below one: the variable keeps the class it is declared with",
  "narrow/lost-switch-true": "`switch (true) { case e instanceof ApiError: ... }`",
  "narrow/lost-py-match": "`match e: case ApiError():`",
};

/** Cases with a wrong edge that 0.18.0 did not have, and why. The same goes for this list. */
const KNOWN_NEW_WRONG: Record<string, string> = {
  "c4/pkg-same-name": "`import { Client } from \"pg\"` where the project has one class `Client`: package.json is not read, so a package from outside looks like one of the workspace",
};

/** All wrong edges of all cases together; 0.18.0 has far more. It may only go down. */
const WRONG_EDGES = 23;

/** Every reason there is; the type makes a new one fail to compile until it is here. */
const REASONS: Record<NoLinkReason, true> = {
  "outside-module": true,
  "language-class": true,
  "package-name": true,
  "return-type": true,
  "outside-parent": true,
  "some-definitions": true,
  "super-unread": true,
  "open-parent-none": true,
  "open-parent-several": true,
  "open-parent-local": true,
};

const extracted = (files: Record<string, string>): { edges: string[]; notLinked: Partial<Record<NoLinkReason, number>> } => {
  const { fragment, notLinked } = extractProject(Object.entries(files).map(([path, source]) => ({ path, source })));
  return { edges: fragment.edges.filter((e) => e.label === "CALLS").map((e) => `${e.from}->${e.to}`), notLinked };
};

describe("the cases of the class-links corpus", () => {
  it("are all there, each with what 0.18.0 gave for it [corpus-complete]", () => {
    expect(cases.length).toBeGreaterThanOrEqual(402);
    expect(new Set(cases.map((c) => c.case)).size).toBe(cases.length);
    expect(Object.keys(before).sort()).toEqual(cases.map((c) => c.case).sort());
    for (const name of [...Object.keys(KNOWN_LOSSES), ...Object.keys(KNOWN_NEW_WRONG)]) expect(Object.keys(before)).toContain(name);
  });

  it.each(cases)("$case: keeps the right calls 0.18.0 had, and adds no wrong one", ({ case: name, files, want, notLinked }) => {
    const now = extracted(files).edges;
    if (name.startsWith("exit/")) {
      // written for one rule each: exact, also where 0.18.0 was wrong
      expect([...now].sort()).toEqual([...want].sort());
      expect(extracted(files).notLinked).toEqual(notLinked);
    }
    const lost = want.filter((e) => before[name]!.includes(e) && !now.includes(e));
    const newWrong = now.filter((e) => !want.includes(e) && !before[name]!.includes(e));
    if (KNOWN_NEW_WRONG[name] === undefined) expect(newWrong, "wrong edges 0.18.0 did not have").toEqual([]);
    else expect(newWrong, `nothing is wrong any more: take ${name} off KNOWN_NEW_WRONG`).not.toEqual([]);
    if (KNOWN_LOSSES[name] === undefined) expect(lost, "right edges of 0.18.0 that are gone").toEqual([]);
    else expect(lost, `nothing is lost any more: take ${name} off KNOWN_LOSSES`).not.toEqual([]);
  });

  it("have no more wrong edges together than they had [corpus-wrong-edges]", () => {
    const wrong = cases.flatMap(({ case: name, files, want }) => extracted(files).edges.filter((e) => !want.includes(e)).map((e) => `${name}: ${e}`));
    expect(wrong.length, wrong.join("\n")).toBe(WRONG_EDGES);
  });

  it("reach every reason there is for leaving a call without an edge [corpus-reasons]", () => {
    const reached = new Set(cases.flatMap(({ files }) => Object.keys(extracted(files).notLinked)));
    expect([...reached].sort()).toEqual(Object.keys(REASONS).sort());
  });
});
