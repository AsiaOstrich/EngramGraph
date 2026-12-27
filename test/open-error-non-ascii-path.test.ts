// SPDX-License-Identifier: MIT
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { cmdDoctor } from "../src/cli/run.js";
import { GraphConnection } from "../src/graph-db/connection.js";
import { isLockContention } from "../src/graph-db/lease.js";
import { buildEgr, REPO_ROOT, type BuiltEgr } from "./helpers/build-cli.js";

/**
 * On Windows the engine can fail to open a database whose path has characters outside ASCII, and its own message does
 * not say what to do. egr adds that: the engine's text, then the path and the way around it (`ENGRAM_DB`). Only for
 * that case: on Windows, such a path, and no other known cause.
 *
 * The real Windows run is in test/cli-exit-codes.test.ts. Here the platform and the engine's refusal are supplied, so
 * that the same entry points can be run on any system.
 */

const FAKE = pathToFileURL(join(REPO_ROOT, "test", "helpers", "fake-open.mjs")).href;
const ENGINE_TEXT = "IO exception: Cannot open file. path: graph.db - Error 3: The system cannot find the path specified.";
const LOCK_TEXT = "IO exception: Could not set lock on file : graph.db";

let built: BuiltEgr;
let work: string;
/** A project in a folder with a Chinese name, and one in a folder with an ASCII name. */
let chinese: string;
let ascii: string;

function env(extra: Record<string, string> = {}): Record<string, string> {
  const e = { ...process.env } as Record<string, string>;
  for (const k of ["ENGRAM_DB", "CODESAGE_DB", "ENGRAM_ISOLATION", "CODESAGE_ISOLATION", "EGR_TEST_PLATFORM", "EGR_TEST_OPEN_ERROR"]) delete e[k];
  return { ...e, ...extra };
}

const WINDOWS = { EGR_TEST_PLATFORM: "win32" };
const REFUSED = { EGR_TEST_OPEN_ERROR: ENGINE_TEXT };

function egr(cwd: string, args: string[], extra: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, ["--import", FAKE, built.cli, ...args], { cwd, env: env(extra), encoding: "utf8", timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function project(dir: string): string {
  mkdirSync(dir);
  writeFileSync(join(dir, "a.ts"), "export function alpha() { return beta(); }\nexport function beta() { return 1; }\n");
  // The real name (long on Windows), which is what a path built from the working directory is compared with.
  return realpathSync.native(dir);
}

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-path-")));
  chinese = project(join(work, "中文專案"));
  ascii = project(join(work, "plain"));
  // A graph in each, so that the commands that only read have one to open. The one for the Chinese folder is indexed at
  // an ASCII path and copied there: the engine on Windows does not create a database at such a path (that is the case
  // this file is about, and test/cli-exit-codes.test.ts shows it with the real engine).
  const built1 = egr(ascii, ["index", "."]);
  if (built1.status !== 0) throw new Error(`fixture index failed: ${built1.stderr}`);
  const elsewhere = join(work, "chinese-fixture.db");
  const built2 = egr(chinese, ["index", "."], { ENGRAM_DB: elsewhere });
  if (built2.status !== 0) throw new Error(`fixture index failed: ${built2.stderr}`);
  mkdirSync(join(chinese, ".engram"), { recursive: true });
  copyFileSync(elsewhere, join(chinese, ".engram", "graph.db"));
}, 180_000);

afterAll(() => {
  built?.cleanup();
  rmSync(work, { recursive: true, force: true });
});

/** The message of what opening `path` and running a statement throws. */
async function openFailure(path: string, platform: NodeJS.Platform, thrown: Error, readOnly = false): Promise<Error> {
  const conn = GraphConnection.open(path, {
    readOnly,
    platform,
    openDatabase: async () => {
      throw thrown;
    },
  });
  try {
    await conn.query("RETURN 1 AS ok");
  } catch (e) {
    return e as Error;
  } finally {
    await conn.close().catch(() => undefined);
  }
  throw new Error("the statement did not fail");
}

