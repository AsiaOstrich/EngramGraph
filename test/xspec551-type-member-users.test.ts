// SPDX-License-Identifier: MIT
// implements XSPEC-551 (R1, R3, R4, R5)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { diffImpactWithTypeMembers, formatDiffImpact, type DiffImpactResult } from "../src/cli/diff-impact.js";
import { cmdIndex } from "../src/cli/run.js";
import { CODE_EXTS } from "../src/cli/run.js";
import { manifestPathForDb, readManifest } from "../src/code-graph/parse-manifest.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import type { TypeMemberEntry, TypeMemberUsers } from "../src/cli/type-member-users.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { ThrowawayRepo } from "./helpers/throwaway-repo.js";
import { LANGUAGE_FIXTURES } from "./helpers/type-member-fixtures.js";

/**
 * `egr diff-impact` on a changed type member lists the files that mention it, by name, in a field of its own
 * (XSPEC-551). Every test drives the BUILT CLI in a throwaway repository and reads its output back. The expected files
 * are written out by name. The other half, that nothing else in the output moved, is in
 * `xspec551-existing-output-unchanged.test.ts`.
 */

let built: BuiltEgr;
const repos: ThrowawayRepo[] = [];

beforeAll(() => {
  built = buildEgr();
}, 120_000);

afterAll(() => {
  for (const r of repos) r.remove();
  built?.cleanup();
});

/** A repository at `base`, indexed, with `edited` written over it and the graph brought up to that. */
function project(base: Record<string, string>, edited: Record<string, string | null>): ThrowawayRepo {
  const repo = new ThrowawayRepo(built.cli);
  repos.push(repo);
  for (const [f, text] of Object.entries(base)) repo.write(f, text);
  repo.commit();
  for (const [f, text] of Object.entries(edited)) {
    if (text === null) rmSync(join(repo.dir, f));
    else repo.write(f, text);
  }
  repo.index();
  return repo;
}

function ask(repo: ThrowawayRepo, status = 0): TypeMemberUsers {
  const r = repo.egr(["diff-impact", "HEAD", "--json"]);
  expect(r.status, r.stderr).toBe(status);
  const out = JSON.parse(r.stdout) as { typeMemberUsers?: TypeMemberUsers };
  expect(out.typeMemberUsers, "diff-impact must carry typeMemberUsers").toBeDefined();
  return out.typeMemberUsers!;
}

const keyOf = (e: TypeMemberEntry): string => (e.member === null ? e.typePath : `${e.typePath}.${e.member}`);
const filesOf = (entries: readonly TypeMemberEntry[]): Record<string, string[]> => Object.fromEntries(entries.map((e) => [keyOf(e), e.users.map((u) => u.file)]));
const src = (...lines: string[]): string => lines.join("\n") + "\n";

const ORDER = src("export class Order {", "  total = 0;", "  tax = 0;", "}");
const USES_TOTAL = src('import { Order } from "./order";', "export const a = (order: Order) => order.total;");
const ONLY_ORDER = src('import { Order } from "./order";', "export const b = () => new Order();");

/** Every language's fixture in one repository: the files at the base commit, and the edited ones. */
function allLanguages(): { base: Record<string, string>; edited: Record<string, string> } {
  const base: Record<string, string> = {};
  const edited: Record<string, string> = {};
  for (const f of Object.values(LANGUAGE_FIXTURES)) {
    for (const [name, text] of Object.entries(f.files)) base[`${f.dir}/${name}`] = text;
    for (const [name, edits] of Object.entries(f.edits)) {
      let text = f.files[name]!;
      for (const [from, to] of edits) {
        if (text.split(from).length !== 2) throw new Error(`fixture: "${from}" must occur once in ${f.dir}/${name}`);
        text = text.replace(from, () => to);
      }
      edited[`${f.dir}/${name}`] = text;
    }
  }
  return { base, edited };
}

