/**
 * XSPEC-416 R1 — the package assembler (kept until the per-platform packages are retired,
 * dev-platform #501) reads the one extension version engramgraph uses, and builds a package
 * for exactly the platforms engramgraph knows an extension for.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { ALGO_EXTENSION_VERSION, ALGO_PLATFORMS } from "../src/structural-memory/algo-extension.js";

const ROOT = join(__dirname, "..");

describe("scripts/algo-package.mjs", () => {
  it("reads the version algo-extension.ts exports and covers exactly its platforms", async () => {
    const mod = (await import(join(ROOT, "scripts/algo-package.mjs"))) as {
      readAlgoConstants: () => { version: string; packages: Record<string, string> };
    };
    const c = mod.readAlgoConstants();
    expect(c.version).toBe(ALGO_EXTENSION_VERSION);
    expect(Object.keys(c.packages).sort()).toEqual([...ALGO_PLATFORMS].sort());
  });

  it("assembles a package npm will install only on its own platform", () => {
    const work = mkdtempSync(join(tmpdir(), "engram-algo-pkg-"));
    try {
      const fakeExt = join(work, "libalgo.ryu_extension");
      writeFileSync(fakeExt, "not a real extension");
      const out = join(work, "out");
      const r = spawnSync(process.execPath, [join(ROOT, "scripts/algo-package.mjs"), "win32-x64", fakeExt, out, "https://example/run/1"], {
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      const pkg = JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as Record<string, unknown>;
      expect(pkg.name).toBe("@asiaostrich/engramgraph-algo-win32-x64");
      expect(pkg.version).toBe(ALGO_EXTENSION_VERSION);
      expect(pkg.os).toEqual(["win32"]);
      expect(pkg.cpu).toEqual(["x64"]);
      expect(readFileSync(join(out, "LICENSE"), "utf8")).toMatch(/MIT License/);
      expect(readFileSync(join(out, "libalgo.ryu_extension"), "utf8")).toBe("not a real extension");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("takes the LICENSE from the ryugraph the extension was built from, when told", () => {
    // In CI ryugraph is installed in a separate directory, not this repo's node_modules.
    const work = mkdtempSync(join(tmpdir(), "engram-algo-pkg-"));
    try {
      const fakeRyu = join(work, "ryu");
      mkdirSync(fakeRyu, { recursive: true });
      writeFileSync(join(fakeRyu, "LICENSE"), "MIT License\nfrom the build's own ryugraph\n");
      writeFileSync(join(work, "x"), "ext");
      const r = spawnSync(process.execPath, [join(ROOT, "scripts/algo-package.mjs"), "linux-x64", join(work, "x"), join(work, "o")], {
        encoding: "utf8",
        env: { ...process.env, ALGO_RYUGRAPH_DIR: fakeRyu },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(work, "o", "LICENSE"), "utf8")).toContain("from the build's own ryugraph");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("assembles the linux-arm64 package: it installs only where os is linux and cpu is arm64 (dev-platform #501)", () => {
    const work = mkdtempSync(join(tmpdir(), "engram-algo-pkg-arm-"));
    try {
      const fakeExt = join(work, "libalgo.ryu_extension");
      writeFileSync(fakeExt, "not a real extension");
      const out = join(work, "out");
      const r = spawnSync(process.execPath, [join(ROOT, "scripts/algo-package.mjs"), "linux-arm64", fakeExt, out], { encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      const pkg = JSON.parse(readFileSync(join(out, "package.json"), "utf8")) as Record<string, unknown>;
      expect(pkg.name).toBe("@asiaostrich/engramgraph-algo-linux-arm64");
      expect(pkg.version).toBe(ALGO_EXTENSION_VERSION);
      expect(pkg.os).toEqual(["linux"]);
      expect(pkg.cpu).toEqual(["arm64"]);
      expect(JSON.parse(readFileSync(join(out, "algo-extension.json"), "utf8"))).toMatchObject({ platform: "linux-arm64" });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("refuses a platform that is not in the list", () => {
    const work = mkdtempSync(join(tmpdir(), "engram-algo-pkg-"));
    try {
      writeFileSync(join(work, "x"), "");
      const r = spawnSync(process.execPath, [join(ROOT, "scripts/algo-package.mjs"), "win32-arm64", join(work, "x"), join(work, "o")], { encoding: "utf8" });
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("unknown platform");
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe(".github/workflows/algo-packages.yml builds every platform engramgraph looks a package up for", () => {
  const yml = readFileSync(join(ROOT, ".github/workflows/algo-packages.yml"), "utf8");
  const rows = [...yml.matchAll(/^\s*- \{ key: ([a-z0-9-]+), os: ([\w.-]+), platform: (\w+), engine: ([\w.-]+) \}$/gm)].map((m) => ({
    key: m[1] as string,
    os: m[2] as string,
    platform: m[3] as string,
    engine: m[4] as string,
  }));

  it("the matrix has exactly the keys of ALGO_PLATFORMS, each with its own engine file", () => {
    expect(rows.map((r) => r.key).sort()).toEqual([...ALGO_PLATFORMS].sort());
    for (const r of rows) expect(r.engine, r.key).toBe(`ryujs-${r.key}.node`);
  });

  it("linux-arm64 is built on a native arm64 runner, never emulated or cross-built", () => {
    const arm = rows.find((r) => r.key === "linux-arm64");
    expect(arm, "linux-arm64 is missing from the matrix").toBeDefined();
    expect(arm?.os).toBe("ubuntu-24.04-arm");
    expect(arm?.platform).toBe("linux");
  });
});
