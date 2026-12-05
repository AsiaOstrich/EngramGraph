// SPDX-License-Identifier: MIT
/**
 * Which file is test code, by its path. Lives here (it was in `explore.ts`) so the extractor can ask the same
 * question the readers ask without importing the whole `explore` module (XSPEC-544): the extractor decides whether to
 * give a test file's anonymous callbacks a node, `explore`, `diff-impact` and `affected-tests` decide what counts as
 * a test, and the two must never disagree about the same path.
 */

import { toPosixPath } from "./path-utils.js";

/** Directory names that mark a file as test code (any segment of the path except the file name). */
const TEST_DIR_SEGMENTS: ReadonlySet<string> = new Set(["test", "tests", "__tests__", "__test__", "testdata"]);
/** File-name shapes of test code: `x_test.go`, `x.test.ts`, `x.spec.js`, `test_x.py`, `x_spec.rb`, `XTest.java`, `XTests.cs`. */
const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /_test\.[^/.]+$/,
  /\.(?:test|spec)\.[^/.]+$/,
  /(?:^|\/)test_[^/]+\.py$/,
  /_spec\.rb$/,
  /Tests?\.(?:java|kt|cs|scala)$/,
];

/**
 * .NET source files, where a test project is a folder named `<Project>.UnitTests` (`src/MudBlazor.UnitTests/Mocks/X.cs`,
 * `src/MudBlazor.UnitTests.Shared/Mocks/Y.cs`) and the files inside need not be named like a test (mocks, helpers, test
 * components). The dotted-folder rule below applies to these extensions only: in the other ecosystems a dot in a folder
 * name is not a naming convention for tests (Go `gopkg.in/check.v1`, npm `lodash.test`), so applying it to every file
 * would call product code a test (XSPEC dev-platform #499).
 */
const DOTNET_SOURCE_EXT = /\.(?:cs|fs|fsx|vb|razor|cshtml)$/i;
/**
 * One dot-separated part of a .NET project folder that marks it as a test project. Whole parts only, never "contains
 * Test": `BenchmarkDotNet.TestAdapter` is product code (its parts are `BenchmarkDotNet` and `TestAdapter`).
 */
const DOTNET_TEST_PROJECT_PARTS: ReadonlySet<string> = new Set(["tests", "test", "unittests", "integrationtests", "functionaltests"]);

/** Whether a module id (a file path as stored, `/`-separated) is test code. */
export function isTestPath(file: string): boolean {
  const p = toPosixPath(file);
  if (TEST_FILE_PATTERNS.some((re) => re.test(p))) return true;
  const segments = p.split("/").slice(0, -1);
  if (segments.some((seg) => TEST_DIR_SEGMENTS.has(seg.toLowerCase()))) return true;
  return DOTNET_SOURCE_EXT.test(p) && segments.some((seg) => seg.split(".").some((part) => DOTNET_TEST_PROJECT_PARTS.has(part.toLowerCase())));
}
