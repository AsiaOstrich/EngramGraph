// SPDX-License-Identifier: MIT
// C# 12 lets a class, struct, interface or enum end with `;` instead of a body (`public sealed class A : P;`).
// The pinned grammar requires the braces and lost types around such a line. Read the way a user gets it:
// `egr index <dir>`, then the graph itself.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GraphConnection } from "../src/graph-db/connection.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";

const TYPES = [
  "namespace Shop;", //                                                              1
  "", //                                                                             2
  "public sealed class A : P;", //                                                   3
  "public sealed class B : P; // trailing", //                                       4
  "// public class NotAType;", //                                                    5
  '[Tag("class AlsoNotAType;")]', //                                                 6
  "public interface I : J;", //                                                      7
  "public struct S;", //                                                             8
  "public class G<T>(int x) : P<List<T>>(x) where T : class, new();", //             9
  "public enum E : byte;", //                                                       10
  "public record class R;", //                                                      11
  "public partial class Split /* why */", //                                        12
  ";", //                                                                           13
  "public class Last", //                                                           14
  "{", //                                                                           15
  "    public void Run() { Helper(); }", //                                         16
  "    private void Helper() { }", //                                               17
  "}", //                                                                           18
];

let built: BuiltEgr;
let work: string;

function egr(args: string[], db: string) {
  const r = spawnSync(process.execPath, [built.cli, ...args], { encoding: "utf8", cwd: work, timeout: 110_000, env: { ...process.env, ENGRAM_DB: db } });
  return { code: r.status, out: r.stdout + r.stderr };
}

/** `egr index` on a directory holding these files; what the graph then holds. */
async function index(name: string, files: Record<string, string>) {
  const dir = join(work, name);
  const db = join(work, `${name}.db`);
  mkdirSync(dir);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
  const r = egr(["index", dir], db);
  expect(r.code, r.out).toBe(0);
  const conn = GraphConnection.open(db, { readOnly: true });
  try {
    const classes = (await conn.query("MATCH (c:Class) RETURN c.name AS name")) as Array<{ name: string }>;
    const functions = (await conn.query("MATCH (f:Function) RETURN f.id AS id, f.start_line AS line, f.end_line AS last")) as Array<{ id: string; line: number; last: number }>;
    const calls = (await conn.query("MATCH (a)-[r:CALLS]->(b) RETURN a.id AS a, b.id AS b")) as Array<{ a: string; b: string }>;
    return {
      classes: classes.map((c) => c.name).sort(),
      functions: functions.map((f) => `${f.id.replace(/^.*#/, "")}:${Number(f.line)}-${Number(f.last)}`).sort(),
      calls: calls.map((c) => `${c.a.replace(/^.*#/, "")}->${c.b.replace(/^.*#/, "")}`),
      report: () => egr(["blindspots"], db).out,
    };
  } finally {
    await conn.close();
  }
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-cs-semi-"));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

describe("egr index: C# types that end with `;`", () => {
  const EXPECTED_CLASSES = ["A", "B", "G", "I", "Last", "R", "S", "Split"];

  for (const [name, eol] of [["lf", "\n"], ["crlf", "\r\n"]] as const) {
    it(`[cs-semi-${name}] every type is in the graph, the methods after them keep their lines, and nothing is reported as partly parsed (${name.toUpperCase()})`, async () => {
      const g = await index(name, { "Types.cs": TYPES.join(eol) + eol });
      expect(g.classes).toEqual(EXPECTED_CLASSES);
      expect(g.functions).toEqual(["Last.Helper:17-17", "Last.Run:16-16"]);
      expect(g.calls).toEqual(["Last.Run->Last.Helper"]);
      expect(g.report()).toContain("all 1 indexed files parsed cleanly");
    }, 120_000);
  }

  it("[cs-semi-large] a file longer than 32 KB with many such types loses none", async () => {
    const many = Array.from({ length: 1500 }, (_, i) => `public sealed class T${i} : P;`);
    const g = await index("large", { "Many.cs": ["namespace N;", ...many, "public class Z { void M() { } }"].join("\n") });
    expect(g.classes).toHaveLength(1501);
    expect(g.functions).toEqual(["Z.M:1502-1502"]);
  }, 120_000);

  it("[cs-semi-broken] a file that has another syntax error is still reported as partly parsed, with its types", async () => {
    const g = await index("broken", { "Bad.cs": "public class A : P;\npublic class B { void M( { }\n" });
    expect(g.classes).toContain("A");
    expect(g.report()).not.toContain("all 1 indexed files parsed cleanly");
  }, 120_000);
});
