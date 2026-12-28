// SPDX-License-Identifier: MIT
// implements XSPEC-551 (R2)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { formatTypeMemberUsers, type TypeMemberUsers } from "../src/cli/type-member-users.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { ThrowawayRepo } from "./helpers/throwaway-repo.js";
import { LANGUAGE_FIXTURES } from "./helpers/type-member-fixtures.js";

/**
 * XSPEC-551 R2: `typeMemberUsers` is an addition. Everything `egr diff-impact` and `egr affected-tests` said before is
 * said in the same bytes, against `fixtures/xspec551-existing-output-golden.json`, which was written by the CLI built
 * from the commit BEFORE this feature. Nothing in that file was produced by the code under test.
 *
 * To regenerate (only ever with a CLI built before a deliberate change to the old output):
 *   X551_GOLDEN_CLI=<path to that build's cli/index.js> npx vitest run test/xspec551-existing-output-unchanged.test.ts
 */

const GOLDEN = join(__dirname, "fixtures", "xspec551-existing-output-golden.json");
const goldenCli = process.env.X551_GOLDEN_CLI;

const src = (...lines: string[]): string => lines.join("\n") + "\n";

interface Scenario {
  base: Record<string, string>;
  /** null = deleted. */
  edited: Record<string, string | null>;
  /** Files edited after the index. */
  late?: Record<string, string>;
}

/** The repository of `diff-impact.test.ts`: functions changed in signature and body, a constant, a file that is not source. */
const calc = src(
  "export function add(a: number, b: number): number {",
  "  return a + b;",
  "}",
  "",
  "export function scale(x: number, factor: number): number {",
  "  const scaled = x * factor;",
  "  return scaled;",
  "}",
  "",
  "export function helper(n: number): number {",
  "  return n + 1;",
  "}",
  "",
  "export function untouched(): number {",
  "  return 1;",
  "}",
  "",
  "export const VERSION = 1;",
);
const calcBase = {
  "src/calc.ts": calc,
  "src/app.ts": src('import { scale } from "./calc";', "export function compute(v: number): number {", "  return scale(v, 2);", "}"),
  "test/calc.test.ts": src('import { add } from "../src/calc";', "export function testAdd(): number {", "  return add(1, 2);", "}"),
  "README.md": "# fixture\n",
};
const calcEdited = calc.replace("b: number): number {\n  return a + b;", "b: number, c = 0): number {\n  return a + b + c;").replace("x * factor", "Math.round(x * factor)").replace("n + 1", "n + 2");

/** The shape `affected-tests.test.ts` uses: a chain of calls from a test, a function no test reaches, anonymous test blocks. */
const chain = {
  "src/core.ts": src("export class Core {", "  limit = 1;", "  run(): number { return leaf(); }", "}", "export function leaf(): number {", "  return 1;", "}", "export function lonely(): number {", "  return 2;", "}"),
  "src/mid.ts": src('import { leaf } from "./core";', "const LIMIT = 3;", "export function mid(): number {", "  return leaf() + LIMIT;", "}"),
  "test/mid.test.ts": src('import { mid } from "../src/mid";', 'it("mid works", () => { mid(); });'),
  "config.json": "{}\n",
};

function languages(): Scenario {
  const s: Scenario = { base: {}, edited: {} };
  for (const f of Object.values(LANGUAGE_FIXTURES)) {
    for (const [name, text] of Object.entries(f.files)) s.base[`${f.dir}/${name}`] = text;
    for (const [name, edits] of Object.entries(f.edits)) s.edited[`${f.dir}/${name}`] = edits.reduce((t, [from, to]) => t.replace(from, () => to), f.files[name]!);
  }
  return s;
}

const SCENARIOS: Record<string, Scenario> = {
  "functions, a constant and a document": { base: calcBase, edited: { "src/calc.ts": calcEdited.replace("VERSION = 1", "VERSION = 2"), "README.md": "# fixture\n\nedited\n" } },
  "functions a test reaches, nothing else": { base: calcBase, edited: { "src/calc.ts": calc.replace("return a + b;", "return b + a;") } },
  "a type member beside a tested function": { base: chain, edited: { "src/core.ts": chain["src/core.ts"].replace("limit = 1", "limit = 2").replace("return 1;", "return 3;") } },
  "a constant traced to a tested function": { base: chain, edited: { "src/mid.ts": chain["src/mid.ts"].replace("LIMIT = 3", "LIMIT = 4") } },
  "deleted lines, a deleted file, a new file, a config file": {
    base: chain,
    edited: { "src/core.ts": chain["src/core.ts"].replace("  limit = 1;\n", "").replace("export function lonely(): number {\n  return 2;\n}\n", ""), "src/mid.ts": null, "src/new.ts": "export class Fresh {\n  one = 1;\n}\n", "config.json": '{"a":1}\n' },
  },
  "a file edited after the index": { base: calcBase, edited: { "src/app.ts": calcBase["src/app.ts"].replace("2)", "3)") }, late: { "src/calc.ts": "// shifted\n" + calcEdited } },
  "every language, types and functions": languages(),
  "a language whose types are not traced": { base: { "lib/o.rb": src("class O", "  MAX = 1", "  def pay", "    1", "  end", "end") }, edited: { "lib/o.rb": src("class O", "  MAX = 2", "  def pay", "    2", "  end", "end") } },
};

