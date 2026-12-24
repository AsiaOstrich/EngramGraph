// SPDX-License-Identifier: MIT
/**
 * Fixed cases for defects that random input (`fuzz-index.test.ts`) and hand-made hostile input turned up.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { cmdIndex } from "../src/cli/run.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { initSchema } from "../src/graph-db/schema.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

let tmp: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "egr-hostile-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

async function indexed<T>(name: string, files: Record<string, string>, links: string[], read: (r: Awaited<ReturnType<typeof cmdIndex>>, conn: GraphConnection) => Promise<T>): Promise<T> {
  const repo = join(tmp, name);
  mkdirSync(repo);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  for (const path of links) symlinkSync(join(tmp, "nothing-here"), join(repo, path));
  const conn = GraphConnection.open(join(tmp, `${name}.db`));
  try {
    await initSchema(conn);
    return await read(await cmdIndex(conn, { dir: repo, docs: true }), conn);
  } finally {
    await conn.close();
  }
}

/** A backslash is an ordinary character of a name on POSIX and the separator on Windows. */
describe.skipIf(process.platform === "win32")("a file name that holds a backslash", () => {
  it("is reported, not merged into the file its name reads like", async () => {
    await indexed(
      "backslash",
      {
        "a/b.ts": "export function fromFolder() {}\n",
        "a\\b.ts": "export function fromBackslashName() {}\n",
        "c\\d/e.ts": "export function insideBackslashFolder() {}\n",
      },
      [],
      async (r, conn) => {
        expect(r.unreadableFiles?.map((u) => u.path).sort()).toEqual(["a\\b.ts", "c\\d"]);
        expect(r.code.files).toBe(1);
        const ids = (await conn.query("MATCH (f:Function) RETURN f.id AS id")).map((row) => String(row.id));
        expect(ids).toEqual(["a/b.ts#fromFolder"]);
      },
    );
  });
});

describe.skipIf(process.platform === "win32")("a document that cannot be read", () => {
  it("is listed by `index --docs` instead of vanishing from the count", async () => {
    await indexed("unread-doc", { "kept.md": "---\nid: SPEC-1\n---\n# kept\n" }, ["gone.md"], async (r) => {
      expect(r.knowledge?.docsScanned).toBe(1);
      expect(r.unreadableFiles?.map((u) => u.path)).toEqual(["gone.md"]);
    });
  });
});

describe("a long run of brackets that are never closed", () => {
  let egr: BuiltEgr;
  beforeAll(() => {
    egr = buildEgr();
  }, 120_000);
  afterAll(() => egr?.cleanup());

  // The parser recovers with one error node holding every bracket. Reading its children one at a time took
  // time in the square of their number: 18 s for this 60 KB file where it takes 3 s now. The limit on CI is wider
  // (slower machines), so there it only catches a run that hangs; the regression is caught by the local limit.
  it("is indexed in seconds, not in a time that grows with the square of its length", () => {
    const repo = join(tmp, "brackets");
    mkdirSync(repo);
    writeFileSync(join(repo, "open.py"), `x = ${"[".repeat(60_000)}\n`);
    const run = runEgr(egr.cli, ["index", repo, "--json"], {
      cwd: tmp,
      env: { ...process.env, ENGRAM_DB: join(tmp, "brackets.db") },
      timeoutMs: process.env.CI ? 90_000 : 12_000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).parseHealth).toMatchObject({ total: 1, partial: 1, failed: 0 });
  }, 120_000);
});
