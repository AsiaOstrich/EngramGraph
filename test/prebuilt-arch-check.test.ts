// implements issue #63 (prebuilt ryujs-linux-arm64.node was an x86-64 binary)
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runNpm } from "./helpers/run-npm.js";

import { GRAMMARS, KNOWN_BROKEN_PREBUILDS, OTHER_NATIVE_DEPENDENCIES } from "../language-support.js";

/**
 * The prebuilt-architecture gate (issue #63): every `ryujs-<os>-<cpu>.node` the engine ships must be built for the
 * CPU its file name says, read from the binary's own header (ELF `e_machine`, Mach-O `cputype`, PE `Machine`).
 *
 * The gate is run the way CI and the release job run it (`npm run check:prebuilt-arch`) on the real installed engine,
 * and as the script on a throwaway tree whose `node_modules/ryugraph/prebuilt/` links to the real binaries. The
 * throwaway tree is what lets this suite prove "put a wrong-architecture file under an arm64 name and the gate turns
 * red" instead of the clean tree merely failing to contradict it.
 */

const ROOT = join(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-prebuilt-arch.mjs");
const REAL_PREBUILT = join(ROOT, "node_modules", "ryugraph", "prebuilt");

let tree: string;
let prebuilt: string;

/**
 * How long one child process may take. `spawnSync` blocks this worker, so the test timeout cannot fire while it waits: a
 * child that never ends would hold the whole run until the CI job is cut off, with no word on which test it was.
 */
const CHILD_LIMIT = { timeout: 60_000, killSignal: "SIGKILL" } as const;

function gate(root: string, script: string = SCRIPT, limit: { timeout: number; killSignal: "SIGKILL" } = CHILD_LIMIT) {
  const r = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8", ...limit });
  return { status: r.status, out: `${r.stdout}${r.stderr}${r.error ? `\n${r.error.message}` : ""}` };
}

/** Every package the gate reads under `node_modules/<pkg>/prebuilds/` (the grammars and the tree-sitter core). */
const GRAMMAR_PACKAGES = [...new Set([...GRAMMARS.map((g) => g.package), ...OTHER_NATIVE_DEPENDENCIES.filter((d) => d.package === "tree-sitter").map((d) => d.package)])];

/** The real `.node` file of a grammar package for a platform. */
function realGrammarFile(pkg: string, platform: string): string {
  const dir = join(ROOT, "node_modules", ...pkg.split("/"), "prebuilds", platform);
  return join(dir, readdirSync(dir).find((n) => n.endsWith(".node"))!);
}

/** Where a grammar file sits in the throwaway tree. */
function treeGrammarFile(pkg: string, platform: string): string {
  return join(grammarsRoot(), ...pkg.split("/"), "prebuilds", platform, readdirSync(join(ROOT, "node_modules", ...pkg.split("/"), "prebuilds", platform)).find((n) => n.endsWith(".node"))!);
}

function grammarsRoot(): string {
  return join(tree, "node_modules");
}

/** Link every grammar package's real prebuilt files into the throwaway tree, file by file, so a test can replace one. */
function linkGrammars() {
  for (const pkg of GRAMMAR_PACKAGES) {
    const realPrebuilds = join(ROOT, "node_modules", ...pkg.split("/"), "prebuilds");
    const treePrebuilds = join(grammarsRoot(), ...pkg.split("/"), "prebuilds");
    rmSync(treePrebuilds, { recursive: true, force: true });
    for (const platform of readdirSync(realPrebuilds)) {
      mkdirSync(join(treePrebuilds, platform), { recursive: true });
      for (const f of readdirSync(join(realPrebuilds, platform))) {
        symlinkSync(join(realPrebuilds, platform, f), join(treePrebuilds, platform, f));
      }
    }
  }
}

/** The first 64 bytes of an ELF64 file for `machine` (62 = x86-64, 183 = aarch64), little-endian, plus a tag so two stubs differ. */
function elfStub(machine: number, tag: string): Buffer {
  const b = Buffer.alloc(64);
  b.write("\x7fELF", 0, "latin1");
  b[4] = 2;
  b[5] = 1;
  b.writeUInt16LE(machine, 18);
  b.write(tag, 40, "latin1");
  return b;
}

function resetTree() {
  rmSync(prebuilt, { recursive: true, force: true });
  mkdirSync(prebuilt, { recursive: true });
  for (const f of readdirSync(REAL_PREBUILT).filter((n) => n.endsWith(".node"))) {
    symlinkSync(join(REAL_PREBUILT, f), join(prebuilt, f));
  }
  linkGrammars();
}

beforeAll(() => {
  expect(existsSync(REAL_PREBUILT), `the engine is not installed at ${REAL_PREBUILT}`).toBe(true);
  tree = mkdtempSync(join(tmpdir(), "egr-prebuilt-arch-"));
  prebuilt = join(tree, "node_modules", "ryugraph", "prebuilt");
});

afterAll(() => {
  rmSync(tree, { recursive: true, force: true });
});

describe("prebuilt architecture gate (issue #63)", () => {
  it("[prebuilt-arch-npm-script-clean-tree] npm run check:prebuilt-arch passes on the real installed engine, and CI and the release job run it after its own self-test", () => {
    const r = runNpm(["run", "--silent", "check:prebuilt-arch"], { cwd: ROOT, ...CHILD_LIMIT });
    expect(r.status, `${r.stdout}${r.stderr}${r.error ?? ""}`).toBe(0);
    // The ruler read real headers: each platform file reports the format and CPU its name declares.
    expect(r.stdout).toMatch(/ryujs-linux-arm64\.node\s+elf\/arm64/);
    expect(r.stdout).toMatch(/ryujs-linux-x64\.node\s+elf\/x64/);
    expect(r.stdout).toMatch(/ryujs-darwin-arm64\.node\s+macho\/arm64/);
    expect(r.stdout).toMatch(/ryujs-darwin-x64\.node\s+macho\/x64/);
    expect(r.stdout).toMatch(/ryujs-win32-x64\.node\s+pe\/x64/);
    expect(r.stdout).toContain("checked 5 files");

    for (const wf of ["ci.yml", "publish.yml"]) {
      const text = readFileSync(join(ROOT, ".github", "workflows", wf), "utf8");
      const self = text.indexOf("npm run check:prebuilt-arch:self-test");
      const real = text.indexOf("npm run check:prebuilt-arch\n");
      expect(self, `${wf} does not run the gate's self-test`).toBeGreaterThan(-1);
      expect(real, `${wf} does not run the gate`).toBeGreaterThan(self);
    }
    // The release job runs it before `npm publish`, so a refusal stops the release.
    const publish = readFileSync(join(ROOT, ".github", "workflows", "publish.yml"), "utf8");
    expect(publish.indexOf("npm run check:prebuilt-arch\n")).toBeLessThan(publish.indexOf("npm publish --access public"));
  });

  it("[prebuilt-arch-self-test] the gate's own self-test passes", () => {
    const r = runNpm(["run", "--silent", "check:prebuilt-arch:self-test"], { cwd: ROOT, ...CHILD_LIMIT });
    expect(r.status, `${r.stdout}${r.stderr}${r.error ?? ""}`).toBe(0);
  });

  it("[prebuilt-arch-red-x64-under-arm64-name] the real x86-64 binary under the linux-arm64 name (the #63 defect) turns the gate red, and restoring it turns it green", () => {
    resetTree();
    expect(gate(tree).status, "the throwaway tree must start clean").toBe(0);

    const arm = join(prebuilt, "ryujs-linux-arm64.node");
    unlinkSync(arm);
    symlinkSync(join(REAL_PREBUILT, "ryujs-linux-x64.node"), arm); // what ryugraph 25.9.1 / .1 / .2 shipped
    const red = gate(tree);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION ryujs-linux-arm64.node");
    expect(red.out).toContain("CPU 是 x64");
    expect(red.out).toContain("逐位元組相同");

    unlinkSync(arm);
    symlinkSync(join(REAL_PREBUILT, "ryujs-linux-arm64.node"), arm);
    expect(gate(tree).status, "restored").toBe(0);
  });

  it("[prebuilt-arch-red-different-bytes] a wrong-architecture file that is NOT a byte copy of another is caught by its header, and so is the opposite swap", () => {
    resetTree();
    const arm = join(prebuilt, "ryujs-linux-arm64.node");
    unlinkSync(arm);
    writeFileSync(arm, elfStub(62, "not-a-copy")); // x86-64 header, different bytes: a hash comparison alone would let it through
    const red = gate(tree);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION ryujs-linux-arm64.node");
    expect(red.out).not.toContain("逐位元組相同");

    resetTree();
    const x64 = join(prebuilt, "ryujs-linux-x64.node");
    unlinkSync(x64);
    writeFileSync(x64, elfStub(183, "aarch64-under-x64-name"));
    const swapped = gate(tree);
    expect(swapped.status, swapped.out).toBe(1);
    expect(swapped.out).toContain("VIOLATION ryujs-linux-x64.node");
    expect(swapped.out).toContain("CPU 是 arm64");
  });

  it("[prebuilt-arch-red-other-platforms] the other platforms are held to their names too: an ELF file under the win32 name, an x86_64 Mach-O under the darwin-arm64 name, a missing file", () => {
    resetTree();
    const win = join(prebuilt, "ryujs-win32-x64.node");
    unlinkSync(win);
    writeFileSync(win, elfStub(62, "elf-under-win32"));
    const wrongFormat = gate(tree);
    expect(wrongFormat.status, wrongFormat.out).toBe(1);
    expect(wrongFormat.out).toContain("VIOLATION ryujs-win32-x64.node");
    expect(wrongFormat.out).toContain("實際檔頭是 elf");

    resetTree();
    const mac = join(prebuilt, "ryujs-darwin-arm64.node");
    unlinkSync(mac);
    symlinkSync(join(REAL_PREBUILT, "ryujs-darwin-x64.node"), mac);
    const wrongMac = gate(tree);
    expect(wrongMac.status, wrongMac.out).toBe(1);
    expect(wrongMac.out).toContain("VIOLATION ryujs-darwin-arm64.node");

    resetTree();
    unlinkSync(join(prebuilt, "ryujs-linux-arm64.node"));
    const missing = gate(tree);
    expect(missing.status, missing.out).toBe(1);
    expect(missing.out).toContain("缺 ryujs-linux-arm64.node");

    resetTree();
    expect(gate(tree).status, "restored").toBe(0);
  });

  it("[prebuilt-arch-grammars-clean-with-known-wrong] the real grammar packages pass with exactly the listed files wrong: the gate reports each one as known-wrong, and nothing else", () => {
    resetTree();
    const r = gate(tree);
    expect(r.status, r.out).toBe(0);
    const reported = [...r.out.matchAll(/^KNOWN-WRONG (\S+) (\S+)\//gm)].map((m) => `${m[1]}@${m[2]}`).sort();
    expect(reported).toEqual(KNOWN_BROKEN_PREBUILDS.map((b) => `${b.package}@${b.platform}`).sort());
    expect(r.out).not.toMatch(/^BAD /m);
    // The ruler read real headers, tree-sitter core included.
    expect(r.out).toMatch(/grammars: checked \d+ files in \d+ packages: ok; 9 known-wrong/);
  });

  it("[prebuilt-arch-red-grammar-new-wrong] a grammar package whose linux-arm64 file is x86-64 and is NOT on the known-wrong list turns the gate red, and restoring it turns it green", () => {
    resetTree();
    const file = treeGrammarFile("tree-sitter-c", "linux-arm64"); // a package with a correct arm64 file
    unlinkSync(file);
    writeFileSync(file, elfStub(62, "x86-under-arm64-name"));
    const red = gate(tree);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION tree-sitter-c linux-arm64/");
    expect(red.out).toContain("CPU 是 x64");
    expect(red.out).toContain("KNOWN_BROKEN_PREBUILDS");

    unlinkSync(file);
    symlinkSync(realGrammarFile("tree-sitter-c", "linux-arm64"), file);
    expect(gate(tree).status, "restored").toBe(0);
  });

  it("[prebuilt-arch-red-grammar-wrong-format] the grammar files are held to their directory's OS too: an ELF file under darwin-arm64", () => {
    resetTree();
    const file = treeGrammarFile("tree-sitter-swift", "darwin-arm64");
    unlinkSync(file);
    writeFileSync(file, elfStub(183, "elf-under-darwin"));
    const red = gate(tree);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION tree-sitter-swift darwin-arm64/");
    expect(red.out).toContain("實際檔頭是 elf");
  });

  /** A copy of the gate and of the registry it reads, whose known-wrong list a test can edit, run against `tree`. */
  function gateWithEditedList(edit: (registry: string) => string): { status: number | null; out: string } {
    const copy = mkdtempSync(join(tmpdir(), "egr-prebuilt-arch-copy-"));
    try {
      mkdirSync(join(copy, "scripts"));
      copyFileSync(SCRIPT, join(copy, "scripts", "check-prebuilt-arch.mjs"));
      const registry = readFileSync(join(ROOT, "language-support.js"), "utf8");
      const edited = edit(registry);
      expect(edited, "the edit did not change the registry copy, so this test would measure nothing").not.toBe(registry);
      writeFileSync(join(copy, "language-support.js"), edited);
      return gate(tree, join(copy, "scripts", "check-prebuilt-arch.mjs"));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }

  it("[prebuilt-arch-red-list-too-short] a wrong file that the known-wrong list does not name turns the gate red (the list left one out)", () => {
    resetTree();
    const red = gateWithEditedList((r) => r.replace('    "tree-sitter-bash",\n', ""));
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION tree-sitter-bash linux-arm64/");
    expect(red.out).not.toContain("VIOLATION tree-sitter-python");
  });

  it("[prebuilt-arch-red-list-too-long] a package on the known-wrong list whose file is correct turns the gate red and says to delete it: the list may only shrink", () => {
    resetTree();
    const red = gateWithEditedList((r) => r.replace('    "tree-sitter-bash",\n', '    "tree-sitter-bash",\n    "tree-sitter-c",\n'));
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION tree-sitter-c linux-arm64/");
    expect(red.out).toContain("已經對了");
    expect(red.out).toContain("刪掉");
  });

  it("[prebuilt-arch-red-list-entry-fixed-upstream] when a listed package's file has been fixed (an aarch64 file under its arm64 name), the gate goes red until the entry is deleted", () => {
    resetTree();
    const file = treeGrammarFile("tree-sitter-python", "linux-arm64");
    unlinkSync(file);
    writeFileSync(file, elfStub(183, "fixed-upstream"));
    const red = gate(tree);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("VIOLATION tree-sitter-python linux-arm64/");
    expect(red.out).toContain("已經對了");
  });

  it("[prebuilt-arch-red-list-entry-unmeasurable] a listed platform that the installed package does not have is a violation, not a pass", () => {
    resetTree();
    rmSync(join(grammarsRoot(), "tree-sitter-bash", "prebuilds", "linux-arm64"), { recursive: true, force: true });
    const red = gate(tree);
    expect(red.status, red.out).toBe(1);
    expect(red.out).toContain("tree-sitter-bash@linux-arm64 量不到");
  });

  it("[prebuilt-arch-grammar-package-missing-is-unmeasurable] a registered grammar package that is not installed exits 2, not 0", () => {
    resetTree();
    rmSync(join(grammarsRoot(), "tree-sitter-go"), { recursive: true, force: true });
    const r = gate(tree);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toContain("tree-sitter-go");
  });

  it("[prebuilt-arch-child-that-never-ends] a gate process that never ends is cut off and reported, not waited for", () => {
    const dir = mkdtempSync(join(tmpdir(), "egr-prebuilt-arch-stuck-"));
    try {
      const stuck = join(dir, "stuck.mjs");
      writeFileSync(stuck, "setInterval(() => {}, 1000);\n");
      const r = gate(dir, stuck, { ...CHILD_LIMIT, timeout: 1_000 });
      expect(r.status).toBeNull();
      expect(r.out).toContain("ETIMEDOUT");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("[prebuilt-arch-unmeasurable-is-not-a-pass] no engine installed, or no .node files in it, exits 2 — not 0", () => {
    const empty = mkdtempSync(join(tmpdir(), "egr-prebuilt-arch-empty-"));
    try {
      const none = gate(empty);
      expect(none.status, none.out).toBe(2);
      mkdirSync(join(empty, "node_modules", "ryugraph", "prebuilt"), { recursive: true });
      const noFiles = gate(empty);
      expect(noFiles.status, noFiles.out).toBe(2);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
