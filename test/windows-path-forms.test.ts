// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * A directory can be reached by a name that is not its real one, and `fs.realpathSync` does not always undo it: on
 * Windows it keeps an 8.3 short name (the temporary folder of a user whose name is longer than eight characters is
 * one), while git answers with the long name. Paths compared without resolving BOTH through the system then do not
 * match, and egr said a changed file was not in the index, or that a file was outside its own repository.
 *
 * Every test runs the built CLI in that situation, reproduced on any system by `helpers/short-names.mjs`: the project
 * is indexed (or named) through `SHORT~1`, and git knows it by its real name.
 */

const PRELOAD = pathToFileURL(join(REPO_ROOT, "test", "helpers", "short-names.mjs")).href;

let built: BuiltEgr;
let work: string;
let alias: string;
let seq = 0;

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-short-")));
  mkdirSync(join(work, "long-directory-name"));
  alias = join(work, "SHORT~1");
  symlinkSync(join(work, "long-directory-name"), alias, "dir");
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

const CALC = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const USE = 'import { add } from "./calc";\nexport function compute(): number {\n  return add(1, 2);\n}\n';
const TEST = 'import { compute } from "../src/use";\nexport function testCompute(): number {\n  return compute();\n}\n';

interface Project {
  /** The same directory by its real name and through the short one. */
  real: string;
  short: string;
  db: string;
  git(...args: string[]): void;
  egr(args: string[], opts?: { cwd?: string; input?: string }): { status: number | null; stdout: string; stderr: string };
}

function env(extra: Record<string, string>): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith("GIT_") || k.startsWith("ENGRAM_") || k.startsWith("CODESAGE_")) delete e[k];
  return { ...e, ...extra };
}

