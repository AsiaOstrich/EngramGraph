// SPDX-License-Identifier: MIT
// implements XSPEC-560 (R2)
/**
 * Which version of the code the graph holds: the commit, the branch, and whether there were uncommitted changes when the
 * folder was indexed. Local `git` only. Git that is missing, slow or failing is recorded with its reason and never
 * makes an index or a query fail.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

import { cleanGitEnv } from "./incremental.js";
import { MCP_INDEX_ROOT, type ParseManifest } from "./parse-manifest.js";
import { realPath, toPosixPath } from "./path-utils.js";

/** What one index run saw. A `null` value is "the repository has none" (detached HEAD, no commit yet), not "unknown". */
export type IndexState =
  | { commit: string | null; branch: string | null; dirty: boolean }
  /** No state to record, and why: `not a git project`, or what git said. */
  | { unavailable: string };

export const NOT_GIT = "not a git project";

const GIT_TIMEOUT_MS = 10_000;

function git(dir: string, args: string[]): { out: string } | { reason: string } {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...cleanGitEnv(), GIT_OPTIONAL_LOCKS: "0" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) return { reason: (r.error as NodeJS.ErrnoException).code === "ENOENT" ? "git is not installed" : `git failed: ${r.error.message}` };
  if (r.status !== 0) {
    const first = r.stderr.trim().split("\n")[0] ?? "";
    return { reason: /not a git repository/i.test(first) ? NOT_GIT : `git failed: ${first || `exit ${r.status}`}` };
  }
  return { out: r.stdout };
}

/** Commit and branch only, without looking at the work tree: one git call in the usual case, cheap enough for a query. */
export function headState(dir: string): { commit: string | null; branch: string | null } | { unavailable: string } {
  const both = git(dir, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"]);
  if ("out" in both) {
    const [commit = "", ref = ""] = both.out.split("\n");
    return { commit: commit || null, branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null };
  }
  // No commit yet, or not a repository at all.
  const inside = git(dir, ["rev-parse", "--is-inside-work-tree"]);
  if ("reason" in inside) return { unavailable: inside.reason };
  const branch = git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  return { commit: null, branch: "out" in branch ? branch.out.trim() : null };
}

/**
 * Whether a changed path (relative to the work tree's top) is one of the graph's own files: the database, a file beside
 * it named after it (`graph.db.wal`, `graph.parse-manifest.json`, `graph.incremental-state.json`), or anything under an
 * `.engram` directory (egr's own, skipped by every index walk). Writing the index is not a change.
 */
export function graphFileTest(top: string, graphPath: string | undefined): (rel: string) => boolean {
  const real = (p: string): string => {
    try {
      return realPath(p);
    } catch {
      return resolve(p);
    }
  };
  const topReal = real(top);
  const graph = graphPath === undefined ? undefined : join(real(dirname(resolve(graphPath))), basename(graphPath));
  const stem = graph?.replace(/\.db$/, "");
  return (rel) => {
    if (toPosixPath(rel).split("/").slice(0, -1).includes(".engram")) return true;
    if (graph === undefined || stem === undefined) return false;
    const abs = join(topReal, rel);
    return abs === graph || abs.startsWith(graph + ".") || abs.startsWith(stem + ".") || abs.startsWith(graph + sep);
  };
}

/** The `.git` folder of the work tree `dir` is in (a linked worktree has its own), or `undefined`. */
export function gitDirOf(dir: string): string | undefined {
  const r = git(dir, ["rev-parse", "--absolute-git-dir"]);
  return "out" in r ? r.out.trim() : undefined;
}

/** The state of the folder now, for the index record. `graphPath`: its files never count as an uncommitted change. */
export function readIndexState(dir: string, graphPath?: string): IndexState {
  const head = headState(dir);
  if ("unavailable" in head) return head;
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  // Only the indexed folder: a change elsewhere in the repository is not in this index either way.
  const status = git(dir, ["status", "--porcelain", "-z", "--untracked-files=all", "--", "."]);
  if ("reason" in status) return { unavailable: status.reason };
  const isGraphFile = graphFileTest("out" in top ? top.out.trim() : dir, graphPath);
  const entries = status.out.split("\0").filter(Boolean);
  let dirty = false;
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (/^[RC]/.test(entry)) i += 1; // the source path of a rename follows as its own field
    if (!isGraphFile(entry.slice(3))) dirty = true;
  }
  return { ...head, dirty };
}

/** An indexed folder that is now at another commit than the one indexed. */
export interface IndexedElsewhere {
  /** The folder; only when the graph holds more than one. */
  root?: string;
  indexed: { commit: string | null; branch: string | null };
  current: { commit: string | null; branch: string | null };
}

const roots = (manifest: ParseManifest): Array<[string, ParseManifest["runs"][string]]> =>
  Object.entries(manifest.runs).filter(([root]) => root !== MCP_INDEX_ROOT);

/** The folders now at another commit than the indexed one. Asked at the time of the query, never cached. */
export function indexedElsewhere(manifest: ParseManifest): IndexedElsewhere[] {
  const all = roots(manifest);
  const out: IndexedElsewhere[] = [];
  for (const [root, run] of all) {
    const indexed = run.indexedState;
    if (!indexed || "unavailable" in indexed || !existsSync(root)) continue;
    const current = headState(root);
    if ("unavailable" in current) continue;
    // Another branch at the same commit is the same code: nothing to say.
    if (current.commit === indexed.commit) continue;
    out.push({ ...(all.length > 1 ? { root } : {}), indexed: { commit: indexed.commit, branch: indexed.branch }, current });
  }
  return out;
}

const short = (commit: string | null): string => (commit === null ? "no commit" : commit.slice(0, 12));
const at = (s: { commit: string | null; branch: string | null }): string => `${s.branch === null ? "detached HEAD" : `branch ${s.branch}`} at ${short(s.commit)}`;

/** The line a query adds when the code on disk is at another commit than the index. */
export function indexedElsewhereNote(elsewhere: readonly IndexedElsewhere[]): string {
  return elsewhere
    .map((e) => `⚠ the index is of ${at(e.indexed)}, the working folder${e.root ? ` ${e.root}` : ""} is now at ${at(e.current)} — run \`egr index <dir> --incremental\``)
    .join("\n");
}

/** What `doctor` and `blindspots` show for every indexed folder. */
export interface IndexVersion {
  root: string;
  /** Absent: indexed by an egr that did not record it. */
  state?: IndexState;
}

export function indexVersions(manifest: ParseManifest): IndexVersion[] {
  return roots(manifest).map(([root, run]) => ({ root, ...(run.indexedState ? { state: run.indexedState } : {}) }));
}

export function indexVersionLines(versions: readonly IndexVersion[]): string[] {
  return versions.map(({ root, state }) => {
    const head = `index of ${root}:`;
    if (!state) return `${head} version unknown (indexed by an older egr; run \`egr index\` again to record it)`;
    if ("unavailable" in state) return `${head} ${state.unavailable}, so there is no commit to compare with`;
    return `${head} ${at(state)}${state.dirty ? ", includes uncommitted changes" : ", no uncommitted changes"}`;
  });
}
