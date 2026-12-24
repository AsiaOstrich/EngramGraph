// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";

/**
 * `egr callers` lists the callers the graph holds. Call sites of the same name that the index could not link to a
 * function are not among them, and a list that does not say so reads as complete.
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-unlinked-");
});
afterAll(() => egr?.cleanup());

const note = (n: number, name: string): string =>
  `⚠ ${n} more call site(s) of the name "${name}" were not linked to a function, so their callers are not listed; search the source for the name to find them.`;

const FILES = {
  "store.ts": "export class Store {\n  setState() { return 1; }\n  toString() { return ''; }\n  quiet() { return 1; }\n}\n",
  "use.ts": 'import { Store } from "./store";\nexport function update(s: Store) { s.setState(); s.quiet(); }\n',
  "view.ts": 'import { Component } from "react";\nexport class View extends Component {\n  click() { this.setState({}); this.toString(); }\n  hover() { this.setState({}); }\n}\n',
};

/** What a command prints on the two streams. */
function printed(p: EgrProject, ...args: string[]): { stdout: string; stderr: string } {
  const r = p.egr(...args);
  expect(r.status, r.stderr).toBe(0);
  return { stdout: r.stdout, stderr: r.stderr };
}

describe("egr callers says how many call sites of the name are not in its list", () => {
  it("in the text after the list, on stderr with --json, whose array stays what it was [unlinked-note]", () => {
    const p = egr.indexed(FILES);
    expect(printed(p, "callers", "setState")).toEqual({ stdout: `callers(setState):\n  update (use.ts)\n  ${note(2, "setState")}\n`, stderr: "" });
    // "(none)" is where it matters most
    expect(printed(p, "callers", "toString")).toEqual({ stdout: `callers(toString):\n  (none)\n  ${note(1, "toString")}\n`, stderr: "" });
    const json = printed(p, "callers", "setState", "--json");
    expect(json.stderr).toBe(`egr: ${note(2, "setState")}\n`);
    expect((JSON.parse(json.stdout) as Array<{ id: string }>).map((r) => r.id)).toEqual(["use.ts#update"]);
    expect(printed(p, "callers", "setState", "--file", "store.ts").stdout).toContain(note(2, "setState"));
  });

  it("nothing when every call site of the name is linked, and nothing for callees [unlinked-none]", () => {
    const p = egr.indexed(FILES);
    expect(printed(p, "callers", "quiet")).toEqual({ stdout: "callers(quiet):\n  update (use.ts)\n", stderr: "" });
    expect(printed(p, "callers", "quiet", "--json").stderr).toBe("");
    expect(printed(p, "callees", "setState")).toEqual({ stdout: "callees(setState):\n  (none)\n", stderr: "" });
  });

  it("counts a call outside every function, and not one that has an edge to its own file's function [unlinked-count]", () => {
    const p = egr.indexed({
      "a.py": "class A:\n    def run(self):\n        return 1\n\n\ndef go(x):\n    return x.run()\n",
      "b.py": "class B:\n    def run(self):\n        return 2\n\n    def once(self):\n        return 1\n\n\nB().once()\n",
    });
    // `x.run()` leads to a.py's `run`, though b.py has one too: it is in the list
    expect(printed(p, "callers", "run").stdout).toContain("  go (a.py)");
    expect(printed(p, "callers", "run").stdout).not.toContain("not linked");
    expect(printed(p, "callers", "once").stdout).toBe(`callers(once):\n  (none)\n  ${note(1, "once")}\n`);
  });

  it("not for a graph an older egr indexed, whose record also counts linked calls [unlinked-older]", () => {
    const p = egr.indexed(FILES);
    const doctor = JSON.parse(p.egr("doctor", "--json").stdout) as { graphDb: string };
    const manifest = join(dirname(doctor.graphDb), "g.parse-manifest.json");
    const m = JSON.parse(readFileSync(manifest, "utf8")) as { runs: Record<string, { callRules?: number }> };
    for (const run of Object.values(m.runs)) delete run.callRules;
    writeFileSync(manifest, JSON.stringify(m));
    const r = printed(p, "callers", "setState");
    expect(r.stdout).toBe("callers(setState):\n  update (use.ts)\n");
    expect(r.stderr).toContain("indexed by an older egr");
  });

  it("follows an incremental index [unlinked-incremental]", () => {
    const p = egr.project(FILES);
    p.index("--incremental");
    p.put("view.ts", FILES["view.ts"].replace("  hover() { this.setState({}); }\n", ""));
    p.index("--incremental");
    expect(printed(p, "callers", "setState").stdout).toContain(note(1, "setState"));
    p.remove("view.ts");
    p.index("--incremental");
    expect(printed(p, "callers", "setState").stdout).toBe("callers(setState):\n  update (use.ts)\n");
  });
});
