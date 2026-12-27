// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R1, R2)
/**
 * `egr setup claude-code [--remove]` — wire egr into Claude Code in one step, and take it out again.
 *
 * ## What it writes (three files, nothing else)
 *
 * 1. The MCP registration: `mcpServers.egr` in `.mcp.json` (scope `project`, the default) or in Claude Code's user
 *    config (scope `user`).
 * 2. A PostToolUse hook that runs `egr hook post-edit` after `Edit|Write|MultiEdit`: in `.claude/settings.local.json`
 *    (scope `project`; the personal, not-committed settings file, so a teammate without egr does not get a failing
 *    hook) or in the user `settings.json` (scope `user`).
 * 3. A block between `<!-- egr:begin -->` and `<!-- egr:end -->` in `CLAUDE.md`.
 *
 * ## The promises, and where each is kept
 *
 * - **Existing settings are kept; egr only adds.** A hook someone else registered stays where it is; egr appends its own
 *   group after it ({@link addHook}). An existing `mcpServers.egr` entry is never overwritten.
 * - **A file is backed up before it is changed**, into a backup directory (see {@link SetupTargets.backupDir}), mode 0600.
 * - **What was written is checked.** After each write the file is read back; a JSON file that no longer parses, or a
 *   CLAUDE.md that does not hold exactly one egr block, makes the run restore EVERY file it had changed (the ones created
 *   by this run are deleted) and fail. A file that already is not valid JSON is refused before anything is written.
 * - **Running it again changes nothing.** What is already there is detected, not added twice.
 * - **`--remove` puts the files back.** If a file is exactly what `egr setup` produced from its backup (nothing else
 *   touched it since), the backup's bytes are written back: byte for byte the file as it was. If the file has changed since,
 *   only egr's own entries are removed and everything else stays. A file egr created and that holds nothing else is deleted.
 *
 * Reads and writes only the files listed above; never the graph.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";

export const EGR_BEGIN = "<!-- egr:begin -->";
export const EGR_END = "<!-- egr:end -->";
export const MCP_SERVER_NAME = "egr";
export const HOOK_MATCHER = "Edit|Write|MultiEdit";
export const DEFAULT_HOOK_COMMAND = "egr hook post-edit";
export const HOOK_TIMEOUT_SECONDS = 15;
/**
 * `-p engramgraph` names the package the `egr-mcp` command is taken from. A bare `npx egr-mcp` would look up a package called
 * `egr-mcp` on the npm registry when egr is not installed; that name is not ours, and whoever registered it would run on
 * the user's machine (dependency confusion). With `-p`, npx never resolves `egr-mcp` as a package name.
 */
export const MCP_ENTRY: Readonly<Record<string, unknown>> = { type: "stdio", command: "npx", args: ["-y", "-p", "engramgraph", "egr-mcp"] };

/** The block `egr setup` puts in CLAUDE.md. Two sentences: it says what exists and how to get rid of it. */
export const INSTRUCTIONS_BLOCK = [
  EGR_BEGIN,
  "The `egr` MCP server answers who calls a function and which files change together (`call_chain`, `explore`, `cochange`), and `egr affected-tests <git-ref>` in the shell lists the tests to run first for your change. After you edit a source file, a hook that is installed on this machine only (`.claude/settings.local.json`) may add the direct callers of the function you changed, when the graph knows a caller; `egr setup claude-code --remove` takes this block, the hook and the MCP registration out again.",
  EGR_END,
].join("\n");

/** A setup that could not be done. The message says which file and why; nothing was left half-written. */
export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export type SetupScope = "project" | "user";

export interface SetupTargets {
  scope: SetupScope;
  /** Where `mcpServers.egr` goes. */
  mcpFile: string;
  /** Where the PostToolUse hook goes. */
  settingsFile: string;
  /** Where the egr block goes. */
  instructionsFile: string;
  /** Where backups of changed files are kept (`<name>.<hash>.egr-bak`). */
  backupDir: string;
}