describe("a database that cannot be opened, by platform, path and cause", () => {
  it.each(["中文專案", "日本語", "José"])("Windows and a path with %s: the engine's text first, then the path and ENGRAM_DB [open-error-win-non-ascii]", async (name) => {
    for (const readOnly of [false, true]) {
      const path = join(work, name, "graph.db");
      const thrown = new Error(ENGINE_TEXT);
      const e = await openFailure(path, "win32", thrown, readOnly);
      expect(e.message.startsWith(ENGINE_TEXT), e.message).toBe(true);
      expect(e.message).toContain(path);
      expect(e.message).toMatch(/\$env:ENGRAM_DB = "[\x20-\x7e]+"/);
      expect(e.cause).toBe(thrown);
    }
  });

  it("the path judged is the resolved one, not the relative one that was typed [open-error-relative]", async () => {
    const before = process.cwd();
    process.chdir(chinese);
    try {
      const e = await openFailure("graph.db", "win32", new Error(ENGINE_TEXT));
      expect(e.message).toContain(join(chinese, "graph.db"));
      expect(e.message).toContain("ENGRAM_DB");
    } finally {
      process.chdir(before);
    }
  });

  it("Windows and an ASCII path: the engine's error as it was [open-error-win-ascii]", async () => {
    const thrown = new Error(ENGINE_TEXT);
    expect(await openFailure(join(ascii, "graph.db"), "win32", thrown)).toBe(thrown);
  });

  it.each(["darwin", "linux"] as const)("%s and a non-ASCII path: the engine's error as it was [open-error-other-platform]", async (platform) => {
    const thrown = new Error(ENGINE_TEXT);
    expect(await openFailure(join(chinese, "graph.db"), platform, thrown)).toBe(thrown);
  });

  it.each([
    LOCK_TEXT,
    "Runtime exception: Unable to open database. The file is not a valid Ryu database file!",
    "Runtime exception: Trying to read a database file with a different version. Database file version: 1, Current build storage version: 2",
    "Runtime exception: Corrupted wal file. Read out invalid WAL record type.",
    "Runtime exception: Checksum verification failed, the WAL file is corrupted.",
    "Buffer manager exception: Mmap for size 8796093022208 failed.",
    "Runtime exception: Database path cannot be a directory: graph.db",
    "IO exception: Cannot open file. path: graph.db - Error 5: Access is denied.",
  ])("Windows, a non-ASCII path, another cause (%s): the engine's error as it was [open-error-other-cause]", async (text) => {
    const thrown = new Error(text);
    const e = await openFailure(join(chinese, "graph.db"), "win32", thrown);
    expect(e).toBe(thrown);
    expect(isLockContention(e)).toBe(text === LOCK_TEXT);
  });

  it("the engine itself refuses at this step: a real open that fails gets the advice [open-error-real-engine]", async () => {
    const conn = GraphConnection.open(join(chinese, "no-such-folder", "graph.db"), { platform: "win32" });
    await expect(conn.query("RETURN 1 AS ok")).rejects.toThrow(/Cannot open file[\s\S]*ENGRAM_DB/);
    await conn.close().catch(() => undefined);
  });

  // Not on Windows: it needs a database that really opens at a non-ASCII path, and there the engine does not open one.
  it.skipIf(process.platform === "win32")("a statement that fails after the database opened is not about the path [open-error-after-open]", async () => {
    const conn = GraphConnection.open(join(chinese, ".engram", "graph.db"), { platform: "win32", readOnly: true });
    try {
      const e = await conn.query("MATCH (x:NoSuchTable) RETURN x").then(
        () => null,
        (err: Error) => err,
      );
      expect(e?.message).toBeTruthy();
      expect(e!.message).not.toContain("ENGRAM_DB");
    } finally {
      await conn.close();
    }
  });
});

