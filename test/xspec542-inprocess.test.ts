// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R1, R2, R3)
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import {
  EGR_BEGIN,
  INSTRUCTIONS_BLOCK,
  SetupError,
  atomicWrite,
  findOnPath,
  formatSetupReport,
  installClaudeCode,
  isEgrHook,
  isEgrMcpEntry,
  removeClaudeCode,
  resolveTargets,
  type SetupTargets,
} from "../src/cli/agent-setup.js";
import { runSetup } from "../src/cli/setup-command.js";
import { HOOK_MAX_CALLERS, postEdit, runPostEditHook } from "../src/cli/post-edit-hook.js";
import { cmdIndex } from "../src/cli/run.js";
import { openGraph } from "../src/graph-db/open.js";
import { manifestPathForDb } from "../src/code-graph/parse-manifest.js";
import type { GraphConnection } from "../src/graph-db/connection.js";
import { git } from "./helpers/xspec542.js";

/**
 * XSPEC-542 in THIS process. The CLI tests (xspec542-setup / xspec542-hook) drive the built command as a child process,
 * which the coverage tool does not see; these call the same functions directly, over real files, a real graph and a
 * real git repository, and read the files and the answers back.
 */

let work: string;
let seq = 0;
const dirs = (): string => {
  const d = join(work, `d${++seq}`);
  mkdirSync(d, { recursive: true });
  return d;
};

beforeAll(() => {
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-542-unit-")));
  delete process.env.ENGRAM_DB;
});
afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

/** The absolute paths below `root` (itself made absolute) as this platform writes them. */
const below = (root: string, ...parts: string[][]): string[] => parts.map((p) => join(resolve(root), ...p));
const targets = (dir: string): SetupTargets => resolveTargets({ scope: "project", dir, home: join(dir, "home") });
const put = (path: string, text: string): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};
const rd = (p: string): string => readFileSync(p, "utf8");

describe("resolveTargets", () => {
  it("project scope: .mcp.json, .claude/settings.local.json, CLAUDE.md, backups under .engram", () => {
    const t = resolveTargets({ scope: "project", dir: "/p", home: "/h" });
    expect([t.mcpFile, t.settingsFile, t.instructionsFile, t.backupDir]).toEqual(below("/p", [".mcp.json"], [".claude", "settings.local.json"], ["CLAUDE.md"], [".engram", "setup-backups"]));
  });
  it("user scope: ~/.claude.json and ~/.claude/..., or everything inside CLAUDE_CONFIG_DIR when it is set", () => {
    const u = resolveTargets({ scope: "user", dir: "/p", home: "/h" });
    expect([u.mcpFile, u.settingsFile, u.instructionsFile]).toEqual(below("/h", [".claude.json"], [".claude", "settings.json"], [".claude", "CLAUDE.md"]));
    const c = resolveTargets({ scope: "user", dir: "/p", home: "/h", claudeConfigDir: "/cfg" });
    expect([c.mcpFile, c.settingsFile, c.instructionsFile, c.backupDir]).toEqual(below("/cfg", [".claude.json"], ["settings.json"], ["CLAUDE.md"], ["egr-setup-backups"]));
  });
});

describe("what counts as egr's", () => {
  it("isEgrHook needs the command to run egr's hook post-edit", () => {
    expect(isEgrHook({ command: "egr hook post-edit" })).toBe(true);
    expect(isEgrHook({ command: "npx engramgraph hook post-edit" })).toBe(true);
    expect(isEgrHook({ command: "other hook post-edit" })).toBe(false);
    expect(isEgrHook({ command: "egr index ." })).toBe(false);
    expect(isEgrHook("egr hook post-edit")).toBe(false);
    expect(isEgrHook(null)).toBe(false);
  });
  it("isEgrMcpEntry recognises npx egr-mcp and a path to egr-mcp, not another server", () => {
    expect(isEgrMcpEntry({ command: "npx", args: ["-y", "-p", "engramgraph", "egr-mcp"] })).toBe(true);
    expect(isEgrMcpEntry({ command: "npx", args: ["egr-mcp"] })).toBe(true); // an entry an earlier egr wrote is still taken out
    expect(isEgrMcpEntry({ command: "/usr/local/bin/egr-mcp" })).toBe(true);
    expect(isEgrMcpEntry({ command: "cmd", args: ["/c", "egr-mcp.cmd"] })).toBe(true);
    expect(isEgrMcpEntry({ command: "node", args: ["server.js"] })).toBe(false);
    expect(isEgrMcpEntry([])).toBe(false);
  });
});

