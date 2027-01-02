/**
 * Query-side index health (XSPEC-334 R2).
 *
 * The graph's parse manifest (R1b) records which files parsed partially or
 * failed. R2 surfaces that to the *querier* — the party who otherwise gets a
 * silently-incomplete answer (an AI agent told "nothing calls foo, safe to
 * delete" when the one caller lived in a file that fell out of the graph). It
 * reads the manifest and, for a given query's result files, returns a compact
 * `IndexHealth`.
 *
 * ## Deliberately coarse, and honest about it (R2 / brainstorm)
 *
 * True *answer-scoped* completeness ("would this exact query have returned
 * more if file X had parsed?") is not computable: to know whether a blindspot
 * file contains a caller of `foo`, you would have to parse it — and it is a
 * blindspot precisely because it did not parse. So `possiblyIncomplete` is a
 * COARSE directory-subtree overlap: it fires when the result touches a
 * directory that also contains blindspot files. It is not a precise claim, and
 * it is non-constant (a query touching only fully-parsed subtrees gets no
 * flag) to avoid the warning fatigue that would train an agent to ignore it.
 *
 * ## No new field on a healthy graph (zero noise)
 *
 * `computeIndexHealth` returns `null` when the graph has NO unhealthy files, so
 * a fully-parsed graph's query responses are byte-identical to before R2 — the
 * signal only appears when there is something to signal.
 *
 * ## Known limitations (both structural, honestly stated)
 *
 * 1. **Cross-root path collision (structural, not occasional).** The manifest's
 *    file paths are the same *relative* paths the graph uses as Module ids. On
 *    a multi-root shared graph (dev-platform indexes 7 repos into one DB),
 *    common dir names (`cli/`, `mcp/`, `utils/`, `test/`) collide across repos
 *    as a matter of course — so a blindspot in vibeops's `cli/` can flag an
 *    EngramGraph result under `cli/`. This is NOT fixable here: the blindspot's
 *    root IS known (the `runs` key), but a query *result* file comes from the
 *    graph, where the Module id already conflated the two repos' same-relative
 *    paths and carries no root — there is nothing to match roots against
 *    without per-Module root tracking (a graph schema change, out of R2 scope).
 *    It is a direct consequence of the graph's own conflation, surfaced (not
 *    introduced) by R2. Global counts are unaffected; only `possiblyIncomplete`
 *    can over-fire.
 * 2. **Top-level blindspot under-fires (deliberate noise tradeoff).** The
 *    parent→child subtree rule holds at every level EXCEPT the repo root:
 *    `sameSubtree("", x)` is false, so a failed repo-root entry point
 *    (`index.ts` — often the highest-connectivity file) does NOT flag nested
 *    queries. Treating `""` as an ancestor would (correctly) match everything
 *    and fire on every query whenever any root-level file fails — pure noise.
 *    The cost of the chosen tradeoff: the most-connected failing file gets the
 *    weakest coverage. Accepted; documented rather than hidden.
 */

import { statSync, existsSync } from "node:fs";

import { TOOLCHAIN_FIX } from "../../language-support.js";
import { allFiles, allSkippedLanguages, isHealthy, readManifest, type IndexAttempt, type ParseManifest } from "./parse-manifest.js";
import { indexedElsewhere, type IndexedElsewhere } from "./index-state.js";
import { codeRelatedNotIndexed, type NotIndexedRecord } from "./not-indexed.js";
import { scanStaleFiles, type StaleScan } from "./stale-files.js";

/**
 * An `egr index` run that did not end well (DEC-108 D1). Only these two outcomes are surfaced: a graph whose last run
 * succeeded says nothing here, like a graph with no blindspots (the field is absent, not "ok").
 */
export interface IndexAttemptProblem {
  /** The index root the run was for (absolute). */
  root: string;
  /**
   * `failed`: the run ended and wrote the reason in `error`. `interrupted`: the run wrote a start and never an end —
   * its process is gone (killed, power cut, terminal closed), so what it had written is whatever it got to.
   */
  outcome: "failed" | "interrupted";
  startedAt: string;
  /** Present when `failed`. */
  finishedAt?: string;
  /** Present when `failed`: why. */
  error?: string;
  /** One line: what to run. */
  fix: string;
}

