// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync } from "node:fs";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { egrProjects, type EgrProject, type EgrProjects } from "./helpers/egr-project.js";
import { STATE_VERSION } from "../src/code-graph/incremental.js";
import { extractProject } from "../src/index.js";

/**
 * A receiver typed by a class of the language or of a package, and told to be a class of the project by an `instanceof`
 * or `isinstance` around the call: asked of the built CLI. Every form there is has its case in `fixtures/class-links`
 * (`narrow/*`, `exit/narrow-*`).
 */

let egr: EgrProjects;
beforeAll(() => {
  egr = egrProjects("egr-narrowed-");
});
afterAll(() => egr?.cleanup());

const PROJECT = {
  "src/e.ts": "export class ApiError extends Error { toProblem() { return 1; } }\n",
  "src/store.ts": "export class Store { get() { return 1; } }\n",
  "src/t.ts": `import { ApiError } from "./e";
export function inside(err: Error) { if (err instanceof ApiError) { return err.toProblem(); } }
export function early(err: Error) { if (!(err instanceof ApiError)) return; err.toProblem(); }
export function outside(err: Error) { if (err instanceof ApiError) { log(err); } err.toProblem(); }
export function written(err: Error) { if (err instanceof ApiError) { err = next(err); err.toProblem(); } }
export function builtin(x: Object) { if (x instanceof Map) x.get("a"); }
`,
  "py/e.py": "class HttpError(Exception):\n    def problem(self):\n        return 1\n",
  "py/box.py": "class Box:\n    def pop(self):\n        return 1\n",
  "py/t.py": `from e import HttpError
def py_inside(request, exc: Exception):
    if isinstance(exc, HttpError):
        return exc.problem()
def py_early(exc: Exception):
    if not isinstance(exc, HttpError):
        raise exc
    return exc.problem()
def py_outside(exc: Exception):
    if isinstance(exc, HttpError):
        print(exc)
    return exc.problem()
def py_written(exc: Exception):
    if isinstance(exc, HttpError):
        exc = after(exc)
        return exc.problem()
def py_builtin(x: object, y: Exception):
    if isinstance(y, dict):
        y.pop("a")
`,
};

const NARROWED = ["src/t.ts#early", "src/t.ts#inside"];
const PY_NARROWED = ["py/t.py#py_early", "py/t.py#py_inside"];

const allCallers = (p: EgrProject): Record<string, string[]> => Object.fromEntries(["toProblem", "get", "problem", "pop"].map((m) => [m, p.callers(m)]));
const EXPECTED = { toProblem: NARROWED, get: [], problem: PY_NARROWED, pop: [] };

describe("a receiver narrowed to a class of the project", () => {
  it("is called by the functions whose guard holds at the call, and by no other [narrowed-callers]", () => {
    const p = egr.indexed(PROJECT);
    expect(allCallers(p)).toEqual(EXPECTED);
  });

  it("gives an edge that says it is a match by name [narrowed-confidence]", () => {
    const { fragment } = extractProject(Object.entries(PROJECT).map(([path, source]) => ({ path, source })));
    const edges = fragment.edges.filter((e) => e.label === "CALLS").map((e) => [e.from, e.properties?.confidence]);
    expect(edges.sort()).toEqual([...PY_NARROWED, ...NARROWED].map((from) => [from, 0.4]));
  });

  it("is read again after an upgrade, although its file did not change [state-version-8]", () => {
    const p = egr.indexed(PROJECT);
    // what the version before kept of a call: the type its variable is declared with, and no more
    const statePath = p.db.replace(/\.db$/, "") + ".incremental-state.json";
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { version: number; roots: Record<string, { files: Record<string, { calls?: unknown[][] }> }> };
    expect(state.version).toBe(STATE_VERSION);
    let changed = 0;
    for (const root of Object.values(state.roots)) {
      for (const file of Object.values(root.files)) {
        for (const call of file.calls ?? []) {
          const type = call[4];
          if (typeof type !== "string" || !type.includes("\u0002")) continue;
          call[4] = type.slice(0, type.indexOf("\u0002"));
          changed++;
        }
      }
    }
    expect(changed).toBe(6);
    writeFileSync(statePath, JSON.stringify({ ...state, version: 8 }));
    p.put("src/other.ts", "export const other = 1;\n");
    expect(p.index("--incremental")).toContain(`older egr (state version 8, now ${STATE_VERSION}), so every file is parsed again`);
    expect(allCallers(p)).toEqual(EXPECTED);
  });

  it("stops being one when the class is no longer the project's, in an incremental run as in a rebuild [narrowed-incremental]", () => {
    const p = egr.indexed(PROJECT);
    p.put("src/e.ts", "export { ApiError } from 'somewhere';\nexport class Other { toProblem() { return 1; } }\n");
    p.index("--incremental");
    expect(p.callers("toProblem")).toEqual([]);
    p.put("src/e.ts", PROJECT["src/e.ts"]);
    p.index("--incremental");
    expect(p.callers("toProblem")).toEqual(NARROWED);
  });
});
