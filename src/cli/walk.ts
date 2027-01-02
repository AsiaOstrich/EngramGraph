/**
 * Recursive file discovery for the `egr index` command. Returns
 * `{ path, source }` tuples with repo-relative paths, skipping common
 * non-source dirs.
 *
 * ## Path-separator normalization (XSPEC-333 R3 follow-up)
 *
 * `relative()` (`node:path`) is OS-separator-dependent: `/`-joined on
 * POSIX, `\`-joined on Windows. `cli/run.ts`'s `ingestScipOverlay` string-
 * matches this module's `path` field directly against a SCIP index's
 * `Document.relativePath` (which the SCIP protobuf schema itself mandates is
 * always `/`-separated, "including on Windows" — see `scip_pb.ts`) BEFORE
 * either value ever reaches `extractor.ts`'s id-generation logic. A
 * `\`-separated path here would therefore never string-match SCIP's
 * `/`-separated document paths on a real Windows machine, silently
 * producing a zero-overlap SCIP ingest — this was an open, unfixed
 * limitation of XSPEC-333 R3's initial `--scip` CLI wiring (see the removed
 * Windows caveat this module doc used to carry, and `cli/run.ts`'s
 * `ingestScipOverlay` module doc, both updated alongside this fix).
 *
 * The fix normalizes to `/` (matching both the SCIP protocol's own mandated
 * convention and the overwhelming majority of cross-platform tooling, e.g.
 * git) at this module's own source point, via the shared
 * {@link toPosixPath} (re-exported here from `code-graph/path-utils.ts` —
 * see that module's doc for why it lives there, not here: `extractor.ts`'s
 * `collectExtraction` ALSO normalizes via the same function, as a second,
 * independent entry point's id generation needs it too — `mcp/server.ts`'s
 * `index_code`/`index_docs` tools accept caller-supplied paths directly,
 * bypassing `walkFiles` entirely, and an adversarial review of this fix
 * correctly caught that normalizing only here would leave THAT path still
 * broken on a Windows MCP client. Both normalization sites are needed, not
 * redundant: `collectExtraction`'s covers id generation for every caller;
 * this one covers `ingestScipOverlay`'s pre-`collectExtraction` path-set
 * comparison, which only ever sees `walkFiles`' raw output).
 */

import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";

import type { ExcludeMatcher } from "./exclude.js";

import { toPosixPath } from "../code-graph/path-utils.js";
import type { SupportedLanguage } from "../code-graph/types.js";

export { toPosixPath };

/**
 * How many bytes to read off the front of a candidate "unindexed source
 * file" to decide whether it's binary (XSPEC-414 R1). 8000 is the same
 * buffer size git itself uses for `core.autocrlf`/diff's binary-file
 * detection (`buffer_is_binary` in git's own `convert.c`) — not this
 * project's own number, borrowed because it's a widely-validated size that
 * balances catching the common binary formats against reading enough of a
 * legitimate text file whose first few hundred bytes happen to be ASCII-safe
 * padding (e.g. some resource formats).
 */
const BINARY_PROBE_BYTES = 8000;

/**
 * Cheap, sampling binary detector: read the first {@link BINARY_PROBE_BYTES}
 * bytes and look for a NUL byte. A NUL cannot appear in valid UTF-8/ASCII
 * source text, so its presence is a strong, well-established signal (the
 * same heuristic git, GNU grep and most "is this file text" checks use) —
 * without decoding or holding the whole file in memory, which matters here
 * because this scan runs over a directory's UNMATCHED files (XSPEC-414 R1's
 * "what did we not index" accounting), a set that can include large media or
 * archive blobs `readFileSync` would otherwise load in full just to reject.
 *
 * An unreadable file (permission denied, race with a delete, a dangling
 * symlink) is treated as binary — i.e. excluded from the unindexed-source
 * count — rather than raising: this accounting is a best-effort statistic
 * about source-*looking* files, not a second copy of `unreadable`'s
 * hard-failure tracking above, which only applies to files that already
 * matched a known extension.
 */
/**
 * A shebang line naming an interpreter this engine treats as Bash (XSPEC-414
 * R4 OQ2): `#!/bin/bash`, `#!/bin/sh`, `#!/usr/bin/env bash`,
 * `#!/usr/bin/env sh` (and the quoted-interpreter-path variants of each).
 * Any OTHER shebang (`#!/usr/bin/env python3`, `#!/usr/bin/node`, ...) is
 * deliberately out of this spec's scope — see this function's doc comment on
 * {@link probeUnmatchedFile} for where the result of this check is used.
 */
