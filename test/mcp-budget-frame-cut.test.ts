//
// 0.18 docs review, finding A: a small `maxTokens` must not make a cut answer read as a complete one.
//
//   A1  `blindspots` with a small `maxTokens` used to answer `{"budget":{"truncated":true,"kept":0,"locatorsOnly":0,"dropped":0}}`
//       when the graph was indexed without a grammar: the whole `skippedLanguages` (package, reason, fix) did not fit in the lean
//       frame, so the frame was dropped, and `dropped: 0` read as "nothing is missing". The lean frame now names the languages.
//   A2  a frame that lost fields (a title, the detail of `indexHealth`) said `truncated: true` with `dropped: 0`, which a reader
//       could take for "an empty list that is complete". `budget.frameCut: true` says the frame was cut; it is only there then.
//   A3  the health warnings (`possiblyIncomplete`, `missingLanguagesNear`) survive the minimum limit in the tools that carry them.
//
// Every test goes in through the MCP protocol (a real `Client` on `createMcpServer`) and reads the text a caller reads.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { createMcpServer } from "../src/mcp/server.js";
import { upsertRun, writeManifest } from "../src/code-graph/parse-manifest.js";
import type { FileParseHealth } from "../src/code-graph/parse-health.js";
import type { SkippedLanguage } from "../src/code-graph/types.js";
import { budgetAnswer, renderJson, type BudgetEntry } from "../src/mcp/response-budget.js";

const tokensOf = (text: string): number => Math.ceil(text.length / 4);

interface Reply {
  text: string;
  isError: boolean;
  json: Record<string, unknown>;
}

interface Budget {
  truncated: boolean;
  kept: number;
  locatorsOnly: number;
  dropped: number;
  frameCut?: boolean;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Reply> {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
  const text = res.content[0]!.text;
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // an error text is not JSON; the test that cares checks isError
  }
  return { text, isError: res.isError === true, json };
}

const skipped = (language: string, label: string, files: number, dirs: string[]): SkippedLanguage => ({
  language: language as SkippedLanguage["language"],
  label,
  package: `tree-sitter-${language}`,
  reason: "Cannot find module 'tree-sitter-" + language + "' Require stack: - /somewhere/node_modules/engramgraph/dist/cli/index.js",
  files,
  dirs,
});

const fph = (path: string): FileParseHealth => ({ path, language: "typescript", errorNodes: 0, errorExtent: 0, sourceExtent: 40, functions: 1, classes: 0 });

