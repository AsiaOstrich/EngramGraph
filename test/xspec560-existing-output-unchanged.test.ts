// SPDX-License-Identifier: MIT
// implements XSPEC-560
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { ThrowawayRepo } from "./helpers/throwaway-repo.js";

/**
 * XSPEC-560: where none of the new rules applies (every file that is not indexed is a document or data file, no minified
 * file and no one-character name, the folder still at the commit and branch that were indexed), the answers are the same
 * bytes as before, against `fixtures/xspec560-existing-output-golden.json`, written by the CLI built from the commit
 * BEFORE these features. `blindspots` may say more (it always lists what is not indexed and which version is); the fields
 * it had are compared.
 *
 * To regenerate (only ever with a CLI built before a deliberate change to the old output):
 *   X560_GOLDEN_CLI=<path to that build's cli/index.js> npx vitest run test/xspec560-existing-output-unchanged.test.ts
 */

const GOLDEN = join(__dirname, "fixtures", "xspec560-existing-output-golden.json");
const goldenCli = process.env.X560_GOLDEN_CLI;

const src = (...lines: string[]): string => lines.join("\n") + "\n";

const PROJECT: Record<string, string> = {
  "src/core.ts": src(
    "export interface Runner {",
    "  run(): number;",
    "}",
    "export class Core implements Runner {",
    "  run(): number { return leaf(); }",
    "}",
    "export function leaf(): number {",
    "  return 1;",
    "}",
    "export function loadPage(name: string): string {",
    "  return name + leaf();",
    "}",
  ),
  "src/app.ts": src('import { leaf, loadPage } from "./core";', "export function start(): string {", '  leaf();', '  return loadPage("home");', "}"),
  "test/app.test.ts": src('import { start } from "../src/app";', "export function testStart(): string {", "  return start();", "}"),
  "README.md": "# fixture\n",
  "config.json": "{}\n",
};

const COMMANDS: Record<string, string[]> = {
  "callers --json": ["callers", "leaf", "--json"],
  callers: ["callers", "leaf"],
  "callees --json": ["callees", "start", "--json"],
  callees: ["callees", "start"],
  "implementers --json": ["implementers", "XSPEC-000", "--json"],
  "explore --json": ["explore", "load page", "--json"],
  explore: ["explore", "load page"],
  "explore, no match": ["explore", "zzzznothing"],
  "god-nodes --json": ["god-nodes", "--json"],
  "diff-impact --json": ["diff-impact", "HEAD", "--json"],
  "diff-impact": ["diff-impact", "HEAD"],
  "affected-tests --json": ["affected-tests", "HEAD", "--json"],
  "affected-tests": ["affected-tests", "HEAD"],
  "blindspots --json": ["blindspots", "--json"],
};

interface Recorded {
  status: number | null;
  stdout: string;
  stderr: string;
}

let built: BuiltEgr | undefined;
let repo: ThrowawayRepo | undefined;
const recorded: Record<string, Recorded> = {};
let blindspotsText = "";

beforeAll(() => {
  if (!goldenCli) built = buildEgr();
  repo = new ThrowawayRepo(goldenCli ?? built!.cli);
  for (const [f, text] of Object.entries(PROJECT)) repo.write(f, text);
  repo.commit();
  // A change against HEAD for diff-impact and affected-tests to report, made before the index so that it is not behind.
  repo.write("src/core.ts", PROJECT["src/core.ts"]!.replace("return 1;", "return 2;"));
  repo.index();
  const here = (t: string): string => t.replaceAll(JSON.stringify(repo!.dir).slice(1, -1), "<repo>").replaceAll(repo!.dir, "<repo>");
  for (const [name, args] of Object.entries(COMMANDS)) {
    const r = repo.egr(args);
    recorded[name] = { status: r.status, stdout: here(r.stdout), stderr: here(r.stderr) };
  }
  blindspotsText = here(repo.egr(["blindspots"]).stdout);
}, 240_000);

afterAll(() => {
  built?.cleanup();
  repo?.remove();
});

it.runIf(goldenCli !== undefined)("writes the golden file from the CLI named by X560_GOLDEN_CLI", () => {
  writeFileSync(GOLDEN, JSON.stringify({ commands: recorded, blindspotsText }, null, 1) + "\n");
});

describe("XSPEC-560: with none of the new conditions, the answers are unchanged", () => {
  const golden = (goldenCli ? {} : JSON.parse(readFileSync(GOLDEN, "utf8"))) as { commands: Record<string, Recorded>; blindspotsText: string };
  for (const name of Object.keys(COMMANDS).filter((c) => c !== "blindspots --json" && c !== "god-nodes --json")) {
    it.skipIf(goldenCli !== undefined)(name, () => {
      expect(recorded[name]).toEqual(golden.commands[name]);
    });
  }

  // The ranks are floats from the engine's PageRank, which differ in the last places between platforms, and nodes of
  // equal rank come back in whatever order it returns them: the same nodes, labels, ranks and fields, not the same bytes.
  it.skipIf(goldenCli !== undefined)("god-nodes --json: the same nodes with the same ranks and no new field", () => {
    const rows = (r: Recorded): unknown[] =>
      (JSON.parse(r.stdout) as Array<{ id: string; rank: number }>).map((n) => ({ ...n, rank: n.rank.toFixed(9) })).sort((a, b) => a.id.localeCompare(b.id));
    const now = recorded["god-nodes --json"]!;
    const was = golden.commands["god-nodes --json"]!;
    expect([now.status, now.stderr]).toEqual([was.status, was.stderr]);
    expect(was.status).toBe(0);
    expect(rows(now)).toEqual(rows(was));
  });

  it.skipIf(goldenCli !== undefined)("blindspots: the fields and lines it had are unchanged", () => {
    const was = JSON.parse(golden.commands["blindspots --json"]!.stdout) as Record<string, unknown>;
    const now = JSON.parse(recorded["blindspots --json"]!.stdout) as Record<string, unknown>;
    expect(Object.fromEntries(Object.keys(was).map((k) => [k, now[k]]))).toEqual(was);
    for (const line of golden.blindspotsText.split("\n")) expect(blindspotsText.split("\n")).toContain(line);
  });

  it.skipIf(goldenCli !== undefined)("the comparison is not empty", () => {
    expect(golden.commands["callers --json"]!.stdout).toContain("loadPage");
    expect(golden.commands["explore --json"]!.stdout).toContain("loadPage");
    expect(golden.commands["diff-impact --json"]!.stdout).toContain("leaf");
    expect(golden.commands["affected-tests"]!.stdout).toContain("app.test.ts");
  });
});
