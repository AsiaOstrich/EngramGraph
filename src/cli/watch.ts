// SPDX-License-Identifier: MIT
/**
 * `egr watch <dir>` — keep the graph in step with the files.
 *
 * ## What it does
 *
 * Watches `<dir>`, waits until the changes stop coming (a debounce), then runs the incremental index that already
 * exists — `egr index <dir> --incremental` — and goes back to waiting. There is no second indexing path: the
 * incremental index hashes every file, parses only those whose content changed, and writes only the difference
 * (see `code-graph/incremental.ts`); what this module adds is the trigger.
 *
 * ## Why the index runs in a child process, not in this one
 *
 * 1. **The graph is held only while an index run is in flight.** The engine is single-writer and a writer refuses every
 *    reader (`graph-db/lease.ts`, XSPEC-457 R1). A watcher that opened the graph for writing and kept it would lock
 *    the MCP server and every terminal query out for as long as it ran — the very failure XSPEC-457 removed from the
 *    server. A child process holds the graph for its own lifetime, which is one index run (milliseconds to seconds),
 *    and its exit releases it.
 * 2. **It is exactly what a user would type.** The CHECKPOINT, the exit status and the lock refusal all come from
 *    the path `egr index` already has, so a manual `egr index` and the watcher cannot disagree about how a run ends.
 * 3. **A daemon should not accumulate native handles.** `graph-db/connection.ts` records that the engine's native
 *    close can deadlock beside tree-sitter and that a process has a finite budget of native handles; a process that
 *    lives for days and opens the graph over and over is the shape that meets that budget. A child per run never does.
 *
 * ## Ctrl-C: the child is in its own process group
 *
 * A terminal sends Ctrl-C (SIGINT) to every process in the foreground process group. A child started the plain way is in
 * the watcher's group, so it receives that SIGINT too and dies mid-run, while the watcher says it is "letting the index
 * run in progress finish". The index run is therefore started `detached` (its own session and process group on POSIX):
 * only the watcher hears Ctrl-C, and the watcher alone decides what happens to the run (it lets it finish; a second
 * Ctrl-C kills it with SIGKILL, by pid). Measured on macOS before the change: SIGINT to the whole group during the first
 * catch-up index ended the child with no output and the watcher with "the initial index failed", exit 1.
 * Not tested on Windows: there `detached` gives the child its own console (hidden here with `windowsHide`), which is
 * what keeps a console Ctrl-C away from it, but that has not been run.
 * Side effect: if the watcher itself is killed hard (SIGKILL, closed terminal), a run already started is not killed with
 * it; it finishes on its own and releases the graph. That holds only because `egr index` survives the close of its own
 * stdout/stderr pipes (the watcher's end is gone): the write error (EPIPE) is ignored (`closed-output.ts`), so the
 * run still folds the write-ahead log and exits 0. Without that, the run died at the line that prints its summary.
 * A watcher restarted in that window finds the graph locked and waits for the orphan through the back-off below.
 *
 * ## The lock
 *
 * `GraphLease` is the READER's way of holding the graph briefly (read-only, retried for a few seconds). The writer
 * here is the child, and it is refused with the engine's lock error whenever someone else holds the graph (another
 * `egr index`, `egr serve`, a query in flight). That refusal is recognised with `isLockContention` — the same test the
 * lease and the CLI use — and answered with a back-off and a log line, never an exit: the changes are not lost, the
 * next run indexes everything that changed since the last good one. Any other failure is logged and the watcher keeps
 * watching: the next change tries again.
 *
 * ## When the files can no longer be watched
 *
 * A watcher that is still running but no longer sees changes is worse than none: the graph goes out of date while the
 * terminal says it is being kept up to date. So a failure of the file watcher ends this one (DEC-151 D1): it says what
 * failed, what to do about it and which command indexes by hand, lets an index run in flight finish, and exits 1.
 *
 * ## A branch switch
 *
 * With one graph for all branches a checkout is a burst of file changes like any other: one debounce, one run. With
 * `--isolation git-branch` the graph is another file after the switch, and a switch that changes no source file
 * (`git switch -c new`) would leave the new branch without a graph. There the repository's `HEAD` is watched too, and
 * a run follows when the branch's graph is no longer the one indexed last.
 *
 * ## Known limits
 *
 * - How the tree is watched differs by platform, see `watch-tree.ts`. An editor that saves by writing a temp file and
 *   renaming it is seen as a change to the final name on all of them.
 * - Every run hashes every file (that is what makes the incremental index correct). On a very large tree a run costs
 *   what reading the tree costs, not what the change costs.
 * - The graph's own files (`<graph>.db`, `.wal`, the parse-health manifest, the incremental state) never start a run,
 *   wherever the graph is: a graph named without an extension and kept inside the watched directory would otherwise
 *   look like "a file with no extension" and keep the watcher indexing its own output.
 * - Documents are watched only with `--docs`, and `indexHealth.staleFiles` (which reads the parse-health manifest)
 *   counts code files only.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { statSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";

import { compileExcludes, type ExcludeMatcher } from "./exclude.js";
import { realPath } from "../code-graph/path-utils.js";
import { shellQuote } from "./call-rules.js";
import { CODE_EXTS } from "./run.js";
import { isLinkedWorktree, SKIP_DIRS } from "./walk.js";
import { watchTree, type TreeWatch } from "./watch-tree.js";
import { statePathForManifest } from "../code-graph/incremental.js";
import { manifestPathForDb, readManifest } from "../code-graph/parse-manifest.js";
import { gitDirOf, headState } from "../code-graph/index-state.js";
import { isLockContention } from "../graph-db/lease.js";

export const DEFAULT_DEBOUNCE_MS = 500;
/** Back-off after a refused index run: 0.5 s, doubling, never more than this. */
const MAX_LOCK_BACKOFF_MS = 15_000;
const FIRST_LOCK_BACKOFF_MS = 500;

