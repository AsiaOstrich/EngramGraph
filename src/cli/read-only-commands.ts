/**
 * Commands that only read the graph (XSPEC-374).
 *
 * Opening read-only is what makes concurrent use safe, not faster: the engine
 * is single-writer, and writer-vs-writer does not merely refuse the loser — it
 * corrupts the database. A read-only open can be refused, and that is all it
 * can do. Measured matrix in `test/read-only-concurrency.test.ts`.
 *
 * THE DEFAULT IS WRITE, and the two directions of error are not symmetric:
 *
 *   - Omitting a read-only command costs a concurrency opportunity. Nothing
 *     breaks; it opens for writing as it always did.
 *   - Listing a command that writes BREAKS IT, at runtime, in the user's hands.
 *
 * The first draft listed eleven and three of them wrote — `god-nodes`,
 * `communities` and `related` install the algo extension and build a projected
 * graph before they can rank anything. It shipped green because `related`
 * returns early when the seed id is absent, and every case written for it used
 * an absent id, so the write path was never reached. It failed the first time
 * a node that exists was passed to it. (`related` has since been rewritten to
 * rank in process with no extension and no projected graph; it is listed below,
 * and its case passes a node that exists.)
 *
 * This lives in its own module for a dull but load-bearing reason: `cli/index`
 * calls `main()` at import time, so a test importing the list from there would
 * run the CLI and exit the test process.
 *
 * `test/read-only-command-list.test.ts` executes EVERY entry against a real
 * read-only connection on a populated graph. The list is still written by hand
 * — a command's arguments cannot be derived — but it is no longer asserted by
 * hand: adding an entry here that writes turns that test red.
 */
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "callers",
  "callees",
  "implementers",
  "implemented-by",
  "impact",
  "top",
  "blindspots",
  "signatures",
  // DEC-115 L2: `refs check` only queries the graph (MATCH) and reads the
  // filesystem/`git log` — verified in `test/refs-check.test.ts` by
  // comparing node/edge counts before and after a run. `cmd` here is the
  // FIRST positional ("refs"), not the subcommand ("check").
  "refs",
  // `related` reads the neighbourhood of one node with plain MATCH queries and ranks it in process.
  // Executed against a read-only connection in `test/read-only-command-list.test.ts`.
  "related",
  // `explore` reads with plain MATCH queries and reads source files; its ranking is computed in process. Executed against a read-only connection in
  // `test/read-only-command-list.test.ts`.
  "explore",
  // DEC-152 L1: `diff-impact` runs `git diff` / `git ls-files` and plain MATCH queries (the functions of the changed files,
  // the CALLS edges into them). It never writes the graph; an older graph that lacks `end_line` is refused with the command
  // that rebuilds it, not migrated by a query. Executed against a read-only connection in
  // `test/read-only-command-list.test.ts`.
  "diff-impact",
  // XSPEC-541: `affected-tests` is diff-impact plus the `callers` walk (plain MATCH over CALLS*1..N). It never writes.
  // Executed against a read-only connection in `test/read-only-command-list.test.ts`.
  "affected-tests",
  // `anchor <path>` reads the graph with plain MATCH queries and writes SOURCE files, never the graph (`--strip`
  // does not open the graph at all). Executed against a read-only connection in `test/read-only-command-list.test.ts`.
  "anchor",
  // EGR-SPEC-001: `diagram` reads the Module nodes and the CALLS edges with plain MATCH queries, and the parse manifest.
  // It never writes. Executed against a read-only connection in `test/read-only-command-list.test.ts`.
  "diagram",
]);