/** A graph whose code was indexed on a machine with no Go grammar: `pkg/` has Go files that are not in it, `other/` does not. */
async function startServer(skippedLanguages: SkippedLanguage[]): Promise<{ client: Client; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), "egr-frame-cut-"));
  const conn = GraphConnection.open(join(dir, "g.db"));
  await initSchema(conn);
  const manifestPath = join(dir, "graph.parse-manifest.json");
  const server = createMcpServer(conn, { manifestPath });
  const client = new Client({ name: "frame-cut-test", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const indexed = await call(client, "index_code", {
    files: [
      { path: "pkg/impl.ts", source: "// implements XSPEC-NEAR\nexport function nearTheMissingGoFiles() { return helperInPkg(); }\nexport function helperInPkg() { return 1; }\n" },
      { path: "other/lone.ts", source: "export function lonely() { return 2; }\n" },
    ],
  });
  expect(indexed.isError, indexed.text).toBe(false);
  const docs = await call(client, "index_docs", {
    docs: [
      { content: "---\nid: XSPEC-NONE\n---\n# A spec that no file implements" },
      { content: "---\nid: XSPEC-NEAR\n---\n# A spec implemented next to the missing Go files" },
    ],
  });
  expect(docs.isError, docs.text).toBe(false);
  // the manifest the way an `egr index` on that machine would have left it (index_code wrote its own section just now: replace it)
  writeManifest(manifestPath, upsertRun(null, "/proj", "t", [fph("pkg/impl.ts"), fph("other/lone.ts")], "1.0.0", undefined, undefined, undefined, undefined, undefined, skippedLanguages));
  return { client, dir };
}

describe("A1: blindspots with a small maxTokens still says which languages are not in the graph", () => {
  let client: Client;
  let dir: string;
  beforeAll(async () => {
    ({ client, dir } = await startServer([skipped("go", "Go", 12, ["pkg"])]));
  }, 120_000);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("[frame-blindspots-names-language] at maxTokens 100, 120 and 150 the answer names Go and does not look like a graph with nothing missing", async () => {
    const whole = await call(client, "blindspots", {});
    expect(whole.json.skippedLanguages).toBeDefined(); // the fixture is the case of the report: without a limit the answer has skippedLanguages
    for (const maxTokens of [100, 120, 150]) {
      const r = await call(client, "blindspots", { maxTokens });
      expect(r.isError, `@${maxTokens}`).toBe(false);
      expect(tokensOf(r.text), `@${maxTokens}`).toBeLessThanOrEqual(Math.max(maxTokens, 100));
      // the language is named, and where to look for the detail is the answer without a limit
      expect(r.json.missingLanguages, `@${maxTokens}: ${r.text}`).toEqual(["Go"]);
      expect(r.json.missingLanguagesNotShown, `@${maxTokens}`).toBeUndefined();
      // a frame that lost fields says so, so `dropped: 0` cannot be read as "nothing is missing"
      expect((r.json.budget as Budget).frameCut, `@${maxTokens}`).toBe(true);
      expect((r.json.budget as Budget).truncated, `@${maxTokens}`).toBe(true);
    }
  });

  it("[frame-blindspots-full-detail-when-roomy] with room for it the answer is the whole one: skippedLanguages with package, reason and fix, no frameCut", async () => {
    const whole = await call(client, "blindspots", {});
    const roomy = await call(client, "blindspots", { maxTokens: tokensOf(whole.text) + 20 });
    expect(roomy.json.skippedLanguages).toEqual(whole.json.skippedLanguages);
    expect((roomy.json.skippedLanguages as Array<{ fix: string }>)[0]!.fix).toContain("install Python 3");
    expect(roomy.json.missingLanguages).toBeUndefined();
    expect(roomy.json.budget).toEqual({ truncated: false, kept: 0, locatorsOnly: 0, dropped: 0 });
  });

  it("[frame-blindspots-no-skipped-nothing-added] a graph with no skipped language keeps the answer it had: no missingLanguages field", async () => {
    const own = await startServer([]);
    try {
      const r = await call(own.client, "blindspots", { maxTokens: 100 });
      expect(r.json.missingLanguages).toBeUndefined();
      expect(r.json.skippedLanguages).toBeUndefined();
    } finally {
      rmSync(own.dir, { recursive: true, force: true });
    }
  });
});

describe("A1: many missing languages: the names are capped and the rest are counted", () => {
  let client: Client;
  let dir: string;
  const MANY = ["go", "dart", "rust", "java", "kotlin", "ruby", "php", "csharp", "bash"].map((l, i) => skipped(l, `Language-number-${i}-${l}`, i + 1, ["pkg"]));
  beforeAll(async () => {
    ({ client, dir } = await startServer(MANY));
  }, 120_000);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("[frame-blindspots-cap] at the minimum limit the answer names some of them, says how many it does not name, and still fits", async () => {
    const r = await call(client, "blindspots", { maxTokens: 100 });
    expect(tokensOf(r.text)).toBeLessThanOrEqual(100);
    const names = r.json.missingLanguages as string[];
    expect(names.length).toBeGreaterThan(0);
    expect(names.length).toBeLessThan(MANY.length);
    // each name is clipped to 16 characters, so that a limit of 400 characters holds the names
    expect(names).toEqual(MANY.slice(0, names.length).map((l) => (l.label.length <= 16 ? l.label : `${l.label.slice(0, 13)}...`)));
    for (const n of names) expect(n.length).toBeLessThanOrEqual(16);
    expect(r.json.missingLanguagesNotShown).toBe(MANY.length - names.length);
    expect((r.json.budget as Budget).frameCut).toBe(true);
  });
});

describe("A2: budget.frameCut says that fields of the frame were left out, and is only there then", () => {
  let client: Client;
  let dir: string;
  beforeAll(async () => {
    ({ client, dir } = await startServer([skipped("go", "Go", 12, ["pkg"])]));
  }, 120_000);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("[frame-cut-implementers-empty] implementers on a spec with no implementer, maxTokens 100: truncated true, dropped 0 AND frameCut true; with room: truncated false and no frameCut", async () => {
    const tight = await call(client, "implementers", { specId: "XSPEC-NONE", maxTokens: 100 });
    expect(tight.isError).toBe(false);
    expect(tokensOf(tight.text)).toBeLessThanOrEqual(100);
    expect(tight.json.title).toBeUndefined(); // the lean frame has no title: that is the cut
    expect(tight.json.modules).toEqual([]); // and the empty list is complete
    expect(tight.json.budget).toEqual({ truncated: true, kept: 0, locatorsOnly: 0, dropped: 0, frameCut: true });

    const roomy = await call(client, "implementers", { specId: "XSPEC-NONE", maxTokens: 5000 });
    expect(roomy.json.title).toBe("A spec that no file implements");
    expect(roomy.json.budget).toEqual({ truncated: false, kept: 0, locatorsOnly: 0, dropped: 0 });
    expect(roomy.text).not.toContain("frameCut");
    const unlimited = await call(client, "implementers", { specId: "XSPEC-NONE" });
    expect(unlimited.json.budget).toEqual({ truncated: false, kept: 0, locatorsOnly: 0, dropped: 0 });
    expect(unlimited.text).not.toContain("frameCut");
  });

  it("[frame-cut-not-when-frame-whole] an answer cut in its list but with the whole frame says truncated true and no frameCut", () => {
    const entries: BudgetEntry[] = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, full: { id: `n${i}`, pad: "x".repeat(60) }, locator: `n${i}` }));
    const r = budgetAnswer({ base: { name: "whole frame", items: [] }, lean: { items: [] }, lists: [{ field: "items", entries }], maxTokens: 300 });
    expect(r.name).toBe("whole frame"); // the frame is the whole one
    const b = r.budget as Budget;
    expect(b.truncated).toBe(true);
    expect(b.locatorsOnly + b.dropped).toBeGreaterThan(0);
    expect(b.frameCut).toBeUndefined();
    expect(Object.keys(b)).toEqual(["truncated", "kept", "locatorsOnly", "dropped"]);
  });

  it("[frame-cut-every-tool-at-minimum] at the minimum limit every tool that uses the budget says frameCut when its frame lost a field, and never shows truncated true with dropped 0 without it", async () => {
    const cases: Array<{ tool: string; args: Record<string, unknown> }> = [
      { tool: "call_chain", args: { symbol: "lonely", direction: "callers" } },
      { tool: "impact_analysis", args: { nodeId: "XSPEC-NONE" } },
      { tool: "implementers", args: { specId: "XSPEC-NONE" } },
      { tool: "implemented_specs", args: { moduleId: "other/lone.ts" } },
      { tool: "blindspots", args: {} },
    ];
    const problems: string[] = [];
    for (const c of cases) {
      const whole = await call(client, c.tool, c.args);
      const r = await call(client, c.tool, { ...c.args, maxTokens: 100 });
      const b = r.json.budget as Budget | undefined;
      if (!b) {
        problems.push(`${c.tool}: no budget in ${r.text}`);
        continue;
      }
      const lostField = Object.keys(whole.json).some((k) => k !== "budget" && !(k in r.json));
      if (b.truncated && b.dropped === 0 && b.locatorsOnly === 0 && lostField && b.frameCut !== true) problems.push(`${c.tool}: ${JSON.stringify(b)} but ${Object.keys(whole.json).filter((k) => !(k in r.json))} left out`);
      if (b.frameCut === true && !b.truncated) problems.push(`${c.tool}: frameCut without truncated`);
    }
    expect(problems).toEqual([]);
  });

  it("[frame-cut-related] `related` says frameCut when the seed id it repeats was clipped, and not when it is whole", async () => {
    const file = `deep/${"a-directory-with-a-long-name/".repeat(5)}seed.ts`;
    const indexed = await call(client, "index_code", { files: [{ path: file, source: "export function longSeed() { return longNeighbour(); }\nexport function longNeighbour() { return 1; }\n" }] });
    expect(indexed.isError, indexed.text).toBe(false);
    const seedId = `${file}#longSeed`;

    const whole = await call(client, "related", { seedId });
    expect(whole.isError, whole.text).toBe(false);
    expect(whole.json.seedId).toBe(seedId);
    expect((whole.json.nodes as unknown[]).length, whole.text).toBeGreaterThan(0); // the seed is in the graph and has neighbours
    expect(whole.text).not.toContain("frameCut");

    const tight = await call(client, "related", { seedId, maxTokens: 100 });
    expect(tight.isError, tight.text).toBe(false);
    expect(tokensOf(tight.text)).toBeLessThanOrEqual(100);
    expect(tight.json.seedId, tight.text).not.toBe(seedId);
    expect(String(tight.json.seedId).startsWith("deep/a-directory"), tight.text).toBe(true); // the lean frame, not { budget } alone
    expect((tight.json.budget as Budget).frameCut, tight.text).toBe(true);
    expect((tight.json.budget as Budget).truncated).toBe(true);
  });

  it("[frame-cut-budget-alone] when not even the lean frame fits the answer is { budget } alone and it says frameCut too, also with an empty list", () => {
    const entry = (i: number): BudgetEntry => ({ key: `k${i}`, full: { id: `n${i}` }, locator: `n${i}` });
    const lean = { frame: "g".repeat(1500), items: [] };
    const none = budgetAnswer({ base: { frame: "f".repeat(1500), items: [] }, lean, lists: [{ field: "items", entries: [] }], maxTokens: 100 });
    expect(none).toEqual({ budget: { truncated: true, kept: 0, locatorsOnly: 0, dropped: 0, frameCut: true } });
    const some = budgetAnswer({ base: { frame: "f".repeat(1500), items: [] }, lean, lists: [{ field: "items", entries: [entry(0), entry(1)] }], maxTokens: 100 });
    expect(some).toEqual({ budget: { truncated: true, kept: 0, locatorsOnly: 0, dropped: 2, frameCut: true } });
    expect(tokensOf(renderJson(some))).toBeLessThanOrEqual(100);
  });

  it("[frame-cut-same-frame-is-no-cut] a smaller frame that holds every field of the whole one is not a cut of the frame: only the list says it was cut", () => {
    // the whole frame is more than a quarter of the limit, so the lean one is chosen; the lean one is the same fields, so nothing of the frame is lost
    const entries: BudgetEntry[] = Array.from({ length: 40 }, (_, i) => ({ key: `k${i}`, full: { id: `n${i}`, pad: "x".repeat(40) }, locator: `n${i}` }));
    const frame = { name: "x".repeat(150), items: [] };
    const r = budgetAnswer({ base: frame, lean: { ...frame }, lists: [{ field: "items", entries }], maxTokens: 100 });
    expect(r.name).toBe(frame.name);
    const b = r.budget as Budget;
    expect(b.truncated).toBe(true); // 40 entries do not fit
    expect(b.locatorsOnly + b.dropped).toBeGreaterThan(0);
    expect(b.frameCut).toBeUndefined();
    // and the same limit with a lean frame that has fewer fields says it
    const fewer = budgetAnswer({ base: frame, lean: { items: [] }, lists: [{ field: "items", entries }], maxTokens: 100 });
    expect(fewer.name).toBeUndefined();
    expect((fewer.budget as Budget).frameCut).toBe(true);
  });
});

