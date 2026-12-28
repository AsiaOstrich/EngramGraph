// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R1, R2)
import { it, expect, beforeAll, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildEgr, type BuiltEgr } from "./helpers/build-cli.js";
import { cleanEnv, runCli } from "./helpers/xspec542.js";

/**
 * `egr setup claude-code` and `--remove` (XSPEC-542 R1, R2), run as the built CLI in a throwaway project directory, with
 * the files read back from disk. The user's real ~/.claude is never involved: scope project writes under the temporary
 * directory, scope user under CLAUDE_CONFIG_DIR (a temporary directory too; no fake HOME, so no keychain dialog).
 */

let built: BuiltEgr;
let work: string;
let seq = 0;

beforeAll(() => {
  built = buildEgr();
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "egr-setup-")));
}, 120_000);

afterAll(() => {
  built?.cleanup();
  if (work) rmSync(work, { recursive: true, force: true });
});

function project(files: Record<string, string> = {}): string {
  const dir = join(work, `p${++seq}`);
  mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

const setup = (dir: string, ...args: string[]) => runCli(built.cli, ["setup", "claude-code", ...args], { cwd: dir });
const read = (dir: string, rel: string): string => readFileSync(join(dir, rel), "utf8");
const json = (dir: string, rel: string): any => JSON.parse(read(dir, rel));

// Another tool's PostToolUse hook, a hook on another event, and settings that are not hooks at all.
const OTHER_SETTINGS = {
  permissions: { allow: ["Bash(ls:*)"] },
  hooks: {
    PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo other-tool", timeout: 5 }] }],
    Stop: [{ hooks: [{ type: "command", command: "echo stopped" }] }],
  },
};

it("R1: setup claude-code registers the MCP server, adds the hook after another tool's hook and writes the CLAUDE.md block", () => {
  const dir = project({
    ".claude/settings.local.json": JSON.stringify(OTHER_SETTINGS, null, 2) + "\n",
    ".mcp.json": JSON.stringify({ mcpServers: { other: { command: "other-mcp" } } }, null, 2) + "\n",
    "CLAUDE.md": "# My project\n\nExisting rules.\n",
  });
  const r = setup(dir);
  expect(r.status, r.stderr).toBe(0);

  const settings = json(dir, ".claude/settings.local.json");
  // the other tool's hook is still there, first and unchanged, and so is everything else
  expect(settings.hooks.PostToolUse[0]).toEqual(OTHER_SETTINGS.hooks.PostToolUse[0]);
  expect(settings.hooks.Stop).toEqual(OTHER_SETTINGS.hooks.Stop);
  expect(settings.permissions).toEqual(OTHER_SETTINGS.permissions);
  // egr's is added after it
  expect(settings.hooks.PostToolUse).toHaveLength(2);
  expect(settings.hooks.PostToolUse[1]).toEqual({ matcher: "Edit|Write|MultiEdit", hooks: [{ type: "command", command: "egr hook post-edit", timeout: 15 }] });

  const mcp = json(dir, ".mcp.json");
  expect(mcp.mcpServers.other).toEqual({ command: "other-mcp" });
  expect(mcp.mcpServers.egr).toEqual({ type: "stdio", command: "npx", args: ["-y", "-p", "engramgraph", "egr-mcp"] });
  // the package the command comes from is named: npx must never look `egr-mcp` up as a package on the registry
  expect(mcp.mcpServers.egr.args).toEqual(expect.arrayContaining(["-p", "engramgraph"]));
  expect(mcp.mcpServers.egr.args.indexOf("-p") + 1).toBe(mcp.mcpServers.egr.args.indexOf("engramgraph"));
  expect(mcp.mcpServers.egr.args.indexOf("engramgraph")).toBeLessThan(mcp.mcpServers.egr.args.indexOf("egr-mcp"));

  const md = read(dir, "CLAUDE.md");
  expect(md.startsWith("# My project\n\nExisting rules.\n")).toBe(true);
  expect(md.split("<!-- egr:begin -->")).toHaveLength(2);
  expect(md).toContain("<!-- egr:end -->");
  expect(md).toContain("egr affected-tests");
  // the block promises no more than the hook does: it may add callers, when the graph knows one, and only where it is installed
  expect(md).toContain("may add the direct callers");
  expect(md).toContain("when the graph knows a caller");
  expect(md).toContain(".claude/settings.local.json");

  // the originals were saved before the files were changed
  const backups = readdirSync(join(dir, ".engram", "setup-backups"));
  expect(backups).toHaveLength(3);
  expect(r.stdout).toContain("egr setup claude-code --remove");
});

it("R1: running setup again changes nothing and adds nothing twice", () => {
  const dir = project({ ".claude/settings.local.json": JSON.stringify(OTHER_SETTINGS, null, 2) + "\n", "CLAUDE.md": "rules\n" });
  expect(setup(dir).status).toBe(0);
  const first = [".mcp.json", ".claude/settings.local.json", "CLAUDE.md"].map((f) => read(dir, f));
  const again = setup(dir);
  expect(again.status, again.stderr).toBe(0);
  expect([".mcp.json", ".claude/settings.local.json", "CLAUDE.md"].map((f) => read(dir, f))).toEqual(first);
  expect(again.stdout.match(/unchanged/g)).toHaveLength(3);
  expect(json(dir, ".claude/settings.local.json").hooks.PostToolUse).toHaveLength(2);
  expect(read(dir, "CLAUDE.md").split("<!-- egr:begin -->")).toHaveLength(2);
});

it("R1: a settings file that is not valid JSON is refused, exit 1, and no file is changed or left created", () => {
  const broken = '{ "hooks": { oops ';
  const dir = project({ ".claude/settings.local.json": broken, "CLAUDE.md": "rules\n" });
  const r = setup(dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("settings.local.json");
  expect(r.stderr).toContain("not valid JSON");
  expect(read(dir, ".claude/settings.local.json")).toBe(broken);
  expect(read(dir, "CLAUDE.md")).toBe("rules\n");
  // .mcp.json is written before the settings file is read: it must have been taken back
  expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
});

it("R1: --scope user writes under CLAUDE_CONFIG_DIR and leaves the project alone", () => {
  const dir = project();
  const cfg = join(work, `cfg${seq}`);
  mkdirSync(cfg);
  writeFileSync(join(cfg, "settings.json"), JSON.stringify({ model: "x", hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo keep" }] }] } }, null, 2) + "\n");
  const r = runCli(built.cli, ["setup", "claude-code", "--scope", "user"], { cwd: dir, env: cleanEnv({ CLAUDE_CONFIG_DIR: cfg }) });
  expect(r.status, r.stderr).toBe(0);
  const settings = JSON.parse(readFileSync(join(cfg, "settings.json"), "utf8"));
  expect(settings.model).toBe("x");
  expect(settings.hooks.PostToolUse).toHaveLength(2);
  expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe("echo keep");
  expect(JSON.parse(readFileSync(join(cfg, ".claude.json"), "utf8")).mcpServers.egr.command).toBe("npx");
  expect(readFileSync(join(cfg, "CLAUDE.md"), "utf8")).toContain("<!-- egr:begin -->");
  expect(readdirSync(dir)).toEqual([]);
});

it("setup codex is not provided: exit 1, says 尚未提供, writes nothing", () => {
  const dir = project();
  const r = runCli(built.cli, ["setup", "codex"], { cwd: dir });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("尚未提供");
  expect(readdirSync(dir)).toEqual([]);
});

// Formatting a rewrite would not reproduce: tab indent, a compact array, no final newline, odd spacing.
const ODD_SETTINGS = '{\n\t"permissions":{"allow":["Bash(ls:*)" ,"Read"]},\n\t"hooks"  :  {"PostToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"echo other-tool"}]}]}\n}';
const ODD_MCP = '{"mcpServers":{"other":{"command":"other-mcp","args":["a","b"]}},   "note": [1,2,3]}';
const ODD_MD = "# Rules\r\n\r\nNo trailing newline here";

it("R2: --remove puts every file back byte for byte, and deletes the file egr created", () => {
  const dir = project({ ".claude/settings.local.json": ODD_SETTINGS, ".mcp.json": ODD_MCP, "CLAUDE.md": ODD_MD });
  const before = {
    settings: readFileSync(join(dir, ".claude/settings.local.json")),
    mcp: readFileSync(join(dir, ".mcp.json")),
    md: readFileSync(join(dir, "CLAUDE.md")),
  };
  expect(setup(dir).status).toBe(0);
  expect(readFileSync(join(dir, ".claude/settings.local.json")).equals(before.settings)).toBe(false); // it did change
  const r = setup(dir, "--remove");
  expect(r.status, r.stderr).toBe(0);
  expect(readFileSync(join(dir, ".claude/settings.local.json")).equals(before.settings)).toBe(true);
  expect(readFileSync(join(dir, ".mcp.json")).equals(before.mcp)).toBe(true);
  expect(readFileSync(join(dir, "CLAUDE.md")).equals(before.md)).toBe(true);
  expect(r.stdout.match(/restored/g)).toHaveLength(3);
  // the saved originals went away with the remove
  expect(existsSync(join(dir, ".engram", "setup-backups"))).toBe(false);
  expect(existsSync(join(dir, ".engram"))).toBe(false); // and the .engram directory egr made for them, now empty

  // files egr created are deleted: nothing of egr is left in an empty project
  const empty = project();
  expect(setup(empty).status).toBe(0);
  const gone = setup(empty, "--remove");
  expect(gone.status, gone.stderr).toBe(0);
  expect(readdirSync(empty)).toEqual([]); // not even the empty .engram/ or .claude/ directories egr made
});

it("R2: --remove takes the .engram directory away only when it is empty; one that holds anything else stays with its content", () => {
  const dir = project({ ".engram/graph.db": "not a real graph", "CLAUDE.md": "rules\n" });
  expect(setup(dir).status).toBe(0);
  expect(existsSync(join(dir, ".engram", "setup-backups"))).toBe(true);
  expect(setup(dir, "--remove").status).toBe(0);
  expect(readdirSync(join(dir, ".engram"))).toEqual(["graph.db"]);
  expect(read(dir, ".engram/graph.db")).toBe("not a real graph");
  expect(read(dir, "CLAUDE.md")).toBe("rules\n");
});

it("R2: --remove after the user changed the files since keeps their changes and takes out only egr's", () => {
  const dir = project({ ".claude/settings.local.json": JSON.stringify(OTHER_SETTINGS, null, 2) + "\n", ".mcp.json": ODD_MCP, "CLAUDE.md": "# Rules\n" });
  expect(setup(dir).status).toBe(0);

  // the user edits afterwards: a new permission, a second hook of their own, a line in CLAUDE.md after egr's block
  const settings = json(dir, ".claude/settings.local.json");
  settings.permissions.allow.push("Read");
  settings.hooks.PostToolUse.push({ matcher: "Write", hooks: [{ type: "command", command: "echo mine" }] });
  writeFileSync(join(dir, ".claude/settings.local.json"), JSON.stringify(settings, null, 2) + "\n");
  writeFileSync(join(dir, "CLAUDE.md"), read(dir, "CLAUDE.md") + "\nMy own rule.\n");

  const r = setup(dir, "--remove");
  expect(r.status, r.stderr).toBe(0);
  const after = json(dir, ".claude/settings.local.json");
  expect(after.permissions.allow).toEqual(["Bash(ls:*)", "Read"]);
  expect(after.hooks.PostToolUse.map((g: any) => g.hooks[0].command)).toEqual(["echo other-tool", "echo mine"]);
  expect(after.hooks.Stop).toEqual(OTHER_SETTINGS.hooks.Stop);
  expect(JSON.stringify(after)).not.toContain("hook post-edit");
  expect(json(dir, ".mcp.json")).toEqual({ mcpServers: { other: { command: "other-mcp", args: ["a", "b"] } }, note: [1, 2, 3] });
  const md = read(dir, "CLAUDE.md");
  expect(md).not.toContain("egr:begin");
  expect(md).toContain("# Rules");
  expect(md).toContain("My own rule.");
});