/**
 * The end of every "index done" and "index failed" line: when it ended (local time), how long the run took (waiting for a
 * locked graph included) and how long after the first change of the batch that was. With the file count and the result,
 * which the line already has, this is the record DEC-151 asks for: how soon an edit can be queried, read from the log.
 */
function timing(startedAt: number, changedAt?: number): string {
  const now = Date.now();
  const at = new Date(now - new Date(now).getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
  return ` [${at}, took ${s(now - startedAt)}${changedAt === undefined ? "" : `, ${s(now - changedAt)} after the change`}]`;
}

/**
 * `--debounce <ms>`: a whole number of milliseconds (at most six digits), or the default when the flag is absent.
 * Lives here, not in the argument parser, so that the one rule is a function a test can call directly.
 */
export function parseDebounceMs(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_DEBOUNCE_MS;
  if (!/^[0-9]{1,6}$/.test(raw)) throw new Error(`--debounce must be a whole number of milliseconds (got "${raw}")`);
  return Number(raw);
}

export interface RelevanceOptions {
  /** `--docs`: Markdown files count too. */
  docs: boolean;
  /** `--exclude` globs, as `egr index` takes them. */
  exclude: readonly string[] | undefined;
  /**
   * The files an index run itself writes (see {@link graphOwnFiles}), canonical absolute paths, together with the
   * canonical watched directory they are compared under. A change to one of them is never relevant.
   */
  own?: { dir: string; files: ReadonlySet<string> };
}

/** The path as the file system sees it: symlinks in the directory part resolved, the file itself need not exist. */
function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return join(realPath(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

/** The real path of a directory that exists, its last part included: {@link graphOwnFiles} are compared below it. */
function realDir(dir: string): string {
  try {
    return realPath(dir);
  } catch {
    return canonicalPath(dir);
  }
}

/** Case does not tell two files apart on macOS and Windows (the default file systems there). */
function foldCase(p: string): string {
  return process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * The files `egr index` writes beside, or as, the graph: the graph file, its write-ahead log, the parse-health manifest
 * and the incremental state. `dbPath` is what `resolveDbPath` gives the index run (the watcher's own `--graph`,
 * `--isolation` and environment reach the child unchanged, so both resolve the same path).
 */
export function graphOwnFiles(dbPath: string): Set<string> {
  const manifest = manifestPathForDb(dbPath);
  return new Set([dbPath, `${dbPath}.wal`, manifest, statePathForManifest(manifest)].map((p) => foldCase(canonicalPath(p))));
}

/**
 * Whether a change at `relPath` (relative to the watched directory; either separator) can alter what `egr index` writes.
 *
 * Counts: a file with a source extension `egr index` parses, a file with no extension at all (a shell script with a
 * shebang is indexed by content), and — with `--docs` — Markdown. Does not count: anything under a directory the index
 * never walks (`node_modules`, `.git`, `.engram`, `dist`, … — `SKIP_DIRS`, so the graph's own files cannot start a
 * run of their own), the graph's own files (`opts.own`), anything `--exclude` leaves out, and every other extension (`.db`, `.wal`, `.json`, `.txt`).
 * Wrongly saying "yes" costs one run that finds nothing to do; wrongly saying "no" leaves the graph behind, so the
 * unsure case (no extension) says yes.
 */
export function isRelevantChange(relPath: string, opts: RelevanceOptions): boolean {
  const segments = relPath.replace(/\\/g, "/").split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0) return false;
  if (segments.some((s) => SKIP_DIRS.has(s))) return false;
  if (opts.exclude && opts.exclude.length > 0) {
    const matcher = compileExcludes(opts.exclude);
    if (isExcluded(matcher, segments)) return false;
  }
  if (opts.own && opts.own.files.has(foldCase(join(opts.own.dir, ...segments)))) return false;
  const name = segments[segments.length - 1]!;
  const ext = extname(name).toLowerCase();
  if (ext === "") return true;
  if (CODE_EXTS.includes(ext)) return true;
  return opts.docs && ext === ".md";
}

/**
 * Whether the index walks into this directory: not a skipped one, not excluded, not a linked git worktree (a copy of code
 * that is already indexed, `walk.ts`). `relDir` is relative to the watched directory, with `/` between segments.
 */
function indexEnters(dir: string, relDir: string, exclude: ExcludeMatcher | undefined): boolean {
  const name = basename(relDir);
  if (SKIP_DIRS.has(name) || exclude?.matches(relDir, name, true)) return false;
  return !isLinkedWorktree(join(dir, relDir));
}

/**
 * Whether the path lies in a linked git worktree inside the watched directory. The system's recursive watch reports edits
 * made there too, and each would start an index run that has nothing to do: several agents, each working in its own worktree
 * under the repository, would keep the main graph's watcher hashing every file all day.
 */
function isInLinkedWorktree(dir: string, relPath: string): boolean {
  const segments = relPath.replace(/\\/g, "/").split("/");
  for (let i = 1; i < segments.length; i += 1) if (isLinkedWorktree(join(dir, ...segments.slice(0, i)))) return true;
  return false;
}

/** What to do about a file watcher that failed, by the system's error code. */
function watchFailureAdvice(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOSPC") {
    return (
      "the system's limit on watched directories is used up (not the disk); " +
      "on Linux raise it with `sudo sysctl fs.inotify.max_user_watches=524288`, or watch less with --exclude. "
    );
  }
  if (code === "EMFILE" || code === "ENFILE") {
    return (
      "too many files or watchers are open; close other programs that watch files, or raise the limit " +
      "(`ulimit -n`; on Linux also `sudo sysctl fs.inotify.max_user_instances=1024`). "
    );
  }
  return "";
}

/** The same question `egr index` asks while walking: is any directory on the way, or the file itself, excluded. */
function isExcluded(matcher: ExcludeMatcher, segments: readonly string[]): boolean {
  for (let i = 0; i < segments.length; i += 1) {
    const rel = segments.slice(0, i + 1).join("/");
    if (matcher.matches(rel, segments[i]!, i < segments.length - 1)) return true;
  }
  return false;
}

export interface WatchOptions {
  dir: string;
  /** Quiet time, in ms, to wait after the last change before indexing. */
  debounceMs: number;
  docs?: boolean;
  exclude?: string[];
  /** `--graph` / `--isolation`, passed on so the child opens the same graph this command would. */
  graph?: string;
  isolation?: string;
  /**
   * Where that graph file is (`resolveDbPath`). Changes to it and to the files written beside it do not start a run,
   * even when it lies inside `dir`. Left out, nothing is excluded on this ground (the unit tests that need no graph).
   */
  dbPath?: string;
  /**
   * Only with one graph per git branch: the repository's git directory (where `HEAD` is) and how to ask which graph
   * belongs to the branch checked out now. Left out, branch switches are seen only through the files they change.
   */
  branchGraph?: { gitDir: string; currentDbPath: () => string };
  /** Status lines (stdout). */
  log?: (line: string) => void;
  /** Failures (stderr). */
  logError?: (line: string) => void;
}

export interface Watcher {
  /** Resolves when the watcher has stopped (after `stop`, or when the initial index failed). */
  readonly done: Promise<number>;
  /** Stop watching; an index run in flight is allowed to finish first. A second call kills it. */
  stop(): void;
}

interface IndexRun {
  ok: boolean;
  /** The engine refused the graph because someone else holds it. */
  locked: boolean;
  /** The `incremental:` line of the summary, or the first stdout line. */
  summary: string;
  stderr: string;
}

/**
 * Start watching. Validates `dir` first (a directory that does not exist is an error, not a watcher that never fires),
 * starts listening BEFORE the first catch-up index so a change made during it is not lost, then runs that catch-up and
 * prints `[watch] ready`.
 */
export function startWatch(opts: WatchOptions): Watcher {
  const dir = resolve(opts.dir);
  try {
    if (!statSync(dir).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new Error(`${opts.dir} is not a directory`);
  }
  const log = opts.log ?? ((line: string) => void process.stdout.write(line + "\n"));
  const logError = opts.logError ?? ((line: string) => void process.stderr.write(line + "\n"));
  const relevance: RelevanceOptions = {
    docs: opts.docs === true,
    exclude: opts.exclude,
    own: opts.dbPath !== undefined ? { dir: realDir(dir), files: graphOwnFiles(opts.dbPath) } : undefined,
  };
  // Fail now, with `--exclude`'s own message, on a malformed pattern rather than on the first change.
  const exclude = opts.exclude?.length ? compileExcludes(opts.exclude) : undefined;
  // The longest a steady stream of saves can postpone an index run.
  const maxWaitMs = Math.max(5_000, opts.debounceMs * 4);

  const pending = new Set<string>();
  let firstPendingAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let stopping = false;
  let exitCode = 0; // 1 once the files can no longer be watched
  let child: ChildProcess | undefined;
  let wake: (() => void) | undefined; // ends a back-off sleep early (on stop)
  let finish!: (code: number) => void;
  const done = new Promise<number>((r) => (finish = r));

  // The options of `egr watch` that its index runs carry; the printed command is made from the same list.
  function indexOptionArgs(): string[] {
    return [
      ...(opts.docs ? ["--docs"] : []),
      ...(opts.exclude ?? []).flatMap((e) => ["--exclude", e]),
      ...(opts.graph !== undefined ? ["--graph", opts.graph] : []),
      ...(opts.isolation !== undefined ? ["--isolation", opts.isolation] : []),
    ];
  }

  // The command a user would type, run with the same node and the same arguments this process was started with.
  const indexArgs = (): string[] => [...process.execArgv, process.argv[1]!, "index", dir, "--incremental", ...indexOptionArgs()];

  const runIndexOnce = (): Promise<IndexRun> =>
    new Promise((res) => {
      let stdout = "";
      let stderr = "";
      // The one place an index run starts. Cutting this line leaves a watcher that sees changes and does nothing.
      // `detached`: its own process group, so a terminal's Ctrl-C reaches the watcher and not this run (header: "Ctrl-C").
      child = spawn(process.execPath, indexArgs(), {
        stdio: ["ignore", "pipe", "pipe"],
        env: process.env,
        detached: true,
        windowsHide: true,
      }); // watch-spawn-index
      child.stdout!.on("data", (d) => (stdout += String(d)));
      child.stderr!.on("data", (d) => (stderr += String(d)));
      child.on("error", (err) => {
        child = undefined;
        res({ ok: false, locked: false, summary: "", stderr: err.message });
      });
      child.on("close", (code) => {
        child = undefined;
        const lines = stdout.split("\n");
        const summary = lines.find((l) => l.startsWith("incremental:")) ?? lines.find((l) => l.trim() !== "") ?? "";
        res({ ok: code === 0, locked: code !== 0 && isLockContention(stderr), summary, stderr });
      });
    });

  /** One index run, retried with a back-off while the graph is locked by someone else. */
  const runIndex = async (reason: string): Promise<IndexRun> => {
    let backoff = FIRST_LOCK_BACKOFF_MS;
    for (let attempt = 1; ; attempt += 1) {
      const r = await runIndexOnce();
      if (!r.locked || stopping) return r;
      log(`[watch] graph is locked by another writer; retry ${attempt} in ${backoff} ms (${reason})`);
      await new Promise<void>((resume) => {
        const t = setTimeout(resume, backoff);
        wake = () => {
          clearTimeout(t);
          resume();
        };
      });
      wake = undefined;
      if (stopping) return r;
      backoff = Math.min(backoff * 2, MAX_LOCK_BACKOFF_MS);
    }
  };

  const schedule = (): void => {
    if (stopping) return;
    if (timer) clearTimeout(timer);
    const waited = Date.now() - firstPendingAt;
    timer = setTimeout(() => void fire(), Math.max(0, Math.min(opts.debounceMs, maxWaitMs - waited)));
  };

  const fire = async (): Promise<void> => {
    timer = undefined;
    if (running || stopping || pending.size === 0) return; // a run in flight reschedules itself when it ends
    running = true;
    const batch = [...pending];
    const changedAt = firstPendingAt;
    const startedAt = Date.now();
    pending.clear();
    firstPendingAt = 0;
    const reason = batch.length === 1 ? batch[0]! : `${batch.length} changed paths`;
    const r = await runIndex(reason);
    running = false;
    if (r.ok) log(`[watch] index done (${reason}): ${r.summary}${timing(startedAt, changedAt)}`);
    else if (stopping && r.locked) log(`[watch] index not run (${reason}): stopped while waiting for the lock`); // asked to stop: not a failure
    else logError(`[watch] index failed (${reason}); watching on: ${r.stderr.trim().split("\n").slice(-3).join(" | ")}${timing(startedAt, changedAt)}`);
    if (stopping) finish(exitCode);
    else if (pending.size > 0) schedule(); // changes came in while it ran
  };

  const changed = (path: string): void => {
    if (pending.size === 0) firstPendingAt = Date.now();
    pending.add(path);
    schedule();
  };

  const onEvent = (filename: string): void => {
    if (!isRelevantChange(filename, relevance) || isInLinkedWorktree(dir, filename)) return;
    changed(filename.replace(/\\/g, "/"));
  };

  // The path as the user typed it (`.`, `src`, an absolute path), so a command that is printed can be pasted and run from
  // where `egr watch` was started; the folder's bare name is a different directory from there.
  // Every option that is passed on to the index run is in it too (`--docs`, `--exclude`, `--graph`, `--isolation`): the command that
  // is printed must do what the watcher's own runs do, or a user who pastes it indexes something else.
  const byHand = ["egr", "index", opts.dir, "--incremental", ...indexOptionArgs()].map(shellQuote).join(" ");

  let tree: TreeWatch | undefined;
  let head: FSWatcher | undefined;
  const commitWatches: FSWatcher[] = [];
  let commitCheck: NodeJS.Timeout | undefined;
  const closeWatches = (): void => {
    tree?.close();
    head?.close();
    for (const w of commitWatches.splice(0)) w.close();
    if (commitCheck) clearTimeout(commitCheck);
  };

  // A commit changes no file of the folder, so the watch above sees nothing and the index would go on saying it is of the
  // old commit. Run once when the commit the last run recorded is no longer the one checked out.
  const checkCommit = (): void => {
    if (stopping) return;
    // A run that is due or in progress records the commit itself: look again after it.
    if (running || pending.size > 0) {
      commitCheck = setTimeout(checkCommit, opts.debounceMs + 200);
      return;
    }
    const db = opts.branchGraph?.currentDbPath() ?? opts.dbPath;
    const recorded = db === undefined ? undefined : readManifest(manifestPathForDb(db))?.runs[dir]?.indexedState;
    if (!recorded || "unavailable" in recorded) return;
    const current = headState(dir);
    if ("unavailable" in current || current.commit === recorded.commit) return;
    changed("git commit"); // watch-commit
  };
  /** Git writes in its own folder (`logs/HEAD` on every commit, checkout and reset). Best-effort: without it a commit is seen at the next file change. */
  const watchCommits = (): void => {
    const gitDir = gitDirOf(dir);
    if (gitDir === undefined) return;
    for (const at of [gitDir, join(gitDir, "logs")]) {
      try {
        const w = fsWatch(at, () => {
          if (commitCheck) clearTimeout(commitCheck);
          commitCheck = setTimeout(checkCommit, 200);
        });
        w.on("error", () => w.close());
        commitWatches.push(w);
      } catch {
        // `logs` is not there before the first commit; the git folder itself covers that.
      }
    }
  };

  /** The files can no longer be watched: say so and end, instead of running on without seeing anything. */
  const onBlind = (err: Error): void => {
    if (stopping) return;
    stopping = true;
    exitCode = 1;
    closeWatches();
    if (timer) clearTimeout(timer);
    logError(
      `[watch] stopped: the file watcher failed (${err.message}), so changes are no longer seen. ` +
        `${watchFailureAdvice(err)}Until egr watch runs again, index by hand: ${byHand}`,
    );
    wake?.();
    if (!running) finish(exitCode);
  };

  try {
    tree = watchTree({ dir, enters: (rel) => indexEnters(dir, rel, exclude), onChange: onEvent, onBlind });
    watchCommits();
    if (opts.branchGraph) {
      const { gitDir, currentDbPath } = opts.branchGraph;
      let indexed = opts.dbPath;
      head = fsWatch(gitDir, (_event, filename) => {
        if (stopping || String(filename) !== "HEAD") return;
        const now = currentDbPath();
        if (now === indexed) return;
        indexed = now;
        changed("git HEAD");
      });
      head.on("error", onBlind);
    }
  } catch (err) {
    closeWatches();
    const reason = err instanceof Error ? err : new Error(String(err));
    throw new Error(`cannot watch ${opts.dir}: ${reason.message}. ${watchFailureAdvice(reason)}To index by hand: ${byHand}`);
  }

  let signals = 0;
  const stop = (): void => {
    signals += 1;
    stopping = true;
    closeWatches();
    if (timer) clearTimeout(timer);
    const waitingForLock = wake !== undefined; // in a back-off sleep: no run is in progress, there is nothing to let finish
    wake?.();
    if (signals > 1) {
      child?.kill("SIGKILL");
      finish(1);
      return;
    }
    if (running && waitingForLock) log("[watch] stopping: not waiting for the lock any more");
    else if (running) log("[watch] stopping: letting the index run in progress finish (stop again to kill it)");
    else finish(exitCode);
  };

  log(`[watch] watching ${dir} (debounce ${opts.debounceMs} ms); catching up first with: ${byHand}`);
  void (async () => {
    running = true;
    const startedAt = Date.now();
    const first = await runIndex("initial");
    running = false;
    if (!first.ok && stopping && first.locked) {
      // Asked to stop while it was waiting for the lock: the run never started, and stopping on request is not a failure.
      log("[watch] stopped before the initial index could run: the graph was locked by another writer");
      closeWatches();
      finish(exitCode);
      return;
    }
    if (!first.ok) {
      logError(`[watch] the initial index failed, not watching: ${first.stderr.trim().split("\n").slice(-3).join(" | ")}`);
      closeWatches();
      finish(1);
      return;
    }
    log(`[watch] index done (initial): ${first.summary}${timing(startedAt)}`);
    if (stopping) return finish(exitCode);
    log("[watch] ready");
    if (pending.size > 0) schedule(); // changes made while it caught up
  })();

  return { done, stop };
}