export interface ResolveTargetsInput {
  scope: SetupScope;
  /** The project directory (scope `project`). */
  dir: string;
  /** The user's home directory (scope `user`). */
  home: string;
  /** `CLAUDE_CONFIG_DIR`, when set (scope `user`). */
  claudeConfigDir?: string;
}

/**
 * The files for a scope. Scope `user` follows Claude Code: without `CLAUDE_CONFIG_DIR`, the user MCP servers are in
 * `~/.claude.json` and settings and CLAUDE.md in `~/.claude/`; with it, all three are inside that directory.
 */
export function resolveTargets(input: ResolveTargetsInput): SetupTargets {
  if (input.scope === "project") {
    const dir = resolve(input.dir);
    return {
      scope: "project",
      mcpFile: join(dir, ".mcp.json"),
      settingsFile: join(dir, ".claude", "settings.local.json"),
      instructionsFile: join(dir, "CLAUDE.md"),
      backupDir: join(dir, ".engram", "setup-backups"),
    };
  }
  const cfg = input.claudeConfigDir ? resolve(input.claudeConfigDir) : join(resolve(input.home), ".claude");
  return {
    scope: "user",
    mcpFile: input.claudeConfigDir ? join(cfg, ".claude.json") : join(resolve(input.home), ".claude.json"),
    settingsFile: join(cfg, "settings.json"),
    instructionsFile: join(cfg, "CLAUDE.md"),
    backupDir: join(cfg, "egr-setup-backups"),
  };
}

// ── JSON documents ───────────────────────────────────────────────────────────────────────────────────────────────────

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

interface JsonDoc {
  value: JsonObject;
  /** The indentation the file used (kept when it is written back); two spaces for a new file. */
  indent: string;
  eol: "\n" | "\r\n";
  finalNewline: boolean;
  bom: boolean;
}

function parseJsonDoc(path: string, text: string): JsonDoc {
  const bom = text.startsWith("﻿");
  const body = bom ? text.slice(1) : text;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (err) {
    throw new SetupError(`${path} is not valid JSON (${err instanceof Error ? err.message : String(err)}); egr did not change it. Fix or remove the file, then run again`);
  }
  if (!isObject(value)) throw new SetupError(`${path} is valid JSON but not an object; egr did not change it`);
  const indentMatch = /^([ \t]+)"/m.exec(body);
  return { value, indent: indentMatch?.[1] ?? "  ", eol: body.includes("\r\n") ? "\r\n" : "\n", finalNewline: /\n$/.test(body), bom };
}

const newJsonDoc = (): JsonDoc => ({ value: {}, indent: "  ", eol: "\n", finalNewline: true, bom: false });

function renderJsonDoc(doc: JsonDoc): string {
  let s = JSON.stringify(doc.value, null, doc.indent);
  if (doc.eol === "\r\n") s = s.replace(/\n/g, "\r\n");
  return (doc.bom ? "﻿" : "") + s + (doc.finalNewline ? doc.eol : "");
}

const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// ── what egr adds, and how it recognises it again ────────────────────────────────────────────────────────────────────

/** A hook entry egr wrote (or one with the same job): its command runs `hook post-edit` of egr / engramgraph. */
export function isEgrHook(h: unknown): boolean {
  return isObject(h) && typeof h.command === "string" && /\bhook post-edit\b/.test(h.command) && /\b(egr|engramgraph)\b/.test(h.command);
}

/** An MCP entry that starts egr's server (`npx -y -p engramgraph egr-mcp`, `egr-mcp`, `node .../mcp/stdio.js` is NOT recognised: it was not written by egr). */
export function isEgrMcpEntry(e: unknown): boolean {
  if (!isObject(e)) return false;
  const words = [e.command, ...(Array.isArray(e.args) ? e.args : [])].filter((w): w is string => typeof w === "string");
  return words.some((w) => /(^|[\\/])egr-mcp(\.cmd)?$/.test(w));
}

interface Edit {
  text: string;
  changed: boolean;
  /** One line for the report. */
  detail: string;
}

