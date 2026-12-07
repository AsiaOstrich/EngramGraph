// implements XSPEC-549 R5
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * `docs/engine-dependencies.md` is the list of places where egr depends on measured engine behaviour (XSPEC-549 R5).
 * A list nobody checks rots, so this test reads it back against the code:
 *
 *   - every row of the inventory names `file:line` and an anchor, and that file holds the anchor within `WINDOW` lines
 *     of that line (an edit above it moves the line, a rewrite removes the anchor; only the second is a failure);
 *   - every source file that names the engine (in code or in a comment) appears in the document, so a new dependency
 *     cannot be added without a row or a place in the "mentions" list;
 *   - every contract-test tag the document cites exists in `test/engine-contract.test.ts`, and every contract test is
 *     cited by at least one row.
 */

const ROOT = join(import.meta.dirname, "..");
const DOC = readFileSync(join(ROOT, "docs", "engine-dependencies.md"), "utf8");
const WINDOW = 50;

interface Row {
  n: number;
  where: string;
  file: string;
  line: number;
  anchor: string;
  cells: string[];
}

function inventory(): Row[] {
  const rows: Row[] = [];
  for (const text of DOC.split("\n")) {
    if (!/^\| \d+ \|/.test(text)) continue;
    const cells = text.split(/ \| /).map((c) => c.replace(/^\| /, "").replace(/ \|$/, "").trim());
    const n = Number(cells[0]);
    const where = /^`([^`:]+):(\d+)`$/.exec(cells[1] ?? "");
    const anchor = /^`(.+)`$/.exec(cells[2] ?? "");
    rows.push({ n, where: cells[1] ?? "", file: where?.[1] ?? "", line: Number(where?.[2] ?? 0), anchor: anchor?.[1] ?? "", cells });
  }
  return rows;
}

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(relative(ROOT, full).split(sep).join("/"));
  }
}

describe("docs/engine-dependencies.md matches the code (XSPEC-549 R5)", () => {
  const rows = inventory();

  it("[engine-doc-rows-parse] the inventory has numbered rows, each with a file:line and an anchor", () => {
    expect(rows.length).toBeGreaterThanOrEqual(40);
    expect(rows.map((r) => r.n)).toEqual(rows.map((_, i) => i + 1));
    for (const r of rows) {
      expect(r.file, `row ${r.n}: Where must be \`path:line\`, got ${r.where}`).not.toBe("");
      expect(r.anchor, `row ${r.n}: Anchor must be a backticked string`).not.toBe("");
    }
  });

  it("[engine-doc-anchors-exist] every row's anchor is on, or within 50 lines of, the line the row names", () => {
    for (const r of rows) {
      const lines = readFileSync(join(ROOT, r.file), "utf8").split("\n");
      const hits = lines.map((l, i) => (l.includes(r.anchor) ? i + 1 : 0)).filter((i) => i > 0);
      expect(hits.length, `row ${r.n}: anchor \`${r.anchor}\` is not in ${r.file} any more`).toBeGreaterThan(0);
      const nearest = Math.min(...hits.map((h) => Math.abs(h - r.line)));
      expect(nearest, `row ${r.n}: anchor \`${r.anchor}\` is ${nearest} lines from ${r.file}:${r.line} (found at ${hits.join(", ")}); update the line number`).toBeLessThanOrEqual(WINDOW);
    }
  });

  it("[engine-doc-lists-every-engine-file] every source file that names the engine is in the document", () => {
    const files: string[] = [];
    for (const d of ["src", "clients"]) walk(join(ROOT, d), files);
    const named = files.filter((f) => /ryugraph|ryujs|ryu_extension|RyuValue/.test(readFileSync(join(ROOT, f), "utf8")));
    expect(named.length, "the scan found no file naming the engine: the scan is broken").toBeGreaterThan(8);
    const missing = named.filter((f) => !DOC.includes(f));
    expect(missing, `these files name the engine but docs/engine-dependencies.md does not mention them: add a row (or list them under "Mentions that are not dependencies")`).toEqual([]);
  });

  it("[engine-doc-contract-tags] every contract-test tag the document cites exists, and every contract test is cited", () => {
    const contract = readFileSync(join(ROOT, "test", "engine-contract.test.ts"), "utf8");
    const defined = [...contract.matchAll(/it\("\[(engine-[a-z0-9-]+)\]/g)].map((m) => m[1]!);
    const cited = [...new Set([...DOC.matchAll(/\[(engine-[a-z0-9-]+)\]/g)].map((m) => m[1]!))];
    expect(defined.length).toBeGreaterThanOrEqual(14);
    expect(cited.filter((t) => !defined.includes(t)), "the document cites tags no contract test has").toEqual([]);
    expect(defined.filter((t) => !cited.includes(t)), "contract tests no row of the document cites").toEqual([]);
  });
});