describe("installClaudeCode / removeClaudeCode in process", () => {
  it("keeps the other tool's hooks first, adds egr's, and the written files read back as the report says", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.settingsFile, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "other" }] }] } }, null, 2));
    const r = installClaudeCode({ targets: t });
    expect(r.files.map((f) => f.action)).toEqual(["created", "updated", "created"]);
    const settings = JSON.parse(rd(t.settingsFile));
    expect(settings.hooks.PostToolUse.map((g: any) => g.hooks[0].command)).toEqual(["other", "egr hook post-edit"]);
    // the file had no final newline: it still has none (the style of the file is kept)
    expect(rd(t.settingsFile).endsWith("\n")).toBe(false);
    expect(r.files[1]!.backup).toBeDefined();
    expect(rd(r.files[1]!.backup!)).toContain('"other"');
    // Windows has no permission bits: every writable file reads as 0o666 there.
    if (process.platform !== "win32") expect(statSync(r.files[1]!.backup!).mode & 0o777).toBe(0o600);
  });

  it("keeps CRLF line endings, a BOM and tab indentation of an existing JSON file", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.mcpFile, '﻿{\r\n\t"mcpServers": {}\r\n}\r\n');
    installClaudeCode({ targets: t });
    const text = rd(t.mcpFile);
    expect(text.startsWith("﻿{\r\n\t\"mcpServers\": {\r\n\t\t\"egr\"")).toBe(true);
    expect(text.endsWith("}\r\n")).toBe(true);
  });

  it("a different entry named egr is kept, and says so; the second run reports unchanged for everything", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.mcpFile, JSON.stringify({ mcpServers: { egr: { command: "mine" } } }));
    const first = installClaudeCode({ targets: t });
    expect(first.files[0]!.action).toBe("unchanged");
    expect(first.files[0]!.detail).toContain("differs");
    expect(JSON.parse(rd(t.mcpFile)).mcpServers.egr).toEqual({ command: "mine" });
    const again = installClaudeCode({ targets: t });
    expect(again.files.map((f) => f.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("refuses structures it does not understand, naming the file, and leaves everything as it was", () => {
    for (const [field, text, what] of [
      ["mcpFile", '{"mcpServers": []}', '"mcpServers" is not an object'],
      ["settingsFile", '{"hooks": []}', '"hooks" is not an object'],
      ["settingsFile", '{"hooks": {"PostToolUse": {}}}', '"hooks.PostToolUse" is not an array'],
      ["settingsFile", "[1]", "not an object"],
      ["instructionsFile", `before\n${EGR_BEGIN}\nunclosed`, "without its partner"],
    ] as const) {
      const dir = dirs();
      const t = targets(dir);
      put(t[field], text);
      expect(() => installClaudeCode({ targets: t }), what).toThrow(SetupError);
      expect(() => installClaudeCode({ targets: t })).toThrow(what);
      expect(rd(t[field])).toBe(text);
      if (field !== "mcpFile") expect(existsSync(t.mcpFile)).toBe(false);
    }
  });

  it("a write that does not read back valid puts EVERY changed file back, and deletes the ones this run created", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.mcpFile, '{"mcpServers":{"o":{"command":"x"}}}');
    const original = rd(t.mcpFile);
    let calls = 0;
    const corrupting = (path: string, text: string): void => {
      calls++;
      atomicWrite(path, path === t.settingsFile ? text.slice(0, -3) : text); // the second file is truncated on the way
    };
    expect(() => installClaudeCode({ targets: t, writeFile: corrupting })).toThrow(/no longer valid JSON.*put back/);
    expect(calls).toBe(2);
    expect(rd(t.mcpFile)).toBe(original);
    expect(existsSync(t.settingsFile)).toBe(false);
    expect(existsSync(join(dir, ".claude"))).toBe(false);
    expect(existsSync(t.instructionsFile)).toBe(false);
    expect(existsSync(t.backupDir)).toBe(false);

    // a CLAUDE.md that comes back without its block fails the same way
    const dir2 = dirs();
    const t2 = targets(dir2);
    expect(() => installClaudeCode({ targets: t2, writeFile: (p, x) => atomicWrite(p, p === t2.instructionsFile ? "nothing" : x) })).toThrow(/exactly one egr block/);
    expect(existsSync(t2.mcpFile)).toBe(false);
  });

  it("an outdated egr block is replaced in place; text around it stays", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.instructionsFile, `top\n\n${EGR_BEGIN}\nold text\n<!-- egr:end -->\n\nbottom\n`);
    const r = installClaudeCode({ targets: t });
    expect(r.files[2]!.detail).toBe("updated the egr block");
    expect(rd(t.instructionsFile)).toBe(`top\n\n${INSTRUCTIONS_BLOCK}\n\nbottom\n`);
  });

  it("a CLAUDE.md that does not end in a newline gets a blank line before the block", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.instructionsFile, "no newline");
    installClaudeCode({ targets: t });
    expect(rd(t.instructionsFile)).toBe(`no newline\n\n${INSTRUCTIONS_BLOCK}\n`);
    removeClaudeCode({ targets: t });
    expect(rd(t.instructionsFile)).toBe("no newline");
  });

  it("remove: absent files, files with nothing of egr's, an entry named egr that is not egr's, and a hook group shared with another hook", () => {
    const dir = dirs();
    const t = targets(dir);
    const r0 = removeClaudeCode({ targets: t });
    expect(r0.files.map((f) => f.action)).toEqual(["absent", "absent", "absent"]);

    put(t.mcpFile, JSON.stringify({ mcpServers: { egr: { command: "mine" }, keep: { command: "k" } } }));
    put(t.settingsFile, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "theirs" }, { type: "command", command: "egr hook post-edit" }] }] }, extra: 1 }));
    put(t.instructionsFile, "# nothing of egr\n");
    const r = removeClaudeCode({ targets: t });
    expect(r.files.map((f) => f.action)).toEqual(["unchanged", "removed", "unchanged"]);
    expect(r.files[0]!.detail).toContain("not egr's entry");
    expect(JSON.parse(rd(t.mcpFile)).mcpServers.egr).toEqual({ command: "mine" });
    expect(JSON.parse(rd(t.settingsFile))).toEqual({ hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "theirs" }] }] }, extra: 1 });
    expect(rd(t.instructionsFile)).toBe("# nothing of egr\n");

    // no egr registration at all in a JSON file that has an mcpServers object / a hooks object
    put(t.mcpFile, JSON.stringify({ mcpServers: { keep: {} } }));
    put(t.settingsFile, JSON.stringify({ hooks: {} }));
    expect(removeClaudeCode({ targets: t }).files.map((f) => f.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
  });

  it("remove of a file that existed before egr and holds nothing else leaves it empty instead of deleting it", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.mcpFile, "{}");
    put(t.instructionsFile, "");
    installClaudeCode({ targets: t });
    // the user touches the files after the install, so the saved originals no longer describe them byte for byte
    put(t.mcpFile, rd(t.mcpFile).replace("{", "{ "));
    put(t.instructionsFile, "\n" + rd(t.instructionsFile));
    const r = removeClaudeCode({ targets: t });
    expect(r.files[0]!.action).toBe("removed");
    expect(rd(t.mcpFile)).toBe("{}\n");
    expect(r.files[0]!.detail).toContain("left empty");
    expect(existsSync(t.mcpFile) && rd(t.instructionsFile)).toBe("");
    expect(existsSync(t.settingsFile)).toBe(false);
  });

  it("a saved original left behind after the user took egr out by hand is cleaned up quietly", () => {
    const dir = dirs();
    const t = targets(dir);
    put(t.instructionsFile, "mine\n");
    installClaudeCode({ targets: t });
    put(t.instructionsFile, "mine\n"); // the user deleted the block themselves
    const r = removeClaudeCode({ targets: t });
    expect(r.files[2]!.action).toBe("unchanged");
    expect(existsSync(t.backupDir) ? readdirSync(t.backupDir).filter((f) => f.startsWith("CLAUDE.md")) : []).toEqual([]);
  });
});

