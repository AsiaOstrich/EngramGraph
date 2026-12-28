import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Path-separator normalization shared by every producer of a code-graph id
 * (XSPEC-333 R3 follow-up).
 *
 * Lives in `code-graph/` (not `cli/`) so it sits below BOTH of this codebase's
 * two id-generating entry points without creating a backwards dependency:
 *
 *   - `cli/walk.ts`'s `walkFiles()` (the `egr index <dir>` CLI path), and
 *   - `mcp/server.ts`'s `index_code`/`index_docs` tools, which accept a
 *     caller-supplied `files[].path` directly and hand it straight to
 *     `indexProject`/`extractProject` — **bypassing `walkFiles` entirely**.
 *
 * An earlier version of this fix normalized only inside `walkFiles`, on the
 * (incorrect, caught by adversarial review) assumption that it was the one
 * and only place a path-derived id gets produced. It is not: a Windows MCP
 * client calling `index_code` with `\`-separated paths for the same project
 * an `egr index` CLI run already indexed (which normalizes via `walkFiles`)
 * would get a SECOND, differently-separated set of ids for the same logical
 * files — duplicate Module/Function/Class nodes instead of one shared node
 * per file, the exact same silent-mismatch failure mode this whole fix
 * exists to close, just one layer removed from the original `--scip`
 * report. `extractor.ts`'s `collectExtraction` (the actual, single place
 * every Function/Class/Module id is built, called by both entry points
 * above) now normalizes via {@link toPosixPath} too, so both callers
 * converge on the same id for the same logical file regardless of which one
 * produced the raw path string. `walkFiles`' OWN normalization is kept
 * (not redundant): `cli/run.ts`'s `ingestScipOverlay` compares `walkFiles`'
 * raw `path` field against a SCIP index's `Document.relativePath` BEFORE
 * either value ever reaches `collectExtraction`, so that comparison needs
 * its own normalized input independently.
 */

/**
 * Fold any `\` path-separator byte to `/`, unconditionally (not gated on the
 * live `process.platform`/`path.sep`). Deliberate, not an oversight:
 *
 *   1. It is the only way to make this normalization exercisable by a plain
 *      string-level unit test (feeding a manufactured Windows-style string
 *      containing `\`) on a non-Windows CI/dev machine, where `path.sep` is
 *      always `/` and gating on it would make the conversion branch dead
 *      code in every test run here.
 *   2. A literal backslash inside a real POSIX filename is technically legal
 *      but vanishingly rare in practice, and SCIP's own path convention has
 *      no way to represent it unambiguously either (its docs mandate `/` as
 *      THE separator with no escape convention for a literal `\` byte) — so
 *      even a perfectly platform-aware implementation would have no better
 *      answer for that edge case than "don't do that."
 *
 * Idempotent (safe to apply more than once to the same string — e.g. once in
 * `walkFiles` and again in `collectExtraction` for the CLI-originated path).
 */
export function toPosixPath(p: string): string {
  return p.split("\\").join("/");
}

/**
 * The one way egr resolves a path to its real location (throws like `realpathSync` when the path does not exist).
 *
 * `realpathSync.native`, not `realpathSync`: on Windows the JavaScript version keeps an 8.3 short name
 * (`C:\Users\RUNNER~1\...`) as it is, while git (`rev-parse --show-toplevel`) and the system answer with the long
 * one, so a path compared with what git printed did not match. The native version expands it, and gives the on-disk
 * spelling on a case-insensitive disk. Every comparison must resolve BOTH sides with this function; a lint rule would
 * not see a side that was left out.
 *
 * Some Windows virtual disks refuse the native call for a path that exists; the JavaScript version still answers there.
 */
export function realPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    // eslint-disable-next-line no-restricted-syntax -- the only answer left when the native call is refused
    return realpathSync(p);
  }
}

/**
 * A file's identity for comparing "is this the same document" (XSPEC-481 R4): its
 * real location, `/`-separated. A path through a symlinked directory and the path
 * of the directory it points to name the same file; `resolve` alone keeps them
 * apart, which made `cross-project/index-all.sh` (it indexes through symlinks) and
 * a sub-project's own post-commit re-index (real path) accuse each other of
 * overwriting. A path that does not exist (any more) cannot be resolved and is
 * returned as written, only made absolute.
 */
export function canonicalFilePath(p: string): string {
  try {
    return toPosixPath(realPath(p));
  } catch {
    return toPosixPath(resolve(p));
  }
}

/**
 * {@link canonicalFilePath}, also for a file that is gone: the deepest directory that still exists is resolved and the
 * rest kept. For a path the graph recorded, whose spelling (a short name, another letter case) may be an older egr's.
 */
export function canonicalPathOfGone(p: string): string {
  const abs = resolve(p);
  try {
    return toPosixPath(realPath(abs));
  } catch {
    const parent = dirname(abs);
    return toPosixPath(parent === abs ? abs : join(canonicalPathOfGone(parent), basename(abs)));
  }
}