describe("the CLI, run as a user runs it", () => {
  const advised = (stderr: string, dir: string): void => {
    expect(stderr).toContain(`egr: ${ENGINE_TEXT}`);
    expect(stderr).toContain(join(dir, ".engram", "graph.db"));
    expect(stderr).toMatch(/\$env:ENGRAM_DB = /);
  };

  it("egr index . in a Chinese folder on Windows says why it may have failed and what to set [open-error-cli-index]", () => {
    const r = egr(chinese, ["index", "."], { ...WINDOWS, ...REFUSED });
    expect(r.status).toBe(1);
    advised(r.stderr, chinese);
  });

  it("a command that only reads says the same [open-error-cli-read]", () => {
    const r = egr(chinese, ["callers", "beta"], { ...WINDOWS, ...REFUSED });
    expect(r.status).toBe(1);
    advised(r.stderr, chinese);
  });

  it.skipIf(process.platform === "win32")("on this system, which is not Windows, the same failure is the engine's text alone [open-error-cli-not-windows]", () => {
    const r = egr(chinese, ["index", "."], REFUSED);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`egr: ${ENGINE_TEXT}\n`);
  });

  it("an ASCII folder on Windows: the engine's text alone [open-error-cli-ascii]", () => {
    const r = egr(ascii, ["index", "."], { ...WINDOWS, ...REFUSED });
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`egr: ${ENGINE_TEXT}\n`);
  });

  it("a locked graph on Windows in a Chinese folder keeps the lock message [open-error-cli-lock]", () => {
    const r = egr(chinese, ["index", "."], { ...WINDOWS, EGR_TEST_OPEN_ERROR: LOCK_TEXT });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(LOCK_TEXT);
    expect(r.stderr).toContain("another process has this graph open");
    expect(r.stderr).not.toContain("ENGRAM_DB");
  });
});

type Problem = { kind: string; detail: string; fix: string };

const KIND = "graph-path-non-ascii";

describe("egr doctor", () => {
  it("on Windows with a Chinese folder lists the path and the way around it, when the database cannot be opened [open-error-doctor]", () => {
    const dir = project(join(work, "壞掉的"));
    mkdirSync(join(dir, ".engram", "graph.db"), { recursive: true }); // nothing can open this
    const json = egr(dir, ["doctor", "--json"], WINDOWS);
    expect(json.status, json.stderr).toBe(0);
    const found = (JSON.parse(json.stdout) as { problems: Problem[] }).problems.filter((p) => p.kind === KIND);
    expect(found).toHaveLength(1);
    expect(found[0]!.detail).toContain(join(dir, ".engram", "graph.db"));
    expect(found[0]!.fix).toContain("$env:ENGRAM_DB");

    const text = egr(dir, ["doctor"], WINDOWS).stdout;
    expect(text).toContain(`✗ ${found[0]!.detail}`);
    expect(text).toContain(`fix: ${found[0]!.fix}`);
    expect(text).toMatch(/problems: [1-9]/);
  });

  it("does not list it for an ASCII path, nor off Windows [open-error-doctor-not-listed]", () => {
    const kinds = (platform: NodeJS.Platform, dir: string): string[] => cmdDoctor(join(dir, "graph.db"), undefined, platform).problems.map((p) => p.kind);
    expect(kinds("win32", chinese)).toContain(KIND);
    expect(kinds("win32", ascii)).not.toContain(KIND);
    expect(kinds("darwin", chinese)).not.toContain(KIND);
    expect(kinds("linux", chinese)).not.toContain(KIND);
    if (process.platform !== "win32") {
      const r = egr(chinese, ["doctor", "--json"]);
      expect((JSON.parse(r.stdout) as { problems: Problem[] }).problems.map((p) => p.kind)).not.toContain(KIND);
    }
  });
});

describe("MCP over stdio", () => {
  it("a tool that opens the graph answers with the advice, and doctor lists the problem [open-error-mcp]", async () => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", FAKE, built.mcp], cwd: chinese, env: env({ ...WINDOWS, ...REFUSED }), stderr: "ignore" }));
    try {
      const text = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: string }> => {
        const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
        return { isError: r.isError === true, body: r.content.map((c) => c.text).join("\n") };
      };
      const call = await text("call_chain", { symbol: "beta" });
      expect(call.isError).toBe(true);
      expect(call.body).toContain(ENGINE_TEXT);
      expect(call.body).toContain("ENGRAM_DB");
      const doctor = await text("doctor", {});
      expect((JSON.parse(doctor.body) as { problems: Problem[] }).problems.map((p) => p.kind)).toContain(KIND);
    } finally {
      await client.close();
    }
  }, 60_000);
});
