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

/** Whether a module id (a file path as stored, `/`-separated) is test code. */
export function isTestPath(file: string): boolean {
  const p = toPosixPath(file);
  if (TEST_FILE_PATTERNS.some((re) => re.test(p))) return true;
  const segments = p.split("/").slice(0, -1);
  return segments.some((seg) => TEST_DIR_SEGMENTS.has(seg.toLowerCase()));
}
