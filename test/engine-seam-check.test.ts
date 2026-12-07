// implements XSPEC-549 R5
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The engine-seam gate (XSPEC-549 R5): only the engine layer (`src/graph-db/`, `src/structural-memory/algo-extension.ts`)
 * may reference the engine package directly.
 *
 * The gate is run the way CI runs it (`npm run check:engine-seam`) on the real tree, and as the script on a throwaway
 * COPY of `src/` and `clients/` into which a violation is put and then taken out again. The copy is what makes the
 * claim "adding one line outside the engine layer turns it red" something this suite proves, rather than something the
 * clean tree merely fails to contradict.
 */

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-engine-seam.mjs");

let copy: string;

function gate(root: string) {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

beforeAll(() => {
  copy = mkdtempSync(join(tmpdir(), "egr-engine-seam-"));
  cpSync(join(ROOT, "src"), join(copy, "src"), { recursive: true });
  cpSync(join(ROOT, "clients"), join(copy, "clients"), { recursive: true });
});

afterAll(() => {
  rmSync(copy, { recursive: true, force: true });
});

describe("engine seam gate (XSPEC-549 R5)", () => {
  it("[engine-seam-npm-script-clean-tree] npm run check:engine-seam passes on the real tree, and CI runs it after its own self-test", () => {
    const r = spawnSync("npm", ["run", "--silent", "check:engine-seam"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/engine seam: scanned \d+ files/);
    // The engine layer really is what the gate looks at: the files it lists are the ones that reference the engine.
    expect(r.stdout).toContain("allowed  src/graph-db/native.ts");
    expect(r.stdout).toContain("allowed  src/structural-memory/algo-extension.ts");

    const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const self = ci.indexOf("npm run check:engine-seam:self-test");
    const real = ci.indexOf("npm run check:engine-seam\n");
    expect(self, "ci.yml does not run the gate's self-test").toBeGreaterThan(-1);
    expect(real, "ci.yml does not run the gate").toBeGreaterThan(self);
  });

  it("[engine-seam-self-test] the gate's own self-test passes", () => {
    const r = spawnSync("npm", ["run", "--silent", "check:engine-seam:self-test"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  });

  it("[engine-seam-red-outside-layer] a type import of the engine added outside the engine layer turns the gate red, and removing it turns it green", () => {
    expect(gate(copy).status, "the copy must start clean").toBe(0);

    const violator = join(copy, "src", "cli", "violator.ts");
    writeFileSync(violator, 'import type { Database } from "ryugraph";\nexport type D = Database;\n');
    const red = gate(copy);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION src/cli/violator.ts:1");

    rmSync(violator);
    expect(gate(copy).status).toBe(0);
  });

  it("[engine-seam-red-in-clients] the other ways of naming the engine are caught too: clients/ and a require.resolve of the package name", () => {
    const sdk = join(copy, "clients", "node-sdk", "sneaky.ts");
    writeFileSync(sdk, 'import { createRequire } from "node:module";\nexport const p = createRequire(import.meta.url).resolve("ryugraph");\n');
    const red = gate(copy);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION clients/node-sdk/sneaky.ts:2");
    rmSync(sdk);

    const viaConstant = join(copy, "src", "mcp", "via-constant.ts");
    writeFileSync(viaConstant, 'const ENGINE = "ryugraph";\nexport const e = ENGINE;\n');
    expect(gate(copy).status, "a name stored in a constant is still a reference").toBe(1);
    rmSync(viaConstant);
    expect(gate(copy).status).toBe(0);
  });

  it("[engine-seam-allows-engine-layer] the same reference inside src/graph-db/ is allowed, and a prose mention in a comment outside it is not a reference", () => {
    const inLayer = join(copy, "src", "graph-db", "extra-engine-file.ts");
    writeFileSync(inLayer, 'import type { Database } from "ryugraph";\nexport type D = Database;\n');
    expect(gate(copy).status).toBe(0);
    rmSync(inLayer);

    const comment = join(copy, "src", "cli", "comment-only.ts");
    writeFileSync(comment, '// the engine ("ryugraph") is not imported here\nexport const x = 1;\n');
    expect(gate(copy).status).toBe(0);
    rmSync(comment);
  });

  it("[engine-seam-unmeasurable-is-not-green] a root with almost no files, or without the allow-listed engine files, exits 2 instead of passing", () => {
    const empty = mkdtempSync(join(tmpdir(), "egr-engine-seam-empty-"));
    try {
      const r = gate(empty);
      expect(r.status, r.out).toBe(2);
      expect(r.out).toContain("UNMEASURABLE");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