function detectShebangLanguage(buf: Buffer, bytesRead: number): SupportedLanguage | undefined {
  // "#!" as the first two bytes, same ASCII-byte check style as the NUL
  // scan above — no need to decode the buffer just to rule this out.
  if (bytesRead < 3 || buf[0] !== 0x23 /* # */ || buf[1] !== 0x21 /* ! */) return undefined;
  const newline = buf.subarray(0, bytesRead).indexOf(0x0a);
  const line = buf.subarray(0, newline === -1 ? bytesRead : newline).toString("utf8");
  const match = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(line);
  if (!match) return undefined;
  const interpreter = match[1]!;
  const base = interpreter.split("/").pop() ?? "";
  // `#!/usr/bin/env bash` / `#!/usr/bin/env sh` — the interpreter name is the
  // FIRST word of `env`'s own argument, not `env` itself.
  if (base === "env") {
    const target = (match[2] ?? "").split(/\s+/)[0] ?? "";
    return target === "bash" || target === "sh" ? "bash" : undefined;
  }
  // `#!/bin/bash` / `#!/bin/sh` (or any other absolute path ending in one of
  // these two interpreter names).
  return base === "bash" || base === "sh" ? "bash" : undefined;
}

/** {@link probeUnmatchedFile}'s result. */
interface UnmatchedFileProbe {
  /** True when the file looks binary (a NUL byte, or the file could not be opened/read at all). */
  binary: boolean;
  /**
   * Set only when `checkShebang` was requested AND the file's first line is
   * a Bash/sh shebang (see {@link detectShebangLanguage}). `undefined`
   * otherwise, including for every binary file (checked first, short-circuits).
   */
  shebangLanguage?: SupportedLanguage;
}

/**
 * Combines the binary check above with, optionally, a shebang check — over
 * the SAME single read (XSPEC-414 R4 OQ2: "R1 走訪本來就讀前 8000 bytes 判斷
 * 二進位，檔頭判斷沿用同一次讀取，不要多讀一次檔"). Splitting these into two
 * separate `readSync` calls per file would double the I/O for every
 * extension-less file `egr index` walks over, for no benefit — the shebang
 * line, if any, is always within the same first 8000 bytes the binary check
 * already reads.
 */
function probeUnmatchedFile(path: string, checkShebang: boolean): UnmatchedFileProbe {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return { binary: true };
  }
  try {
    const buf = Buffer.alloc(BINARY_PROBE_BYTES);
    const bytesRead = readSync(fd, buf, 0, BINARY_PROBE_BYTES, 0);
    if (buf.subarray(0, bytesRead).includes(0)) return { binary: true };
    return { binary: false, shebangLanguage: checkShebang ? detectShebangLanguage(buf, bytesRead) : undefined };
  } catch {
    return { binary: true };
  } finally {
    closeSync(fd);
  }
}

// "bin"/"obj" are MSBuild's generated-output dirs for C# projects (XSPEC-333
// R2b) — without skipping them, `egr index` on a real .NET repo walks into
// compiler-generated files (e.g. `obj/**/*.AssemblyInfo.cs`, `*.g.cs`) that
// duplicate real symbol names into the global name index, degrading CALLS
// resolution precision the same way indexing node_modules would for JS/TS.
//
// XSPEC-333 R2c adds the same class of skip for the three new languages'
// own vendored-dependency / generated-output conventions, same rationale:
// "__pycache__" (Python's compiled bytecode cache), ".venv"/"venv" (Python
// virtualenvs, which contain a full copy of every installed dependency's
// source under site-packages), "vendor" (Go's vendoring convention, which
// — like node_modules — copies dependency source verbatim into the repo),
// and "target" (Maven's build-output dir; Gradle's default is "build",
// already skipped below alongside the pre-existing "dist" entry for the
// same "generic build-output dir name" reason).
//
// Issue #7 adds what Python tools write: "htmlcov" (coverage.py's HTML report, which holds a JavaScript file of
// coverage.py's own) and the caches of mypy, pytest and ruff.
export const SKIP_DIRS: ReadonlySet<string> = new Set([
  "node_modules", "dist", ".engram", ".git", "coverage", "bin", "obj",
  "__pycache__", ".venv", "venv", "vendor", "target", "build",
  "htmlcov", ".mypy_cache", ".pytest_cache", ".ruff_cache",
]);