describe("R1: a changed type member lists the files that mention it", () => {
  let all: TypeMemberUsers;
  let repo: ThrowawayRepo;
  beforeAll(() => {
    const { base, edited } = allLanguages();
    repo = project(base, edited);
    all = ask(repo);
  }, 120_000);

  for (const [language, f] of Object.entries(LANGUAGE_FIXTURES)) {
    it(`${language}: each changed member lists the files that mention the type and the member, the type's own line lists the files that mention the type, and comments, strings and attributes count for nothing`, () => {
      const entries = all.entries.filter((e) => e.file.startsWith(`${f.dir}/`));
      expect(filesOf(entries)).toEqual(f.expected);
      expect(entries.filter((e) => e.change !== "changed").map((e) => [keyOf(e), e.change])).toEqual(language === "Java" ? [["Color.BLUE", "added"]] : []);
      expect(all.notTraced.filter((n) => n.file.startsWith(`${f.dir}/`))).toEqual([]);
    });
  }

  it("says it is a name match, marks test files by the rule callers use, gives the line of each mention, and is complete when nothing was left out", () => {
    expect(all.match).toBe("name");
    expect(all.note).toMatch(/Matched by name/);
    expect(all.complete).toBe(true);
    const total = all.entries.find((e) => e.file === "cs/Order.cs" && e.member === "Total")!;
    expect(total).toEqual({
      type: "Order",
      typePath: "Order",
      member: "Total",
      change: "changed",
      file: "cs/Order.cs",
      lines: [[8, 8]],
      users: [
        { file: "cs/Order.Part.cs", line: 4, isTest: false },
        { file: "cs/UsesTotal.cs", line: 3, isTest: false },
        { file: "cs/Shop.Tests/Helper.cs", line: 3, isTest: true },
      ],
    });
  });

  it("the text report names the member, the files and the lines, and says it matched by name", () => {
    const r = repo.egr(["diff-impact", "HEAD"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("matched BY NAME");
    expect(r.stdout).toContain(
      ["  Order.Total (cs/Order.cs:8)", "    mentioned in 3 other file(s) (Order and Total):", "      cs/Order.Part.cs:4", "      cs/UsesTotal.cs:3", "      cs/Shop.Tests/Helper.cs:3 [test]"].join("\n"),
    );
    expect(r.stdout).toContain(["  Cart (cs/Order.cs:17)  the type itself", "    mentioned in 1 other file(s) (Cart):", "      cs/Only.cs:3"].join("\n"));
  });
});

it("R1: changing the line of a member lists the file that uses the member and not the one that only names the type; changing the class line lists both", () => {
  const base = { "src/order.ts": ORDER, "src/a.ts": USES_TOTAL, "src/b.ts": ONLY_ORDER };
  const member = ask(project(base, { "src/order.ts": ORDER.replace("total = 0", "total = 1") }));
  expect(filesOf(member.entries)).toEqual({ "Order.total": ["src/a.ts"] });
  const header = ask(project(base, { "src/order.ts": ORDER.replace("class Order {", "class Order extends Object {") }));
  expect(filesOf(header.entries)).toEqual({ Order: ["src/a.ts", "src/b.ts"] });
}, 120_000);

it("R1: a deleted member and a renamed one are looked up by the name they had, and say removed / added", () => {
  const base = { "src/order.ts": ORDER, "src/a.ts": USES_TOTAL, "src/t.ts": src('import { Order } from "./order";', "export const t = (o: Order) => o.tax;") };
  const r = ask(project(base, { "src/order.ts": src("export class Order {", "  sum = 0;", "}") }));
  expect(r.entries.map((e) => [keyOf(e), e.change, e.lines, e.oldLines, e.users.map((u) => u.file)])).toEqual([
    ["Order.sum", "added", [[2, 2]], undefined, []],
    ["Order.total", "removed", [], [[2, 2]], ["src/a.ts"]],
    ["Order.tax", "removed", [], [[3, 3]], ["src/t.ts"]],
  ]);
  expect(r.complete).toBe(true);
}, 120_000);

it("R1: a deletion alone (no new line in the file) is looked up too, and a deleted type answers once, for itself", () => {
  const two = src("export class Keep {", "  size = 1;", "}", "export class Gone {", "  left = 1;", "  right = 1;", "}");
  const r = project(
    { "src/two.ts": two, "src/g.ts": src('import { Gone, Keep } from "./two";', "export const g = (x: Gone, k: Keep) => x.left + k.size;") },
    { "src/two.ts": src("export class Keep {", "}") },
  );
  expect(ask(r).entries.map((e) => [keyOf(e), e.change, e.users.map((u) => u.file)])).toEqual([
    ["Keep.size", "removed", ["src/g.ts"]],
    ["Gone", "removed", ["src/g.ts"]],
  ]);
  expect(r.egr(["diff-impact", "HEAD"]).stdout).toContain("Keep.size (src/two.ts, line(s) 2 at HEAD)  removed");
}, 120_000);

it("R1: a deleted method is not a member this looks up: the output says so instead of leaving the lines out", () => {
  const base = src("export class Order {", "  total = 0;", "  pay() { return 1; }", "}");
  const r = project({ "src/order.ts": base, "src/a.ts": src('import { Order } from "./order";', "export const a = (o: Order) => o.pay();") }, { "src/order.ts": base.replace("  pay() { return 1; }\n", "") });
  const got = ask(r);
  expect(got.entries).toEqual([]);
  expect(got.complete).toBe(false);
  expect(got.notTraced.map((n) => [n.file, n.reason, n.oldLines])).toEqual([["src/order.ts", "deleted-function", [[3, 3]]]]);
  expect(got.notTraced[0]!.detail).toContain("Order.pay");
  expect(r.egr(["diff-impact", "HEAD"]).stdout).toMatch(/NOT looked up[^\n]*\n {2}src\/order\.ts: deleted line\(s\) 3 at HEAD \[deleted-function\]/);
}, 120_000);

it("R1: a type that is new answers once, for itself, and a nested type's member belongs to the nested type", () => {
  const r = ask(
    project(
      { "src/old.ts": src("export const x = 1;"), "src/a.ts": src("export const a = (o: Fresh) => o.one;") },
      { "src/fresh.ts": src("export class Fresh {", "  one = 1;", "  two = 2;", "}") },
    ),
  );
  expect(r.entries.map((e) => [keyOf(e), e.change, e.users.map((u) => u.file)])).toEqual([["Fresh", "added", ["src/a.ts"]]]);
}, 120_000);

it("R1: a changed blank line, comment, import or bracket in a type gives no entry", () => {
  const base = src('import { x } from "./x";', "export class Order {", "  total = 0;", "}");
  const r = ask(
    project({ "src/order.ts": base, "src/x.ts": src("export const x = 1;", "export const y = 1;"), "src/a.ts": USES_TOTAL }, {
      "src/order.ts": src('import { x, y } from "./x";', "export class Order {", "", "  // a note on total", "  total = 0;", "};"),
    }),
  );
  expect(r.entries).toEqual([]);
  expect(r.notTraced).toEqual([]);
}, 120_000);

describe("what could not be read is said, never passed off as no user", () => {
  it("an indexed file that is gone from disk is named, in the JSON and in the text", () => {
    const repo = project({ "src/order.ts": ORDER, "src/a.ts": USES_TOTAL, "src/z.ts": USES_TOTAL }, { "src/order.ts": ORDER.replace("total = 0", "total = 1") });
    rmSync(join(repo.dir, "src", "a.ts"));
    const r = ask(repo, 1); // diff-impact itself refuses the deleted file
    expect(filesOf(r.entries)).toEqual({ "Order.total": ["src/z.ts"] });
    expect(r.search!.unreadable).toEqual([{ file: "src/a.ts", reason: "it is gone from disk" }]);
    expect(r.complete).toBe(false);
    expect(repo.egr(["diff-impact", "HEAD"]).stdout).toContain("1 indexed file(s) could not be searched, so a user there is missing above: src/a.ts — it is gone from disk");
  }, 120_000);

  it("a source file the index does not list is counted and named", () => {
    const repo = project({ "src/order.ts": ORDER, "src/a.ts": USES_TOTAL }, { "src/order.ts": ORDER.replace("total = 0", "total = 1") });
    repo.write("src/later.ts", USES_TOTAL);
    const r = ask(repo, 1); // not in the graph
    expect(filesOf(r.entries)).toEqual({ "Order.total": ["src/a.ts"] });
    expect(r.search!.notIndexed).toEqual({ count: 1, sample: ["src/later.ts"] });
    expect(r.complete).toBe(false);
    expect(repo.egr(["diff-impact", "HEAD"]).stdout).toMatch(/1 source file\(s\) of the repository are not in the index and were not searched[^\n]*src\/later\.ts/);
  }, 120_000);

  it("a type changed in a file that was edited after the index is not passed off as a complete answer", () => {
    const repo = project({ "src/order.ts": ORDER, "src/a.ts": USES_TOTAL }, {});
    repo.write("src/order.ts", ORDER.replace("total = 0", "total = 1"));
    const r = ask(repo, 1); // stale: the file itself was not analysed, so nothing in it was looked up
    expect(r.entries).toEqual([]);
    expect(r.complete).toBe(false);
    repo.index();
    const again = ask(repo);
    expect(filesOf(again.entries)).toEqual({ "Order.total": ["src/a.ts"] });
    expect(again.complete).toBe(true);
  }, 120_000);

  it("a changed file with a syntax error is said to be read in part", () => {
    const repo = project({ "src/order.ts": ORDER, "src/a.ts": USES_TOTAL }, { "src/order.ts": ORDER.replace("total = 0", "total = 1") + "export class Broken { = = }\n" });
    const r = ask(repo);
    expect(filesOf(r.entries)["Order.total"]).toEqual(["src/a.ts"]);
    expect(r.notTraced.map((n) => [n.file, n.reason])).toContainEqual(["src/order.ts", "syntax-errors"]);
    expect(r.complete).toBe(false);
  }, 120_000);

  it("a file whose text holds the names and whose syntax is broken is undetermined, not a non-user", () => {
    const repo = project({ "src/order.ts": ORDER, "src/broken.ts": src("export const s = (o: Order) => `unclosed ${ o. = = ;", "// total") }, { "src/order.ts": ORDER.replace("total = 0", "total = 1") });
    const r = ask(repo);
    expect(r.entries.map((e) => [keyOf(e), e.users, e.undetermined])).toEqual([["Order.total", [], ["src/broken.ts"]]]);
    expect(r.complete).toBe(false);
    expect(repo.egr(["diff-impact", "HEAD"]).stdout).toContain("could not be told for 1 file(s)");
  }, 120_000);
});

describe("R3: the search happens when asked, and only when a type was reached", () => {
  const files = { "src/order.ts": ORDER + src("export function pay(n: number) {", "  return n;", "}"), "src/a.ts": USES_TOTAL, "src/b.ts": ONLY_ORDER };
  const sourcesRead = (repo: ThrowawayRepo): string[] => {
    const log = join(repo.work, "reads.log");
    rmSync(log, { force: true });
    const r = repo.egr(["diff-impact", "HEAD", "--json"], { preload: join(__dirname, "helpers", "read-log.mjs"), env: { EGR_READ_LOG: log } });
    expect(r.status, r.stderr).toBe(0);
    const reads = readFileSync(log, "utf8").split("\n").filter((p) => p !== "");
    expect(reads.some((p) => p.endsWith("parse-manifest.json")), "the read log itself must work").toBe(true);
    return reads.filter((p) => p.startsWith(join(repo.dir, "src"))).map((p) => p.slice(repo.dir.length + 1).replace(/\\/g, "/")).sort();
  };

  it("a change inside a function reads no source file, a change to an import or a constant reads only the changed file, a change to a member reads each candidate once", () => {
    const inFunction = project(files, { "src/order.ts": files["src/order.ts"].replace("return n;", "return n + 1;") });
    expect(sourcesRead(inFunction)).toEqual([]);
    const constant = project(files, { "src/b.ts": ONLY_ORDER + "export const LIMIT = 3;\n" });
    expect(sourcesRead(constant)).toEqual(["src/b.ts"]);
    const member = project(files, { "src/order.ts": files["src/order.ts"].replace("total = 0", "total = 1") });
    expect(sourcesRead(member)).toEqual(["src/a.ts", "src/b.ts", "src/order.ts"]);
  }, 180_000);
});

it("R4: a member 25 files use is listed: 20 in the text with '5 more', all 25 in --json", () => {
  const users = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`src/u${String(i + 1).padStart(2, "0")}.ts`, USES_TOTAL]));
  const repo = project({ "src/order.ts": ORDER, ...users }, { "src/order.ts": ORDER.replace("total = 0", "total = 1") });
  expect(filesOf(ask(repo).entries)).toEqual({ "Order.total": Object.keys(users) });
  const text = repo.egr(["diff-impact", "HEAD"]).stdout;
  expect(text).toContain("mentioned in 25 other file(s)");
  expect(text.split("\n").filter((l) => /^ {6}src\/u\d\d\.ts:2$/.test(l))).toHaveLength(20);
  expect(text).toContain("… and 5 more (--json lists them all)");
}, 120_000);

