// SPDX-License-Identifier: MIT
// implements XSPEC-416
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * dev-platform #501 — `god-nodes` on a machine with no ALGO package, an empty
 * ryugraph cache and a download host that does not answer must say so in
 * seconds. Before: `INSTALL ALGO` waited on its own connection timeout, measured
 * at 75.186 s on linux/arm64 (the platform whose package was not published yet),
 * and every ALGO-backed command made the user wait that long.
 *
 * Run through the built CLI as a child process, the way a user runs it: the same
 * build, from a directory whose node_modules has every dependency except
 * `@asiaostrich/*` (as in doctor-network.test.ts), HOME pointing at an empty
 * directory so ryugraph's cache cannot be what answers. The only thing faked is
 * the network question: a `--require` script makes `fetch` reject, which is what
 * the host's silence looks like to the probe. What the test reads back is egr's
 * own output and exit status, not a call count.
 */

/** ryugraph's cache directory names, as observed (the same three algo-extension.ts lists). */
const RYU_PLATFORM_DIR: Record<string, string> = { "win32-x64": "win_amd64", "linux-x64": "linux_amd64", "darwin-arm64": "osx_arm64" };

let built: BuiltEgr;
let work: string;
let bareCli: string;
let db: string;
let emptyHome: string;
let preload: string;

function runGodNodes(env: NodeJS.ProcessEnv, timeoutMs: number): { status: number | null; stderr: string; stdout: string; ms: number } {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--require", preload, bareCli, "god-nodes"], {
    encoding: "utf8",
    cwd: work,
    env: { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, ENGRAM_DB: db, ...env },
    timeout: timeoutMs,
  });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout, ms: Date.now() - t0 };
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-algo-failfast-"));
  emptyHome = join(work, "empty-home");
  mkdirSync(emptyHome);

  const proj = join(work, "proj");
  mkdirSync(proj);
  writeFileSync(join(proj, "a.ts"), "export function alpha() { return beta(); }\nexport function beta() { return 1; }\n");
  db = join(work, "graph.db");
  const idx = spawnSync(process.execPath, [built.cli, "index", proj], { env: { ...process.env, ENGRAM_DB: db }, encoding: "utf8" });
  if (idx.status !== 0) throw new Error(idx.stderr);

  const bareDir = join(work, "bare");
  const nm = join(bareDir, "node_modules");
  mkdirSync(nm, { recursive: true });
  for (const name of readdirSync(join(REPO_ROOT, "node_modules"))) {
    if (name === "@asiaostrich") continue;
    symlinkSync(join(REPO_ROOT, "node_modules", name), join(nm, name), "junction");
  }
  mkdirSync(join(bareDir, "dist"), { recursive: true });
  cpSync(dirname(dirname(built.cli)), join(bareDir, "dist"), { recursive: true });
  writeFileSync(join(bareDir, "package.json"), JSON.stringify({ name: "bare", type: "module" }));
  bareCli = join(bareDir, "dist", "cli", "index.js");

  preload = join(work, "host-is-silent.cjs");
  writeFileSync(
    preload,
    `globalThis.fetch = () => Promise.reject(Object.assign(new Error("fetch failed"), { cause: { code: "ETIMEDOUT" } }));\n`,
  );
}, 120_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe("egr god-nodes with no ALGO package, an empty ryugraph cache and a silent download host [algo-failfast]", () => {
  it("fails in seconds, names the host, still offers the offline recipe, and exits 1 [algo-failfast-cli]", () => {
    const r = runGodNodes({}, 25_000);

    expect(r.status, `did not finish within 25 s (INSTALL ALGO waiting?):\n${r.stderr}`).toBe(1);
    expect(r.ms).toBeLessThan(20_000);
    expect(r.stderr).toContain("Could not reach extension.ryugraph.io");
    expect(r.stderr).toContain("ETIMEDOUT");
    expect(r.stderr).toContain("INSTALL ALGO was not attempted");
    expect(r.stderr, "the way out is still in the message").toContain("make extension-release");
    expect(r.stdout).toBe("");
  });

  it("does not stand in front of a cache the user filled by hand: with the file in ~/.ryu the host is not asked [algo-failfast-cache]", () => {
    const platformDir = RYU_PLATFORM_DIR[`${process.platform}-${process.arch}`];
    if (!platformDir) return; // ryugraph's cache directory name is not known on this platform
    const dir = join(emptyHome, ".ryu", "extension", "25.9.0", platformDir, "algo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "libalgo.ryu_extension"), "not a real extension; INSTALL/LOAD will complain about it");
    try {
      const r = runGodNodes({}, 25_000);
      expect(r.status, `egr did not finish (INSTALL ALGO went to the network?):\n${r.stderr}`).not.toBeNull();
      // Whatever ryugraph then says about a stand-in file, it is ryugraph saying it, not the probe.
      expect(r.stderr).not.toContain("Could not reach extension.ryugraph.io");
      expect(r.stderr).not.toContain("INSTALL ALGO was not attempted");
    } finally {
      rmSync(join(emptyHome, ".ryu"), { recursive: true, force: true });
    }
    expect(existsSync(join(emptyHome, ".ryu"))).toBe(false);
  });
});
