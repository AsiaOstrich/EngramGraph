// SPDX-License-Identifier: MIT
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { REPO_ROOT } from "./helpers/build-cli.js";

/**
 * `scripts/check-class-links.mjs` is what says whether a change to the resolution of method calls is safe, so what it
 * lets pass matters. It is run here on two made-up builds of egr whose edges are known to be right or wrong.
 */
let work: string;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "egr-links-check-"));
  mkdirSync(join(work, "proj"));
  writeFileSync(join(work, "proj", "m.py"), "class A:\n    def send(self):\n        return 1\n\n\nclass B:\n    def send(self):\n        return 2\n\n\ndef use():\n    return A().send()\n");
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** `use` calls `A.send`; `A` comes from the file the package names in full, and the package itself is what is checked. */
function packageItself(): string {
  const dir = join(work, "outer", "pkg");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(work, "outer", "__init__.py"), "");
  writeFileSync(join(dir, "__init__.py"), "");
  writeFileSync(join(dir, "base.py"), "class A:\n    def send(self):\n        return 1\n");
  writeFileSync(join(dir, "m.py"), "\n\n\n\n\nclass B:\n    def send(self):\n        return 2\n\nfrom outer.pkg.base import A\ndef use():\n    return A().send()\n");
  return dir;
}

/** A build whose `extractProject` gives the project's functions and these calls of `use`. */
function build(name: string, targets: Array<[string, number]>): string {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  const fn = (id: string, start: number, end: number) => ({ label: "Function", id: `m.py#${id}`, properties: { start_line: start, end_line: end, definition_lines: null } });
  const fragment = {
    nodes: [fn("A.send", 2, 3), fn("B.send", 7, 8), fn("use", 11, 12)],
    edges: targets.map(([to, confidence]) => ({ label: "CALLS", from: "m.py#use", to: `m.py#${to}`, properties: { confidence } })),
  };
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "index.js"), `export const extractProject = () => (${JSON.stringify({ fragment })});\n`);
  return dir;
}

const run = (...args: string[]) => spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-class-links.mjs"), ...args], { encoding: "utf8", cwd: work, timeout: 60_000 });

describe("check-class-links", () => {
  it("--self-test passes [links-self-test]", () => {
    const r = run("--self-test");
    expect(r.stdout + r.stderr).toContain(": ok");
    expect(r.status).toBe(0);
  });

  it("--against fails on a right edge that is gone and on a wrong one that is new, at the lowest confidence too [links-against]", () => {
    const against = (now: Array<[string, number]>, before: Array<[string, number]>) => {
      const r = run(join(work, "proj"), "--dist", build("now", now), "--against", build("before", before), "--json");
      const [result] = JSON.parse(r.stdout) as Array<{ against: Record<"gone" | "added", Record<"right" | "wrong", Array<{ to: string }>>> }>;
      const ids = (xs: Array<{ to: string }>): string[] => xs.map((x) => x.to);
      return { status: r.status, goneRight: ids(result!.against.gone.right), newWrong: ids(result!.against.added.wrong) };
    };
    expect(against([], [["A.send", 0.4]])).toEqual({ status: 1, goneRight: ["m.py#A.send"], newWrong: [] });
    expect(against([["B.send", 0.4]], [])).toEqual({ status: 1, goneRight: [], newWrong: ["m.py#B.send"] });
    expect(against([["A.send", 0.8]], [["B.send", 0.8]])).toEqual({ status: 0, goneRight: [], newWrong: [] });
    // the package named in full by a file of its own: A's `send` is in base.py, so the one of m.py is wrong
    const inside = run(packageItself(), "--dist", build("inside", [["B.send", 0.8]]), "--json");
    expect((JSON.parse(inside.stdout) as Array<{ wrong: Array<{ expected: string[] }> }>)[0]!.wrong.map((w) => w.expected)).toEqual([["base.py:2"]]);
    // what both have is no change
    expect(against([["B.send", 0.4]], [["B.send", 0.4]])).toEqual({ status: 0, goneRight: [], newWrong: [] });
  });
});