it("R5: a Ruby class constant is said to be unsupported, with the supported languages, and gets no empty list of users", () => {
  const ruby = src("class Order", "  MAX = 1", "  def pay", "    1", "  end", "end");
  const repo = project({ "lib/order.rb": ruby, "lib/a.rb": src("def a", "  Order::MAX", "end") }, { "lib/order.rb": ruby.replace("MAX = 1", "MAX = 2") });
  const r = ask(repo);
  expect(r.entries).toEqual([]);
  expect(r.complete).toBe(false);
  expect(r.notTraced).toEqual([{ file: "lib/order.rb", reason: "unsupported-language", lines: [[2, 2]], detail: expect.stringMatching(/^Ruby is not supported .*TypeScript \/ JavaScript, Python, Go, Java, C#, Rust and PHP/) }]);
  const text = repo.egr(["diff-impact", "HEAD"]).stdout;
  expect(text).toMatch(/lib\/order\.rb: line\(s\) 2 \[unsupported-language\] Ruby is not supported/);
  expect(text).not.toContain("mentions");
  // a change inside a Ruby method is the call graph's business: nothing to say here
  const body = project({ "lib/order.rb": ruby }, { "lib/order.rb": ruby.replace("    1", "    2") });
  expect(ask(body).notTraced).toEqual([]);
}, 120_000);

/**
 * The same answer from the functions the CLI calls, on a graph indexed in this process: the coverage gate does not count
 * what a child process runs. The connections are not closed, on purpose (see `anchor-inprocess.test.ts`).
 */
describe("in this process", () => {
  let n = 0;
  async function impact(base: Record<string, string>, edited: Record<string, string>, after?: (repo: ThrowawayRepo) => void): Promise<DiffImpactResult> {
    const repo = new ThrowawayRepo(built.cli);
    repos.push(repo);
    for (const [f, text] of Object.entries(base)) repo.write(f, text);
    repo.commit();
    for (const [f, text] of Object.entries(edited)) repo.write(f, text);
    const db = join(repo.work, `inproc-${++n}.db`);
    const conn = GraphConnection.open(db);
    await initSchema(conn);
    await cmdIndex(conn, { dir: repo.dir, manifestPath: manifestPathForDb(db) });
    after?.(repo);
    return diffImpactWithTypeMembers(conn, readManifest(manifestPathForDb(db)), "HEAD", { codeExts: CODE_EXTS, repoDir: repo.dir });
  }

  it("lists the files for every supported language", async () => {
    const { base, edited } = allLanguages();
    const result = await impact(base, edited);
    const users = result.typeMemberUsers!;
    for (const f of Object.values(LANGUAGE_FIXTURES)) expect(filesOf(users.entries.filter((e) => e.file.startsWith(`${f.dir}/`)))).toEqual(f.expected);
    expect(users.complete).toBe(true);
    expect(formatDiffImpact(result)).toContain("  Order.Total (cs/Order.cs:8)\n    mentioned in 3 other file(s) (Order and Total):\n      cs/Order.Part.cs:4\n");
  }, 120_000);

  it("looks a deleted member up by its old name, and says what it could not look up", async () => {
    const base = {
      "src/order.ts": src("export class Order {", "  total = 0;", "  pay() { return 1; }", "}"),
      "src/a.ts": USES_TOTAL,
      "src/broken.ts": src("export const s = (o: Order) => `unclosed ${ o. = = ;", "// total"),
      "src/gone.ts": USES_TOTAL,
      "lib/order.rb": src("class Order", "  MAX = 1", "end"),
    };
    const result = await impact(base, { "src/order.ts": src("export class Order {", "}"), "lib/order.rb": src("class Order", "  MAX = 2", "end") }, (repo) => {
      rmSync(join(repo.dir, "src", "gone.ts"));
      repo.write("src/later.ts", USES_TOTAL);
    });
    const users = result.typeMemberUsers!;
    expect(users.entries.map((e) => [keyOf(e), e.change, e.users.map((u) => u.file), e.undetermined])).toEqual([["Order.total", "removed", ["src/a.ts"], ["src/broken.ts"]]]);
    expect(users.notTraced.map((t) => [t.file, t.reason]).sort()).toEqual([
      ["lib/order.rb", "unsupported-language"],
      ["src/order.ts", "deleted-function"],
    ]);
    expect(users.search!.unreadable).toEqual([{ file: "src/gone.ts", reason: "it is gone from disk" }]);
    expect(users.search!.notIndexed).toEqual({ count: 1, sample: ["src/later.ts"] });
    expect(users.complete).toBe(false);
    const text = formatDiffImpact(result);
    expect(text).toContain("Order.total (src/order.ts, line(s) 2 at HEAD)  removed");
    expect(text).toContain("could not be told for 1 file(s)");
    expect(text).toContain("src/gone.ts — it is gone from disk");
  }, 120_000);
});
