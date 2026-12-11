// implements issue #63 (prebuilt ryujs-linux-arm64.node was an x86-64 binary)
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function gate(root: string) {
  const r = spawnSync(process.execPath, [SCRIPT, "--root", root], { encoding: "utf8" });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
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
    const r = spawnSync("npm", ["run", "--silent", "check:prebuilt-arch"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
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
    const r = spawnSync("npm", ["run", "--silent", "check:prebuilt-arch:self-test"], { cwd: ROOT, encoding: "utf8" });
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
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
