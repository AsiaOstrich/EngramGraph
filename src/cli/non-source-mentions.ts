// SPDX-License-Identifier: MIT
// implements XSPEC-545 (R2)
/**
 * XSPEC-545 R2: which changed files that `egr` does not index (documents, notes, images ...) are certain to have
 * nothing to do with any test, so that `egr affected-tests` need not answer "run everything" because of them.
 *
 * ## The rule (decision 893)
 *
 * A changed non-source file is cleared when ALL hold:
 *
 * 1. It looks like a document ({@link isDocumentLike}): a Markdown, reStructuredText, AsciiDoc or text file, an image, or
 *    a licence-like file without an extension (`LICENSE`, `NOTICE`, `AUTHORS` ...). Any other file egr does not index
 *    (a `.sh`, `.sql`, `.css`, `.html`, `.json`, `.yml`, a source file in a language egr does not index ...) can be read
 *    by a program or a test without anyone naming it, so it is not a document and keeps the reason.
 * 2. It is not one of the files that are always refused ({@link isAlwaysRefused}).
 * 3. No test source ({@link isTestSource}) and no source file of the program (a file with an extension egr indexes,
 *    `codeExts`) of the work tree mentions its file name, or the path of the folder it is in (or of a folder above it),
 *    see {@link mentionNeedles}. A program that names a file (`readFileSync("src/prompts/x.txt")`) reads it at run time,
 *    and a test that runs that code never names it, so the program's own text counts like a test's.
 *
 * Everything else keeps `non-source-file`. The rule only ever removes a reason when it is sure; every doubt keeps it:
 * one file that has to be scanned and cannot be read (or is larger than {@link MAX_TEST_SOURCE_BYTES}) counts as
 * mentioning every file, so for that run no file is cleared; a file git lists but the work tree no longer has is
 * skipped; and when the list of files itself cannot be read nothing is cleared.
 *
 * ## Always refused, mentioned or not
 *
 * A file a test or the program reads without naming it in the test: a fixture (a path with `fixture` or `testdata` in
 * it, also `__snapshots__` and `__mocks__`), a translation (a `locale`, `i18n` or `l10n` folder), configuration and
 * dependency and build lists of any language (`package.json`, lock files, `requirements*.txt`, `go.mod`, `Cargo.toml`,
 * `pom.xml`, `*.csproj`, `tsconfig*`, `*.config.*`, `.env*`, `Dockerfile*`, `docker-compose*`, `Makefile`, `CMakeLists.txt`,
 * any dot-file, anything under a dot-folder such as `.github/`), and a file inside a test directory or named like a test
 * (`isTestPath`). Most of these are not documents anyway ({@link isDocumentLike}); the rule is kept for the ones whose
 * name looks like one (`requirements.txt`, `CMakeLists.txt`, a `.md` under `.github/`).
 *
 * ## What "mentions" means, and what it does not cover
 *
 * - Source files of the program are the files git lists whose name ends with one of `codeExts` (the extensions
 *   `egr index` reads; `.d.ts` included), tests or not. Their text is read like a test source's, with the same size limit
 *   and the same "cannot read = mentioned". In a repository whose own source names `README.md` or `CHANGELOG.md` (a
 *   packaging script, a doc generator) those files stay refused: that is the intended, cautious result.
 * - Test sources are the files for which `isTestPath` is true AND whose name ends with one of `codeExts` (a large data
 *   file under `test/` must not switch the whole feature off; a data file there is a fixture, which is refused when it
 *   is the changed file, but is not scanned), and the test configuration (read whatever its extension): `vitest.*`, `jest.*`, `playwright.*`, `cypress.*`, `karma.*`, `ava.*`, `.mocharc*`,
 *   `pytest.ini`, `tox.ini`, `setup.cfg`, `pyproject.toml`, `conftest.py`, `phpunit.xml*`, and `package.json` (of it
 *   only `scripts` and the test tools' own keys, since `"files": ["CHANGELOG.md"]` says nothing about a test).
 * - The files are the ones git lists (tracked, plus untracked that are not ignored), read from the work tree as it is
 *   now, not from the base commit. `node_modules` is not read.
 * - The match is a plain substring, not a path: `a.md` is found inside `data.md`. That can only block more, never less.
 *   The match is on text, not on the meaning of the code: a test that builds the path from pieces
 *   (`join("docs", "gu" + "ide.md")`) is not seen. Case is ignored (a case-insensitive file system), so a mention in a
 *   different case counts as a mention.
 * - Folder names: a folder of one segment (`docs`) is matched as `docs/`, because the bare word is in every test; a
 *   folder of two or more segments (`docs/guide`) is matched as written, so `docs/guide` and `docs/guide/` both count.
 *   Every folder above the file is tried, so a test that names `docs/` mentions `docs/guide/x.md` too. A file at the
 *   top of the repository has no folder: only its file name is tried. A test that reads a folder without naming it
 *   (`readdirSync(join(root, "docs"))`) is not seen; that is the price of not letting a short fragment clear (or
 *   block) everything.
 * - What is NOT covered: a program that builds the path from pieces, or reads a folder without naming it, is not seen;
 *   nor is a file named only in a language egr does not index.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

import { cleanGitEnv } from "../code-graph/incremental.js";
import { toPosixPath } from "../code-graph/path-utils.js";
import { isTestPath } from "../code-graph/test-path.js";

/** A test source or program source larger than this is not read and counts as mentioning every file (when in doubt it blocks). */
export const MAX_TEST_SOURCE_BYTES = 4 * 1024 * 1024;