/** Compact index-health surfaced on a query response (present only when there is something to say: blindspots, files newer than the index, or files that were not read at all). */
export interface IndexHealth {
  /** Total files across the graph's parse manifest. */
  filesIndexed: number;
  /** Files that parsed partially (≥1 error node) — some regions unmatched. */
  partial: number;
  /** Files that failed to parse entirely (threw). */
  failed: number;
  /**
   * True when this query's result files share a directory subtree with
   * blindspot (partial/failed) files — a coarse "the answer may be missing
   * nodes from unparsed files nearby" signal. Absent when the result touches
   * no blindspot subtree (or no result files were provided).
   */
  possiblyIncomplete?: boolean;
  /**
   * Set when the health signal itself could not be produced — a manifest that
   * exists but could not be read or parsed (XSPEC-373 B8). The counts above
   * are meaningless in that case; the point is that a consumer can distinguish
   * "no blindspots" from "we do not know whether there are blindspots", which
   * previously rendered as the same empty string.
   */
  unavailable?: string;
  /**
   * The blindspot files in the touched subtrees, capped at 20. Present iff
   * possiblyIncomplete. See `blindspotsTotal` for the true count — this list
   * may be truncated, so never infer the count from its length.
   */
  blindspots?: string[];
  /**
   * The FULL number of blindspot files in the touched subtrees (≥
   * `blindspots.length`). Present iff possiblyIncomplete; a consumer should
   * report this, not `blindspots.length`, so a truncated list never understates
   * how many files are affected.
   */
  blindspotsTotal?: number;
  /**
   * How many indexed files are newer than the index, or gone from disk — the answer may describe their old content
   * (see `stale-files.ts` for what is compared and what is not seen). Present only when it is at least 1, so a graph
   * that is up to date, parsed cleanly and has nothing else to report carries no `indexHealth` at all. The cure is `egr index <dir>
   * --incremental`, or `egr watch <dir>` to have it done on every change. Not scoped to the answer: it counts the
   * whole graph.
   */
  staleFiles?: number;
  /** Up to 20 of those files, as graph ids. Present iff `staleFiles`. The count is the number to report. */
  staleSample?: string[];
  /**
   * The languages the last index run of some root could not read because their grammar is not installed on the
   * machine that ran it — the files are NOT in the graph, which is not the same as "parsed and found nothing". The
   * whole graph, not scoped to the answer (like `staleFiles`). Absent when none were skipped. Language and count only,
   * because this travels with every answer: on a machine with ten grammars missing the package, the reason and the fix
   * of each made it longer than most answers. `egr blindspots` and `egr doctor` have those.
   */
  skippedLanguages?: Array<{ language: string; label: string; files: number }>;
  /** What to do about `skippedLanguages`: one sentence, the same for all of them. Present iff `skippedLanguages`. */
  skippedLanguagesFix?: string;
  /**
   * The labels of the skipped languages that have files in the directories this result touches. Present iff the
   * result is near files that are not in the graph; then `possiblyIncomplete` is true too (and `blindspots` /
   * `blindspotsTotal` stay about parse failures only, absent when there are none).
   */
  missingLanguagesNear?: string[];
  /**
   * The roots whose LAST `egr index` run failed, or started and never ended (DEC-108 D1). Absent when every recorded
   * last run succeeded, and when there is no record (a graph an earlier egr indexed): that is "nothing to report",
   * not a claim that the run succeeded. States the fact and what to run; says nothing about whether the graph is old.
   */
  lastIndexAttempts?: IndexAttemptProblem[];
  /**
   * Pages, templates, styles and SQL that the index saw and did not read, by type, over the whole graph
   * (`CODE_RELATED_EXTENSIONS`): the answer did not look in them. Says nothing about whether this answer is affected,
   * so it does not set `possiblyIncomplete`. Absent when there are none, and for a graph that did not record them.
   */
  notIndexed?: NotIndexedRecord;
  /**
   * The indexed folders that are now at another commit than the one indexed, with the commit and branch of both sides.
   * Absent when every folder is at its indexed commit, is not a git project, or was indexed without this record.
   */
  indexedElsewhere?: IndexedElsewhere[];
}