/**
 * Is `dir` a git LINKED WORKTREE — a second checkout of a repository that is
 * already being indexed (`git worktree add`, which Claude Code's agents do
 * under `.claude/worktrees/agent-*`)?
 *
 * A linked worktree has a `.git` that is a FILE, not a directory, holding one
 * line `gitdir: <main repo>/.git/worktrees/<name>`. A submodule's `.git` is
 * also a file, but points at `.git/modules/<name>`; telling them apart by that
 * target is the point. A worktree is a copy of code already in the index, and
 * measured on dev-platform it was 2,052 of 5,384 indexed code files (38%): the
 * same-named functions twice over turned real calls into "ambiguous" and
 * dropped their edges. A submodule is DIFFERENT code that a user may well want,
 * so it is walked as before.
 *
 * Only a positively identified worktree answers `true`. A `.git` file whose
 * target is not that shape (an unreadable file, a `gitdir:` elsewhere, a
 * submodule) answers `false` and the directory is walked as it always was.
 *
 * The walk asks this only of SUBDIRECTORIES, never of the root it was given: an
 * index root that is itself a linked worktree (egr is run from worktrees all
 * the time) is indexed normally.
 */
export function isLinkedWorktree(dir: string): boolean {
  const dotGit = join(dir, ".git");
  let fd: number;
  try {
    // A `.git` DIRECTORY is an ordinary nested repository: not a worktree, and `openSync` on a
    // directory would throw EISDIR on some platforms anyway, so ask first.
    if (!statSync(dotGit, { throwIfNoEntry: false })?.isFile()) return false;
    fd = openSync(dotGit, "r");
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const first = buf.subarray(0, n).toString("utf8").split(/\r?\n/, 1)[0] ?? "";
    const m = /^gitdir:\s*(.+?)\s*$/.exec(first);
    if (!m) return false;
    // `<main>/.git/worktrees/<name>`: the segment before the last one is `worktrees`
    // (also for a bare repo's `<repo>.git/worktrees/<name>` and a submodule's own worktrees).
    const segs = m[1]!.replace(/\\/g, "/").split("/").filter((s) => s !== "");
    return segs.length >= 2 && segs[segs.length - 2] === "worktrees";
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

export interface WalkResult {
  /**
   * `language` is set only for an extension-less shebang script matched via
   * `detectShebangScripts` (XSPEC-414 R4 OQ2) — every extension-matched file
   * omits it, letting `detectLanguage()` infer from the path as before.
   */
  files: Array<{ path: string; source: string; language?: SupportedLanguage }>;
  /**
   * Directory symlinks encountered and NOT descended into (XSPEC-373 B3).
   *
   * `Dirent.isDirectory()` is false for a symlink even when it points at a
   * directory, and `SKIP_DIRS` does not list them either — so such a tree was
   * neither walked nor recorded. Measured on two identical trees differing
   * only in whether one subdirectory was a symlink: 2 files vs 1, and `egr
   * blindspots` then reported "all 1 indexed files parsed cleanly". The files
   * were not merely missing from the graph, they were missing from the
   * DENOMINATOR, so the green tick was sincere.
   *
   * Reporting rather than following is deliberate. Descending into symlinks
   * invites cycles and double-counting, and that trade-off deserves its own
   * decision; what is not defensible is making the choice silently. This
   * turns an invisible omission into a visible one.
   *
   * Symlinked FILES are unaffected: `readFileSync` follows them, and they are
   * indexed exactly as before.
   */
  skippedSymlinkDirs: string[];
  /**
   * Linked git worktrees found under the root and NOT descended into (see
   * {@link isLinkedWorktree}): their repo-relative paths and how many files lay
   * under them. A copy of the repository already being indexed would double
   * every function name in the graph. Reported, not silent: the directories'
   * contents are absent from every count, and the summary says so.
   */
  skippedWorktrees: { paths: string[]; files: number };
  /**
   * Files matched by extension but not readable (XSPEC-373 B7), with the OS
   * error. Permission-denied, a race with a delete, an I/O error. Also every
   * entry, of any extension, whose name holds a backslash on a system where
   * that is an ordinary character (see {@link BACKSLASH_NAME_REASON}).
   */
  unreadable: Array<{ path: string; reason: string }>;
  /**
   * Files this walk saw but did NOT collect because their extension isn't in
   * `exts` (XSPEC-414 R1) — the population `egr index`'s "N files seen but
   * not indexed" summary is drawn from. Walked and excluded the same way
   * `files` is (same `SKIP_DIRS`, same directory-symlink handling), MINUS
   * `.d.ts` files (an existing, deliberate exclusion — declaration files
   * carry no runtime code — not a coverage gap) and binary files (see
   * {@link probeUnmatchedFile}: a repo's images/archives/etc. are not
   * "unsupported source code", they're not source code at all).
   *
   * This is a walk-time, extension-only signal: it says nothing about
   * whether `detectLanguage` would recognize the extension either — it is
   * whatever `exts` this call was given. `cli/run.ts`'s `cmdIndex` calls this
   * with `CODE_EXTS`, so in practice the two do line up for the CLI's own
   * `egr index` command.
   */
  unindexed: Array<{ path: string; ext: string }>;
  /**
   * What `--exclude` kept the walk out of (XSPEC-457 R5): the matched paths
   * (directories carry a trailing `/`) and how many files lay under them. Present
   * only when an exclude matcher was given — "0 matched" is then a real answer
   * (a mistyped pattern), not an absence.
   */
  excluded?: { paths: string[]; files: number; byPattern: ExcludedByPattern[] };
}

/**
 * What ONE `--exclude` pattern matched (XSPEC-476 R3). Reported per pattern
 * because the total cannot say which of several patterns did nothing: a typo
 * hides behind a sibling that matched plenty.
 */
export interface ExcludedByPattern {
  pattern: string;
  /** Entries the pattern matched, outermost only: a matched directory counts once, not once per file in it. */
  paths: number;
  /** Files at or under those entries. */
  files: number;
  /** `paths === 0` — the pattern matched nothing the walk could see. */
  nothingMatched: boolean;
  /** Set when the pattern looks like Git Bash's path conversion rewrote it (XSPEC-481 R5); only ever on a `nothingMatched` entry. */
  hint?: string;
}

/** Files under `dir`, counted the way the walk would see them (same skip list, symlinked directories not followed). */
function countFilesUnder(dir: string): number {
  let n = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !isLinkedWorktree(join(dir, e.name))) n += countFilesUnder(join(dir, e.name));
    } else if (!e.isSymbolicLink() || !statSync(join(dir, e.name), { throwIfNoEntry: false })?.isDirectory()) {
      n += 1;
    }
  }
  return n;
}