interface RemoveEdit {
  /** The text with egr's parts gone; `null` when nothing but egr's parts was there (the file may then go). */
  text: string | null;
  changed: boolean;
  detail: string;
}

function addMcp(path: string, before: string | null, entry: Readonly<Record<string, unknown>>): Edit {
  const doc = before === null ? newJsonDoc() : parseJsonDoc(path, before);
  const servers = doc.value.mcpServers;
  if (servers !== undefined && !isObject(servers)) throw new SetupError(`${path}: "mcpServers" is not an object; egr did not change it`);
  const existing = servers?.[MCP_SERVER_NAME];
  if (existing !== undefined) {
    return {
      text: before ?? "",
      changed: false,
      detail: deepEqual(existing, entry) ? `MCP server "${MCP_SERVER_NAME}" already registered` : `an entry named "${MCP_SERVER_NAME}" is already there and differs from egr's; kept as it is`,
    };
  }
  const next = isObject(servers) ? servers : {};
  next[MCP_SERVER_NAME] = { ...entry };
  doc.value.mcpServers = next;
  return { text: renderJsonDoc(doc), changed: true, detail: `registered MCP server "${MCP_SERVER_NAME}" (${[entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].join(" ")})` };
}

function removeMcp(path: string, text: string): RemoveEdit {
  const doc = parseJsonDoc(path, text);
  const servers = doc.value.mcpServers;
  if (!isObject(servers) || servers[MCP_SERVER_NAME] === undefined) return { text, changed: false, detail: "no egr MCP registration" };
  if (!isEgrMcpEntry(servers[MCP_SERVER_NAME])) return { text, changed: false, detail: `"${MCP_SERVER_NAME}" is not egr's entry (changed by someone); kept` };
  delete servers[MCP_SERVER_NAME];
  if (Object.keys(servers).length === 0) delete doc.value.mcpServers;
  return { text: Object.keys(doc.value).length === 0 ? null : renderJsonDoc(doc), changed: true, detail: `removed MCP server "${MCP_SERVER_NAME}"` };
}

function addHook(path: string, before: string | null, command: string): Edit {
  const doc = before === null ? newJsonDoc() : parseJsonDoc(path, before);
  const hooks = doc.value.hooks;
  if (hooks !== undefined && !isObject(hooks)) throw new SetupError(`${path}: "hooks" is not an object; egr did not change it`);
  const post = isObject(hooks) ? hooks.PostToolUse : undefined;
  if (post !== undefined && !Array.isArray(post)) throw new SetupError(`${path}: "hooks.PostToolUse" is not an array; egr did not change it`);
  // KEEP-EXISTING-HOOKS: every group already registered stays, in its place; egr appends its own after them.
  const groups: unknown[] = Array.isArray(post) ? post : [];
  if (groups.some((g) => isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isEgrHook))) {
    return { text: before ?? "", changed: false, detail: "PostToolUse hook already registered" };
  }
  groups.push({ matcher: HOOK_MATCHER, hooks: [{ type: "command", command, timeout: HOOK_TIMEOUT_SECONDS }] });
  const nextHooks = isObject(hooks) ? hooks : {};
  nextHooks.PostToolUse = groups;
  doc.value.hooks = nextHooks;
  return { text: renderJsonDoc(doc), changed: true, detail: `added a PostToolUse hook (${HOOK_MATCHER}): ${command}` };
}

function removeHook(path: string, text: string): RemoveEdit {
  const doc = parseJsonDoc(path, text);
  const hooks = doc.value.hooks;
  const post = isObject(hooks) ? hooks.PostToolUse : undefined;
  if (!isObject(hooks) || !Array.isArray(post)) return { text, changed: false, detail: "no egr hook" };
  let removed = 0;
  const kept: unknown[] = [];
  for (const group of post) {
    if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.some(isEgrHook)) {
      kept.push(group);
      continue;
    }
    const rest = group.hooks.filter((h) => !isEgrHook(h));
    removed += group.hooks.length - rest.length;
    // A group that held only egr's hook goes with it; a group someone shared with egr keeps their hooks.
    if (rest.length > 0) kept.push({ ...group, hooks: rest });
  }
  if (removed === 0) return { text, changed: false, detail: "no egr hook" };
  if (kept.length > 0) hooks.PostToolUse = kept;
  else delete hooks.PostToolUse;
  if (Object.keys(hooks).length === 0) delete doc.value.hooks;
  return { text: Object.keys(doc.value).length === 0 ? null : renderJsonDoc(doc), changed: true, detail: "removed the egr PostToolUse hook" };
}