/** Directory part of a `/`-separated path (`""` for a top-level file). */
function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** True when one directory is the same as, or nested under, the other. */
function sameSubtree(a: string, b: string): boolean {
  if (a === b) return true;
  if (a === "" || b === "") return false; // a top-level file only matches top-level
  return a.startsWith(b + "/") || b.startsWith(a + "/");
}

const MAX_BLINDSPOTS_LISTED = 20;

/**
 * Compute {@link IndexHealth} from a manifest + the files a query's result
 * touched. Returns `null` when there is nothing to report (no manifest, or the
 * graph has zero unhealthy files) so callers attach nothing on a healthy graph.
 */
export function computeIndexHealth(manifest: ParseManifest | null, resultFiles: string[], stale?: StaleScan, elsewhere: IndexedElsewhere[] = []): IndexHealth | null {
  if (!manifest) return null;
  const files = allFiles(manifest);
  const unhealthy = files.filter((f) => !isHealthy(f));
  const staleCount = stale?.count ?? 0;
  const attempts = attemptProblems(manifest);
  const skipped = allSkippedLanguages(manifest);
  const notIndexed = codeRelatedNotIndexed(manifest);
  if (unhealthy.length === 0 && staleCount === 0 && attempts.length === 0 && skipped.length === 0 && !notIndexed && elsewhere.length === 0) return null; // healthy, current graph → no field, no noise

  let partial = 0;
  let failed = 0;
  for (const f of unhealthy) (f.failed !== undefined ? failed++ : partial++);
  const health: IndexHealth = { filesIndexed: files.length, partial, failed };

  if (unhealthy.length > 0 && resultFiles.length > 0) {
    const resultDirs = [...new Set(resultFiles.map(dirOf))];
    // In graph-id space, like the result files: a root-qualified file (`id`) is found under the
    // directory its Module id names, not under the bare relative path another root also has.
    const touched = unhealthy.filter((u) => resultDirs.some((rd) => sameSubtree(dirOf(u.id ?? u.path), rd)));
    if (touched.length > 0) {
      health.possiblyIncomplete = true;
      health.blindspotsTotal = touched.length; // full count — blindspots[] may be truncated
      health.blindspots = touched.slice(0, MAX_BLINDSPOTS_LISTED).map((u) => u.id ?? u.path);
    }
  }
  if (skipped.length > 0) {
    health.skippedLanguages = skipped.map((l) => ({ language: l.language, label: l.label, files: l.files }));
    health.skippedLanguagesFix = `${TOOLCHAIN_FIX}, then \`egr index <dir>\` again`;
    // Same coarse rule as the blindspots above, over the directories the skipped files are in. A result with no
    // files (`resultFiles` empty) is not near anything, so only the graph-wide list above is said.
    if (resultFiles.length > 0) {
      const resultDirs = [...new Set(resultFiles.map(dirOf))];
      const near = skipped.filter((l) => (l.dirs ?? []).some((d) => resultDirs.some((rd) => sameSubtree(d, rd))));
      if (near.length > 0) {
        health.possiblyIncomplete = true;
        health.missingLanguagesNear = near.map((l) => l.label);
      }
    }
  }
  if (stale && staleCount > 0) {
    health.staleFiles = staleCount;
    health.staleSample = stale.sample;
  }
  if (attempts.length > 0) health.lastIndexAttempts = attempts;
  if (notIndexed) health.notIndexed = notIndexed;
  if (elsewhere.length > 0) health.indexedElsewhere = elsewhere;
  return health;
}

/**
 * The line(s) that say a result may be missing something, for text output: files near it that parsed partially or
 * failed, and files near it in a language this installation has no grammar for. Empty when the result is not
 * `possiblyIncomplete`. One function for every text surface, so the reasons cannot be said differently in two places
 * (they were four copies of the first sentence).
 */