/**
 * Per-pattern tally for an entry the walk has just excluded (XSPEC-476 R3).
 *
 * Every pattern that matches the entry is credited. Then, for the patterns that
 * did NOT match it, the excluded directory's contents are searched: the walk
 * never descends into it, so without this a pattern like `docs/archive/**`
 * reads `nothing matched` whenever another pattern (`docs`) already covered
 * the directory — which would send the reader to "fix" a pattern that works.
 */
function tallyExcluded(
  exclude: ExcludeMatcher,
  tally: ExcludedByPattern[],
  fullPath: string,
  relPath: string,
  name: string,
  isDir: boolean,
  isRealDir: boolean,
  hits: boolean[],
): void {
  const covered = [...hits];
  hits.forEach((h, i) => {
    if (!h) return;
    tally[i]!.paths += 1;
    tally[i]!.files += isRealDir ? countFilesUnder(fullPath) : 1;
  });
  if (!isRealDir || covered.every(Boolean)) return;
  const rec = (dir: string, rel: string, cov: boolean[]): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childFull = join(dir, e.name);
      const childRel = `${rel}/${e.name}`;
      const symlinkDir = e.isSymbolicLink() && statSync(childFull, { throwIfNoEntry: false })?.isDirectory() === true;
      const childIsDir = e.isDirectory() || symlinkDir;
      if (e.isDirectory() && (SKIP_DIRS.has(e.name) || isLinkedWorktree(childFull))) continue;
      const childHits = exclude.matchEach(childRel, e.name, childIsDir);
      const childCov = [...cov];
      childHits.forEach((h, i) => {
        if (!h || cov[i]) return;
        childCov[i] = true;
        tally[i]!.paths += 1;
        tally[i]!.files += e.isDirectory() ? countFilesUnder(childFull) : 1;
      });
      if (e.isDirectory() && !childCov.every(Boolean)) rec(childFull, childRel, childCov);
    }
  };
  rec(fullPath, relPath, covered);
}