describe("small helpers", () => {
  it("atomicWrite keeps the mode of an existing file and leaves no temporary file", () => {
    const dir = dirs();
    const f = join(dir, "x", "f.json");
    put(f, "a");
    chmodSync(f, 0o640);
    atomicWrite(f, "b");
    expect(rd(f)).toBe("b");
    // Windows has no permission bits to keep; the content and the temporary file are checked there too.
    if (process.platform !== "win32") expect(statSync(f).mode & 0o777).toBe(0o640);
    expect(readdirSync(join(dir, "x"))).toEqual(["f.json"]);
  });
  it("findOnPath finds an executable file on a PATH string and says null when it is not there", () => {
    const dir = dirs();
    put(join(dir, "mytool"), "#!/bin/sh\n");
    expect(findOnPath("mytool", `/nonexistent${delimiter}${dir}`, [""])).toBe(join(dir, "mytool"));
    expect(findOnPath("mytool", "/nonexistent", [""])).toBeNull();
    expect(findOnPath("mytool", undefined, [""])).toBeNull();
    expect(findOnPath("mytool", `${delimiter}${dir}`, ["", ".cmd"])).toBe(join(dir, "mytool"));
  });
  it("formatSetupReport shortens a path written with backslashes below the working directory, as on Windows [setup-report-backslash]", () => {
    const files = [{ label: "hook", file: "C:\\w\\a\\.claude\\s.json", action: "updated" as const, detail: "d", backup: "C:\\w\\a\\b.bak" }];
    const text = formatSetupReport({ scope: "project", mode: "install", warnings: [], files }, "C:\\w\\a", "\\");
    expect(text).toContain("updated   .claude\\s.json — d");
    expect(text).toContain("originals saved: b.bak");
  });
  it("formatSetupReport shows paths relative to the working directory, the saved originals and the way back", () => {
    const cwd = resolve("/w/a");
    const text = formatSetupReport({ scope: "user", mode: "install", warnings: ["w"], files: [{ label: "hook", file: join(cwd, ".claude", "s.json"), action: "updated", detail: "d", backup: join(cwd, "b.bak") }] }, cwd);
    expect(text).toContain("scope: user");
    expect(text).toContain(`${join(".claude", "s.json")} — d`);
    expect(text).toContain("originals saved: b.bak");
    expect(text).toContain("warning: w");
    expect(text).toContain("--remove --scope user");
    expect(formatSetupReport({ scope: "project", mode: "remove", warnings: [], files: [] }, "/w")).toContain("--remove (scope: project)");
  });
});