export function incompleteNote(h: IndexHealth | null | undefined): string {
  if (!h?.possiblyIncomplete) return "";
  const lines: string[] = [];
  if (h.blindspotsTotal !== undefined || (h.blindspots?.length ?? 0) > 0) {
    lines.push(`⚠ possibly incomplete: ${h.blindspotsTotal ?? h.blindspots?.length ?? 0} file(s) near this result parsed partially/failed (see \`egr blindspots\`)`);
  }
  if (h.missingLanguagesNear && h.missingLanguagesNear.length > 0) {
    const near = new Set(h.missingLanguagesNear);
    const detail = (h.skippedLanguages ?? []).filter((l) => near.has(l.label)).map((l) => `${l.files} ${l.label}`);
    lines.push(
      `⚠ possibly incomplete: ${h.missingLanguagesNear.join(", ")} files near this result are not in the graph — this installation has no grammar for ` +
        `${h.missingLanguagesNear.length === 1 ? "it" : "them"}${detail.length ? ` (${detail.join(", ")} file(s) left out in all)` : ""}; ${TOOLCHAIN_FIX}, then \`egr index <dir>\` again (see \`egr doctor\`)`,
    );
  }
  return lines.join("\n");
}

/** True when a process with this id exists. EPERM means it exists and belongs to someone else. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The command that redoes an index run for `root`, written so it can be pasted (a root with a space is quoted). */
function reindexCommand(root: string): string {
  return /\s/.test(root) ? `egr index "${root}"` : `egr index ${root}`;
}

/**
 * The roots whose last run failed or never ended. A `started` record whose process is still alive is a run in
 * progress, not an interrupted one, and is left out; the record carries the pid of the process that wrote it so the
 * two can be told apart. (A record from another machine's process, or one whose pid was reused, can be misread; the
 * manifest sits beside the graph on one machine.)
 */
function attemptProblems(manifest: ParseManifest): IndexAttemptProblem[] {
  const out: IndexAttemptProblem[] = [];
  for (const [root, a] of Object.entries(manifest.indexAttempts ?? {}) as Array<[string, IndexAttempt]>) {
    if (!a || typeof a !== "object") continue;
    if (a.status === "failed") {
      out.push({
        root,
        outcome: "failed",
        startedAt: a.startedAt,
        ...(a.finishedAt ? { finishedAt: a.finishedAt } : {}),
        error: a.error ?? "(no reason recorded)",
        fix: `remove the cause named above, then run \`${reindexCommand(root)}\` again`,
      });
    } else if (a.status === "started" && !(typeof a.pid === "number" && processAlive(a.pid))) {
      out.push({
        root,
        outcome: "interrupted",
        startedAt: a.startedAt,
        fix: `run \`${reindexCommand(root)}\` again; it was stopped before it wrote an ending`,
      });
    }
  }
  return out;
}

const MAX_ATTEMPT_LINES = 3;

/**
 * The lines that say a root's last index run failed or was cut short, for text output. One line per root (at most
 * three, then a count). Facts only: when it started, what is recorded, what to run. Empty when there is nothing.
 */
export function attemptNote(h: IndexHealth): string {
  const list = h.lastIndexAttempts ?? [];
  const lines = list.slice(0, MAX_ATTEMPT_LINES).map((a) =>
    a.outcome === "failed"
      ? `⚠ the last index run of ${a.root} (started ${a.startedAt}) failed: ${a.error} — ${a.fix}`
      : `⚠ the last index run of ${a.root} started ${a.startedAt} and wrote no ending: it was stopped before it finished — ${a.fix}`,
  );
  if (list.length > MAX_ATTEMPT_LINES) lines.push(`⚠ ${list.length - MAX_ATTEMPT_LINES} more root(s) whose last index run did not finish (see \`indexHealth.lastIndexAttempts\` in --json)`);
  return lines.join("\n");
}