/**
 * Recursively collect files under `root` whose name ends with one of `exts`,
 * plus an account of what was skipped.
 *
 * Returns a result object rather than a bare array so callers cannot quietly
 * drop the skip list — an optional out-parameter would be omitted by every
 * caller that did not already know to ask, which is the failure this is fixing.
 *
 * `detectShebangScripts` (XSPEC-414 R4 OQ2, default `false`) additionally
 * collects an extension-LESS file whose first line is a Bash/sh shebang
 * (`#!/bin/bash`, `#!/usr/bin/env sh`, ...) as a `language: "bash"` file —
 * on top of, not instead of, whatever `exts` already matches by name. Opt-in
 * rather than always-on because `cli/run.ts`'s `cmdIndex` also calls this
 * function for its DOCS walk (`walkFiles(dir, [".md"])`): without the flag,
 * every extension-less file in a repo (a `Makefile`, a git hook, a Python
 * script with no `.py`) would be probed for a shebang on that call too and,
 * if it happened to be a shell script, silently fed to `indexKnowledgeDocs`
 * as if it were a markdown document. Only the CODE walk passes `true`.
 */
export function walkFiles(
  root: string,
  exts: readonly string[],
  opts: {
    detectShebangScripts?: boolean;
    exclude?: ExcludeMatcher;
    /** Match `exts` without regard to letter case (`Default.ASPX`). */
    foldCase?: boolean;
    /** How a matched file is read; a file it throws for is listed in `unreadable`. */
    read?: (path: string) => string;
    /** Only the matched files are wanted: do not look into the others to count what is `unindexed`. */
    onlyMatching?: boolean;
  } = {},
): WalkResult {
  const read = opts.read ?? ((path: string): string => readFileSync(path, "utf8"));
  const detectShebangScripts = opts.detectShebangScripts ?? false;
  const files: Array<{ path: string; source: string; language?: SupportedLanguage }> = [];
  const skippedSymlinkDirs: string[] = [];
  const skippedWorktrees = { paths: [] as string[], files: 0 };
  const unreadable: Array<{ path: string; reason: string }> = [];
  const unindexed: Array<{ path: string; ext: string }> = [];
  const exclude = opts.exclude;
  const excluded = exclude
    ? {
        paths: [] as string[],
        files: 0,
        byPattern: exclude.patterns.map((pattern): ExcludedByPattern => ({ pattern, paths: 0, files: 0, nothingMatched: true })),
      }
    : undefined;
  const rec = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const isSymlinkDir = entry.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory() === true;
      const isDir = entry.isDirectory() || isSymlinkDir;
      // The built-in skip list wins and is silent, as before; the user's patterns
      // apply to everything else and are COUNTED, so a pattern that matched
      // nothing (or far more than meant) shows up in the summary.
      if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
      if (exclude && excluded) {
        const rel = toPosixPath(relative(root, full));
        const hits = exclude.matchEach(rel, entry.name, isDir);
        if (hits.some(Boolean)) {
          excluded.paths.push(isDir ? `${rel}/` : rel);
          excluded.files += entry.isDirectory() ? countFilesUnder(full) : 1;
          tallyExcluded(exclude, excluded.byPattern, full, rel, entry.name, isDir, entry.isDirectory(), hits);
          continue;
        }
      }
      if (sep !== "\\" && entry.name.includes("\\")) {
        unreadable.push({ path: relative(root, full), reason: BACKSLASH_NAME_REASON });
        continue;
      }
      if (entry.isDirectory()) {
        // A linked git worktree is a second copy of a repository already in the index (checked
        // only here, on subdirectories: an index ROOT that is a worktree is walked normally).
        // After `--exclude`, so a pattern that already names it keeps counting it as excluded.
        if (isLinkedWorktree(full)) {
          skippedWorktrees.paths.push(`${toPosixPath(relative(root, full))}/`);
          // Minus the worktree's own `.git` file, which is not a file of the checkout.
          skippedWorktrees.files += Math.max(0, countFilesUnder(full) - 1);
          continue;
        }
        rec(full);
        continue;
      }
      // `throwIfNoEntry: false` covers a broken symlink — a dangling link is
      // not a skipped directory, and must not abort the whole walk either.
      if (entry.isSymbolicLink() && statSync(full, { throwIfNoEntry: false })?.isDirectory()) {
        skippedSymlinkDirs.push(toPosixPath(relative(root, full)));
        continue;
      }
      const isDts = entry.name.endsWith(".d.ts");
      const named = opts.foldCase ? entry.name.toLowerCase() : entry.name;
      if (exts.some((e) => named.endsWith(e)) && !isDts) {
        const path = toPosixPath(relative(root, full));
        try {
          files.push({ path, source: read(full) });
        } catch (err) {
          // Discovery runs BEFORE `extractProject`'s per-file resilience
          // (XSPEC-334 R1a), so an unreadable file used to abort the entire
          // index with a bare EACCES — one permission-denied file taking the
          // whole run with it. Recorded and skipped instead. Not swallowed:
          // silently dropping it would put the file outside the denominator,
          // which is the failure mode this whole spec is about.
          unreadable.push({ path, reason: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      // XSPEC-414 R1: everything else is a candidate for "seen but not
      // indexed" accounting — walked and excluded, not enumerated from a
      // second hand-maintained "these are source code extensions" list.
      // `.d.ts` is skipped here too: it's an existing, deliberate exclusion
      // (declaration files carry no runtime code), not something a user needs
      // told about as unsupported.
      if (isDts || opts.onlyMatching) continue;
      // XSPEC-414 R4 OQ2: an extension-less file gets ONE extra chance —
      // check its shebang in the SAME read the binary probe below already
      // does — before falling through to the generic "unindexed" bucket.
      // `extname` is empty for a genuinely extension-less name (a dotfile
      // like `.bashrc` has `extname === ".bashrc"`, i.e. no separate "no
      // extension" case to worry about colliding with a real extension).
      const hasNoExtension = detectShebangScripts && extname(entry.name) === "";
      const probe = probeUnmatchedFile(full, hasNoExtension);
      if (probe.binary) continue;
      if (probe.shebangLanguage) {
        const path = toPosixPath(relative(root, full));
        try {
          files.push({ path, source: readFileSync(full, "utf8"), language: probe.shebangLanguage });
        } catch (err) {
          unreadable.push({ path, reason: err instanceof Error ? err.message : String(err) });
        }
        continue;
      }
      unindexed.push({
        path: toPosixPath(relative(root, full)),
        ext: extname(entry.name).toLowerCase() || "(none)",
      });
    }
  };
  rec(root);
  if (excluded) for (const t of excluded.byPattern) t.nothingMatched = t.paths === 0;
  return { files, skippedSymlinkDirs, skippedWorktrees, unreadable, unindexed, ...(excluded ? { excluded } : {}) };
}

/**
 * Graph ids are `/`-separated, and a backslash is read as a separator ({@link toPosixPath}, for paths that come from
 * Windows). Where a backslash is an ordinary character of a name, `a\\b.ts` would become `a/b.ts`: the graph would
 * name a file that does not exist, or merge it with one that does. Such a name is reported instead of indexed.
 */
const BACKSLASH_NAME_REASON = "its name holds a backslash, which egr reads as a folder separator; rename it to index it";

/** Default cap on how many distinct extensions {@link summarizeUnindexed} reports (XSPEC-414 R1). */
export const UNINDEXED_TOP_N = 10;

/** One extension's share of {@link summarizeUnindexed}'s grouped output. */
export interface UnindexedExtensionCount {
  ext: string;
  count: number;
}

/** Grouped result of {@link summarizeUnindexed}. */
export interface UnindexedSummary {
  /** Total unindexed source files seen (across ALL extensions, not just the top N below). */
  count: number;
  /**
   * The most common extensions among `count`, largest first, ties broken
   * alphabetically for a deterministic order. Capped at `topN`.
   */
  topExtensions: UnindexedExtensionCount[];
}

/**
 * Group {@link WalkResult.unindexed} by extension for a compact CLI/`--json`
 * summary (XSPEC-414 R1) — a raw per-file list is fine for a handful of
 * files, unreadable for a repo with hundreds.
 */
export function summarizeUnindexed(
  unindexed: ReadonlyArray<{ path: string; ext: string }>,
  topN: number = UNINDEXED_TOP_N,
): UnindexedSummary {
  const counts = new Map<string, number>();
  for (const f of unindexed) counts.set(f.ext, (counts.get(f.ext) ?? 0) + 1);
  const topExtensions = [...counts.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext))
    .slice(0, topN);
  return { count: unindexed.length, topExtensions };
}
