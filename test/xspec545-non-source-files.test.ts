// SPDX-License-Identifier: MIT
// implements XSPEC-545 (R2)
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { isAlwaysRefused, isDocumentLike, isTestSource, mentionNeedles, MAX_TEST_SOURCE_BYTES } from "../src/cli/non-source-mentions.js";

/**
 * XSPEC-545 R2: `egr affected-tests` no longer gives `non-source-file` for a changed file that egr does not index when
 * no test source mentions its file name or its folder's path; a file that is mentioned, and the files that are always
 * refused (fixtures, translations, configuration, dependency lists, files in a test directory, dot-files), keep it.
 *
 * The first block drives the BUILT CLI as a child process, one throwaway git repository and graph per test (each runs
 * alone, which is how the evidence checker runs it): commit the base, `egr index`, commit the edit,
 * `egr index --incremental`, then `egr affected-tests HEAD^1 --json` and read back `reasons`, `narrowed` and `--list`.
 * Every file that must keep the reason is picked so that exactly ONE rule refuses it (a fixture outside a test directory
 * for the fixture rule, a locales folder for the translation rule ...), so cutting that rule turns that test red and no
 * other rule hides it. The second block reads the small rules in this process.
 *
 * The fixture: `src/a.ts` (function `check`) and `a.test.ts` (reaches it) are never changed, so any reason in a test
 * comes from the non-source files the test changes.
 */

let built: BuiltEgr;
let work: string;

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  return { ...env, ...extra };
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", env: cleanEnv(), stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

interface Fixture {
  repo: string;
  egr(args: string[]): { status: number | null; stdout: string; stderr: string };
  /** Write the edited files, commit them, and index again: the diff to read is `HEAD^1`. */
  commitEdit(files: Record<string, string>): void;
}

const BASE: Record<string, string> = {
  "src/a.ts": "export function check(n: number): boolean {\n  return n < 3;\n}\n",
  "a.test.ts": 'import { check } from "./src/a";\n\nit("check", () => {\n  check(1);\n});\n',
};

let seq = 0;
/** A fresh repository whose base commit holds BASE plus `files`, indexed. */
function fixture(files: Record<string, string> = {}): Fixture {
  const dir = join(work, `case-${++seq}`);
  const repo = join(dir, "repo");
  const db = join(dir, "graph.db");
  mkdirSync(repo, { recursive: true });
  const write = (files2: Record<string, string>): void => {
    for (const [rel, text] of Object.entries(files2)) {
      mkdirSync(dirname(join(repo, rel)), { recursive: true });
      writeFileSync(join(repo, rel), text);
    }
  };
  write({ ...BASE, ...files });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const egr = (args: string[]): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", env: cleanEnv({ ENGRAM_DB: db }), cwd: repo, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  const index = (): void => {
    const r = egr(["index", repo, "--incremental"]);
    if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
  };
  index();
  return {
    repo,
    egr,
    commitEdit: (edited) => {
      write(edited);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", "edit");
      index();
    },
  };
}

interface Result {
  narrowed: boolean;
  reasons: Array<{ kind: string; file: string; detail: string }>;
  tests: Array<{ file: string; changed: boolean }>;
}
const json = (r: { status: number | null; stdout: string; stderr: string }): Result => {
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Result;
};
const nonSource = (out: Result): string[] => out.reasons.filter((r) => r.kind === "non-source-file").map((r) => r.file).sort();
const ask = (fx: Fixture): Result => json(fx.egr(["affected-tests", "HEAD^1", "--json"]));

