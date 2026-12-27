// SPDX-License-Identifier: MIT
// implements XSPEC-542 (R3)
/**
 * `egr hook post-edit` — the Claude Code PostToolUse hook `egr setup claude-code` installs.
 *
 * It reads the hook's JSON from stdin (`tool_name`, `tool_input`, `cwd`, `session_id`), and when an agent has just edited a
 * source file it answers with the direct callers of the function(s) the edit landed in, and the files that most often
 * changed together with the edited file in git history. The answer is printed as Claude Code's
 * `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}}`, which puts it in front of the agent.
 *
 * ## How the changed function is found (by file and position, never by name)
 *
 * The graph holds the file as it was when it was indexed; the agent has just changed it, so the graph's line numbers are
 * not the file's. So the CURRENT text is parsed again with egr's own extractor under the file's graph id: that gives each
 * function's id (`<file>#<scope>.<name>`, the id the graph uses, unique per file and scope) and its CURRENT first and last
 * line. The lines the edit wrote (where `new_string` sits in the file; every line for a Write) pick the innermost function
 * around each of them. The callers are then read from the graph's CALLS edges INTO THAT ID, so two functions that share a
 * name in different files or scopes are never combined. Caller lines are the graph's (as of the index).
 *
 * ## What it never does
 *
 * - It never blocks and never fails: ANY error (no index, graph locked, a file it cannot read, bad JSON, git missing)
 *   ends with exit status 0 and nothing on stdout. A hook that stops an edit is worse than no hook. See {@link runPostEditHook}.
 * - It never writes the graph (read-only open) and never creates one. With no graph it writes nothing at all.
 * - It says nothing when there is nothing to say: no changed function with a caller, no output.
 *
 * ## Usage record
 *
 * Every handled edit of a source file appends one line to `hook-usage.tsv` beside the graph (`.engram/`; no graph, no line): time, session,
 * file, functions, how many lines were attached, a note. The measurement of XSPEC-542 R4 reads it.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { GraphConnection } from "../graph-db/connection.js";
import { resolveDbPath } from "../graph-db/open.js";
import { realPath } from "../code-graph/path-utils.js";
import { collectExtraction, detectLanguage } from "../code-graph/extractor.js";
import { manifestPathForDb, readManifest } from "../code-graph/parse-manifest.js";
import { coChange as realCoChange } from "../cochange/index.js";
import { locate } from "./diff-impact.js";

export const HOOK_MAX_FUNCTIONS = 3;
export const HOOK_MAX_CALLERS = 8;
export const HOOK_COCHANGE_TOP = 3;
/** A file that changed together with this one only once is noise, not a relation. */
export const HOOK_COCHANGE_MIN_COUNT = 2;
const HOOK_COCHANGE_TIMEOUT_MS = 5000;
const MAX_CANDIDATE_FUNCTIONS = 60;

export const USAGE_LOG_NAME = "hook-usage.tsv";
export const USAGE_LOG_HEADER = "ts\tsession\tfile\tfunctions\tattached\tnote";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export interface PostEditOutcome {
  file: string;
  functions: string[];
  /** How many lines of callers and co-changed files the answer carries. */
  attached: number;
  /** Why there is nothing to say, or an empty string. */
  note: string;
  /** The text for the agent, or null. */
  context: string | null;
}

export interface PostEditDeps {
  /** A graph connection to ask instead of opening the file read-only (a test that holds the graph itself). */
  connection?: GraphConnection;
  coChange?: typeof realCoChange;
  now?: () => Date;
}

/** 1-based line numbers where `needle` starts in `text` (the first place, or every place when `all`). */
function linesOfNeedle(text: string, needle: string, all: boolean): number[] {
  const lines: number[] = [];
  let from = 0;
  for (;;) {
    const i = text.indexOf(needle, from);
    if (i < 0) break;
    const start = text.slice(0, i).split("\n").length;
    const count = needle.split("\n").length;
    for (let l = start; l < start + count; l++) lines.push(l);
    if (!all) break;
    from = i + Math.max(needle.length, 1);
  }
  return lines;
}

