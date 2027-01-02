//
// DEC-146 L1 + L2: the six MCP tools that answer with a list (call_chain, impact_analysis, related, implementers,
// implemented_specs, blindspots) take `maxTokens`, keep the top of their own order whole, demote the next ones to
// `file:line` locators, count what no longer fits, and say in `budget` whether the answer was cut.
//
// Every test below goes in through the MCP protocol (a real `Client` talking to `createMcpServer`) and reads the text a
// caller reads. Sizes are measured here, from that text, with the rule the tool descriptions state (characters / 4);
// nothing is taken from a number the server reports about itself.
//
// `mcp-response-budget-baseline.json` holds what the SAME six calls answered BEFORE this change (captured by running
// this file with EGR_WRITE_BUDGET_BASELINE=1 on the code of origin/main 3fefa56). "Without maxTokens nothing changes" is
// checked against it, not against the new code's own output.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { createMcpServer } from "../src/mcp/server.js";
import { upsertRun, writeManifest } from "../src/code-graph/parse-manifest.js";
import type { FileParseHealth } from "../src/code-graph/parse-health.js";
import type { BudgetEntry } from "../src/mcp/response-budget.js";

// The module under test does not exist in the code the baseline is captured on (origin/main before this change), so it is
// loaded only when the tests run, not when the baseline is captured.
const { budgetAnswer, renderJson, locatorOf, MIN_MAX_TOKENS, MAX_TOKENS_NOTE, FULL_SHARE_WHEN_LOCATORS_DO_NOT_ALL_FIT } = (
  process.env.EGR_WRITE_BUDGET_BASELINE === "1" ? {} : await import("../src/mcp/response-budget.js")
) as typeof import("../src/mcp/response-budget.js");

const BASELINE_PATH = join(__dirname, "fixtures", "mcp-response-budget-baseline.json");
const WRITE_BASELINE = process.env.EGR_WRITE_BUDGET_BASELINE === "1";

/** What the tool descriptions promise: tokens = characters / 4, measured on the whole text the caller receives. */
const tokensOf = (text: string): number => Math.ceil(text.length / 4);

interface Reply {
  text: string;
  isError: boolean;
  json: Record<string, unknown>;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Reply> {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
  const text = res.content[0]!.text;
  let json: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    json = (Array.isArray(parsed) ? { __array: parsed } : parsed) as Record<string, unknown>;
  } catch {
    // an error text is not JSON; the caller of this helper checks isError
  }
  return { text, isError: res.isError === true, json };
}

interface Budget {
  truncated: boolean;
  kept: number;
  locatorsOnly: number;
  dropped: number;
}
type Locator = string;

// --- the fixture graph -------------------------------------------------------------------------------------------

const CALLERS = 60; // c0..c59 call hub directly; u0..u59 call c0..c59 (depth 2)
const LEAVES = 30; // hub calls leaf0..leaf29
const IMPLEMENTING_FILES = 40;
const SPECS_OF_ONE_FILE = 70;
const DECISIONS = 50;
const BLINDSPOTS = 45;
const INDIRECT = 40; // aindirect0..39 call zDirectCallerA, which calls hub2 (with zDirectCallerB and C)

const fph = (path: string, over: Partial<FileParseHealth> = {}): FileParseHealth => ({
  path, language: "typescript", errorNodes: 0, errorExtent: 0, sourceExtent: 40, functions: 1, classes: 0, ...over,
});

/** The calls whose answers are the baseline, and the field that holds each answer's list. */
const CASES = {
  call_chain_callers: { tool: "call_chain", args: { symbol: "hub", direction: "callers", depth: 2 } },
  call_chain_callees: { tool: "call_chain", args: { symbol: "hub", direction: "callees", depth: 1 } },
  call_chain_both: { tool: "call_chain", args: { symbol: "hub", direction: "both", depth: 1 } },
  impact_analysis: { tool: "impact_analysis", args: { nodeId: "SPEC-H", maxHops: 2 } },
  implementers: { tool: "implementers", args: { specId: "XSPEC-H" } },
  implemented_specs: { tool: "implemented_specs", args: { moduleId: "multi.ts" } },
  blindspots: { tool: "blindspots", args: {} },
  related: { tool: "related", args: { seedId: "hub.ts#hub", depth: 2, limit: 1000 } },
} as const;
type CaseName = keyof typeof CASES;

/** For each tool: the lists its answer is made of (in the order they are consumed), and the key that names one entry. */
const LISTS: Record<string, { fields: string[]; idOf: (entry: Record<string, unknown>) => string }> = {
  call_chain: { fields: ["callers", "callees"], idOf: (e) => String(e.id) },
  impact_analysis: { fields: ["decisions"], idOf: (e) => String(e.id) },
  related: { fields: ["nodes"], idOf: (e) => String(e.id) },
  implementers: { fields: ["modules"], idOf: (e) => String(e.module) },
  implemented_specs: { fields: ["specs"], idOf: (e) => String(e.id) },
  blindspots: { fields: ["blindspots"], idOf: (e) => String(e.path) },
};

