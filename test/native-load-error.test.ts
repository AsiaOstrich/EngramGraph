// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { REQUIRED_GLIBC, describeNativeLoadError, elfArchitecture, loadRyugraph } from "../src/graph-db/native.js";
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

/** The first 64 bytes of an ELF64 file built for `machine` (62 = x86-64, 183 = aarch64), little-endian. */
function elfStub(machine: number, bigEndian = false): Buffer {
  const b = Buffer.alloc(64);
  b.write("\x7fELF", 0, "latin1");
  b[4] = 2; // 64-bit
  b[5] = bigEndian ? 2 : 1;
  if (bigEndian) b.writeUInt16BE(machine, 18);
  else b.writeUInt16LE(machine, 18);
  return b;
}

/**
 * A `--require` script that makes this machine look like Linux arm64 to egr when it loads the engine, puts an x86-64 ELF file where
 * `ryugraph` keeps `ryujs.node`, and makes loading it fail with the text glibc prints for a binary of the
 * wrong architecture. What it fakes is the machine; the binary's architecture is read by egr from the file.
 */
function linuxArm64WithX64Binary(arch: "x64" | "arm64"): string {
  const pkg = join(scratch, `fake-ryugraph-${arch}-${Date.now()}`);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "ryujs.node"), elfStub(arch === "x64" ? 62 : 183));
  // The machine is faked only from here, when the engine is loaded: other native modules (tree-sitter) choose
  // their binary by process.arch at start-up and must still see the real one.
  writeFileSync(
    join(pkg, "index.js"),
    `Object.defineProperty(process, "platform", { value: "linux" });
Object.defineProperty(process, "arch", { value: "arm64" });
process.dlopen(module, require("path").join(__dirname, "ryujs.node"));
`,
  );
  const file = join(pkg, "preload.cjs");
  writeFileSync(
    file,
    `const Module = require("module");
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === "ryugraph") return ${JSON.stringify(join(pkg, "index.js"))};
  return resolve.call(this, request, ...rest);
};
const orig = process.dlopen;
process.dlopen = function (module, filename, ...rest) {
  if (String(filename).endsWith("ryujs.node")) throw Object.assign(new Error(String(filename) + ": cannot open shared object file: No such file or directory"), { code: "ERR_DLOPEN_FAILED" });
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
  it.each(["x64", "arm64"])("the glibc version the message names is the one the installed Linux %s binary needs (a ryugraph upgrade that changes it fails here)", (arch) => {
    const pkg = dirname(createRequire(import.meta.url).resolve("ryugraph"));
    const binary = join(pkg, "prebuilt", `ryujs-linux-${arch}.node`);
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

  it("the built CLI: a graph command on a system that cannot load the engine exits 1 with the explanation on one `egr:` message, no stack trace", () => {
    const dir = mkdtempSync(join(scratch, "cli-"));
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "proj", "a.ts"), "export function alpha() { return 1 }\n");
    const db = join(dir, "graph.db");
    // control: without the failing preload the same command works, so the failure below is the preload's
    expect(runEgr(built.cli, ["index", join(dir, "proj")], { env: { ...process.env, ENGRAM_DB: db }, cwd: dir }).status).toBe(0);
    expect(runWith(null, ["callers", "alpha"], db, dir).status).toBe(0);

    const r = runWith(failingDlopen(GLIBC_TEXT), ["callers", "alpha"], db, dir);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("egr: could not load the graph database engine");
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

describe("dev-platform #501: where the engine's Linux arm64 binary is the old x86-64 one, the error says so", () => {
  it("elfArchitecture reads the machine from the ELF header (x86-64, aarch64, big-endian, another machine) and claims nothing about files that are not ELF", () => {
    const f = (name: string, data: Buffer) => {
      const p = join(scratch, name);
      writeFileSync(p, data);
      return p;
    };
    expect(elfArchitecture(f("x64.node", elfStub(62)))).toBe("x64");
    expect(elfArchitecture(f("arm64.node", elfStub(183)))).toBe("arm64");
    expect(elfArchitecture(f("be-arm64.node", elfStub(183, true)))).toBe("arm64");
    expect(elfArchitecture(f("riscv.node", elfStub(243)))).toBe("unknown");
    expect(elfArchitecture(f("text.node", Buffer.from("not an ELF file at all, but longer than twenty bytes")))).toBeNull();
    expect(elfArchitecture(f("short.node", Buffer.from("\x7fELF")))).toBeNull();
    expect(elfArchitecture(join(scratch, "missing.node"))).toBeNull();
  });

  it("the installed ryugraph's linux-arm64 prebuilt is a real aarch64 file, not the x86-64 one under another name (when this fails, the old defect is back: this message and the README row apply again)", () => {
    const prebuilt = join(dirname(createRequire(import.meta.url).resolve("ryugraph")), "prebuilt");
    const arm = join(prebuilt, "ryujs-linux-arm64.node");
    const x64 = join(prebuilt, "ryujs-linux-x64.node");
    expect(elfArchitecture(x64)).toBe("x64");
    expect(elfArchitecture(arm)).toBe("arm64");
    expect(readFileSync(arm).equals(readFileSync(x64))).toBe(false);
  });

  const NO_SUCH_FILE = "/app/node_modules/ryugraph/ryujs.node: cannot open shared object file: No such file or directory";

  it("describeNativeLoadError: an x86-64 binary on Linux arm64 gets the cause, the upstream issue, the workaround that works and the image that does not", () => {
    const m = describeNativeLoadError(new Error(NO_SUCH_FILE), { platform: "linux", arch: "arm64", binaryArch: "x64" });
    expect(m).toContain(NO_SUCH_FILE);
    expect(m).toContain("built for x86-64, but this machine runs arm64");
    expect(m).toContain("predictable-labs/ryugraph#48");
    expect(m).toContain("25.9.1-asiaostrich.3 or newer");
    expect(m).toContain("--platform linux/amd64");
    expect(m).toContain("node:22-trixie");
    expect(m).toContain("default node:22 image");
    expect(m).not.toMatch(/glibc is too old/);
  });

  it("describeNativeLoadError: a wrong-architecture binary elsewhere gets the generic cause without the Linux ARM64 story; a right-architecture binary gets no architecture claim", () => {
    const other = describeNativeLoadError(new Error("boom"), { platform: "linux", arch: "x64", binaryArch: "arm64" });
    expect(other).toContain("built for arm64, but this machine runs x86-64");
    expect(other).not.toContain("#48");
    const same = describeNativeLoadError(new Error(NO_SUCH_FILE), { platform: "linux", arch: "arm64", binaryArch: "arm64" });
    expect(same).toBe(`could not load the graph database engine (the native module of ryugraph): ${NO_SUCH_FILE}`);
    const unknown = describeNativeLoadError(new Error(NO_SUCH_FILE), { platform: "darwin", arch: "arm64", binaryArch: null });
    expect(unknown).toBe(same);
  });

  it("the built CLI on a machine that looks like Linux arm64 with an x86-64 binary: exits 1 with the arm64 explanation on one `egr:` message", () => {
    const dir = mkdtempSync(join(scratch, "arm-"));
    mkdirSync(join(dir, "proj"));
    writeFileSync(join(dir, "proj", "a.ts"), "export function alpha() { return 1 }\n");
    const db = join(dir, "graph.db");
    expect(runEgr(built.cli, ["index", join(dir, "proj")], { env: { ...process.env, ENGRAM_DB: db }, cwd: dir }).status).toBe(0);
    expect(runWith(null, ["callers", "alpha"], db, dir).status).toBe(0); // control: it works without the faked machine

    const r = runWith(linuxArm64WithX64Binary("x64"), ["callers", "alpha"], db, dir);
    expect(r.stderr).toContain("egr: could not load the graph database engine");
    expect(r.stderr).toContain("cannot open shared object file");
    expect(r.stderr).toContain("built for x86-64, but this machine runs arm64");
    expect(r.stderr).toContain("predictable-labs/ryugraph#48");
    expect(r.stderr).toContain("node:22-trixie");
    expect(r.stderr).not.toMatch(/\n\s+at /);
    expect(r.stdout).toBe("");
    expect(r.status).toBe(1);

    // the same faked machine with an arm64 binary that fails to load: no architecture claim (upstream fixed, other cause)
    const ok = runWith(linuxArm64WithX64Binary("arm64"), ["callers", "alpha"], db, dir);
    expect(ok.stderr).toContain("egr: could not load the graph database engine");
    expect(ok.stderr).not.toContain("built for");
    expect(ok.stderr).not.toContain("#48");
  });
});