/** The lines an Edit, MultiEdit or Write wrote, in the file as it is now. `null`: the call is not one this hook reads. */
function writtenLines(tool: string, input: Record<string, unknown>, text: string): number[] | null {
  if (tool === "Write") return Array.from({ length: text.split("\n").length }, (_, i) => i + 1);
  if (tool === "Edit") {
    const ns = input.new_string;
    return typeof ns === "string" && ns !== "" ? linesOfNeedle(text, ns, input.replace_all === true) : [];
  }
  if (tool === "MultiEdit") {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    return edits.flatMap((e) => (isObject(e) && typeof e.new_string === "string" && e.new_string !== "" ? linesOfNeedle(text, e.new_string, e.replace_all === true) : []));
  }
  return null;
}

function logUsage(logPath: string, row: Array<string | number>): void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const header = existsSync(logPath) ? "" : USAGE_LOG_HEADER + "\n";
    appendFileSync(logPath, header + row.map((x) => String(x).replace(/[\t\r\n]+/g, " ")).join("\t") + "\n");
  } catch {
    /* the record is for measuring; failing to write it must not matter */
  }
}

/**
 * The answer for one hook event. Returns `null` when the event is not an edit of a source file (nothing to record);
 * otherwise an outcome, `context` null when there is nothing to say. May throw: {@link runPostEditHook} catches.
 */
export async function postEdit(event: unknown, cwd: string, deps: PostEditDeps = {}): Promise<PostEditOutcome | null> {
  if (!isObject(event) || !isObject(event.tool_input)) return null;
  const tool = typeof event.tool_name === "string" ? event.tool_name : "";
  const input = event.tool_input;
  const rawPath = input.file_path;
  if (typeof rawPath !== "string" || rawPath === "" || !["Edit", "Write", "MultiEdit"].includes(tool)) return null;
  const base = typeof event.cwd === "string" && isAbsolute(event.cwd) ? event.cwd : cwd;
  const abs = isAbsolute(rawPath) ? rawPath : resolve(base, rawPath);
  const language = detectLanguage(abs);
  if (!language || abs.endsWith(".d.ts")) return null;

  const none = (note: string, functions: string[] = []): PostEditOutcome => ({ file: abs, functions, attached: 0, note, context: null });

  const text = readFileSync(abs, "utf8");
  const lines = writtenLines(tool, input, text);
  if (lines === null || lines.length === 0) return none("no written lines found in the file");

  const dbPath = resolveDbPath({ cwd: base });
  if (!existsSync(dbPath)) return none("no graph (run egr index)");
  const manifest = readManifest(manifestPathForDb(dbPath));
  if (!manifest) return none("no parse-health manifest");
  const located = locate(manifest, realPath(dirname(abs)), basename(abs));
  if (!located) return none("file is not in the index");
  if (located.failed) return none("file failed to parse when it was indexed");

  // The current text, under the graph's id for the file: ids and current line ranges of its functions.
  const extraction = collectExtraction(text, { filePath: located.id, idPath: located.id, language });
  const fns = extraction.nodes
    .filter((n) => n.label === "Function")
    .map((n) => ({ id: n.id, name: String(n.properties.name), start: Number(n.properties.start_line), end: Number(n.properties.end_line) }))
    .filter((f) => Number.isFinite(f.start) && Number.isFinite(f.end));
  const hit = new Map<string, { id: string; name: string; start: number }>();
  for (const line of new Set(lines)) {
    let best: (typeof fns)[number] | undefined;
    for (const f of fns) {
      if (f.start <= line && line <= f.end && (best === undefined || f.end - f.start < best.end - best.start)) best = f;
    }
    if (best && !hit.has(best.id)) hit.set(best.id, best);
  }
  const candidates = [...hit.values()].sort((a, b) => a.start - b.start).slice(0, MAX_CANDIDATE_FUNCTIONS);
  if (candidates.length === 0) return none("the edit is in no function");

  const conn = deps.connection ?? GraphConnection.open(dbPath, { readOnly: true });
  const rows = await conn.query(
    `MATCH (c:Function)-[r:CALLS]->(f:Function)
     WHERE f.id IN $ids AND c.id <> f.id
     RETURN f.id AS target, c.name AS name, c.file AS file, c.start_line AS line
     ORDER BY file, line`,
    { ids: candidates.map((c) => c.id) },
  );
  const byTarget = new Map<string, string[]>();
  for (const r of rows) {
    const list = byTarget.get(String(r.target)) ?? [];
    list.push(`${String(r.name)} (${String(r.file)}${r.line == null ? "" : `:${String(r.line)}`})`);
    byTarget.set(String(r.target), list);
  }
  const withCallers = candidates.filter((c) => (byTarget.get(c.id)?.length ?? 0) > 0).slice(0, HOOK_MAX_FUNCTIONS);
  const names = candidates.map((c) => c.name);
  if (withCallers.length === 0) return none("the changed function(s) have no direct callers in the graph", names);

  const parts: string[] = [];
  let attached = 0;
  for (const f of withCallers) {
    const cs = byTarget.get(f.id)!;
    attached += Math.min(cs.length, HOOK_MAX_CALLERS);
    const more = cs.length > HOOK_MAX_CALLERS ? `; ${cs.length - HOOK_MAX_CALLERS} more not listed` : "";
    parts.push(`- ${f.name} (${located.id}:${f.start}) has ${cs.length} direct caller(s): ${cs.slice(0, HOOK_MAX_CALLERS).join("; ")}${more}`);
  }

  // Files that change together with this one: only worth saying next to a function other code depends on.
  let cochangeLine = "";
  try {
    const cc = (deps.coChange ?? realCoChange)({ file: abs, repo: dirname(abs), limit: 20, timeoutMs: HOOK_COCHANGE_TIMEOUT_MS });
    if (cc.status === "ok") {
      const top = cc.cochanged.filter((c) => c.existsAtHead !== false && c.count >= HOOK_COCHANGE_MIN_COUNT && c.file !== cc.file).slice(0, HOOK_COCHANGE_TOP);
      if (top.length > 0) {
        cochangeLine = `\nFiles that most often changed together with ${located.id} in git history: ${top.map((c) => `${c.file} (${c.count}x)`).join(", ")}.`;
        attached += top.length;
      }
    }
  } catch {
    /* git history is an extra; the callers stand without it */
  }

  const indexed = Date.parse(located.run.indexedAt);
  const age = Number.isFinite(indexed) ? ` The graph was indexed about ${Math.max(0, Math.round(((deps.now?.() ?? new Date()).getTime() - indexed) / 3600_000))} hour(s) ago.` : "";
  const context =
    `EngramGraph: direct callers of the function(s) you just edited, found by file and position (not by name):\n${parts.join("\n")}${cochangeLine}\n` +
    `If you changed a signature or behaviour, these may need to change too.${age}`;
  return { file: abs, functions: withCallers.map((f) => f.name), attached, note: "", context };
}