let dir: string;
let client: Client;
let baseline: Record<string, unknown> = {};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "egr-mcp-budget-"));
  const conn = GraphConnection.open(join(dir, "g.db"));
  await initSchema(conn);
  const manifestPath = join(dir, "graph.parse-manifest.json");
  writeManifest(
    manifestPath,
    upsertRun(
      null,
      dir, // a real root: the files named below do not exist under it, which is `staleFiles`' business, not the budget's
      "t",
      [fph("pkg/ok.ts"), ...Array.from({ length: BLINDSPOTS }, (_, i) => fph(`pkg/bad${i}.ts`, { errorNodes: i + 1, errorExtent: 9, functions: 0 }))],
      "1.0.0",
    ),
  );
  const server = createMcpServer(conn, { manifestPath });
  client = new Client({ name: "budget-test", version: "0.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  const files: Array<{ path: string; source: string }> = [];
  files.push({
    path: "hub.ts",
    source:
      `import { ${Array.from({ length: LEAVES }, (_, i) => `leaf${i}`).join(", ")} } from "./leaves.js";\n` +
      `export function hub() {\n${Array.from({ length: LEAVES }, (_, i) => `  leaf${i}();`).join("\n")}\n  return 1;\n}\n`,
  });
  files.push({ path: "leaves.ts", source: Array.from({ length: LEAVES }, (_, i) => `export function leaf${i}() { return ${i}; }`).join("\n") + "\n" });
  for (let i = 0; i < CALLERS; i++) {
    // names as long as the ones of a real code base: a locator is smaller than a whole entry by about the length of the name
    const name = `callerOfTheHubFunctionWithADescriptiveName${i}`;
    files.push({ path: `c${i}.ts`, source: `import { hub } from "./hub.js";\nexport function ${name}() { return hub(); }\n` });
    files.push({ path: `u${i}.ts`, source: `import { ${name} } from "./c${i}.js";\nexport function upstreamOfTheCallerWithADescriptiveName${i}() { return ${name}(); }\n` });
  }
  // Two functions that start on the same line of the same file: two entries, and an answer that says `truncated: false` holds both.
  files.push({ path: "dup.ts", source: `import { hub } from "./hub.js";\nexport const dupA = () => hub(), dupB = () => hub();\n` });
  // A second hub whose DIRECT callers sort LAST by file name and whose indirect callers sort first: with a limit, the callers
  // that call it directly must be the ones that stay whole, not the files that come first in the alphabet.
  files.push({ path: "hub2.ts", source: "export function hub2() { return 2; }\n" });
  for (const d of ["A", "B", "C"]) files.push({ path: `zdirect${d}.ts`, source: `import { hub2 } from "./hub2.js";\nexport function zDirectCaller${d}() { return hub2(); }\n` });
  for (let i = 0; i < INDIRECT; i++) {
    files.push({ path: `aindirect${i}.ts`, source: `import { zDirectCallerA } from "./zdirectA.js";\nexport function aIndirectCaller${i}() { return zDirectCallerA(); }\n` });
  }
  for (let i = 0; i < IMPLEMENTING_FILES; i++) {
    files.push({ path: `impl${i}.ts`, source: `// implements XSPEC-H\nexport function impl${i}a() { return 1; }\nexport function impl${i}b() { return 2; }\n` });
  }
  files.push({ path: "multi.ts", source: Array.from({ length: SPECS_OF_ONE_FILE }, (_, i) => `// implements XSPEC-M${i}`).join("\n") + "\nexport function multi() { return 1; }\n" });
  await call(client, "index_code", { files });

  const docs = [{ content: "---\nid: SPEC-H\n---\n# The contract the hub function keeps" }];
  for (let i = 0; i < DECISIONS; i++) docs.push({ content: `---\nid: DEC-H${i}\nimpacts: [SPEC-H]\n---\n# Decision ${i} about the contract the hub function keeps` });
  await call(client, "index_docs", { docs });

  if (!WRITE_BASELINE) baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, unknown>;
}, 120_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The locator an entry of the fixture must have: `file:line` for a function (the fixture knows its lines), else its file or its id. */
function expectedLocator(tool: string, entry: Record<string, unknown>): string {
  if (tool === "call_chain") {
    const file = String(entry.file);
    const leaf = /^leaf(\d+)$/.exec(String(entry.name));
    return locatorOf({ id: String(entry.id), file, line: leaf ? Number(leaf[1]) + 1 : 2 }); // leaves.ts: one function per line; every other file: line 2
  }
  if (tool === "implementers") return String(entry.module);
  if (tool === "blindspots") return String(entry.path);
  return String(entry.id);
}

/**
 * The entries of the answer with no limit, in the order a limit consumes them: for `call_chain` the nearer ones first (1 call
 * away before 2), ties in the order the tool lists them, across callers and callees; every other tool in its own order.
 */
async function consumptionOrder(c: { tool: string; args: Record<string, unknown> }, whole: Reply): Promise<Array<Record<string, unknown>>> {
  const lists = parts(c.tool, whole.json).map((p) => p.full);
  if (c.tool !== "call_chain") return lists.flat();
  const direct = await call(client, c.tool, { ...c.args, depth: 1 });
  const nearIds = new Set(parts(c.tool, direct.json).flatMap((p) => p.full.map((e) => String(e.id))));
  return lists
    .flatMap((entries, li) => entries.map((e, ei) => ({ e, li, ei, rank: nearIds.has(String(e.id)) ? 1 : 2 })))
    .sort((a, b) => a.rank - b.rank || a.li - b.li || a.ei - b.ei)
    .map((x) => x.e);
}

/** What a list entry looks like with the budget machinery removed: the answer of the tool before this change. */
function withoutBudget(name: CaseName, json: Record<string, unknown>): unknown {
  if (name === "related") return json.nodes; // `related` used to answer a bare array; it now answers { seedId, nodes, budget }
  const { budget: _budget, ...rest } = json;
  void _budget;
  return rest;
}

function parts(tool: string, json: Record<string, unknown>): Array<{ field: string; full: Array<Record<string, unknown>>; locators: Locator[] }> {
  return LISTS[tool]!.fields.map((field) => ({
    field,
    full: (json[field] as Array<Record<string, unknown>> | undefined) ?? [],
    locators: (json[`${field}Locators`] as Locator[] | undefined) ?? [],
  }));
}

if (WRITE_BASELINE) {
  describe("baseline capture (EGR_WRITE_BUDGET_BASELINE=1, run on the code BEFORE the change)", () => {
    it("writes the answers of the six tools without maxTokens", async () => {
      const out: Record<string, unknown> = {};
      for (const [name, c] of Object.entries(CASES)) {
        const r = await call(client, c.tool, { ...c.args });
        expect(r.isError).toBe(false);
        out[name] = (r.json as { __array?: unknown }).__array ?? r.json;
      }
      writeFileSync(BASELINE_PATH, JSON.stringify(out, null, 1) + "\n");
    }, 120_000);
  });
} else {
  describe("DEC-146 L1/L2: a hard token limit on MCP list answers", () => {
    // ---- the two tests the decision names ----------------------------------------------------------------------

    it("an MCP call_chain on a hub function with maxTokens set returns at most that many tokens, keeps the top-ranked nodes whole, reports the rest as file:line locators, and says how many it dropped", async () => {
      const MAX = 500;
      const call1 = { symbol: "hub", direction: "callers", depth: 2 };
      const whole = await call(client, "call_chain", call1);
      const cut = await call(client, "call_chain", { ...call1, maxTokens: MAX });
      expect(cut.isError).toBe(false);

      // at most that many tokens: the text the caller receives, measured here
      expect(tokensOf(cut.text)).toBeLessThanOrEqual(MAX);
      expect(tokensOf(whole.text)).toBeGreaterThan(MAX); // the hub really is bigger than the limit, or this proves nothing

      // the top of the order stays whole: the same entries, in the same order, as the answer with no limit (nearer callers first)
      const order = await consumptionOrder({ tool: "call_chain", args: call1 }, whole);
      const kept = cut.json.callers as Array<{ id: string; name: string; file: string }>;
      const locators = cut.json.callersLocators as Locator[];
      expect(kept.length).toBeGreaterThan(0);
      expect(kept).toEqual(order.slice(0, kept.length));

      // the next ones are reported as file:line locators
      expect(locators.length).toBeGreaterThan(0);
      expect(locators).toEqual(order.slice(kept.length, kept.length + locators.length).map((n) => expectedLocator("call_chain", n)));
      for (const l of locators) expect(l).toMatch(/^[\w.]+\.ts:\d+$/);

      // and it says how many it dropped, and the numbers add up to the answer with no limit
      const budget = cut.json.budget as Budget;
      expect(budget).toEqual({ truncated: true, kept: kept.length, locatorsOnly: locators.length, dropped: order.length - kept.length - locators.length });
      expect(budget.dropped).toBeGreaterThan(0);
      expect(budget.kept + budget.locatorsOnly + budget.dropped).toBe(order.length);
    });

    it("an MCP result that had to be cut says truncated true with the dropped count, and a result that fit says truncated false, so a cut answer never reads as the complete answer", async () => {
      const cut = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 2, maxTokens: 400 });
      const cutBudget = cut.json.budget as Budget;
      expect(cutBudget.truncated).toBe(true);
      expect(cutBudget.dropped).toBeGreaterThan(0);
      expect(cut.text).toContain('"truncated": true');

      const fit = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 2, maxTokens: 100_000 });
      expect(fit.json.budget).toEqual({ truncated: false, kept: (fit.json.callers as unknown[]).length, locatorsOnly: 0, dropped: 0 });
      expect(fit.text).toContain('"truncated": false');
      expect(fit.json.callersLocators).toBeUndefined();

      // an answer with no limit at all still says so: "complete" is stated, not implied by the absence of a field
      const unlimited = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 2 });
      expect((unlimited.json.budget as Budget).truncated).toBe(false);
      expect((unlimited.json.budget as Budget).dropped).toBe(0);
      expect(unlimited.text).toContain('"truncated": false');

      // the same for a tool that is not call_chain
      const impactCut = await call(client, "impact_analysis", { nodeId: "SPEC-H", maxHops: 2, maxTokens: 400 });
      expect((impactCut.json.budget as Budget).truncated).toBe(true);
      expect((impactCut.json.budget as Budget).dropped + (impactCut.json.budget as Budget).locatorsOnly).toBeGreaterThan(0);
      const impactFit = await call(client, "impact_analysis", { nodeId: "SPEC-H", maxHops: 2, maxTokens: 100_000 });
      expect((impactFit.json.budget as Budget).truncated).toBe(false);
    });

    // ---- without maxTokens, nothing but the budget field changes ------------------------------------------------

    it.each(Object.keys(CASES) as CaseName[])("without maxTokens the answer of %s is the answer it gave before this change, plus budget.truncated false", async (name) => {
      const c = CASES[name];
      const r = await call(client, c.tool, { ...c.args });
      expect(r.isError).toBe(false);
      if (name === "related") {
        // The `related` entry of the baseline was captured again when its ranking changed (seeded, popular nodes lowered).
        // Nodes of equal rank came back in the order the engine happened to return them, and that order is not the same on
        // every call (measured: 5 runs of the old order against this baseline, 2 of them differed). They now come back by id,
        // so "the top of the order" is the same on every call. So: the same nodes with the same ranks, in rank order.
        const was = baseline[name] as Array<{ id: string; rank: number }>;
        const now = withoutBudget(name, r.json) as Array<{ id: string; rank: number }>;
        // (the ranks are floats a PageRank produced: the baseline was captured on one platform, so they are compared to 9 places)
        const wasById = new Map(was.map((n) => [n.id, n]));
        expect(now.map((n) => n.id).sort()).toEqual(was.map((n) => n.id).sort());
        for (const n of now) {
          const w = wasById.get(n.id)!;
          expect({ ...n, rank: 0 }).toEqual({ ...w, rank: 0 });
          expect(Math.abs(n.rank - w.rank)).toBeLessThan(1e-9);
        }
        expect(now.map((n) => n.id)).toEqual([...now].sort((a, b) => b.rank - a.rank || (a.id < b.id ? -1 : 1)).map((n) => n.id));
      } else if (name === "blindspots") {
        // XSPEC-560: blindspots also says what was not indexed; this manifest, written without that record, is "unknown".
        // It also says which version of each indexed folder the graph holds: none was recorded here.
        const { notIndexed, indexVersions, ...before } = withoutBudget(name, r.json) as { notIndexed?: { unknownRoots?: string[]; files?: number }; indexVersions?: unknown };
        expect(indexVersions).toEqual([{ root: dir }]);
        expect(notIndexed).toMatchObject({ unknownRoots: [dir] });
        expect(notIndexed?.files).toBeUndefined();
        expect(before).toEqual(baseline[name]);
      } else {
        expect(withoutBudget(name, r.json)).toEqual(baseline[name]);
      }
      const budget = r.json.budget as Budget;
      expect(budget.truncated).toBe(false);
      expect(budget.locatorsOnly).toBe(0);
      expect(budget.dropped).toBe(0);
      // the whole list is in the answer, in the order it always had
      for (const p of parts(c.tool, r.json)) expect(p.locators).toEqual([]);
    });

    // ---- every one of the six tools takes the limit -------------------------------------------------------------

    it.each(Object.keys(CASES) as CaseName[])("%s: maxTokens 700 holds, keeps the top of its own order whole, and counts every entry exactly once", async (name) => {
      const c = CASES[name];
      const whole = await call(client, c.tool, { ...c.args });
      const cut = await call(client, c.tool, { ...c.args, maxTokens: 700 });
      expect(cut.isError).toBe(false);
      expect(tokensOf(whole.text)).toBeGreaterThan(700); // the fixture is big enough for this tool, or the test proves nothing
      expect(tokensOf(cut.text)).toBeLessThanOrEqual(700);

      const budget = cut.json.budget as Budget;
      expect(budget.truncated).toBe(true);

      // entries of the answer with no limit, in the order a limit consumes them
      const order = await consumptionOrder(c, whole);
      const idOf = LISTS[c.tool]!.idOf;
      const flatWhole = order.map(idOf);
      const flatKept = parts(c.tool, cut.json).flatMap((p) => p.full.map(idOf));
      const flatLoc = parts(c.tool, cut.json).flatMap((p) => p.locators);

      // H2: what stays whole is the top of that order; then the next ones are locators (as the short string of each); the rest are only counted
      const wholeParts = parts(c.tool, whole.json);
      parts(c.tool, cut.json).forEach((p, i) => {
        const inList = new Set(wholeParts[i]!.full.map(idOf));
        const mine = (from: number, to: number) => order.slice(from, to).filter((e) => inList.has(idOf(e)));
        expect(p.full.map(idOf), `${p.field}: whole entries`).toEqual(mine(0, flatKept.length).map(idOf));
        expect(p.locators, `${p.field}: locators`).toEqual(mine(flatKept.length, flatKept.length + flatLoc.length).map((e) => expectedLocator(c.tool, e)));
      });
      expect(budget.kept).toBe(flatKept.length);
      expect(budget.locatorsOnly).toBe(flatLoc.length);
      expect(budget.kept + budget.locatorsOnly + budget.dropped).toBe(flatWhole.length);
      expect(budget.locatorsOnly + budget.dropped).toBeGreaterThan(0);

      // a whole entry is the entry it always was
      const wholeEntries = parts(c.tool, whole.json).flatMap((p) => p.full);
      for (const p of parts(c.tool, cut.json)) for (const e of p.full) expect(wholeEntries).toContainEqual(e);
    });

    it("related answers { seedId, nodes, budget } where it used to answer a bare array", async () => {
      const r = await call(client, "related", { seedId: "hub.ts#hub", depth: 2, limit: 5 });
      expect(r.json.seedId).toBe("hub.ts#hub");
      expect((r.json.nodes as unknown[]).length).toBe(5);
      expect(r.json.budget).toEqual({ truncated: false, kept: 5, locatorsOnly: 0, dropped: 0 });
    });

    // ---- sizes: never above the limit, whatever the limit ---------------------------------------------------------

    it("no limit is ever exceeded: a sweep of sizes, including the exact size of the whole answer and one token under it, over all six tools", async () => {
      const problems: string[] = [];
      for (const [name, c] of Object.entries(CASES)) {
        // the answer with every entry whole and the duplicates counted once is what "fits exactly" is measured on
        const whole = await call(client, c.tool, { ...c.args, maxTokens: 1_000_000 });
        expect((whole.json.budget as Budget).truncated).toBe(false);
        const exact = tokensOf(whole.text);
        const sizes = new Set<number>([100, 101, 110, 150, 199, 200, 257, 300, 480, 640, 1000, 1500, 2500, exact - 1, exact, exact + 1]);
        for (let s = 100; s <= 400; s += 13) sizes.add(s);
        for (const maxTokens of sizes) {
          if (maxTokens < 100) continue; // below the floor the limit is raised to it; see the next test
          const r = await call(client, c.tool, { ...c.args, maxTokens });
          if (r.isError) {
            problems.push(`${name} @${maxTokens}: isError ${r.text.slice(0, 80)}`);
            continue;
          }
          if (tokensOf(r.text) > maxTokens) problems.push(`${name} @${maxTokens}: ${tokensOf(r.text)} tokens`);
          const b = r.json.budget as Budget | undefined;
          if (!b) {
            problems.push(`${name} @${maxTokens}: no budget field`);
            continue;
          }
          const ps = parts(c.tool, r.json);
          const kept = ps.reduce((n, p) => n + p.full.length, 0);
          const locs = ps.reduce((n, p) => n + p.locators.length, 0);
          if (b.kept !== kept || b.locatorsOnly !== locs) problems.push(`${name} @${maxTokens}: budget says ${JSON.stringify(b)} but the answer holds ${kept} whole and ${locs} locators`);
          // an entry that is not whole means truncated; and truncated with every entry whole is only the lean frame (the fields
          // around the list are shortened), which has no `definitions` / `indexHealth` detail in it
          if ((b.locatorsOnly > 0 || b.dropped > 0) && !b.truncated) problems.push(`${name} @${maxTokens}: truncated false with ${JSON.stringify(b)}`);
          if (b.truncated && b.locatorsOnly === 0 && b.dropped === 0 && "definitions" in r.json) problems.push(`${name} @${maxTokens}: truncated true, nothing cut, and the whole frame is there`);
        }
        // the size that holds the whole answer exactly is not cut; one token less is
        const atExact = await call(client, c.tool, { ...c.args, maxTokens: exact });
        if ((atExact.json.budget as Budget).truncated) problems.push(`${name}: maxTokens ${exact} holds the whole answer but it was cut`);
        const under = await call(client, c.tool, { ...c.args, maxTokens: exact - 1 });
        if (!(under.json.budget as Budget).truncated) problems.push(`${name}: maxTokens ${exact - 1} cannot hold the whole answer but it was not cut`);
      }
      expect(problems).toEqual([]);
    }, 120_000);

    it("a limit below the floor of 100 is raised to it, not refused, and the answer still fits in 100 tokens and says it was cut", async () => {
      for (const [name, c] of Object.entries(CASES)) {
        for (const maxTokens of [1, 30, 99]) {
          const r = await call(client, c.tool, { ...c.args, maxTokens });
          expect(r.isError, `${name} @${maxTokens}`).toBe(false);
          expect(tokensOf(r.text), `${name} @${maxTokens}`).toBeLessThanOrEqual(100);
          const b = r.json.budget as Budget;
          expect(b.truncated, `${name} @${maxTokens}`).toBe(true);
          expect(b.kept + b.locatorsOnly + b.dropped, `${name} @${maxTokens}`).toBeGreaterThan(0);
        }
      }
    });

    it("a limit too small for even one entry answers kept 0 and the count dropped, not an error", async () => {
      // the entries of this graph are small; this one is not: a decision whose title alone is longer than the whole limit
      const big = await call(client, "index_docs", {
        docs: [
          { content: "---\nid: SPEC-BIG\n---\n# spec" },
          ...Array.from({ length: 30 }, (_, i) => ({ content: `---\nid: DEC-BIG${i}\nimpacts: [SPEC-BIG]\n---\n# ${"long ".repeat(120)}${i}` })),
        ],
      });
      expect(big.isError).toBe(false);
      const r = await call(client, "impact_analysis", { nodeId: "SPEC-BIG", maxHops: 1, maxTokens: 100 });
      expect(r.isError).toBe(false);
      expect(tokensOf(r.text)).toBeLessThanOrEqual(100);
      const b = r.json.budget as Budget;
      expect(b.kept).toBe(0);
      expect(b.truncated).toBe(true);
      expect(b.kept + b.locatorsOnly + b.dropped).toBe(30);
      expect(b.dropped).toBeGreaterThan(0); // 30 locators do not fit in 100 tokens either
    });

    // ---- the frame of the answer ----------------------------------------------------------------------------------

    it("the fields around the lists are still in a limited answer: call_chain keeps its definitions and symbolFound, and indexHealth stays when it fits", async () => {
      const r = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 2, maxTokens: 1000 });
      expect(r.json.symbol).toBe("hub");
      expect(r.json.symbolFound).toBe(true);
      expect(r.json.mergedDefinitions).toBe(1);
      expect(r.json.definitions).toEqual([{ id: "hub.ts#hub", file: "hub.ts", startLine: 2 }]);
      expect(r.json.indexHealth).toBeDefined(); // the manifest of this graph has blindspots in pkg/ and the stale count of the whole graph
      expect((r.json.budget as Budget).truncated).toBe(true); // the answer was cut, and the frame did not stop it from saying so
      expect((r.json.budget as { frameCut?: boolean }).frameCut).toBeUndefined(); // the list was cut, the frame was not
    });

    it("two functions that start on the same line of one file are two entries: an answer that says truncated false holds both, and a cut answer counts both", async () => {
      const unlimited = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 1 });
      const ids = (unlimited.json.callers as Array<{ id: string }>).map((n) => n.id);
      expect(ids).toContain("dup.ts#dupA");
      expect(ids).toContain("dup.ts#dupB");

      const fits = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 1, maxTokens: 1_000_000 });
      const shown = (fits.json.callers as Array<{ id: string }>).map((n) => n.id);
      expect(fits.json.budget).toEqual({ truncated: false, kept: ids.length, locatorsOnly: 0, dropped: 0 });
      expect(shown).toContain("dup.ts#dupA");
      expect(shown).toContain("dup.ts#dupB");

      // cut to locators: both are there (the same string twice: the same file, the same line), and the counts add up to all of them
      const cut = await call(client, "call_chain", { symbol: "hub", direction: "callers", depth: 1, maxTokens: 300 });
      const b = cut.json.budget as Budget;
      expect(b.kept + b.locatorsOnly + b.dropped).toBe(ids.length);
    });

    it("a locator is a short string: file:line for a function, so a cut answer names far more entries than whole entries alone could", async () => {
      const call1 = { symbol: "hub", direction: "callers", depth: 2 };
      const whole = await call(client, "call_chain", call1);
      const MAX = 800;
      const cut = await call(client, "call_chain", { ...call1, maxTokens: MAX });
      const b = cut.json.budget as Budget;
      const locators = cut.json.callersLocators as string[];
      expect(locators.length).toBeGreaterThan(0);
      for (const l of locators) expect(l).toMatch(/^[\w.]+\.ts:2$/); // every function of the fixture's callers is on line 2 of its file
      // what whole entries alone would have named in the same limit: the room that is not the frame, over what one entry costs
      const entryChars = JSON.stringify(whole.json.callers, null, 2).length / (whole.json.callers as unknown[]).length;
      const frameChars = whole.text.length - JSON.stringify(whole.json.callers, null, 2).length;
      const wholeOnly = Math.floor((MAX * 4 - frameChars) / entryChars);
      expect(b.kept + b.locatorsOnly).toBeGreaterThan(2 * wholeOnly);
      expect(b.kept).toBeGreaterThan(0);
    });

    it("when only a few entries have to be reduced the room is not wasted: no more whole entry would fit", async () => {
      const call1 = { symbol: "hub", direction: "callers", depth: 1 };
      const whole = await call(client, "call_chain", call1);
      // the largest limit that is still too small for the whole answer
      const maxTokens = tokensOf(whole.text) - 1;
      const cut = await call(client, "call_chain", { ...call1, maxTokens });
      expect((cut.json.budget as Budget).truncated).toBe(true);
      const b = cut.json.budget as Budget;
      expect(b.locatorsOnly).toBeGreaterThan(0);
      expect(b.locatorsOnly).toBeLessThan(5); // "only a few"
      expect(b.dropped).toBe(0);
      // the answer one whole entry further along (the first locator turned into its whole entry) would not fit
      const wholeCallers = whole.json.callers as Array<Record<string, unknown>>;
      const rebuilt = Object.fromEntries(
        Object.entries(cut.json).flatMap(([key, value]): Array<[string, unknown]> => {
          if (key === "callers") return [[key, wholeCallers.slice(0, b.kept + 1)]];
          if (key === "callersLocators") return b.locatorsOnly > 1 ? [[key, (value as string[]).slice(1)]] : [];
          if (key === "budget") return [[key, { truncated: b.locatorsOnly > 1, kept: b.kept + 1, locatorsOnly: b.locatorsOnly - 1, dropped: 0 }]];
          return [[key, value]];
        }),
      );
      expect(JSON.stringify(rebuilt, null, 2).length).toBeGreaterThan(maxTokens * 4);
    });

    it("call_chain with a limit keeps the callers that call it directly whole, even when their files sort last", async () => {
      const call1 = { symbol: "hub2", direction: "callers", depth: 2 };
      const whole = await call(client, "call_chain", call1);
      const wholeCallers = whole.json.callers as Array<{ id: string; file: string }>;
      expect(wholeCallers.length).toBe(3 + INDIRECT);
      // with no limit the order is the one it always had: by file name, so the indirect callers come first
      expect(wholeCallers[0]!.file).toMatch(/^aindirect/);
      expect(wholeCallers[wholeCallers.length - 1]!.file).toBe("zdirectC.ts");

      const cut = await call(client, "call_chain", { ...call1, maxTokens: 600 });
      const kept = cut.json.callers as Array<{ id: string; file: string }>;
      expect(kept.length).toBeGreaterThanOrEqual(3);
      expect(kept.slice(0, 3).map((n) => n.file)).toEqual(["zdirectA.ts", "zdirectB.ts", "zdirectC.ts"]); // nearest first, then the order it always had
      expect(kept.slice(3).every((n) => /^aindirect/.test(n.file))).toBe(true); // what is left over is the indirect ones
      const b = cut.json.budget as Budget;
      expect(b.truncated).toBe(true);
      expect(b.kept + b.locatorsOnly + b.dropped).toBe(3 + INDIRECT);
      // and with both directions the nearer ones of either list come before the farther ones of the other
      const both = await call(client, "call_chain", { symbol: "hub", direction: "both", depth: 1, maxTokens: 300 });
      expect((both.json.budget as Budget).truncated).toBe(true);
    });

    it("call_chain on a name that many functions share: the list of definitions does not eat the answer, the callers do get the limit", async () => {
      const DEFS = 60;
      const own = mkdtempSync(join(tmpdir(), "egr-mcp-defs-"));
      const conn = GraphConnection.open(join(own, "g.db"));
      await initSchema(conn);
      const server = createMcpServer(conn, {});
      const c = new Client({ name: "budget-defs", version: "0.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), c.connect(ct)]);
      try {
        const files = Array.from({ length: DEFS }, (_, i) => ({
          path: `packages/service-${i}/src/start.ts`,
          source: `export function boot() { return ${i}; }\nexport function callerOfBootWithADescriptiveName${i}() { return boot(); }\n`,
        }));
        await call(c, "index_code", { files });
        const args = { symbol: "boot", direction: "callers", depth: 1 };
        const whole = await call(c, "call_chain", args);
        expect((whole.json.definitions as unknown[]).length).toBe(DEFS);
        expect((whole.json.callers as unknown[]).length).toBe(DEFS);

        for (const maxTokens of [1000, 2000, 4000]) {
          const r = await call(c, "call_chain", { ...args, maxTokens });
          const b = r.json.budget as Budget;
          expect(tokensOf(r.text)).toBeLessThanOrEqual(maxTokens);
          expect(b.truncated).toBe(true);
          expect(b.kept + b.locatorsOnly + b.dropped).toBe(DEFS);
          expect(b.kept).toBeGreaterThan(0);
          // everything that is not about the callers is at most a quarter of the limit
          const { callers: _callers, callersLocators: _locators, ...frame } = r.json;
          expect(renderJson(frame).length).toBeLessThanOrEqual(maxTokens * 4 * 0.25 + 100); // 100: the counts in `budget`, the two keys
          // the definitions are places to choose a `file` from, and the answer says how many it left out
          expect(r.json.definitions).toBeUndefined();
          const shown = r.json.definitionsLocators as string[];
          expect(shown.length).toBeGreaterThan(0);
          expect(shown[0]).toMatch(/^packages\/service-\d+\/src\/start\.ts:1$/);
          expect(r.json.definitionsNotShown).toBe(DEFS - shown.length);
          expect(r.json.mergedDefinitions).toBe(DEFS);
        }
        // a limit that holds the whole answer still gives the whole list of definitions
        const roomy = await call(c, "call_chain", { ...args, maxTokens: tokensOf(whole.text) + 50 });
        expect((roomy.json.definitions as unknown[]).length).toBe(DEFS);
        expect((roomy.json.budget as Budget).truncated).toBe(false);
      } finally {
        rmSync(own, { recursive: true, force: true });
      }
    });

    it("the shared description of maxTokens is at most 350 characters, says it is an approximation, and is in all six tools", async () => {
      expect(MAX_TOKENS_NOTE.length).toBeLessThanOrEqual(350);
      const { tools } = await client.listTools();
      for (const name of Object.keys(LISTS)) {
        const t = tools.find((x) => x.name === name)!;
        expect(t, name).toBeDefined();
        expect(Object.keys((t.inputSchema as { properties: Record<string, unknown> }).properties), name).toContain("maxTokens");
        expect(t.description, name).toContain(MAX_TOKENS_NOTE);
      }
      expect(MAX_TOKENS_NOTE).toMatch(/characters \/ 4/);
      expect(MAX_TOKENS_NOTE).toMatch(/estimate/);
      expect(MAX_TOKENS_NOTE).toMatch(/budget\.truncated: false/);
      expect(MAX_TOKENS_NOTE).toMatch(/popular/);
    });

    // ---- the budget function itself, where a frame is too big -------------------------------------------------------

    it("a frame too big for the limit is replaced by the lean one, and when even that does not fit by { budget } alone: always within the limit, and always saying it was cut", () => {
      const entry = (i: number): BudgetEntry => ({ key: `k${i}`, full: { id: `n${i}`, big: "x".repeat(50) }, locator: `n${i}` });
      const lists = [{ field: "items", entries: Array.from({ length: 20 }, (_, i) => entry(i)) }];
      const answer = (maxTokens: number | undefined, frame: string) =>
        budgetAnswer({
          base: { frame, items: [] },
          lean: { frame: frame.slice(0, 10), items: [] },
          lists,
          maxTokens,
        });

      // the whole frame fits with room to spare
      const roomy = answer(2000, "small frame");
      expect(roomy.frame).toBe("small frame");
      // the whole frame (1500 characters) cannot be in 100 tokens (400 characters): the lean one is
      const lean = answer(100, "f".repeat(1500));
      expect(lean.frame).toBe("f".repeat(10));
      expect(tokensOf(renderJson(lean))).toBeLessThanOrEqual(100);
      expect((lean.budget as Budget).truncated).toBe(true);
      // every entry fits next to the lean frame, but the frame is not the whole one: the answer does not say "complete"
      const fewEntries = [{ field: "items", entries: [entry(0), entry(1)] }];
      const leanAllWhole = budgetAnswer({ base: { frame: "f".repeat(1500), items: [] }, lean: { frame: "g", items: [] }, lists: fewEntries, maxTokens: 100 });
      expect(leanAllWhole.frame).toBe("g");
      expect(leanAllWhole.budget).toEqual({ truncated: true, kept: 2, locatorsOnly: 0, dropped: 0, frameCut: true }); // the frame lost a field: `dropped: 0` must not read as "complete"
      const wholeAllWhole = budgetAnswer({ base: { frame: "f", items: [] }, lean: { frame: "g", items: [] }, lists: fewEntries, maxTokens: 100 });
      expect(wholeAllWhole.budget).toEqual({ truncated: false, kept: 2, locatorsOnly: 0, dropped: 0 });
      // a lean frame that is itself too big: nothing but the budget, which counts every entry as dropped
      const bare = budgetAnswer({ base: { frame: "f".repeat(1500), items: [] }, lean: { frame: "g".repeat(1500), items: [] }, lists, maxTokens: 100 });
      expect(bare).toEqual({ budget: { truncated: true, kept: 0, locatorsOnly: 0, dropped: 20, frameCut: true } });
      expect(tokensOf(renderJson(bare))).toBeLessThanOrEqual(100);
      // an empty list does not make the answer look complete when its frame had to be cut
      const none = budgetAnswer({ base: { frame: "f".repeat(1500), items: [] }, lean: { frame: "g".repeat(1500), items: [] }, lists: [{ field: "items", entries: [] }], maxTokens: 100 });
      expect(none).toEqual({ budget: { truncated: true, kept: 0, locatorsOnly: 0, dropped: 0, frameCut: true } });
    });

    it("whatever the sizes of the entries and of the limit, the answer is within the limit and kept, locatorsOnly and dropped add up to the entries counted once", () => {
      let seed = 7;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
      const problems: string[] = [];
      for (let round = 0; round < 60; round++) {
        const count = Math.floor(rnd() * 80);
        const entries: BudgetEntry[] = Array.from({ length: count }, (_, i) => {
          const dup = i > 0 && rnd() < 0.15; // some entries share a place with the one before
          const key = dup ? `k${i - 1}` : `k${i}`;
          return { key, full: { id: `n${i}`, text: "t".repeat(Math.floor(rnd() * 300)) }, locator: `f${i}.ts:${i + 1}` };
        });
        const distinct = new Set(entries.map((e) => e.key)).size;
        for (const maxTokens of [1, 99, 100, 101, 137, 256, 400, 1000, 3000, 50_000]) {
          const out = budgetAnswer({ base: { name: "x", items: [] }, lean: { items: [] }, lists: [{ field: "items", entries }], maxTokens });
          const size = tokensOf(renderJson(out));
          const b = out.budget as Budget;
          const wholeN = (out.items as unknown[]).length;
          const locN = ((out.itemsLocators as unknown[] | undefined) ?? []).length;
          if (size > Math.max(maxTokens, MIN_MAX_TOKENS)) problems.push(`round ${round} @${maxTokens}: ${size} tokens`);
          if (b.kept + b.locatorsOnly + b.dropped !== distinct) problems.push(`round ${round} @${maxTokens}: ${JSON.stringify(b)} for ${distinct} places`);
          if (b.kept !== wholeN || b.locatorsOnly !== locN) problems.push(`round ${round} @${maxTokens}: budget disagrees with the lists`);
          // truncated is true when an entry is not whole, or when the whole frame (`name`) is not in the answer
          if (b.truncated !== (b.kept < distinct || out.name === undefined)) problems.push(`round ${round} @${maxTokens}: truncated ${b.truncated} with ${JSON.stringify(b)}`);
        }
      }
      expect(problems).toEqual([]);
    });

    it("when the locators of everything do not fit either, whole entries take at most 75% of the limit and the rest of it goes to locators", () => {
      expect(FULL_SHARE_WHEN_LOCATORS_DO_NOT_ALL_FIT).toBe(0.75);
      const entries: BudgetEntry[] = Array.from({ length: 400 }, (_, i) => ({ key: `k${i}`, full: { id: `n${i}`, pad: "x".repeat(100) }, locator: `some/path/file${i}.ts:${i + 1}` }));
      const maxTokens = 1000;
      const out = budgetAnswer({ base: { items: [] }, lean: { items: [] }, lists: [{ field: "items", entries }], maxTokens });
      const b = out.budget as Budget;
      const items = out.items as unknown[];
      expect(b.dropped).toBeGreaterThan(0); // the locators of all 400 are 400 * ~40 characters: more than the limit
      expect(b.locatorsOnly).toBeGreaterThan(0); // and still some of the limit went to locators
      expect(tokensOf(renderJson(out))).toBeLessThanOrEqual(maxTokens);
      const wholeShare = JSON.stringify({ items, budget: b }, null, 2).length;
      expect(wholeShare).toBeLessThanOrEqual(0.75 * maxTokens * 4);
      // and the whole entries are as many as that share allows
      expect(JSON.stringify({ items: entries.slice(0, items.length + 1).map((e) => e.full), budget: b }, null, 2).length).toBeGreaterThan(0.75 * maxTokens * 4);
    });

    it("when the locators of everything do fit, whole entries take everything they leave: one more whole entry would not fit", () => {
      const entries: BudgetEntry[] = Array.from({ length: 60 }, (_, i) => ({ key: `k${i}`, full: { id: `n${i}`, pad: "x".repeat(60) }, locator: `f${i}.ts:${i + 1}` }));
      for (const maxTokens of [300, 450, 600, 800]) {
        const out = budgetAnswer({ base: { items: [] }, lean: { items: [] }, lists: [{ field: "items", entries }], maxTokens });
        const b = out.budget as Budget;
        const limit = maxTokens * 4;
        expect(b.dropped, `@${maxTokens}`).toBe(0);
        expect(b.locatorsOnly, `@${maxTokens}`).toBeGreaterThan(0);
        expect(renderJson(out).length, `@${maxTokens}`).toBeLessThanOrEqual(limit);
        // turn the first locator into its whole entry: that answer is over the limit
        const items = out.items as unknown[];
        const locs = (out.itemsLocators as string[]).slice(1);
        const bigger = { items: entries.slice(0, items.length + 1).map((e) => e.full), ...(locs.length > 0 ? { itemsLocators: locs } : {}), budget: { truncated: locs.length > 0, kept: items.length + 1, locatorsOnly: locs.length, dropped: 0 } };
        expect(renderJson(bigger).length, `@${maxTokens}`).toBeGreaterThan(limit);
      }
    });
  });
}
