// SPDX-License-Identifier: MIT
/**
 * `watchTree`, one directory at a time: the way Linux is watched (see the module's header for why not `recursive`).
 *
 * Real files and the real `fs.watch` on whatever platform the suite runs; the only thing replaced is the answer of
 * `fs.watch` once `world.allowed` watches exist, which is how the kernel answers when its limit is used up.
 * `watch-entry.test.ts` has the same failure from the command, and on Linux with the kernel's own limit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const world = vi.hoisted(() => ({ allowed: Infinity, watched: [] as string[], open: new Set<unknown>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    watch: vi.fn((path: string, cb: (event: string, filename: string | null) => void) => {
      if (world.open.size >= world.allowed) {
        throw Object.assign(new Error(`ENOSPC: System limit for number of file watchers reached, watch '${path}'`), { code: "ENOSPC" });
      }
      const w = actual.watch(path, cb);
      const open = world.open;
      const close = w.close.bind(w);
      open.add(w);
      w.close = () => {
        open.delete(w);
        close();
      };
      world.watched.push(path);
      return w;
    }),
  };
});

import { hasNativeRecursiveWatch, watchTree, type TreeWatch } from "../src/cli/watch-tree.js";

let dir: string;
let changes: string[];
let blind: Error[];
let tree: TreeWatch | undefined;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-watch-tree-")));
  changes = [];
  blind = [];
  world.allowed = Infinity;
  world.watched.length = 0;
  world.open = new Set();
  for (const d of ["src/deep", "lib", "node_modules/dep"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "src/deep/a.ts"), "1");
});

afterEach(() => {
  tree?.close();
  tree = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function start(): Promise<void> {
  tree = watchTree({
    dir,
    recursive: false,
    enters: (rel) => !rel.split("/").includes("node_modules"),
    onChange: (p) => changes.push(p),
    onBlind: (e) => blind.push(e),
  });
  await sleep(200); // macOS reports what was written just before a watch began; let that pass
  changes.length = 0;
}

async function sees(path: string): Promise<void> {
  await vi.waitFor(() => expect(changes).toContain(path), { timeout: 5_000, interval: 25 });
}

describe("watching a tree one directory at a time", () => {
  it("watches the directories the index walks, not their files and not what is left out", async () => {
    await start();
    // Which directories, not how many times: macOS reports the directories made just before the start as well, and each such
    // event closes a directory's watch and sets it up again. One watch per directory stays open.
    expect([...new Set(world.watched)].sort()).toEqual([dir, join(dir, "lib"), join(dir, "src"), join(dir, "src/deep")]);
    expect(world.open.size).toBe(4);
  });

  it("reports an edit in a nested directory by its path from the root", async () => {
    await start();
    writeFileSync(join(dir, "src/deep/a.ts"), "2");
    await sees("src/deep/a.ts");
  });

  it("a directory that appears is watched, down to its last level, and the files already in it are reported", async () => {
    await start();
    mkdirSync(join(dir, "new/inner"), { recursive: true });
    writeFileSync(join(dir, "new/inner/b.ts"), "1");
    await sees("new/inner/b.ts");
    changes.length = 0;
    await sleep(200);
    changes.length = 0;
    writeFileSync(join(dir, "new/inner/b.ts"), "2");
    await sees("new/inner/b.ts");
  });

  // Not on Windows: one watch per directory is how Linux is watched; Windows always gets the one recursive watch
  // (`hasNativeRecursiveWatch`). Forced on there, the watched directory inside `src` is an open handle, which is the
  // likely reason the move does not go through.
  it.skipIf(process.platform === "win32")("a directory that is moved is watched under its new name", async () => {
    await start();
    renameSync(join(dir, "src"), join(dir, "moved"));
    await sees("moved/deep/a.ts");
    await sleep(200);
    changes.length = 0;
    writeFileSync(join(dir, "moved/deep/a.ts"), "2");
    await sees("moved/deep/a.ts");
  });

  it("a directory that is deleted and created again is watched again", async () => {
    await start();
    rmSync(join(dir, "lib"), { recursive: true });
    mkdirSync(join(dir, "lib"));
    await sleep(300);
    writeFileSync(join(dir, "lib/c.ts"), "1");
    await sees("lib/c.ts");
    expect(blind).toEqual([]);
  });

  it("throws at the start when not every directory can be watched, and leaves no watch open", async () => {
    world.allowed = 3; // it needs 4
    await expect(start()).rejects.toThrow("ENOSPC");
    expect(world.open.size).toBe(0);
  });

  it("says it is blind, once, when a directory that appears can no longer be watched, and closes every watch", async () => {
    world.allowed = 4;
    await start();
    expect(blind).toEqual([]);
    mkdirSync(join(dir, "one-too-many"));
    await vi.waitFor(() => expect(blind).toHaveLength(1), { timeout: 5_000, interval: 25 });
    expect(blind[0]!.message).toContain("ENOSPC");
    expect(world.open.size).toBe(0);
    mkdirSync(join(dir, "and-another"));
    await sleep(200);
    expect(blind).toHaveLength(1);
  });

  it("one recursive watch is used only where the system has one", () => {
    expect(["darwin", "win32", "linux", "freebsd"].map((p) => hasNativeRecursiveWatch(p as NodeJS.Platform))).toEqual([true, true, false, false]);
  });
});
