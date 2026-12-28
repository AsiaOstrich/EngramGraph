// SPDX-License-Identifier: MIT
// `egr anchor` in this process. `anchor.test.ts` proves it through the built CLI, as a user meets it; a child process is
// not counted by the coverage gate, so this file runs the same functions the CLI calls on a graph it indexes itself.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AnchorError, cmdAnchor, cmdAnchorStrip, formatAnchor, formatStrip } from "../src/cli/anchor.js";
import { cmdIndex } from "../src/cli/run.js";
import { manifestPathForDb, readManifest } from "../src/code-graph/parse-manifest.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";

const SOURCE = "export function helper() {\n  return 1;\n}\n\nexport function main() {\n  return helper();\n}\n";

// The connection is not closed, on purpose: closing it while tree-sitter is loaded in the same forks worker can deadlock
// (see code-graph.test.ts). The temp directory is removed when the suite ends.
let work: string;
let file: string;
let conn: GraphConnection;
let manifestPath: string;

beforeAll(async () => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-anchor-inproc-")));
  const proj = join(work, "proj");
  mkdirSync(proj);
  file = join(proj, "a.ts");
  writeFileSync(file, SOURCE);
  const past = new Date(Date.now() - 60_000);
  utimesSync(file, past, past);
  const db = join(work, "graph.db");
  manifestPath = manifestPathForDb(db);
  conn = GraphConnection.open(db);
  await initSchema(conn);
  await cmdIndex(conn, { dir: proj, manifestPath });
});

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const options = () => ({ path: join(work, "proj"), manifestPath, manifest: readManifest(manifestPath) });

describe("egr anchor, in this process", () => {
  it("refuses a graph with no manifest and a path the graph does not hold", async () => {
    await expect(cmdAnchor(conn, { ...options(), manifest: null })).rejects.toThrow(AnchorError);
    await expect(cmdAnchor(conn, { ...options(), path: join(work, "nowhere") })).rejects.toThrow("does not exist");
    await expect(cmdAnchor(conn, { ...options(), path: work + "/graph.db" })).rejects.toThrow("no indexed file under");
  });

  it("a dry run reports the blocks and leaves the file alone; a run writes them; strip gives the bytes back", async () => {
    const dry = await cmdAnchor(conn, { ...options(), dryRun: true });
    expect(dry.definitions).toBe(2);
    expect(readFileSync(file, "utf8")).toBe(SOURCE);
    expect(formatAnchor(dry)).toContain("dry run");

    const written = await cmdAnchor(conn, options());
    expect(written.filesChanged).toBe(1);
    expect(written.bytesAdded).toBe(dry.bytesAdded);
    expect(readFileSync(file, "utf8")).toContain("egr:anchor v1 begin");
    expect(formatAnchor(written)).not.toBe("");

    const strip = cmdAnchorStrip({ path: join(work, "proj"), codeExts: [".ts"] });
    expect(strip.blocksRemoved).toBe(written.blocks);
    expect(formatStrip(strip)).not.toBe("");
    expect(readFileSync(file, "utf8")).toBe(SOURCE);
  });
});