/** Files of the test tools' configuration that are not under a test directory. Matched on the file name. */
const TEST_CONFIG_NAMES: readonly RegExp[] = [
  /^(?:vitest|jest|playwright|cypress|karma|ava)\./i,
  /^\.mocharc/i,
  /^(?:pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|conftest\.py|mocha\.opts)$/i,
  /^phpunit\.xml/i,
];

/** The keys of `package.json` that configure running tests. The rest of the file says nothing about a test. */
const PACKAGE_TEST_KEYS: readonly string[] = ["scripts", "jest", "vitest", "mocha", "ava", "c8", "nyc", "lint-staged", "husky"];

/**
 * A test source: a source file (`codeExts`) in a test place (`isTestPath`), or the configuration of a test tool
 * (`package.json` included, whatever its extension). Other files under `test/` (data, large fixtures) are not scanned.
 */
export function isTestSource(file: string, codeExts: readonly string[] = []): boolean {
  const p = toPosixPath(file);
  const name = basename(p);
  return (isTestPath(p) && codeExts.some((e) => p.endsWith(e))) || name === "package.json" || TEST_CONFIG_NAMES.some((re) => re.test(name));
}

/** The extensions of the files a change may be let through for: documents and images (lower case, with the dot). */
export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md", ".mdx", ".markdown", ".rst", ".adoc", ".txt",
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico",
]);

/** File names without an extension that are documents (`LICENSE`, `LICENSE-MIT`, `NOTICE`, `AUTHORS`, `CODEOWNERS` ...). */
const DOCUMENT_NAMES: RegExp = /^(?:licen[cs]e|notice|authors|contributors|codeowners|copying|readme|changelog|changes|history)(?:[-_][^/.]*)?$/i;

/** Whether a file looks like a document (see {@link DOCUMENT_EXTENSIONS}): only such a file may be let through. */
export function isDocumentLike(file: string): boolean {
  const name = basename(toPosixPath(file));
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return DOCUMENT_NAMES.test(name);
  return DOCUMENT_EXTENSIONS.has(name.slice(dot).toLowerCase());
}

/** Names of the dependency lists and build files that are always refused (matched on the whole file name, lower case). */
const ALWAYS_REFUSED_NAMES: ReadonlySet<string> = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "pnpm-workspace.yaml", "bun.lock", "bun.lockb",
  "cargo.toml", "cargo.lock", "go.mod", "go.sum", "gemfile", "gemfile.lock", "composer.json", "composer.lock", "pipfile", "pipfile.lock",
  "poetry.lock", "pyproject.toml", "setup.cfg", "setup.py", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "makefile",
  "pytest.ini", "tox.ini", "conftest.py", "cmakelists.txt", "go.work", "package.swift", "mix.exs", "build.sbt", "project.clj", "mocha.opts",
]);

/**
 * Whether a changed non-source file keeps `non-source-file` whether or not a test names it. It errs towards refusing: a
 * file that might be read as data, configuration or a dependency list is refused.
 */