describe("A3: the health warnings survive the minimum limit", () => {
  let client: Client;
  let dir: string;
  // eight languages near the answers: the warning must not be lost when the names do not all fit
  const NEAR = ["go", "dart", "rust", "java", "kotlin", "ruby", "php", "csharp"].map((l, i) => skipped(l, `Language-with-a-long-name-${i}`, i + 1, ["pkg"]));
  beforeAll(async () => {
    ({ client, dir } = await startServer(NEAR));
  }, 120_000);
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["call_chain", { symbol: "nearTheMissingGoFiles", direction: "callers" }],
    ["implementers", { specId: "XSPEC-NEAR" }],
    ["implemented_specs", { moduleId: "pkg/impl.ts" }],
  ] as const)("[health-survives-minimum-%s] at maxTokens 100 the answer still says possiblyIncomplete and names a missing language", async (tool, args) => {
    const whole = await call(client, tool, { ...args });
    const wholeHealth = whole.json.indexHealth as { possiblyIncomplete?: boolean; missingLanguagesNear?: string[] };
    expect(wholeHealth.possiblyIncomplete, "the fixture has to put this answer next to the missing files").toBe(true);

    const r = await call(client, tool, { ...args, maxTokens: 100 });
    expect(r.isError).toBe(false);
    expect(tokensOf(r.text)).toBeLessThanOrEqual(100);
    const health = r.json.indexHealth as { possiblyIncomplete?: boolean; missingLanguagesNear?: string[]; missingLanguagesNearNotShown?: number } | undefined;
    expect(health?.possiblyIncomplete, r.text).toBe(true);
    const named = health?.missingLanguagesNear ?? [];
    expect(named.length).toBeGreaterThan(0);
    expect(named.length + (health?.missingLanguagesNearNotShown ?? 0)).toBe(wholeHealth.missingLanguagesNear!.length);
    expect((r.json.budget as Budget).frameCut).toBe(true);
  });

  it("[health-and-near-name-at-minimum] at maxTokens 100 an answer for a near name keeps both names whole and still says possiblyIncomplete", async () => {
    const r = await call(client, "call_chain", { symbol: "nearTheMissingGoFilez", direction: "callers", maxTokens: 100 });
    expect(r.isError, r.text).toBe(false);
    expect(r.text.length, r.text).toBeLessThanOrEqual(400);
    expect(r.json, r.text).toMatchObject({ requestedSymbol: "nearTheMissingGoFilez", symbol: "nearTheMissingGoFiles", substituted: true });
    expect((r.json.indexHealth as { possiblyIncomplete?: boolean } | undefined)?.possiblyIncomplete, r.text).toBe(true);
    expect((r.json.budget as Budget).frameCut).toBe(true);
  });

  it("[lean-frame-kept-above-the-minimum] a limit the lean frame fits gives the lean frame (the question and the flags), not the smallest one", async () => {
    // the answers have to be cut, so the whole frame is not what they give: eight missing languages make it long
    const r = await call(client, "call_chain", { symbol: "nearTheMissingGoFiles", direction: "callers", maxTokens: 150 });
    expect(r.isError).toBe(false);
    expect(tokensOf(r.text)).toBeLessThanOrEqual(150);
    expect(Object.keys(r.json), r.text).toEqual(expect.arrayContaining(["symbol", "direction", "depth", "mergedDefinitions", "symbolFound"]));
    expect(r.json.symbol).toBe("nearTheMissingGoFiles"); // the smallest frame clips the name to 16 characters
    const i = await call(client, "implementers", { specId: "XSPEC-NEAR", maxTokens: 150 });
    expect(i.json.spec, i.text).toBe("XSPEC-NEAR");
    expect(i.json.origin, i.text).toBeDefined();
  });

  it("[smallest-frame-only-when-lean-does-not-fit] budgetAnswer tries the smallest frame after the lean one and never in its place", () => {
    const entries: BudgetEntry[] = Array.from({ length: 5 }, (_, i) => ({ key: `k${i}`, full: { id: `n${i}`, pad: "x".repeat(60) }, locator: `n${i}` }));
    // the least a limit can be is 100 tokens (400 characters): the frames are sized against that
    const make = (leanLength: number, smallestLength: number) =>
      budgetAnswer({
        base: { question: "q".repeat(900), items: [] },
        lean: { question: "q".repeat(leanLength), keep: "lean", items: [] },
        smallest: { question: "q".repeat(smallestLength), keep: "smallest", items: [] },
        lists: [{ field: "items", entries }],
        maxTokens: 100,
      });
    expect(make(150, 20).keep, "the lean frame fits 400 characters: it is the frame, and the smallest is not tried").toBe("lean");
    const small = make(500, 20);
    expect(small.keep, "the lean frame does not fit 400 characters: the smallest does").toBe("smallest");
    expect((small.budget as Budget).frameCut).toBe(true);
    expect(renderJson(small).length).toBeLessThanOrEqual(400);
    expect(make(500, 450).keep, "not even the smallest fits: { budget } alone").toBeUndefined();
  });

  it("[health-survives-long-symbol] a symbol name as long as the lean frame clips it to still leaves room for the warning", async () => {
    const long = "aVeryLongFunctionNameThatTheLeanFrameClipsAtFortyCharacters";
    const idx = await call(client, "index_code", { files: [{ path: "pkg/long.ts", source: `export function ${long}() { return 1; }\n` }] });
    expect(idx.isError, idx.text).toBe(false);
    const r = await call(client, "call_chain", { symbol: long, direction: "callers", maxTokens: 100 });
        expect(tokensOf(r.text)).toBeLessThanOrEqual(100);
    expect((r.json.indexHealth as { possiblyIncomplete?: boolean } | undefined)?.possiblyIncomplete, r.text).toBe(true);
  });
});

describe("B3: the signatures tool does not read as a clean graph when a language is not in it", () => {
  it("[signatures-mcp-skipped-languages] the answer carries skippedLanguages (as blindspots does); a graph with none keeps the shape it had", async () => {
    const withGo = await startServer([skipped("go", "Go", 12, ["pkg"])]);
    const clean = await startServer([]);
    try {
      const r = await call(withGo.client, "signatures", {});
      expect(r.isError).toBe(false);
      expect(r.json.buckets).toEqual([]); // nothing to group among the files that were read...
      expect(r.json.skippedLanguages, r.text).toEqual([expect.objectContaining({ label: "Go", files: 12, package: "tree-sitter-go" })]); // ...and the answer says what was not read
      const none = await call(clean.client, "signatures", {});
      expect(none.json.skippedLanguages).toBeUndefined();
      expect(Object.keys(none.json).sort()).toEqual(["buckets", "failureBuckets", "filesFailed", "filesWithSignatures", "manifestPresent"]);
    } finally {
      rmSync(withGo.dir, { recursive: true, force: true });
      rmSync(clean.dir, { recursive: true, force: true });
    }
  });
});