/**
 * The whole hook: stdin text in, the text for stdout out (`null` = print nothing). NEVER throws and never returns an
 * error: whatever goes wrong the answer is `null`, so the process ends with exit status 0 and no output. The reason is
 * written to the usage record's note column when there is a graph to write it beside (no graph: nothing is written).
 */
export async function runPostEditHook(stdin: string, cwd: string, deps: PostEditDeps = {}): Promise<string | null> {
  let event: unknown;
  try {
    event = JSON.parse(stdin);
  } catch {
    return null;
  }
  let outcome: PostEditOutcome | null = null;
  let note = "";
  try {
    outcome = await postEdit(event, cwd, deps);
  } catch (err) {
    note = `error: ${err instanceof Error ? err.name : "unknown"}`;
  }
  try {
    if (isObject(event)) {
      const base = typeof event.cwd === "string" && isAbsolute(event.cwd) ? event.cwd : cwd;
      const input = isObject(event.tool_input) ? event.tool_input : {};
      const file = typeof input.file_path === "string" ? input.file_path : "";
      const handled = outcome !== null || (note !== "" && file !== "" && detectLanguage(file) !== undefined);
      const dbPath = resolveDbPath({ cwd: base });
      // NO-GRAPH-NO-WRITE: the record sits beside the graph. Where there is no graph nothing is written, not even the
      // `.engram/` directory: a hook that runs in a project egr was never used in must leave it as it found it.
      if (handled && existsSync(dbPath)) {
        const logPath = join(dirname(dbPath), USAGE_LOG_NAME);
        const now = (deps.now?.() ?? new Date()).toISOString();
        logUsage(logPath, [now, typeof event.session_id === "string" ? event.session_id : "", outcome?.file ?? file, (outcome?.functions ?? []).join(","), outcome?.attached ?? 0, outcome?.note ?? note]);
      }
    }
  } catch {
    /* nothing to record */
  }
  if (!outcome?.context) return null;
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: outcome.context } });
}
