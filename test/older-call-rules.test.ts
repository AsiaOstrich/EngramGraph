// SPDX-License-Identifier: MIT
// A graph indexed before calls went by the receiver's class still answers, with other functions. Nothing in the answer
// shows it, so the commands that open the graph and `egr doctor` say it, with the command to run. Through the built CLI.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

let built: BuiltEgr;
beforeAll(() => {
  built = buildEgr();
});
const made: string[] = [];
afterAll(() => {
  built?.cleanup();
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const PY = "def alpha():\n    return 1\n\ndef beta():\n    return alpha()\n";

interface Env { proj: string; db: string; manifest: string; cwd: string }

function egr(env: Env, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (/^(ENGRAM|EGR)_/.test(k)) delete clean[k];
  const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", cwd: env.cwd, env: { ...clean, ENGRAM_DB: env.db }, timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Index `files`, then write `rules` as the record of the rules in the manifest, or take it out, as an egr before 0.19 left it. */
function olderGraph(files: Record<string, string>, args: string[] = [], rules?: number): Env {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-older-")));
  made.push(cwd);
  const env: Env = { cwd, proj: join(cwd, "my proj"), db: join(cwd, "graph.db"), manifest: join(cwd, "graph.parse-manifest.json") };
  mkdirSync(env.proj);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(env.proj, file), text);
  const r = egr(env, ["index", env.proj, ...args]);
  expect(r.status, r.stderr).toBe(0);
  expect(egr(env, ["callers", "alpha"]).stderr).not.toContain("older egr");
  const m = JSON.parse(readFileSync(env.manifest, "utf8")) as { runs: Record<string, { callRules?: number }> };
  expect(m.runs[env.proj]!.callRules).toBe(2);
  if (rules === undefined) delete m.runs[env.proj]!.callRules;
  else m.runs[env.proj]!.callRules = rules;
  writeFileSync(env.manifest, JSON.stringify(m));
  return env;
}

describe("a graph indexed under older call rules", () => {
  it("callers warns on stderr with the command, doctor lists it, and running the command clears both [older-call-rules]", () => {
    const env = olderGraph({ "a.py": PY }, ["--exclude", "gen/**"]);
    const q = egr(env, ["callers", "alpha", "--json"]);
    expect(q.status).toBe(0);
    expect(q.stderr).toContain("indexed by an older egr");
    expect(q.stderr).toMatch(/egr index ['"].*my proj['"] --exclude ['"]gen\/\*\*['"]/); // quoted, and the exclusion kept
    expect(JSON.parse(q.stdout)).toBeInstanceOf(Array);

    const d = JSON.parse(egr(env, ["doctor", "--json"]).stdout) as { problems: Array<{ kind: string; roots?: string[] }> };
    expect(d.problems.filter((p) => p.kind === "graph-older-call-rules")).toMatchObject([{ roots: [env.proj] }]);
    const text = egr(env, ["doctor"]);
    expect(text.status).toBe(0);
    expect(text.stdout).toContain("indexed by an older egr");
    expect(text.stdout).not.toContain("undefined");

    expect(egr(env, ["index", env.proj, "--exclude", "gen/**"]).status).toBe(0);
    expect(egr(env, ["callers", "alpha"]).stderr).not.toContain("older egr");
    expect(egr(env, ["doctor"]).stdout).not.toContain("indexed by an older egr");
  });

  it("says nothing about a graph with no file the rules are about [older-call-rules-other-language]", () => {
    const env = olderGraph({ "a.go": "package a\n\nfunc alpha() int { return 1 }\n" });
    expect(egr(env, ["callers", "alpha"]).stderr).not.toContain("older egr");
  });

  it("a graph of 0.19 (rules 1): said for TypeScript and for two languages [older-call-rules-1]", () => {
    const ts = olderGraph({ "a.ts": "export function alpha() {}\n" }, [], 1);
    expect(egr(ts, ["callers", "alpha"]).stderr).toContain("indexed by an older egr");
    const two = olderGraph({ "a.py": PY, "a.go": "package a\n\nfunc gamma() int { return 1 }\n" }, [], 1);
    expect(egr(two, ["callers", "alpha"]).stderr).toContain("indexed by an older egr");
  });

  it("a Python-only graph of 0.19: said too, and calls not linked are still counted [older-call-rules-1-python]", () => {
    const env = olderGraph({ "a.py": PY + "\n\nclass A:\n    def run(self):\n        return 1\n", "b.py": "class B:\n    def run(self):\n        return 2\n", "c.py": "def go(x):\n    return x.run()\n" }, [], 1);
    const r = egr(env, ["callers", "run"]);
    expect(r.stderr).toContain("indexed by an older egr");
    expect(r.stdout).toContain("were not linked to a function");
  });
});
