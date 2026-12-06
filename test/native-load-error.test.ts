// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { REQUIRED_GLIBC, describeNativeLoadError, loadRyugraph } from "../src/graph-db/native.js";
import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { runEgr } from "./helpers/run-egr.js";

/**
 * dev-platform #502 — `ryugraph`'s Linux x64 binary needs glibc 2.38 or newer, and on Debian 12
 * (glibc 2.36) every command died with a raw `dlopen` message. Now the message says what it means.
 *
 * The built CLI is run as a child process with a preload script that makes `process.dlopen` of
 * `ryujs.node` fail with the text Node prints on such a system, so this runs on any machine.
 * Each `it` builds what it needs, so any one can be run alone.
 */

const GLIBC_TEXT =
  "/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by /app/node_modules/ryugraph/ryujs.node)";

let built: BuiltEgr;
let scratch: string;

beforeAll(() => {
  built = buildEgr();
  scratch = mkdtempSync(join(tmpdir(), "egr-native-"));
});

afterAll(() => {
  built?.cleanup();
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

/** A `--require` script that makes loading the engine's native module fail with `message`. */
function failingDlopen(message: string): string {
  const file = join(scratch, `fail-dlopen-${Math.abs(message.length)}-${Date.now()}.cjs`);
  writeFileSync(
    file,
    `const orig = process.dlopen;
process.dlopen = function (module, filename, ...rest) {
  if (String(filename).endsWith("ryujs.node")) throw Object.assign(new Error(${JSON.stringify(message)}), { code: "ERR_DLOPEN_FAILED" });
  return orig.call(this, module, filename, ...rest);
};
`,
  );
  return file;
}

function runWith(preload: string | null, args: string[], db: string, cwd: string) {
  const r = spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), built.cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ENGRAM_DB: db },
    cwd,
    timeout: 90_000,
    killSignal: "SIGKILL",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("dev-platform #502: a graph engine that cannot load says why", () => {
  it("the glibc version the message names is the one the installed Linux x64 binary needs (a ryugraph upgrade that changes it fails here)", () => {
    const pkg = dirname(createRequire(import.meta.url).resolve("ryugraph"));
    const binary = join(pkg, "prebuilt", "ryujs-linux-x64.node");
    expect(existsSync(binary)).toBe(true);
    const text = readFileSync(binary).toString("latin1");
    const versions = [...text.matchAll(/GLIBC_(\d+)\.(\d+)(?:\.(\d+))?(?![\w.])/g)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] as const);
    expect(versions.length).toBeGreaterThan(0);
    const max = versions.reduce((a, b) => (b[0] !== a[0] ? (b[0] > a[0] ? b : a) : b[1] !== a[1] ? (b[1] > a[1] ? b : a) : b[2] > a[2] ? b : a));
    expect(`${max[0]}.${max[1]}${max[2] ? `.${max[2]}` : ""}`).toBe(REQUIRED_GLIBC);
  });

  it("describeNativeLoadError: a missing glibc version gets the cause, the required version and how to check; the engine's own text stays", () => {
    const m = describeNativeLoadError(new Error(GLIBC_TEXT));
    expect(m).toContain(GLIBC_TEXT);
    expect(m).toContain(`glibc ${REQUIRED_GLIBC} or newer`);
    expect(m).toContain("ldd --version");
    expect(m).toContain("Debian 12");
  });

  it("describeNativeLoadError: any other load failure keeps its text and does not blame glibc", () => {
    const m = describeNativeLoadError(new Error("/x/ryujs.node: cannot open shared object file: No such file or directory"));
    expect(m).toContain("cannot open shared object file");
    expect(m).not.toMatch(/glibc/i);
  });

  it("loadRyugraph loads the engine here (the lazy loader is not what breaks a working system)", () => {
    expect(typeof loadRyugraph().Database).toBe("function");
  });

  it("the built CLI: a graph command on a system that cannot load the engine exits 1 with the explanation on one `egr:` line, no stack trace", () => {
    const dir = mkdtempSync(join(scratch, "cli-"));
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "proj", "a.ts"), "export function alpha() { return 1 }\n");
    const db = join(dir, "graph.db");
    // control: without the failing preload the same command works, so the failure below is the preload's
    expect(runEgr(built.cli, ["index", join(dir, "proj")], { env: { ...process.env, ENGRAM_DB: db }, cwd: dir }).status).toBe(0);
    expect(runWith(null, ["callers", "alpha"], db, dir).status).toBe(0);

    const r = runWith(failingDlopen(GLIBC_TEXT), ["callers", "alpha"], db, dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("egr: egr could not load its graph database engine");
    expect(r.stderr).toContain(GLIBC_TEXT);
    expect(r.stderr).toContain(`glibc ${REQUIRED_GLIBC} or newer`);
    expect(r.stderr).toContain("ldd --version");
    expect(r.stderr).not.toMatch(/\n\s+at /); // no stack trace
    expect(r.stdout).toBe("");
  });

  it("the built CLI: commands that never open the graph still answer when the engine cannot load", () => {
    const dir = mkdtempSync(join(scratch, "help-"));
    const r = runWith(failingDlopen(GLIBC_TEXT), ["--help"], join(dir, "graph.db"), dir);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("egr");
  });
});