/** A committed project; nothing is indexed yet. `dbDir` puts the graph inside the work tree, named through the short path. */
function project(files: Record<string, string>): Project {
  const name = `p${++seq}`;
  const real = join(work, "long-directory-name", name);
  const short = join(alias, name);
  const db = join(short, "graph.db");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(real, rel, ".."), { recursive: true });
    writeFileSync(join(real, rel), text);
  }
  const git = (...args: string[]): void => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: real, env: env({}), encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("config", "maintenance.auto", "false");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const egr: Project["egr"] = (args, opts = {}) => {
    const r = spawnSync(process.execPath, ["--import", PRELOAD, built.cli, ...args], {
      cwd: opts.cwd ?? real,
      env: env({ ENGRAM_DB: db, EGR_TEST_SHORT_ALIAS: alias }),
      input: opts.input,
      encoding: "utf8",
      timeout: 120_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { real, short, db, git, egr };
}

function ok(r: { status: number | null; stdout: string; stderr: string }): string {
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
  return r.stdout;
}

/** A project with `add` edited since the commit, indexed through the short name. */
function editedAndShortIndexed(): Project {
  const p = project({ "src/calc.ts": CALC, "src/use.ts": USE, "test/calc.test.ts": TEST });
  writeFileSync(join(p.real, "src", "calc.ts"), CALC.replace("a + b", "a + b + 0"));
  ok(p.egr(["index", p.short]));
  return p;
}

describe("a project indexed through a short name, asked about from git's long one", () => {
  it("diff-impact finds the changed function and its caller [short-name-diff-impact]", () => {
    const p = editedAndShortIndexed();
    const out = JSON.parse(ok(p.egr(["diff-impact", "HEAD", "--json"]))) as { functions: Array<{ name: string; file: string; callers: Array<{ name: string }> }> };
    expect(out.functions.map((f) => [f.file, f.name, f.callers.map((c) => c.name)])).toEqual([["src/calc.ts", "add", ["compute"]]]);
  });

  it("affected-tests lists the test, and leaves the graph's own files out [short-name-affected-tests]", () => {
    const p = editedAndShortIndexed();
    const out = JSON.parse(ok(p.egr(["affected-tests", "HEAD", "--json"]))) as { narrowed: boolean; reasons: unknown[]; tests: Array<{ file: string }>; graphFilesIgnored: string[] };
    expect(out.reasons).toEqual([]);
    expect(out.tests.map((t) => t.file)).toEqual(["test/calc.test.ts"]);
    expect(out.graphFilesIgnored).toContain("graph.db");
    expect(out.narrowed).toBe(true);
  });

  it("anchor writes the files asked for by the long name [short-name-anchor-long]", () => {
    const p = project({ "src/calc.ts": CALC, "src/use.ts": USE });
    ok(p.egr(["index", p.short]));
    ok(p.egr(["anchor", p.real]));
    expect(readFileSync(join(p.real, "src", "calc.ts"), "utf8")).toContain("// called-by: compute (src/use.ts)");
  });

  it("anchor writes the files asked for by the short name of a project indexed by its long one [short-name-anchor-short]", () => {
    const p = project({ "src/calc.ts": CALC, "src/use.ts": USE });
    ok(p.egr(["index", p.real]));
    ok(p.egr(["anchor", p.short]));
    expect(readFileSync(join(p.real, "src", "calc.ts"), "utf8")).toContain("// called-by: compute (src/use.ts)");
  });

  it("the edit hook finds a file named by its short path [short-name-hook]", () => {
    const p = project({ "src/calc.ts": CALC, "src/use.ts": USE });
    ok(p.egr(["index", p.real]));
    writeFileSync(join(p.real, "src", "calc.ts"), CALC.replace("a + b", "a + b + 0"));
    const event = { session_id: "s", cwd: p.real, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(p.short, "src", "calc.ts"), old_string: "a + b", new_string: "a + b + 0" } };
    const out = ok(p.egr(["hook", "post-edit"], { input: JSON.stringify(event) }));
    expect(out, "the hook said nothing").not.toBe("");
    expect((JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext).toContain("compute (src/use.ts:2)");
  });

  it("cochange takes a file named by its short path as the file of the repository it is [short-name-cochange]", () => {
    const p = project({ "src/calc.ts": CALC, "src/use.ts": USE });
    writeFileSync(join(p.real, "src", "calc.ts"), CALC + "// 1\n");
    writeFileSync(join(p.real, "src", "use.ts"), USE + "// 1\n");
    p.git("commit", "-qam", "together");
    const out = JSON.parse(ok(p.egr(["cochange", join(p.short, "src", "calc.ts"), "--json"]))) as { file: string; cochanged: Array<{ file: string; count: number }> };
    expect(out.file).toBe("src/calc.ts");
    expect(out.cochanged.map((c) => [c.file, c.count])).toEqual([["src/use.ts", 2]]);
  });

  it("refs check follows a rename in git history for an index root below the repository, named by its short path [short-name-refs-rename]", () => {
    const p = project({ "src/lib/old.ts": CALC, "docs/note.md": "See `lib/old.ts` for the sum.\n" });
    p.git("mv", "src/lib/old.ts", "src/lib/new.ts");
    p.git("commit", "-qm", "rename");
    ok(p.egr(["index", join(p.short, "src")]));
    const out = JSON.parse(ok(p.egr(["refs", "check", join(p.real, "docs"), "--json"]))) as { items: Array<{ raw: string; status: string; location?: string }> };
    expect(out.items.map((i) => [i.raw, i.status, i.location])).toEqual([["lib/old.ts", "moved", "src/lib/new.ts"]]);
  });

  it("a document indexed through the short name and again by the long one is one document [short-name-docs]", () => {
    const p = project({ "adr/ADR-1.md": "---\nid: ADR-1\n---\n# ADR-1\n" });
    ok(p.egr(["index", p.short, "--docs"]));
    const out = JSON.parse(ok(p.egr(["index", p.real, "--docs", "--json"]))) as { knowledge: { conflicts: unknown[] } };
    expect(out.knowledge.conflicts).toEqual([]);
    const other = project({ "adr/ADR-1.md": "---\nid: ADR-1\n---\n# ADR-1\nanother\n" });
    const r = p.egr(["index", other.short, "--docs", "--json"]);
    const conflicts = (JSON.parse(ok(r)) as { knowledge: { conflicts: Array<{ previous: { path: string }; current: { path: string } }> } }).knowledge.conflicts;
    expect(conflicts.map((c) => [c.previous.path, c.current.path])).toEqual([[`${p.real.replaceAll("\\", "/")}/adr/ADR-1.md`, `${other.real.replaceAll("\\", "/")}/adr/ADR-1.md`]]);
  });
});

describe("a graph that holds a document path in the short form, as an earlier egr wrote it", () => {
  it("a document deleted since is taken out, and one of another directory stays [short-name-docs-pruned]", async () => {
    const p = project({ "adr/ADR-1.md": "---\nid: ADR-1\n---\n# ADR-1\n", "adr/ADR-2.md": "---\nid: ADR-2\n---\n# ADR-2\n" });
    const other = project({ "adr/ADR-9.md": "---\nid: ADR-9\n---\n# ADR-9\n" });
    ok(p.egr(["index", p.real, "--docs"]));
    ok(p.egr(["index", other.real, "--docs"]));
    const asOlderEgr = async (id: string, path: string): Promise<void> => {
      const conn = GraphConnection.open(p.db);
      await conn.execute("MATCH (n:Decision {id: $id}) SET n.path = $path", { id, path: path.replaceAll("\\", "/") });
      await conn.close();
    };
    await asOlderEgr("ADR-1", join(p.short, "adr", "ADR-1.md"));
    await asOlderEgr("ADR-9", join(other.short, "adr", "ADR-9.md"));
    rmSync(join(p.real, "adr", "ADR-1.md"));
    ok(p.egr(["index", p.real, "--docs"]));
    const conn = GraphConnection.open(p.db, { readOnly: true });
    const ids = (await conn.query("MATCH (n:Decision) RETURN n.id AS id")).map((x) => String(x.id)).sort();
    await conn.close();
    expect(ids).toEqual(["ADR-2", "ADR-9"]);
  });
});

describe("an index root the manifest holds with backslashes, as Windows writes it", () => {
  it("refs check finds an absolute reference written with forward slashes below it [backslash-root-refs]", () => {
    const p = project({ "src/calc.ts": CALC, "docs/note.md": "See `C:/egr-fixture/repo/src/calc.ts` for the sum.\n" });
    ok(p.egr(["index", p.real]));
    const manifestPath = join(p.real, "graph.parse-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { runs: Record<string, unknown> };
    const [run] = Object.values(manifest.runs);
    manifest.runs = { "C:\\egr-fixture\\repo": run };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const out = JSON.parse(ok(p.egr(["refs", "check", join(p.real, "docs"), "--json"]))) as { items: Array<{ status: string; location?: string }> };
    expect(out.items.map((i) => [i.status, i.location])).toEqual([["present", "src/calc.ts"]]);
  });
});