export function isAlwaysRefused(file: string): boolean {
  const p = toPosixPath(file);
  const lower = p.toLowerCase();
  const segments = lower.split("/");
  const name = segments[segments.length - 1] ?? "";
  if (isTestPath(p)) return true; // in a test directory, or named like a test
  if (lower.includes("fixture") || lower.includes("testdata") || lower.includes("__snapshots__") || lower.includes("__mocks__")) return true;
  if (segments.slice(0, -1).some((s) => s.includes("locale") || s.includes("i18n") || s.includes("l10n"))) return true;
  if (segments.some((s) => s.startsWith("."))) return true; // .env*, .github/, .husky/, .eslintrc, .gitignore ...
  if (ALWAYS_REFUSED_NAMES.has(name)) return true;
  if (/^(?:tsconfig|jsconfig)[^/]*\.json$/.test(name) || /\.config\.[^/.]+$/.test(name) || /^dockerfile/.test(name) || /^docker-compose/.test(name)) return true;
  if (/^(?:requirements|constraints)[^/]*\.txt$/.test(name) || /\.(?:csproj|sln|gradle)$/.test(name)) return true;
  return false;
}

/**
 * The strings whose presence in a test source means the test mentions `file` (a repository-relative path, `/`-separated):
 * the file name, then each folder path above it (see the module comment), lower case, both separators.
 */
export function mentionNeedles(file: string): string[] {
  const parts = toPosixPath(file).toLowerCase().split("/");
  const needles = [parts[parts.length - 1] ?? ""];
  for (let n = 1; n < parts.length; n++) {
    const folder = parts.slice(0, n).join("/");
    needles.push(n === 1 ? `${folder}/` : folder);
  }
  const both = needles.flatMap((s) => (s.includes("/") ? [s, s.replaceAll("/", "\\")] : [s]));
  return [...new Set(both)].filter((s) => s.length > 0);
}

/** `package.json` reduced to the parts that configure a test; the whole text when it is not JSON. */
function packageTestPart(text: string): string {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return JSON.stringify(Object.fromEntries(PACKAGE_TEST_KEYS.filter((k) => k in parsed).map((k) => [k, parsed[k]])));
  } catch {
    return text;
  }
}

/**
 * The text of one test source, lower case. `undefined` = the file is gone (listed by git but deleted in the work tree, or
 * not a regular file: nothing to read). `null` = it could not be read or is too large: it counts as mentioning anything.
 */
function readTestSource(abs: string, name: string): string | undefined | null {
  try {
    const st = statSync(abs);
    if (!st.isFile()) return undefined;
    if (st.size > MAX_TEST_SOURCE_BYTES) return null;
    const text = readFileSync(abs, "utf8");
    return (name === "package.json" ? packageTestPart(text) : text).toLowerCase();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
  }
}

/** The files git lists under `top` (tracked and untracked-not-ignored), `/`-separated. `null` when git cannot say. */
function listWorkTreeFiles(top: string): string[] | null {
  const r = spawnSync("git", ["-C", top, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    env: cleanGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0 || r.error) return null;
  return r.stdout.split("\0").filter((f) => f.length > 0).map(toPosixPath);
}

/**
 * Of the changed non-source files (`changed`, relative to the work tree's top `top`), the ones that may stop counting as
 * a reason: document-like, not always refused, and mentioned by no test source and no source file of the program
 * (`codeExts`). The result is a subset of `changed`; with any doubt it is smaller, never larger.
 */
export function clearableNonSourceFiles(top: string, changed: readonly string[], codeExts: readonly string[] = []): Set<string> {
  // The rule "a file that any test or program source mentions keeps the reason" is the loop below; the rule "only a
  // document may be let through" is `isDocumentLike` and "some files are refused whether or not they are mentioned" is
  // `isAlwaysRefused`, both in the filter on the next line. Each is one place, so each can be cut alone.
  const pending = new Map(changed.filter((f) => isDocumentLike(f) && !isAlwaysRefused(f)).map((f) => [f, mentionNeedles(f)]));
  if (pending.size === 0) return new Set();
  const files = listWorkTreeFiles(top);
  if (files === null) return new Set(); // cannot list the tests: clear nothing
  for (const rel of files) {
    if (pending.size === 0) break;
    const isProgramSource = codeExts.some((e) => rel.endsWith(e)); // the program's own text names the files it reads (XSPEC-545 R2, decision after review)
    if (!(isTestSource(rel, codeExts) || isProgramSource) || rel.split("/").includes("node_modules")) continue;
    const text = readTestSource(join(top, rel), basename(rel));
    if (text === undefined) continue;
    for (const [file, needles] of pending) if (text === null || needles.some((n) => text.includes(n))) pending.delete(file);
  }
  return new Set(pending.keys());
}