/** A test file that says `text` (a comment) and is otherwise inert. */
const mentioning = (text: string): string => `// ${text}\nit("mentions", () => {});\n`;

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-xspec545r2-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("XSPEC-545 R2: egr affected-tests, from the CLI", () => {
  it("XSPEC-545 R2: a changed docs/guide.md and a root NOTES.md that no test mentions give no non-source-file reason, narrowed is true and --list is not ALL", () => {
    const fx = fixture({ "docs/guide.md": "# guide\n", "NOTES.md": "notes\n" });
    fx.commitEdit({ "docs/guide.md": "# guide\nmore\n", "NOTES.md": "notes\nmore\n" });

    const out = ask(fx);
    expect(out.reasons).toEqual([]);
    expect(out.narrowed).toBe(true);
    const l = fx.egr(["affected-tests", "HEAD^1", "--list"]);
    expect(l.status, l.stderr).toBe(0);
    expect(l.stdout).not.toBe("ALL\n");
    expect(l.stdout).toBe("");
  }, 120_000);

  it("XSPEC-545 R2: CHANGELOG.md named by a test keeps non-source-file while docs/guide.md changed in the same commit is let through", () => {
    const fx = fixture({ "docs/guide.md": "# guide\n", "CHANGELOG.md": "# changes\n", "test/docs-sync.test.ts": mentioning("reads CHANGELOG.md and checks it") });
    fx.commitEdit({ "docs/guide.md": "# guide\nmore\n", "CHANGELOG.md": "# changes\nmore\n" });

    const out = ask(fx);
    // Exactly the mentioned file: the other one did not enter the diff by accident, it was let through.
    expect(nonSource(out)).toEqual(["CHANGELOG.md"]);
    expect(out.narrowed).toBe(false);
    expect(fx.egr(["affected-tests", "HEAD^1", "--list"]).stdout).toBe("ALL\n");
  }, 120_000);

  it("XSPEC-545 R2: --list prints exactly ALL and the reason goes to stderr when a mentioned file is among the changed ones", () => {
    const fx = fixture({ "CHANGELOG.md": "# changes\n", "test/docs-sync.test.ts": mentioning("CHANGELOG.md") });
    fx.commitEdit({ "CHANGELOG.md": "# changes\nmore\n" });

    const l = fx.egr(["affected-tests", "HEAD^1", "--list"]);
    expect(l.status, l.stderr).toBe(0);
    expect(l.stdout).toBe("ALL\n");
    expect(l.stderr).toContain("CHANGELOG.md");
  }, 120_000);

  it("XSPEC-545 R2: a fixture outside any test directory keeps non-source-file although no test mentions it", () => {
    const fx = fixture({ "data/fixtures/a.md": "a\n" });
    fx.commitEdit({ "data/fixtures/a.md": "a\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["data/fixtures/a.md"]);
    expect(out.narrowed).toBe(false);
  }, 120_000);

  it("XSPEC-545 R2: a locales file keeps non-source-file although no test mentions it", () => {
    const fx = fixture({ "locales/zh.md": "z\n", "src/i18n/en.txt": "e\n" });
    fx.commitEdit({ "locales/zh.md": "z\nmore\n", "src/i18n/en.txt": "e\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["locales/zh.md", "src/i18n/en.txt"]);
    expect(out.narrowed).toBe(false);
  }, 120_000);

  it("XSPEC-545 R2: configuration, dependency lists and CI files keep non-source-file although no test mentions them", () => {
    // Files whose name looks like a document (so the document rule does not refuse them) but that are configuration or dependency lists.
    const files = { "requirements.txt": "a==1\n", "constraints.txt": "a<2\n", "CMakeLists.txt": "project(x)\n", ".github/PULL_REQUEST_TEMPLATE.md": "t\n" };
    const fx = fixture(files);
    fx.commitEdit(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v + "# edit\n"])));

    const out = ask(fx);
    expect(nonSource(out)).toEqual(Object.keys(files).sort());
    expect(out.narrowed).toBe(false);
  }, 120_000);

  it("XSPEC-545 R2: a file inside a test directory keeps non-source-file although no test mentions it", () => {
    const fx = fixture({ "test/data/x.md": "x\n" });
    fx.commitEdit({ "test/data/x.md": "x\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["test/data/x.md"]);
    expect(out.narrowed).toBe(false);
  }, 120_000);

  it("XSPEC-545 R2: a file named by the test configuration (vitest.config.ts) keeps non-source-file", () => {
    const fx = fixture({ "docs/notes.md": "n\n", "vitest.config.ts": 'export default { test: { exclude: ["docs/notes.md"] } };\n' });
    fx.commitEdit({ "docs/notes.md": "n\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["docs/notes.md"]);
  }, 120_000);

  it("XSPEC-545 R2: a file named in the scripts of package.json keeps non-source-file, one named only under files does not", () => {
    const pkg = JSON.stringify({ name: "x", scripts: { test: "node check.js docs/notes.md" }, files: ["README.md"] }) + "\n";
    const fx = fixture({ "docs/notes.md": "n\n", "README.md": "r\n", "package.json": pkg });
    fx.commitEdit({ "docs/notes.md": "n\nmore\n", "README.md": "r\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["docs/notes.md"]);
  }, 120_000);

  it("XSPEC-545 R2: only the folder named by a test is enough: docs/ keeps docs/guide/intro.md, and docs/guide keeps it too", () => {
    const a = fixture({ "docs/guide/intro.md": "i\n", "test/reads-docs.test.ts": mentioning("walks docs/ for links") });
    a.commitEdit({ "docs/guide/intro.md": "i\nmore\n" });
    expect(nonSource(ask(a))).toEqual(["docs/guide/intro.md"]);

    const b = fixture({ "docs/guide/intro.md": "i\n", "test/reads-guide.test.ts": mentioning("reads docs/guide as a whole") });
    b.commitEdit({ "docs/guide/intro.md": "i\nmore\n" });
    expect(nonSource(ask(b))).toEqual(["docs/guide/intro.md"]);
  }, 180_000);

  it("XSPEC-545 R2: a test that only has the word docs in it, or names another folder, does not keep docs/guide.md", () => {
    const fx = fixture({ "docs/guide.md": "g\n", "test/other.test.ts": mentioning("the docs are fine; see documentation/ and src/docs-tools") });
    fx.commitEdit({ "docs/guide.md": "g\nmore\n" });

    const out = ask(fx);
    expect(out.reasons).toEqual([]);
    expect(out.narrowed).toBe(true);
  }, 120_000);

  it("XSPEC-545 R2: a test source too large to read counts as mentioning the file, so non-source-file stays", () => {
    const fx = fixture({ "docs/guide.md": "g\n", "pytest.ini": "x".repeat(MAX_TEST_SOURCE_BYTES + 1) });
    fx.commitEdit({ "docs/guide.md": "g\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["docs/guide.md"]);
  }, 120_000);

  // Not on Windows either: it has no permission bits, so `chmod 000` leaves the file readable.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("XSPEC-545 R2: a test source that cannot be read counts as mentioning the file, so non-source-file stays", () => {
    const fx = fixture({ "docs/guide.md": "g\n", "pytest.ini": "nothing here\n" });
    fx.commitEdit({ "docs/guide.md": "g\nmore\n" });
    chmodSync(join(fx.repo, "pytest.ini"), 0o000);
    try {
      // The unreadable test configuration may show up as a changed file of its own (refused); docs/guide.md must be kept either way.
      expect(nonSource(ask(fx))).toContain("docs/guide.md");
    } finally {
      chmodSync(join(fx.repo, "pytest.ini"), 0o644);
    }
  }, 120_000);

  it("XSPEC-545 R2: a test file that git lists but the work tree no longer has is skipped, it does not keep every file", () => {
    const fx = fixture({ "docs/guide.md": "g\n", "pytest.ini": "x\n" });
    fx.commitEdit({ "docs/guide.md": "g\nmore\n" });
    rmSync(join(fx.repo, "pytest.ini"));

    const out = ask(fx);
    // The removed test configuration is itself a changed file (refused); docs/guide.md is let through.
    expect(nonSource(out)).toEqual(["pytest.ini"]);
  }, 120_000);

  it("XSPEC-545 R2: a changed file that is not a document (db/migrations/001.sql) keeps non-source-file although nobody mentions it, while docs/guide.md changed with it is let through", () => {
    const fx = fixture({ "db/migrations/001.sql": "create table t (a int);\n", "docs/guide.md": "g\n" });
    fx.commitEdit({ "db/migrations/001.sql": "create table t (a int, b int);\n", "docs/guide.md": "g\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["db/migrations/001.sql"]);
    expect(out.narrowed).toBe(false);
    expect(fx.egr(["affected-tests", "HEAD^1", "--list"]).stdout).toBe("ALL\n");
  }, 120_000);

  it("XSPEC-545 R2: a large data file under test/ (test/fixtures/big.bin, over 4 MiB) is not scanned, so an unmentioned docs/guide.md is still let through", () => {
    const fx = fixture({ "test/fixtures/big.bin": "x".repeat(MAX_TEST_SOURCE_BYTES + 1), "docs/guide.md": "g\n" });
    fx.commitEdit({ "docs/guide.md": "g\nmore\n" });

    const out = ask(fx);
    expect(out.reasons).toEqual([]);
    expect(out.narrowed).toBe(true);
  }, 120_000);

  it("XSPEC-545 R2: a prompt file that a source file of the program names keeps non-source-file although no test mentions it, while docs/guide.md changed with it is let through", () => {
    const a = 'import { readFileSync } from "node:fs";\n\nexport function check(n: number): boolean {\n  return n < readFileSync("assets/prompts/x.txt", "utf8").length;\n}\n';
    const fx = fixture({ "src/a.ts": a, "assets/prompts/x.txt": "p\n", "docs/guide.md": "g\n" });
    fx.commitEdit({ "assets/prompts/x.txt": "p\nmore\n", "docs/guide.md": "g\nmore\n" });

    const out = ask(fx);
    expect(nonSource(out)).toEqual(["assets/prompts/x.txt"]);
    expect(out.narrowed).toBe(false);
    expect(fx.egr(["affected-tests", "HEAD^1", "--list"]).stdout).toBe("ALL\n");
  }, 120_000);
});

describe("XSPEC-545 R2: --help", () => {
  it("XSPEC-545 R2: --help says a file that no test and no source file mentions is no reason", () => {
    const r = spawnSync(process.execPath, [built.cli, "--help"], { encoding: "utf8", env: cleanEnv() });
    expect(r.status, r.stderr).toBe(0);
    const start = r.stdout.indexOf("  affected-tests <git-ref>");
    const rest = r.stdout.slice(start + 3);
    const next = rest.search(/\n {2}[a-z]/);
    const entry = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, " ");
    expect(entry).toMatch(/no test and no source file mentions by name or folder/);
  }, 60_000);
});

describe("XSPEC-545 R2: the small rules", () => {
  it("XSPEC-545 R2: isAlwaysRefused refuses fixtures, translations, configuration, dot-files and test directories, and not a plain document", () => {
    for (const f of ["a/fixtures/x.json", "testdata/x.txt", "src/__snapshots__/a.snap", "locales/zh.json", "docs/i18n/en.md", "package.json", "yarn.lock", "tsconfig.base.json", "vite.config.mjs", ".env", ".github/ci.yml", "Dockerfile", "docker-compose.yml", "test/x.md", "a/__tests__/x.md", "requirements-dev.txt", "Makefile"]) {
      expect(isAlwaysRefused(f), f).toBe(true);
    }
    for (const f of ["docs/guide.md", "CHANGELOG.md", "README.md", "assets/logo.png", "notes.txt", "docs/guide/intro.md"]) {
      expect(isAlwaysRefused(f), f).toBe(false);
    }
  });

  it("XSPEC-545 R2: isDocumentLike takes documents, images and licence-like names, and not scripts, data, styles or source", () => {
    for (const f of ["docs/guide.md", "a/b.MDX", "x.markdown", "x.rst", "x.adoc", "notes.txt", "logo.png", "a.JPG", "a.jpeg", "a.gif", "a.svg", "a.webp", "favicon.ico", "LICENSE", "LICENSE-MIT", "NOTICE", "AUTHORS", "CODEOWNERS", "README", "shim/egr-mcp/LICENSE"]) expect(isDocumentLike(f), f).toBe(true);
    for (const f of ["db/migrations/001.sql", "run.sh", "a.css", "a.html", "a.json", "a.yml", "a.yaml", "a.swift", "a.lua", "scripts/hooks/pre-commit", "a.proto", "a.d.mts", "Dockerfile", "a.bin", "LICENSE.sh"]) expect(isDocumentLike(f), f).toBe(false);
  });

  it("XSPEC-545 R2: mentionNeedles gives the file name and each folder above it, and a single-segment folder only with its slash", () => {
    expect(mentionNeedles("CHANGELOG.md")).toEqual(["changelog.md"]);
    expect(mentionNeedles("docs/guide.md")).toEqual(["guide.md", "docs/", "docs\\"]);
    expect(mentionNeedles("docs/guide/intro.md")).toEqual(["intro.md", "docs/", "docs\\", "docs/guide", "docs\\guide"]);
  });

  it("XSPEC-545 R2: isTestSource takes a file in a test directory and the test tools' configuration, and not source or documents", () => {
    for (const f of ["test/a.ts", "src/a.test.ts", "vitest.config.ts", "jest.config.js", ".mocharc.json", "package.json", "pytest.ini", "sub/package.json", "ava.config.cjs", "mocha.opts", "phpunit.xml.dist"]) expect(isTestSource(f, [".ts", ".js"]), f).toBe(true);
    // A data file under test/ is not scanned (a large fixture must not switch the feature off), nor is source outside a test place.
    for (const f of ["test/a.md", "test/fixtures/big.bin", "test/data.json", "src/a.ts", "docs/guide.md", "README.md", "tsconfig.json"]) expect(isTestSource(f, [".ts", ".js"]), f).toBe(false);
  });
});
