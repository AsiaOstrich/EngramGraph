// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { extractProject } from "../src/index.js";

/**
 * Every case of `fixtures/class-links` against what the published egr 0.18.0 gave for it: no right call may be lost,
 * and no wrong one may be new. See the README beside the cases.
 */

interface Case {
  case: string;
  files: Record<string, string>;
  want: string[];
  note?: string;
}

const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(`./fixtures/class-links/${name}`, import.meta.url), "utf8")) as T;
const cases = read<Case[]>("cases.json");
const before = read<Record<string, string[]>>("golden-0.18.0.json");

/** Cases that lose a right edge of 0.18.0, and why. This list may only get shorter. */
const KNOWN_LOSSES: Record<string, string> = {
  "c1/function-cb-thisarg": "two methods of the name in the file, and nothing says which: the last one is no longer taken",
  "c2/reassign": "two methods of the name in the file, and nothing says which: the last one is no longer taken",
  "d6/L5": "two methods of the name in the file, and nothing says which: the last one is no longer taken",
  "c6/py-ns-pkg-root-above": "Python: the import names a package that stands above the index root, so it looks like somebody else's",
  "d2/Function": "`Function` is a class of the language",
  "d2/Protocol-ext": "Python: a type from a module outside the project, here a protocol a class of the project happens to meet",
  "d2/Mock": "Python: an object of a class from outside the project (`MagicMock`)",
  "d2/ReturnType": "`ReturnType<typeof f>` is not read, and a call on it is not matched by name",
  "d2/f-ReturnType": "`ReturnType<typeof f>` is not read, and a call on it is not matched by name",
};

const linked = (files: Record<string, string>): string[] =>
  extractProject(Object.entries(files).map(([path, source]) => ({ path, source })))
    .fragment.edges.filter((e) => e.label === "CALLS")
    .map((e) => `${e.from}->${e.to}`);

describe("the cases of the class-links corpus", () => {
  it("are all there, each with what 0.18.0 gave for it [corpus-complete]", () => {
    expect(cases.length).toBeGreaterThanOrEqual(365);
    expect(new Set(cases.map((c) => c.case)).size).toBe(cases.length);
    expect(Object.keys(before).sort()).toEqual(cases.map((c) => c.case).sort());
    for (const name of Object.keys(KNOWN_LOSSES)) expect(Object.keys(before)).toContain(name);
  });

  it.each(cases)("$case: keeps the right calls 0.18.0 had, and adds no wrong one", ({ case: name, files, want }) => {
    const now = linked(files);
    const lost = want.filter((e) => before[name]!.includes(e) && !now.includes(e));
    const newWrong = now.filter((e) => !want.includes(e) && !before[name]!.includes(e));
    expect(newWrong, "wrong edges 0.18.0 did not have").toEqual([]);
    if (KNOWN_LOSSES[name] === undefined) expect(lost, "right edges of 0.18.0 that are gone").toEqual([]);
    else expect(lost, `nothing is lost any more: take ${name} off KNOWN_LOSSES`).not.toEqual([]);
  });
});
