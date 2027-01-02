// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R1)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { cleanEnv, ThrowawayRepo } from "./helpers/throwaway-repo.js";

/**
 * XSPEC-560 R1: the files an index run saw and did not read are recorded, and `blindspots`, `doctor` and the answers
 * that carry `indexHealth` say them. Everything here runs the built `egr` and `egr-mcp`.
 */

const src = (...lines: string[]): string => lines.join("\n") + "\n";

/** Three C# files, two pages and one document. */
const SITE: Record<string, string> = {
  "App/Order.cs": src("namespace App;", "public class Order", "{", "    public int Total() { return 1; }", "}"),
  "App/Cart.cs": src("namespace App;", "public class Cart", "{", "    public int Checkout(Order o) { return o.Total(); }", "}"),
  "App/Util.cs": src("namespace App;", "public static class Util", "{", "    public static int Twice(int n) { return n * 2; }", "}"),
  "web/a.aspx": "<html></html>\n",
  "web/b.aspx": "<html></html>\n",
  "README.md": "# site\n",
};
/** Nothing egr does not read that refers to code. */
const PLAIN: Record<string, string> = {
  "App/Order.cs": SITE["App/Order.cs"]!,
  "App/Cart.cs": SITE["App/Cart.cs"]!,
  "README.md": "# plain\n",
  "data.json": "{}\n",
};

interface Health {
  notIndexed?: { files: number; extensions: Array<{ ext: string; count: number }> };
  possiblyIncomplete?: boolean;
}
interface Report {
  files?: number;
  extensions?: Array<{ ext: string; count: number }>;
  unknownRoots?: string[];
  unknown?: string;
}

let built: BuiltEgr;
const repos: ThrowawayRepo[] = [];

function repo(files: Record<string, string>): ThrowawayRepo {
  const r = new ThrowawayRepo(built.cli);
  repos.push(r);
  for (const [f, text] of Object.entries(files)) r.write(f, text);
  r.commit();
  const i = r.egr(["index", r.dir]);
  if (i.status !== 0) throw new Error(`fixture index failed: ${i.stderr}`);
  return r;
}

beforeAll(() => {
  built = buildEgr();
});
afterAll(() => {
  built?.cleanup();
  for (const r of repos) r.remove();
});

function ok(r: ThrowawayRepo, ...args: string[]): { stdout: string; stderr: string } {
  const out = r.egr(args);
  if (out.status !== 0) throw new Error(`egr ${args.join(" ")} exited ${out.status}: ${out.stderr}`);
  return out;
}
const json = <T>(r: ThrowawayRepo, ...args: string[]): T => JSON.parse(ok(r, ...args, "--json").stdout) as T;

async function mcp<T>(r: ThrowawayRepo, tool: string, args: Record<string, unknown>): Promise<T> {
  const client = new Client({ name: "t", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [built.mcp], cwd: r.dir, env: cleanEnv({ ENGRAM_DB: r.db }) as Record<string, string>, stderr: "ignore" }),
  );
  try {
    const res = (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
    if (res.isError) throw new Error(`${tool}: ${res.content[0]!.text}`);
    return JSON.parse(res.content[0]!.text) as T;
  } finally {
    await client.close();
  }
}