function blockSpan(text: string): { begin: number; end: number } | null {
  const begin = text.indexOf(EGR_BEGIN);
  if (begin < 0) return null;
  const endMark = text.indexOf(EGR_END, begin);
  if (endMark < 0) return null;
  return { begin, end: endMark + EGR_END.length };
}

function addBlock(path: string, before: string | null): Edit {
  const text = before ?? "";
  const span = blockSpan(text);
  if (span) {
    if (text.slice(span.begin, span.end) === INSTRUCTIONS_BLOCK) return { text, changed: false, detail: "egr block already in place" };
    // A block from an older egr: the text between the markers is egr's, it is replaced in place.
    return { text: text.slice(0, span.begin) + INSTRUCTIONS_BLOCK + text.slice(span.end), changed: true, detail: "updated the egr block" };
  }
  if (text.includes(EGR_BEGIN) || text.includes(EGR_END)) {
    throw new SetupError(`${path} has an "${EGR_BEGIN}" or "${EGR_END}" marker without its partner; egr did not change it. Fix the markers, then run again`);
  }
  const separator = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
  return { text: `${text}${separator}${INSTRUCTIONS_BLOCK}\n`, changed: true, detail: "added the egr block" };
}

function removeBlock(text: string): RemoveEdit {
  const span = blockSpan(text);
  if (!span) return { text, changed: false, detail: "no egr block" };
  let head = text.slice(0, span.begin);
  let tail = text.slice(span.end);
  // `addBlock` wrote a blank line before the block and a newline after it: take those two back out.
  if (tail.startsWith("\n")) tail = tail.slice(1);
  if (head.endsWith("\n\n")) head = head.slice(0, -1);
  const next = head + tail;
  return { text: next.trim() === "" ? null : next, changed: true, detail: "removed the egr block" };
}

// ── files ────────────────────────────────────────────────────────────────────────────────────────────────────────────

interface FileSpec {
  label: string;
  path: string;
  install(before: string | null): Edit;
  remove(text: string): RemoveEdit;
  /** Throws a message when the file as written is not what it should be. */
  validate(written: string): void;
  /** A directory egr may create for this file and take away again once it is empty (never the project or user directory). */
  ownedDir: string | null;
}

function validateJson(path: string): (written: string) => void {
  return (written) => {
    try {
      JSON.parse(written.startsWith("﻿") ? written.slice(1) : written);
    } catch (err) {
      throw new Error(`${path} is no longer valid JSON after the write (${err instanceof Error ? err.message : String(err)})`);
    }
  };
}

function validateBlock(path: string): (written: string) => void {
  return (written) => {
    const count = written.split(EGR_BEGIN).length - 1;
    if (count !== 1 || !blockSpan(written)) throw new Error(`${path} does not hold exactly one egr block after the write`);
  };
}

export interface SetupOptions {
  targets: SetupTargets;
  /** The command the hook runs. Default {@link DEFAULT_HOOK_COMMAND}. */
  hookCommand?: string;
  /** Test seam: how a file is written. Default writes a temporary file beside it and renames it over. */
  writeFile?: (path: string, text: string) => void;
}

