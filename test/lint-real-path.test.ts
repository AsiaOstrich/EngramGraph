// SPDX-License-Identifier: MIT
// The lint rule that keeps `realpathSync` out: on Windows it leaves an 8.3 short name, and no other system shows it.
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const eslint = new ESLint();

/** The messages of the path rule for `code`, linted as if it were `file` (an existing file, so the parser accepts it). */
async function pathProblems(file: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: file });
  const fatal = result!.messages.filter((m) => m.fatal);
  expect(fatal, "the code must parse, or the rule was never asked").toEqual([]);
  return result!.messages.filter((m) => m.ruleId === "no-restricted-syntax").map((m) => m.message);
}

const PLAIN = 'import { realpathSync } from "node:fs";\nexport const a = realpathSync("x");\n';
const ON_FS = 'import * as fs from "node:fs";\nexport const a = fs.realpathSync("x");\n';
const NATIVE = 'import { realpathSync } from "node:fs";\nexport const a = realpathSync.native("x");\n';
const NATIVE_ON_FS = 'import * as fs from "node:fs";\nexport const a = fs.realpathSync.native("x");\n';

describe("lint: one way to resolve a real path", () => {
  it.each(["src/code-graph/query.ts", "test/anchor.test.ts", "scripts/check-prebuilt-arch.mjs"])(
    "refuses realpathSync in %s",
    async (file) => {
      expect(await pathProblems(file, PLAIN)).toEqual([expect.stringContaining("keeps a Windows short name")]);
      expect(await pathProblems(file, ON_FS)).toEqual([expect.stringContaining("keeps a Windows short name")]);
    },
    60_000,
  );

  it("allows the native call in tests and scripts", async () => {
    for (const file of ["test/anchor.test.ts", "scripts/check-prebuilt-arch.mjs"]) {
      expect(await pathProblems(file, NATIVE)).toEqual([]);
      expect(await pathProblems(file, NATIVE_ON_FS)).toEqual([]);
    }
  }, 60_000);

  it("sends src to realPath() even for the native call", async () => {
    for (const code of [NATIVE, NATIVE_ON_FS]) {
      expect(await pathProblems("src/code-graph/query.ts", code)).toEqual([expect.stringContaining("use realPath()")]);
    }
  }, 60_000);
});
