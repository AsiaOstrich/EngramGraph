// SPDX-License-Identifier: MIT
/** Issue #7, the two parts that are not "recognise the layout": the hint for a Spec Kit project, and Python's output directories. */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

let built: BuiltEgr;
let work: string;

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-issue7-"));
}, 120_000);
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
  built?.cleanup();
});

function project(name: string, files: Record<string, string>): { dir: string; index: (...args: string[]) => string } {
  const dir = join(work, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const env = { ...process.env, ENGRAM_DB: join(work, `${name}.db`) };
  return {
    dir,
    index(...args) {
      const r = runEgr(built.cli, ["index", ".", ...args], { cwd: dir, env });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    },
  };
}

describe("issue #7", () => {
  it("names a Spec Kit spec of the project and the front-matter for it, and that front-matter makes it a spec", () => {
    const p = project("kit", {
      "specs/001-time-finder/spec.md": "# Feature Specification: Time finder\n",
      "specs/001-time-finder/plan.md": "# Implementation Plan\n",
      "specs/012-export/spec.md": "# Feature Specification: Export\n",
    });
    const before = p.index("--docs");
    expect(before).toMatch(/^knowledge: 0 specs/m);
    expect(before).toMatch(/hint: 2 of them are GitHub Spec Kit specs/);
    // The front-matter is shown as the three lines it is, each on its own line, so that it can be copied as it stands.
    const told = /To index (\S+) as a spec, put these three lines at the very top of that file:\n---\n(id: SPEC-001)\n---\n/.exec(before);
    expect(told, before).not.toBeNull();
    expect(told?.[1]).toMatch(/specs\/001-time-finder\/spec\.md$/);

    const file = join(p.dir, "specs/001-time-finder/spec.md"); // do what the hint says
    writeFileSync(file, `---\n${told![2]}\n---\n${readFileSync(file, "utf8")}`);
    const after = p.index("--docs");
    expect(after).toMatch(/^knowledge: 1 specs/m);
    expect(after).toMatch(/hint: 1 of them is a GitHub Spec Kit spec /);
  });

  it("says nothing about Spec Kit to a project that does not use it", () => {
    const p = project("plain", { "docs/guide.md": "# Guide\n", "docs/2026-plan/notes.md": "# Notes\n" });
    const out = p.index("--docs");
    expect(out).toContain("were not recognised as a spec or decision");
    expect(out).not.toContain("Spec Kit");
  });

  it("leaves out what Python tools write, the JavaScript file of the coverage report included", () => {
    const py = "def own():\n    return 1\n";
    const p = project("py", {
      "app.py": py,
      "htmlcov/coverage_html.js": "function coverageOwn() { return 1; }\n",
      ".mypy_cache/x.py": py,
      ".pytest_cache/x.py": py,
      ".ruff_cache/x.py": py,
    });
    expect(p.index()).toMatch(/^code: 1 files, 1 functions/m);
  });
});