function specsOf(opts: SetupOptions): FileSpec[] {
  const t = opts.targets;
  const command = opts.hookCommand ?? DEFAULT_HOOK_COMMAND;
  return [
    { label: "MCP registration", path: t.mcpFile, install: (b) => addMcp(t.mcpFile, b, MCP_ENTRY), remove: (x) => removeMcp(t.mcpFile, x), validate: validateJson(t.mcpFile), ownedDir: null },
    { label: "hook", path: t.settingsFile, install: (b) => addHook(t.settingsFile, b, command), remove: (x) => removeHook(t.settingsFile, x), validate: validateJson(t.settingsFile), ownedDir: t.scope === "project" ? dirname(t.settingsFile) : null },
    { label: "instructions", path: t.instructionsFile, install: (b) => addBlock(t.instructionsFile, b), remove: (x) => removeBlock(x), validate: validateBlock(t.instructionsFile), ownedDir: null },
  ];
}

export type SetupAction = "created" | "updated" | "unchanged" | "restored" | "removed" | "deleted" | "absent";

export interface FileReport {
  label: string;
  file: string;
  action: SetupAction;
  detail: string;
  /** Where the original was saved (install, when the file existed). */
  backup?: string;
}

export interface SetupReport {
  scope: SetupScope;
  mode: "install" | "remove";
  files: FileReport[];
  warnings: string[];
}

function readIfExists(path: string): string | null {
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8");
}

