// SPDX-License-Identifier: MIT
/**
 * `egr <cmd>` finishes with `process.exit(code)`, which ends the process without waiting for what is still queued on a
 * pipe. A pipe (what a script, `| jq`, a CI step or an agent's shell tool reads) takes ~64 KiB at once; the rest of a
 * larger answer was still queued when the process ended, so the reader got a prefix of the output — with exit status 0.
 * Writing to a file (`> out.json`) is synchronous, so the same command looked complete there: the defect only showed
 * when somebody piped a large answer.
 *
 * The product entry is the built CLI as a child process with stdout as a PIPE. Each test also runs the same command with
 * stdout redirected to a FILE, and compares: the file is the reference for "what the command prints".
 * Fixed as a class (every command that prints a large answer goes through the same exit), so the table covers more than
 * the command in the report (`callers`): `callees` and `top`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Writable } from "node:stream";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { flushStdio } from "../src/cli/flush-output.js";

/** Bigger than the 65,536 bytes a pipe takes in one go, by a wide margin. */
const PIPE_CAPACITY = 65_536;
/** Rows per answer. Indexing time grows quickly with this (~30 s for 600), so the rows are made wide instead of many. */
const N = 350;

let built: BuiltEgr;
let work: string;
let dbPath: string;

function run(args: string[], stdout: "pipe" | "file"): { status: number | null; out: Buffer; stderr: string } {
  const outFile = join(work, `out-${Math.random().toString(36).slice(2)}.txt`);
  const fd = stdout === "file" ? openSync(outFile, "w") : undefined;
  try {
    const r = spawnSync(process.execPath, [built.cli, ...args], {
      env: { ...process.env, ENGRAM_DB: dbPath },
      cwd: work,
      stdio: ["ignore", fd ?? "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 120_000,
    });
    if (fd !== undefined) closeSync(fd);
    return { status: r.status, out: fd !== undefined ? readFileSync(outFile) : (r.stdout as Buffer), stderr: String(r.stderr) };
  } finally {
    if (fd !== undefined) rmSync(outFile, { force: true });
  }
}

beforeAll(() => {
  built = buildEgr();
  work = mkdtempSync(join(tmpdir(), "egr-drain-"));
  dbPath = join(work, "graph.db");
  const proj = join(work, "proj");
  const pad = "padding_".repeat(14);
  let src = "";
  // `hub` has N callers; `fan` has N callees: each answer is far more than one pipe-full.
  for (let i = 0; i < N; i++) src += `export function caller_${i}_${pad}() { return hub(); }\n`;
  src += "export function hub() { return 1; }\n";
  for (let i = 0; i < N; i++) src += `export function callee_${i}_${pad}() { return ${i}; }\n`;
  src += `export function fan() { return [${Array.from({ length: N }, (_, i) => `callee_${i}_${pad}()`).join(", ")}]; }\n`;
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "big.ts"), src);
  const r = spawnSync(process.execPath, [built.cli, "index", proj], {
    env: { ...process.env, ENGRAM_DB: dbPath },
    cwd: work,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (r.status !== 0) throw new Error(`fixture index failed: ${r.stderr}`);
}, 180_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

const CASES: Array<{ name: string; args: string[]; json: boolean }> = [
  { name: "callers --json", args: ["callers", "hub", "--json"], json: true },
  { name: "callees --json", args: ["callees", "fan", "--json"], json: true },
  { name: "top Function --json", args: ["top", "Function", "--limit", "3000", "--json"], json: true },
];

describe("a large answer piped out of the CLI arrives whole", () => {
  for (const c of CASES) {
    it(`${c.name}: stdout through a pipe equals stdout to a file, and is complete [stdout-drain ${c.name}]`, () => {
      const ref = run(c.args, "file");
      expect(ref.status, ref.stderr).toBe(0);
      // The fixture really is bigger than a pipe, so this test can tell a truncation from a short answer.
      expect(ref.out.length).toBeGreaterThan(PIPE_CAPACITY * 1.5);

      const piped = run(c.args, "pipe");
      expect(piped.status, piped.stderr).toBe(0);
      expect(piped.out.length).toBe(ref.out.length);
      expect(piped.out.equals(ref.out)).toBe(true);
      if (c.json) {
        const rows = JSON.parse(piped.out.toString("utf8")) as unknown[];
        expect(Array.isArray(rows)).toBe(true);
        expect(rows.length).toBeGreaterThan(100);
      }
    }, 120_000);
  }
});

describe("flushStdio (src/cli/flush-output.ts), in-process", () => {
  it("resolves only after a slow reader has taken everything written before it", async () => {
    const taken: string[] = [];
    const slow = new Writable({
      highWaterMark: 1,
      write(chunk, _enc, cb) {
        setTimeout(() => {
          taken.push(String(chunk));
          cb();
        }, 20);
      },
    }) as unknown as NodeJS.WriteStream;
    slow.write("first ");
    slow.write("second ");
    slow.write("third");
    expect(taken).toEqual([]); // nothing has reached the reader yet: this is the state `process.exit` used to cut off
    await flushStdio([slow]);
    expect(taken.join("")).toBe("first second third");
  });

  it("does not wait for a reader that is gone", async () => {
    const gone = new Writable({ write: (_c, _e, cb) => cb() }) as unknown as NodeJS.WriteStream;
    gone.destroy();
    await expect(flushStdio([gone])).resolves.toBeUndefined();
    const broken = new Writable({ write: (_c, _e, cb) => cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })) });
    broken.on("error", () => undefined);
    await expect(flushStdio([broken as unknown as NodeJS.WriteStream])).resolves.toBeUndefined();
  });
});