/** What a manifest written by egr 0.20 looks like: no section says what was not read. */
function asOlderEgrWroteIt(r: ThrowawayRepo): void {
  const path = r.db.replace(/\.db$/, ".parse-manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as { runs: Record<string, { notIndexed?: unknown }> };
  for (const run of Object.values(manifest.runs)) delete run.notIndexed;
  writeFileSync(path, JSON.stringify(manifest));
}

const TWO_PAGES = { files: 2, extensions: [{ ext: ".aspx", count: 2 }] };

describe("XSPEC-560 R1: what was not read is said when asked", () => {
  let site: ThrowawayRepo;
  beforeAll(() => {
    site = repo(SITE);
  });

  it("R1: blindspots and doctor list every type that was not read", () => {
    const every = { files: 3, extensions: [{ ext: ".aspx", count: 2 }, { ext: ".md", count: 1 }] };
    expect(json<{ notIndexed: Report }>(site, "blindspots").notIndexed).toEqual(every);
    expect(json<{ notIndexed: Report }>(site, "doctor").notIndexed).toEqual(every);
    for (const cmd of ["blindspots", "doctor"]) {
      expect(ok(site, cmd).stdout, cmd).toContain("not indexed: 3 file(s) of types egr does not read, so no query looks in them: .aspx 2, .md 1");
    }
  });

  it("R1: callers says the pages on stderr and its --json stays the bare list", () => {
    const r = ok(site, "callers", "Total", "--json");
    expect((JSON.parse(r.stdout) as Array<{ name: string }>).map((x) => x.name)).toEqual(["Checkout"]);
    expect(r.stderr).toContain("not indexed: 2 file(s) of types egr does not read (.aspx 2)");
    expect(r.stderr).not.toContain(".md");
    expect(ok(site, "callers", "Total").stdout).toContain("not indexed: 2 file(s) of types egr does not read (.aspx 2)");
  });

  it("R1: explore carries indexHealth.notIndexed, without calling the answer possibly incomplete", () => {
    const r = json<{ indexHealth?: Health }>(site, "explore", "cart checkout");
    expect(r.indexHealth?.notIndexed).toEqual(TWO_PAGES);
    expect(r.indexHealth?.possiblyIncomplete).toBeUndefined();
    const text = ok(site, "explore", "cart checkout").stdout;
    expect(text).toContain("not indexed: 2 file(s)");
    expect(text).not.toContain("possibly incomplete");
  });

  it("R1: explore with no match says the pages too", () => {
    const r = json<{ status: string; indexHealth?: Health }>(site, "explore", "zebra migration");
    expect(r.status).toBe("no-match");
    expect(r.indexHealth?.notIndexed).toEqual(TWO_PAGES);
    expect(ok(site, "explore", "zebra migration").stdout).toContain("not indexed: 2 file(s)");
  });

  it("R1: the MCP tools call_chain and blindspots carry it", async () => {
    const chain = await mcp<{ indexHealth?: Health }>(site, "call_chain", { symbol: "Total", direction: "callers" });
    expect(chain.indexHealth?.notIndexed).toEqual(TWO_PAGES);
    expect(chain.indexHealth?.possiblyIncomplete).toBeUndefined();
    const spots = await mcp<{ notIndexed?: Report }>(site, "blindspots", {});
    expect(spots.notIndexed?.extensions?.map((e) => e.ext)).toEqual([".aspx", ".md"]);
  });

  it("R1: a limited answer of call_chain still counts the files that were not read", async () => {
    const chain = await mcp<{ indexHealth?: { notIndexed?: { files: number } }; budget: { truncated: boolean } }>(site, "call_chain", { symbol: "Total", direction: "callers", maxTokens: 100 });
    expect(chain.indexHealth?.notIndexed?.files).toBe(2);
  });
});

describe("XSPEC-560 R1: silence where there is nothing code-related to say", () => {
  it("R1: a project of only .cs, .md and .json adds nothing to a query", async () => {
    const plain = repo(PLAIN);
    const r = ok(plain, "callers", "Total", "--json");
    expect(r.stderr).toBe("");
    expect(json<{ indexHealth?: Health }>(plain, "explore", "cart checkout").indexHealth).toBeUndefined();
    const chain = await mcp<{ indexHealth?: Health }>(plain, "call_chain", { symbol: "Total", direction: "callers" });
    expect(chain.indexHealth).toBeUndefined();
    // blindspots lists them all the same.
    expect(json<{ notIndexed: Report }>(plain, "blindspots").notIndexed?.extensions).toEqual([{ ext: ".json", count: 1 }, { ext: ".md", count: 1 }]);
  });

  it("R1: a manifest of an older egr is unknown, never 0, until the project is indexed again", async () => {
    const old = repo(SITE);
    asOlderEgrWroteIt(old);
    for (const cmd of ["blindspots", "doctor"]) {
      const report = json<{ notIndexed: Report }>(old, cmd).notIndexed;
      expect(report.files, cmd).toBeUndefined();
      expect(report.extensions, cmd).toBeUndefined();
      expect(report.unknownRoots, cmd).toEqual([old.dir]);
      const text = ok(old, cmd).stdout;
      expect(text, cmd).toContain(`not indexed: unknown for ${old.dir}`);
      expect(text, cmd).toContain("run `egr index <dir>` again");
      expect(text, cmd).not.toContain("not indexed: 0");
    }
    expect(ok(old, "callers", "Total", "--json").stderr).toBe("");
    expect((await mcp<{ indexHealth?: Health }>(old, "call_chain", { symbol: "Total", direction: "callers" })).indexHealth).toBeUndefined();
    ok(old, "index", old.dir);
    expect(json<{ notIndexed: Report }>(old, "blindspots").notIndexed?.files).toBe(3);
  });

  it("R1: two roots are added up, and one indexed by an older egr is named as unknown beside the other's numbers", () => {
    const two = repo(SITE);
    two.write("../other/page.html", "<html></html>\n");
    two.write("../other/lib.ts", "export function other(): number { return 1; }\n");
    asOlderEgrWroteIt(two);
    ok(two, "index", `${two.work}/other`);
    const report = json<{ notIndexed: Report }>(two, "blindspots").notIndexed;
    expect(report.files).toBe(1);
    expect(report.extensions).toEqual([{ ext: ".html", count: 1 }]);
    expect(report.unknownRoots).toEqual([two.dir]);
    ok(two, "index", two.dir);
    expect(json<{ notIndexed: Report }>(two, "blindspots").notIndexed).toEqual({ files: 4, extensions: [{ ext: ".aspx", count: 2 }, { ext: ".html", count: 1 }, { ext: ".md", count: 1 }] });
  });

  it("R1: an --incremental run brings the record up to date, and --docs takes the documents it read out of it", () => {
    const r = repo(SITE);
    r.write("web/c.css", "a {}\n");
    ok(r, "index", r.dir, "--incremental");
    expect(json<{ indexHealth?: Health }>(r, "explore", "cart checkout").indexHealth?.notIndexed).toEqual({ files: 3, extensions: [{ ext: ".aspx", count: 2 }, { ext: ".css", count: 1 }] });
    ok(r, "index", r.dir, "--incremental", "--docs");
    expect(json<{ notIndexed: Report }>(r, "blindspots").notIndexed?.extensions).toEqual([{ ext: ".aspx", count: 2 }, { ext: ".css", count: 1 }]);
  });

  it("R1: diff-impact and affected-tests say it", () => {
    const r = repo(SITE);
    r.write("App/Order.cs", SITE["App/Order.cs"]!.replace("return 1", "return 2"));
    ok(r, "index", r.dir, "--incremental");
    for (const cmd of ["diff-impact", "affected-tests"]) {
      expect(json<{ indexHealth?: Health }>(r, cmd, "HEAD").indexHealth?.notIndexed, cmd).toEqual(TWO_PAGES);
      expect(ok(r, cmd, "HEAD").stdout, cmd).toContain("not indexed: 2 file(s)");
    }
  });
});