/** Write beside the target and rename over it, so a reader (Claude Code itself) never sees a half-written file. */
export function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.egr-${process.pid}.tmp`);
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : undefined;
  writeFileSync(tmp, text, { encoding: "utf8", ...(mode !== undefined ? { mode } : {}) });
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

const backupPathOf = (backupDir: string, file: string): string =>
  join(backupDir, `${basename(file)}.${createHash("sha256").update(resolve(file)).digest("hex").slice(0, 8)}.egr-bak`);

/** The backup directory, and for project scope the `.engram` directory above it: each is taken away only while it is empty. */
function removeBackupDirs(t: SetupTargets): void {
  removeIfEmptyDir(t.backupDir);
  if (t.scope === "project") removeIfEmptyDir(dirname(t.backupDir));
}

function removeIfEmptyDir(dir: string): void {
  try {
    rmdirSync(dir); // fails when the directory holds anything: that is the point
  } catch {
    /* not empty, or not ours to remove */
  }
}

/** `egr setup claude-code`. On any failure every file this run touched is put back and a {@link SetupError} is thrown. */
export function installClaudeCode(opts: SetupOptions): SetupReport {
  const write = opts.writeFile ?? atomicWrite;
  const files: FileReport[] = [];
  const applied: Applied[] = [];
  try {
    for (const spec of specsOf(opts)) {
      const before = readIfExists(spec.path);
      const edit = spec.install(before);
      if (!edit.changed) {
        files.push({ label: spec.label, file: spec.path, action: "unchanged", detail: edit.detail });
        continue;
      }
      let backup: string | null = null;
      if (before !== null) {
        backup = backupPathOf(opts.targets.backupDir, spec.path);
        mkdirSync(dirname(backup), { recursive: true });
        writeFileSync(backup, before, { encoding: "utf8", mode: 0o600 });
      }
      applied.push({ path: spec.path, before, backup, ownedDir: spec.ownedDir });
      write(spec.path, edit.text);
      try {
        spec.validate(readFileSync(spec.path, "utf8"));
      } catch (err) {
        throw new SetupError(`${err instanceof Error ? err.message : String(err)}; every file egr changed in this run was put back`);
      }
      files.push({ label: spec.label, file: spec.path, action: before === null ? "created" : "updated", detail: edit.detail, ...(backup ? { backup } : {}) });
    }
  } catch (err) {
    rollback(applied, opts.targets);
    throw err instanceof SetupError ? err : new SetupError(`${err instanceof Error ? err.message : String(err)}; every file egr changed in this run was put back`);
  }
  return { scope: opts.targets.scope, mode: "install", files, warnings: [] };
}

interface Applied {
  path: string;
  before: string | null;
  backup: string | null;
  ownedDir: string | null;
}

function rollback(applied: Applied[], targets: SetupTargets): void {
  for (const a of [...applied].reverse()) {
    try {
      if (a.before === null) {
        if (existsSync(a.path)) unlinkSync(a.path);
        if (a.ownedDir) removeIfEmptyDir(a.ownedDir);
      } else {
        atomicWrite(a.path, a.before);
      }
      if (a.backup && existsSync(a.backup)) unlinkSync(a.backup);
    } catch {
      /* best effort: the caller is already failing with the real reason */
    }
  }
  removeBackupDirs(targets);
}

/** `egr setup claude-code --remove`. Takes out what egr added and nothing else. */
export function removeClaudeCode(opts: SetupOptions): SetupReport {
  const files: FileReport[] = [];
  const t = opts.targets;
  for (const spec of specsOf(opts)) {
    const current = readIfExists(spec.path);
    if (current === null) {
      files.push({ label: spec.label, file: spec.path, action: "absent", detail: "file does not exist" });
      continue;
    }
    const backup = backupPathOf(t.backupDir, spec.path);
    const original = readIfExists(backup);
    // RESTORE-ORIGINAL: the file is exactly what `egr setup` makes from the saved original, so nothing else has touched it
    // since: write the original's own bytes back (byte for byte, whatever its formatting was).
    if (original !== null && spec.install(original).text === current) {
      atomicWrite(spec.path, original);
      unlinkSync(backup);
      removeBackupDirs(t);
      files.push({ label: spec.label, file: spec.path, action: "restored", detail: "put back exactly as it was before egr setup" });
      continue;
    }
    const edit = spec.remove(current);
    if (original !== null) {
      unlinkSync(backup); // it no longer describes this file
      removeBackupDirs(t);
    }
    if (!edit.changed) {
      files.push({ label: spec.label, file: spec.path, action: "unchanged", detail: edit.detail });
      continue;
    }
    if (edit.text === null) {
      if (original === null) {
        // egr created this file and nothing else is in it.
        unlinkSync(spec.path);
        if (spec.ownedDir) removeIfEmptyDir(spec.ownedDir);
        files.push({ label: spec.label, file: spec.path, action: "deleted", detail: `${edit.detail}; the file held nothing else and egr had created it, so it is deleted` });
      } else {
        atomicWrite(spec.path, spec.path === t.instructionsFile ? "" : "{}\n");
        files.push({ label: spec.label, file: spec.path, action: "removed", detail: `${edit.detail}; the file existed before egr setup and is left empty` });
      }
      continue;
    }
    atomicWrite(spec.path, edit.text);
    files.push({ label: spec.label, file: spec.path, action: "removed", detail: edit.detail });
  }
  removeBackupDirs(t);
  return { scope: t.scope, mode: "remove", files, warnings: [] };
}

/** Is `name` an executable file somewhere on `pathVar`? (Used to warn that the hook command would not be found.) */
export function findOnPath(name: string, pathVar: string | undefined, exts: readonly string[] = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""]): string | null {
  for (const dir of (pathVar ?? "").split(delimiter)) {
    if (dir === "") continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/** The report as text for a person. */
export function formatSetupReport(r: SetupReport, cwd: string, separator: string = sep): string {
  const show = (p: string): string => {
    const rel = p.startsWith(cwd + separator) ? p.slice(cwd.length + 1) : p;
    return rel;
  };
  const lines = [r.mode === "install" ? `egr setup claude-code (scope: ${r.scope})` : `egr setup claude-code --remove (scope: ${r.scope})`];
  for (const f of r.files) lines.push(`  ${f.action.padEnd(9)} ${show(f.file)} — ${f.detail}`);
  const backups = r.files.filter((f) => f.backup);
  if (backups.length > 0) lines.push(`  originals saved: ${backups.map((b) => show(b.backup!)).join(", ")}`);
  for (const w of r.warnings) lines.push(`  warning: ${w}`);
  if (r.mode === "install") lines.push("Remove all of it with: egr setup claude-code --remove" + (r.scope === "user" ? " --scope user" : ""));
  return lines.join("\n");
}