interface Recorded {
  status: number | null;
  stdout: string;
  stderr: string;
}
const COMMANDS: Record<string, string[]> = {
  "diff-impact --json": ["diff-impact", "HEAD", "--json"],
  "diff-impact": ["diff-impact", "HEAD"],
  "affected-tests --json": ["affected-tests", "HEAD", "--json"],
  "affected-tests": ["affected-tests", "HEAD"],
  "affected-tests --list": ["affected-tests", "HEAD", "--list"],
};

let built: BuiltEgr | undefined;
const recorded: Record<string, Record<string, Recorded>> = {};

beforeAll(() => {
  if (!goldenCli) built = buildEgr();
  for (const [name, s] of Object.entries(SCENARIOS)) {
    const repo = new ThrowawayRepo(goldenCli ?? built!.cli);
    try {
      for (const [f, text] of Object.entries(s.base)) repo.write(f, text);
      repo.commit();
      for (const [f, text] of Object.entries(s.edited)) {
        if (text === null) rmSync(join(repo.dir, f));
        else repo.write(f, text);
      }
      repo.index();
      for (const [f, text] of Object.entries(s.late ?? {})) {
        repo.write(f, text);
        const future = new Date(Date.now() + 60_000);
        utimesSync(join(repo.dir, f), future, future);
      }
      const here = (t: string): string => t.replaceAll(JSON.stringify(repo.dir).slice(1, -1), "<repo>").replaceAll(repo.dir, "<repo>");
      recorded[name] = Object.fromEntries(
        Object.entries(COMMANDS).map(([c, args]) => {
          const r = repo.egr(args);
          return [c, { status: r.status, stdout: here(r.stdout), stderr: here(r.stderr) }];
        }),
      );
    } finally {
      repo.remove();
    }
  }
}, 240_000);

afterAll(() => built?.cleanup());

it.runIf(goldenCli !== undefined)("writes the golden file from the CLI named by X551_GOLDEN_CLI", () => {
  writeFileSync(GOLDEN, JSON.stringify(recorded, null, 1) + "\n");
});

describe("R2: what diff-impact and affected-tests said before is said unchanged", () => {
  const golden = JSON.parse(goldenCli ? "{}" : readFileSync(GOLDEN, "utf8")) as Record<string, Record<string, Recorded>>;
  for (const name of Object.keys(SCENARIOS)) {
    it.skipIf(goldenCli !== undefined)(`${name}`, () => {
      const was = golden[name]!;
      const now = recorded[name]!;
      for (const c of ["affected-tests --json", "affected-tests", "affected-tests --list"]) expect(now[c], c).toEqual(was[c]);

      // diff-impact --json: the same bytes once the new field is taken out.
      const { typeMemberUsers, ...rest } = JSON.parse(now["diff-impact --json"]!.stdout) as { typeMemberUsers: TypeMemberUsers };
      expect(typeMemberUsers, "the new field").toBeDefined();
      expect({ ...now["diff-impact --json"], stdout: JSON.stringify(rest, null, 2) + "\n" }).toEqual(was["diff-impact --json"]);

      // diff-impact as text: the same text once the new section is taken out.
      const section = formatTypeMemberUsers(typeMemberUsers, "HEAD").map((l) => l + "\n").join("");
      const text = now["diff-impact"]!.stdout;
      expect(text.split(section).length, "the section is there, once").toBe(section === "" ? text.length : 2);
      expect({ ...now["diff-impact"], stdout: section === "" ? text : text.replace(section, () => "") }).toEqual(was["diff-impact"]);
    });
  }

  it.skipIf(goldenCli !== undefined)("the comparison is not empty: the scenarios do reach types, and the golden file has none of it", () => {
    const entries = Object.values(recorded).map((r) => (JSON.parse(r["diff-impact --json"]!.stdout) as { typeMemberUsers: TypeMemberUsers }).typeMemberUsers.entries.length);
    expect(entries.filter((n) => n > 0).length).toBeGreaterThanOrEqual(3);
    expect(readFileSync(GOLDEN, "utf8")).not.toContain("typeMemberUsers");
  });
});