/**
 * Per-path manifest cache keyed by mtime — a long-running MCP server reads the
 * manifest on EVERY query, and re-parsing a large (multi-thousand-file)
 * manifest each time is wasteful. Invalidates automatically when the file's
 * mtime changes (a re-index rewrites it), so freshness is preserved.
 */
const manifestCache = new Map<string, { mtimeMs: number; manifest: ParseManifest | null }>();

function readManifestCached(manifestPath: string): ParseManifest | null {
  let mtimeMs: number;
  try {
    mtimeMs = statSync(manifestPath).mtimeMs;
  } catch {
    manifestCache.delete(manifestPath); // gone → drop any stale cache entry
    return null;
  }
  const cached = manifestCache.get(manifestPath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.manifest;
  const manifest = readManifest(manifestPath);
  manifestCache.set(manifestPath, { mtimeMs, manifest });
  return manifest;
}

/**
 * What one query has already asked git. `explore` computes the health many times while it fits its answer into a size
 * limit; handing it the same object keeps that to one question per indexed folder (84 of them without, on egr's own
 * repository). Never shared between queries.
 */
export interface QueryMemo {
  elsewhere?: IndexedElsewhere[];
}

/**
 * Convenience: read the manifest at `manifestPath` (if any) and compute health
 * for `resultFiles`. Wrapped so that ANY failure here returns rather than
 * propagating — a broken health signal must never take down the query it is
 * annotating (the query already succeeded).
 *
 * ## "Healthy" and "we could not tell" are no longer the same answer
 *
 * This used to return `null` for three unrelated situations — no manifest
 * path, an unreadable/corrupt manifest, and a perfectly healthy graph — and
 * `healthNote` renders `null` as the empty string. So a corrupted manifest
 * produced output byte-for-byte identical to a clean bill of health
 * (XSPEC-373 B8). The mechanism built to reveal incomplete results was itself
 * unable to say that it had failed.
 *
 * A read failure now returns a health object carrying `unavailable`, so the
 * caller can say "unknown" instead of implying "fine". A missing path still
 * returns null: that is not a failure, it is a caller that never asked.
 */
export function readIndexHealth(manifestPath: string | undefined, resultFiles: string[], query: QueryMemo = {}): IndexHealth | null {
  if (!manifestPath) return null;
  const unknown = (reason: string): IndexHealth => ({
    filesIndexed: 0,
    partial: 0,
    failed: 0,
    unavailable: reason,
  });
  try {
    const manifest = readManifestCached(manifestPath);
    // TWO layers of catch produced the same null: `readManifest` swallows a
    // parse error, and `readManifestCached` swallows a stat failure. Absent and
    // corrupt were therefore indistinguishable here — and one of them is
    // normal (nothing indexed yet) while the other means the health signal is
    // lying by omission. Existence separates them.
    if (manifest === null && existsSync(manifestPath)) {
      return unknown("manifest exists but could not be parsed");
    }
    // The disk is looked at here, not in `computeIndexHealth` (which stays a pure function of the manifest): a manifest
    // is a record of the last index, and "is anything newer than it" is a question to the files.
    // Git is asked here for the same reason, once a query: the folder can change commit between two queries.
    const elsewhere = manifest ? (query.elsewhere ??= indexedElsewhere(manifest)) : [];
    return computeIndexHealth(manifest, resultFiles, manifest ? scanStaleFiles(manifest) : undefined, elsewhere);
  } catch (err) {
    return unknown(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The one line that says the graph is behind its files, for text output (the CLI's query notes and `explore`).
 * Says how many, names a few, and what to run. Empty when nothing is behind.
 */
export function staleNote(h: IndexHealth): string {
  if (!h.staleFiles) return "";
  const names = h.staleSample && h.staleSample.length > 0 ? ` (${h.staleSample.slice(0, 3).join(", ")}${h.staleFiles > 3 ? ", …" : ""})` : "";
  return (
    `⚠ index is behind: ${h.staleFiles} file(s) changed since this graph was indexed${names} — this answer may not reflect them; ` +
    `run \`egr index <dir> --incremental\`, or keep \`egr watch <dir>\` running`
  );
}