describe("runSetup", () => {
  it("codex: exit 1, 尚未提供, nothing written", () => {
    const dir = dirs();
    const r = runSetup({ agent: "codex", cwd: dir });
    expect([r.exitCode, r.stdout]).toEqual([1, ""]);
    expect(r.stderr).toContain("尚未提供");
    expect(readdirSync(dir)).toEqual([]);
  });
  it("an unknown agent, a missing agent and a bad scope are errors that name what is accepted", () => {
    expect(() => runSetup({ agent: "vim" })).toThrow(/unknown agent "vim"/);
    expect(() => runSetup({ agent: undefined })).toThrow(/requires an <agent>/);
    expect(() => runSetup({ agent: "claude-code", scope: "global" })).toThrow(/--scope must be "project" or "user"/);
  });
  it("installs and removes in the directory given, and warns when the hook command is not on PATH", () => {
    const dir = dirs();
    const r = runSetup({ agent: "claude-code", dir, cwd: dir, env: { PATH: "" } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("warning: \"egr\" is not on PATH");
    expect(JSON.parse(rd(join(dir, ".mcp.json"))).mcpServers.egr.command).toBe("npx");
    const bin = dirs();
    put(join(bin, "egr"), "#!/bin/sh\n");
    const dir2 = dirs();
    const r2 = runSetup({ agent: "claude-code", dir: dir2, cwd: dir2, env: { PATH: bin }, hookCommand: "egr hook post-edit" });
    expect(r2.stdout).not.toContain("warning");
    const r3 = runSetup({ agent: "claude-code", dir, cwd: dir, remove: true });
    expect(r3.stdout).toContain("--remove (scope: project)");
    expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
  });
  it("scope user goes to CLAUDE_CONFIG_DIR", () => {
    const cfg = dirs();
    const r = runSetup({ agent: "claude-code", scope: "user", env: { CLAUDE_CONFIG_DIR: cfg, PATH: "" }, home: join(cfg, "nohome") });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(cfg, "settings.json"))).toBe(true);
    expect(existsSync(join(cfg, "nohome"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// R3
// ---------------------------------------------------------------------------------------------------------------------

describe("postEdit / runPostEditHook in process, over a real graph and git history", () => {
  let repo: string;
  let conn: GraphConnection;
  const F = (rel: string): string => join(repo, rel);
  const callers = Array.from({ length: HOOK_MAX_CALLERS + 2 }, (_, i) => `export function c${i}(): number {\n  return g(${i});\n}\n`).join("");
  const SRC_G = ["export function g(x: number): number {", "  return x + 1;", "}", "", "export const K = 1;", "", "export function h(): number {", "  return 2;", "}", ""].join("\n");

  beforeAll(async () => {
    repo = join(work, "hookrepo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(F("src/g.ts"), SRC_G);
    writeFileSync(F("src/callers.ts"), 'import { g } from "./g";\n' + callers);
    writeFileSync(F("src/one.ts"), 'import { g } from "./g";\nexport function only(): number {\n  return g(0);\n}\n');
    writeFileSync(F("src/types.d.ts"), "export declare function g(): number;\n");
    writeFileSync(F("src/partner.ts"), "export const p = 1;\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    for (let i = 0; i < 2; i++) {
      writeFileSync(F("src/g.ts"), SRC_G + `// ${i}\n`);
      writeFileSync(F("src/partner.ts"), `export const p = ${i + 5};\n`);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", `t${i}`);
    }
    writeFileSync(F("src/g.ts"), SRC_G);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "back");
    const dbPath = join(repo, ".engram", "graph.db");
    conn = await openGraph({ dbPath });
    await cmdIndex(conn, { dir: repo, manifestPath: manifestPathForDb(dbPath) });
  }, 60_000);

  afterAll(async () => {
    await conn?.close();
  });

  const ev = (tool: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ tool_name: tool, session_id: "u", cwd: repo, tool_input: input, ...extra });
  const run = async (event: unknown): Promise<string | null> => {
    const out = await postEdit(event, repo, { connection: conn }).then((o) => o?.context ?? null);
    return out;
  };
  const edit = (rel: string, text: string): void => writeFileSync(F(rel), text);

  it("lists at most HOOK_MAX_CALLERS callers and says how many more there are; a relative path is read against cwd; replace_all finds every place", async () => {
    edit("src/g.ts", SRC_G.replace("x + 1", "x + 7"));
    const ctx = (await run(ev("Edit", { file_path: "src/g.ts", old_string: "x + 1", new_string: "x + 7", replace_all: true })))!;
    expect(ctx).toContain(`has ${HOOK_MAX_CALLERS + 3} direct caller(s)`);
    expect(ctx).toContain("3 more not listed");
    expect(ctx).toContain("src/partner.ts (3x)");
    expect(ctx).toMatch(/indexed about \d+ hour\(s\) ago/);
    edit("src/g.ts", SRC_G);
  });

  it("MultiEdit takes every edit's new_string; an empty new_string (a deletion) and a text that is not in the file find nothing", async () => {
    edit("src/g.ts", SRC_G.replace("x + 1", "x + 8").replace("return 2;", "return 3;"));
    const ctx = (await run(ev("MultiEdit", { file_path: F("src/g.ts"), edits: [{ old_string: "x + 1", new_string: "x + 8" }, { old_string: "return 2;", new_string: "return 3;" }, { old_string: "gone", new_string: "" }, "junk"] })))!;
    expect(ctx).toContain("g (src/g.ts:1)");
    expect(ctx).not.toContain("h (");
    edit("src/g.ts", SRC_G);
    expect(await run(ev("Edit", { file_path: F("src/g.ts"), old_string: "x", new_string: "" }))).toBeNull();
    expect(await run(ev("Edit", { file_path: F("src/g.ts"), old_string: "x", new_string: "not in the file" }))).toBeNull();
    expect(await run(ev("MultiEdit", { file_path: F("src/g.ts") }))).toBeNull();
    expect((await postEdit(ev("Edit", { file_path: F("src/g.ts"), new_string: "zzz" }), repo, { connection: conn }))!.note).toBe("no written lines found in the file");
  });

  it("an edit outside every function, a file the index does not hold, a .d.ts and a non-code file say nothing", async () => {
    edit("src/g.ts", SRC_G.replace("K = 1", "K = 2"));
    const o = (await postEdit(ev("Edit", { file_path: F("src/g.ts"), old_string: "K = 1", new_string: "K = 2" }), repo, { connection: conn }))!;
    expect([o.context, o.note]).toEqual([null, "the edit is in no function"]);
    edit("src/g.ts", SRC_G);
    writeFileSync(F("src/new.ts"), "export function n() {\n  return 1;\n}\n");
    expect((await postEdit(ev("Edit", { file_path: F("src/new.ts"), old_string: "1", new_string: "1" }), repo, { connection: conn }))!.note).toBe("file is not in the index");
    expect(await postEdit(ev("Edit", { file_path: F("src/types.d.ts"), old_string: "g", new_string: "g" }), repo, { connection: conn })).toBeNull();
    expect(await postEdit(ev("Edit", { file_path: F("README.md"), old_string: "g", new_string: "g" }), repo, { connection: conn })).toBeNull();
    expect(await postEdit(ev("Edit", {}), repo, { connection: conn })).toBeNull();
    expect(await postEdit("string", repo, { connection: conn })).toBeNull();
    expect(await postEdit({ tool_name: "Edit" }, repo, { connection: conn })).toBeNull();
  });

  it("co-change: a stand-in that fails, or says undetermined, leaves the callers alone; one that names a deleted file is not listed", async () => {
    edit("src/one.ts", readFileSync(F("src/one.ts"), "utf8"));
    edit("src/g.ts", SRC_G.replace("x + 1", "x + 9"));
    const event = ev("Edit", { file_path: F("src/g.ts"), old_string: "x + 1", new_string: "x + 9" });
    const ok = (cochanged: Array<{ file: string; count: number; existsAtHead: boolean | null }>) => () => ({ status: "ok" as const, file: "src/g.ts", cochanged }) as any;
    const throws = await postEdit(event, repo, { connection: conn, coChange: () => { throw new Error("git is gone"); } });
    expect(throws!.context).toContain("direct caller(s)");
    expect(throws!.context).not.toContain("changed together");
    const und = await postEdit(event, repo, { connection: conn, coChange: () => ({ status: "undetermined", file: "x", reason: "r" }) });
    expect(und!.context).not.toContain("changed together");
    const filtered = await postEdit(event, repo, {
      connection: conn,
      coChange: ok([{ file: "src/deleted.ts", count: 9, existsAtHead: false }, { file: "src/once.ts", count: 1, existsAtHead: true }, { file: "src/g.ts", count: 9, existsAtHead: true }, { file: "a.ts", count: 5, existsAtHead: true }, { file: "b.ts", count: 4, existsAtHead: null }, { file: "c.ts", count: 3, existsAtHead: true }, { file: "d.ts", count: 2, existsAtHead: true }]),
    });
    expect(filtered!.context).toContain("a.ts (5x), b.ts (4x), c.ts (3x).");
    expect(filtered!.context).not.toMatch(/deleted\.ts|once\.ts|d\.ts \(2x\)/);
    expect(filtered!.attached).toBe(HOOK_MAX_CALLERS + 3);
    edit("src/g.ts", SRC_G);
  });

  it("runPostEditHook: JSON for Claude Code on an answer, null otherwise, a usage line each time, and never an exception", async () => {
    edit("src/g.ts", SRC_G.replace("x + 1", "x + 3"));
    const event = ev("Edit", { file_path: F("src/g.ts"), old_string: "x + 1", new_string: "x + 3" });
    const now = () => new Date("2026-12-05T01:02:03Z");
    const out = await runPostEditHook(JSON.stringify(event), repo, { connection: conn, now });
    const parsed = JSON.parse(out!);
    expect(parsed.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("g (src/g.ts:1)");
    expect(parsed.hookSpecificOutput.additionalContext).toContain("indexed about");
    const log = rd(join(repo, ".engram", "hook-usage.tsv")).trimEnd().split("\n");
    expect(log[0]).toBe("ts\tsession\tfile\tfunctions\tattached\tnote");
    expect(log.at(-1)!.split("\t").slice(0, 4)).toEqual(["2026-12-05T01:02:03.000Z", "u", F("src/g.ts"), "g"]);
    expect(Number(log.at(-1)!.split("\t")[4])).toBe(HOOK_MAX_CALLERS + 1); // the callers listed, and one co-changed file

    // a call that throws inside is answered with null, and the note says so
    const broken = await runPostEditHook(JSON.stringify(ev("Edit", { file_path: F("src/vanished.ts"), old_string: "a", new_string: "b" })), repo, { connection: conn });
    expect(broken).toBeNull();
    expect(rd(join(repo, ".engram", "hook-usage.tsv")).trimEnd().split("\n").at(-1)).toMatch(/\terror: Error$/);
    // events that are not for this hook, and text that is not JSON
    expect(await runPostEditHook("{oops", repo)).toBeNull();
    expect(await runPostEditHook("[]", repo)).toBeNull();
    expect(await runPostEditHook(JSON.stringify(ev("Edit", { file_path: F("README.md"), old_string: "a", new_string: "b" })), repo)).toBeNull();
    expect(await runPostEditHook(JSON.stringify({ tool_name: "Edit", tool_input: "x" }), repo)).toBeNull();
    edit("src/g.ts", SRC_G);
  });

  it("a function that only calls itself, or has callers only from itself, gets no output", async () => {
    writeFileSync(F("src/self.ts"), "export function loop(n: number): number {\n  return n ? loop(n - 1) : 0;\n}\n");
    await cmdIndex(conn, { dir: repo, manifestPath: manifestPathForDb(join(repo, ".engram", "graph.db")), incremental: true });
    writeFileSync(F("src/self.ts"), "export function loop(n: number): number {\n  return n ? loop(n - 2) : 0;\n}\n");
    const o = await postEdit(ev("Edit", { file_path: F("src/self.ts"), old_string: "n - 1", new_string: "n - 2" }), repo, { connection: conn });
    expect(o!.context).toBeNull();
    expect(o!.note).toContain("no direct callers");
  });
});
