#!/usr/bin/env node
/**
 * `egr` CLI — index a repo into the graph and query it from the shell/CI.
 * A thin arg-parsing layer (node:util parseArgs, zero new deps) over the
 * command logic in src/cli/run.ts. The graph DB path is `ENGRAM_DB`
 * (default `./.engram/graph.db`); see src/graph-db/open.ts.
 */

import { parseArgs } from "node:util";
import { createServer as createHttpServer } from "node:http";

import pkg from "../../package.json" with { type: "json" };
import { graphFollowsBranch, openGraph, resolveDbPath, type GraphLocationOptions, type IsolationMode } from "../graph-db/open.js";
import { nodeRequestListener } from "../api/node-bridge.js";
import { createServer } from "../api/server.js";
import { startMcpStdio } from "../mcp/serve-stdio.js";
import { TOOLCHAIN_FIX } from "../../language-support.js";
import { cmdIndex, cmdCallersAnswer, cmdCalleesAnswer, cmdImplementers, cmdImplementedSpecs, cmdImpact, cmdFeedback, cmdTop, cmdGodNodes, cmdCommunities, shapeCommunities, type CommunitiesReport, cmdRelated, cmdGc, cmdBlindspots, cmdSignatures, notInGraphLines, cmdDoctor, cmdRefsCheck, cmdDiffImpact, cmdAffectedTests, cmdLint, CODE_EXTS, type GcResult, type BlindspotsResult, type SignaturesResult, type DoctorResult } from "./run.js";
import type { RefCheckResult } from "./refs-check.js";
import { asConfidenceLabel } from "../sage/index.js";
import { SOURCE_LIMIT, sourceName, type ConfidenceUpdate } from "../sage/writer.js";
import { toPosixPath } from "../code-graph/path-utils.js";
import { attemptNote, incompleteNote, readIndexHealth, staleNote, describeDefinitionScope, explore, formatExplore, DEFAULT_EXPLORE_LIMIT, DEFAULT_EXPLORE_MAX_CHARS, type IndexHealth } from "../code-graph/index.js";
import { indexedElsewhereNote, indexVersionLines } from "../code-graph/index-state.js";
import { notIndexedLines, notIndexedNote } from "../code-graph/not-indexed.js";
import { formatPageRefs, pageRefs, type PageRefsResult } from "./page-refs.js";
import { manifestPathForDb, readManifest } from "../code-graph/parse-manifest.js";
import { olderCallRulesNotice } from "./call-rules.js";
import { newerGraphVersion, newerGraphWarning } from "../code-graph/egr-version.js";
import { formatLint } from "../knowledge-graph/lint.js";
import { unresolvedIdClusters, type DocIdConflict, type ReplacedDocument } from "../knowledge-graph/parser.js";
import { callResolutionHint, knowledgeNamingHint } from "./index-hints.js";
import { READ_ONLY_COMMANDS } from "./read-only-commands.js";
import { cmdDiagram, formatDiagram, DEFAULT_DIAGRAM_DEPTH } from "./diagram.js";
import { exitAfterFlush } from "./flush-output.js";
import { SKIP_DIRS } from "./walk.js";
import { gitHeadDir } from "../graph-db/git-branch.js";
import { isLockContention } from "../graph-db/lease.js";
import { coChange, formatCoChange, undeterminedMessage, DEFAULT_COCHANGE_COMMITS, DEFAULT_COCHANGE_MAX_FILES, DEFAULT_COCHANGE_LIMIT } from "../cochange/index.js";
import { checkpointOrWarn } from "../graph-db/checkpoint.js";
import { startWatch, parseDebounceMs } from "./watch.js";
import { formatDiffImpact } from "./diff-impact.js";
import { cmdAnchor, cmdAnchorStrip, formatAnchor, formatStrip, type Direction } from "./anchor.js";
import { formatAffectedTests, formatAffectedTestsList, MAX_AFFECTED_DEPTH, unlinkedCallsNote } from "./affected-tests.js";
import { formatTextCheck, textCheck } from "./callers-text-check.js";
import { ignoreClosedOutput } from "./closed-output.js";
import { escapeTerminalOutput } from "./safe-output.js";
import { runSetup } from "./setup-command.js";
import { runPostEditHook } from "./post-edit-hook.js";
import type { GraphConnection } from "../graph-db/connection.js";

const HELP = `egr — code + knowledge graph memory CLI

Usage: egr <command> [args] [options]

Commands:
  index <dir> [--docs] [--clean [--allow-downgrade]] [--scip <path>] [--exclude <glob>]...
              [--incremental [--changed-from <git-ref>]]
                                  Index source (.ts/.js/.cs/.py/.go/.java/
                                  .kt/.rs/.cpp/.rb/.php/.dart) into the code
                                  graph;
                                  --docs also indexes .md; --clean drops the
                                  graph first (a rebuild from scratch; refused
                                  when a NEWER egr wrote the graph — see
                                  "Graph written by a newer egr" below); --scip
                                  <path> additionally overlays a pre-generated
                                  SCIP index (a .scip file YOU produce with an
                                  external indexer, e.g. 'scip-dotnet index'
                                  for C# or 'scip-java index' for Java — egr
                                  does not run those tools itself) to
                                  upgrade/fill CALLS edges tree-sitter alone
                                  can't resolve; <path>'s SCIP document paths
                                  must be relative to this same <dir>.
                                  --exclude <glob> skips matching paths
                                  (repeatable; see "Excluding paths" below);
                                  the summary says how many it kept out.
                                  --incremental parses only the files whose
                                  content changed since the last index (a full
                                  index leaves the state, except with --scip)
                                  and updates just their nodes and edges
                                  (the result equals a full rebuild; no state,
                                  or a changed egr/grammar version, indexes in
                                  full and says why). Not with --scip.
                                  --changed-from <git-ref> takes the changed
                                  files from "git diff <ref>" instead of
                                  hashing every file (see "Incremental index").
                                  Skips a fixed list of directories (see
                                  below); .gitignore is NOT read
  watch <dir> [--debounce <ms>] [--docs] [--exclude <glob>]...
                                  Keep the graph in step with the files: first
                                  catches up with "egr index <dir> --incremental",
                                  then watches <dir> and, <ms> (default 500)
                                  after the last change to a source file, runs
                                  that same incremental index again. Runs until
                                  stopped (Ctrl-C). The graph is held only while
                                  an index run is in flight; while another
                                  process holds it, the run is retried with a
                                  growing wait and the log says so. Source
                                  answers say "N file(s) changed since this
                                  graph was indexed" while the index is behind
                                  (see "Watch" below). --docs, --exclude,
                                  --graph and --isolation are passed to the
                                  index run
  callers <symbol> [--depth N] [--file <path>] [--text-check]
                                  Functions that (transitively) call <symbol>.
                                  A symbol the graph does not contain is an
                                  error (exit 1), not "(none)", except as
                                  said next.
                                  Class.method (also Class::method and
                                  Class#method) asks about that method only.
                                  A name of 12 characters or more that no
                                  function has, with exactly one name close to
                                  it as text, is answered for that name. This
                                  is not a spelling check: it can be another
                                  function (record for records), so read the
                                  first line, which says which (with --json:
                                  {"requestedSymbol", "symbol", "graph"}, not
                                  the bare array). A name that
                                  several functions share is answered, not
                                  refused: the callers of all of them are
                                  combined, and the output says so and lists
                                  every definition (file:line). --file <path>
                                  asks about the definition(s) in that file
                                  only (a path that ends the same way is
                                  enough if it is unique); a file with no such
                                  definition is an error (exit 1), not
                                  "(none)". Otherwise --json is the bare
                                  array as before; an answer that combines
                                  several definitions says so on stderr (the
                                  MCP tool call_chain returns them as data)
                                  --text-check also searches the indexed files
                                  for "<symbol>(" and adds the lines the graph
                                  has no link for (path:line, at most 20 and
                                  the total). They are text matches, NOT
                                  verified callers: each can be another thing
                                  of the same name. Calls written on something
                                  (as in x.<symbol>) are only counted; comments,
                                  strings, definitions and calls in functions
                                  the graph already links are left out. It
                                  does not find calls under another name,
                                  without parentheses, or in files added since
                                  the index. With --json the output is
                                  {"graph": [...], "textCheck": {...}}
  callees <symbol> [--depth N] [--file <path>]
                                  Functions that <symbol> (transitively) calls
                                  (same rules: unknown symbol, shared name,
                                  Class.method, near name, --file, --json)
  implementers <spec-id>          Files (+ functions) that implement a spec (spec→code)
  implemented-by <module-path>    Specs a file declares it implements (code→spec)
  impact <spec-id> [--max-hops N] Decisions in a spec's impact chain
  feedback <type> <node-id> [--label L] [--source NAME]
                                  Evolve confidence (type: test_fail|test_pass|human_fix).
                                  One source raises one node by at most 0.25 net: it
                                  can give back all it took off, and the output says
                                  what was not added. Lowering is not limited.
                                  --source names who reports; without it (and on MCP
                                  and REST without "source") all reports are one
                                  source. The name is not verified: this stops
                                  repetition, not impersonation
  top <label> [--limit N]         Highest-confidence nodes (label: Function|Spec|Decision|Doc)
  god-nodes [--limit N]           Highest-importance nodes across code + knowledge
                                  (PageRank; generic and one-character names, build
                                  and minified files, test code last)
  communities [--limit N] [--include-unclustered]
                                  Function-call clusters (Louvain over CALLS edges);
                                  --limit keeps the N largest communities (all
                                  their members), not N rows. Functions with no
                                  CALLS edge belong to no community: they are
                                  counted ("unclustered"), not listed, and not
                                  counted by --limit, unless
                                  --include-unclustered
  related <node-id> [--depth N] [--limit N]
                                  Nodes important *around* a seed (seeded PageRank approx.)
  explore <topic> [--path <dir-or-file>] [--limit N] [--max-chars N] [--include-tests] [--json]
                                  When you don't have a symbol name yet (how
                                  does X work / where is Y handled), run this
                                  first, before grep: takes a sentence or a few
                                  words (not an exact name) and prints the
                                  symbols whose names or paths match, the
                                  functions they call and are called by (seeded
                                  PageRank around the matches), the call paths
                                  among them and each one's source, in one
                                  answer. No model. --path limits the search to
                                  files under a directory or file, relative to
                                  the directory given to "egr index" (as the
                                  file paths in the output). --limit (default
                                  12, at most 50) is the number of symbols
                                  listed. --max-chars (default 6000, 400 to
                                  200000; a value outside that is clamped)
                                  bounds the WHOLE output; what does not fit is
                                  named under "Not expanded", never dropped
                                  silently. Test code (*_test.go, *.test.*,
                                  *.spec.*, test/ and tests/ directories) is
                                  left out and only counted, and generic names
                                  (has, get, save, ...) and build/tool config
                                  files are ranked low; --include-tests lists
                                  test code like any other. "NO MATCH" means no
                                  symbol or path carried the words, not that
                                  the code does not exist. Read-only.
  diagram [--depth N] [--path <dir>] [--include-tests] [--json]
                                  The calls between the directories of the
                                  project, as a Mermaid flowchart on stdout.
                                  --depth N (default 2) is how many directory
                                  levels make one node, counted below --path,
                                  which limits the picture to one directory
                                  (relative to the one "egr index" was run on).
                                  An arrow is labelled with the number of
                                  (calling function, called function) pairs.
                                  Solid: a calling file imports the called
                                  file. Dotted: that is not confirmed, and the
                                  label says why: "no import" (Python,
                                  TypeScript, JavaScript: none was found),
                                  "import possible" (a path alias or package
                                  name, or a name that cannot be traced),
                                  "import n/a" (egr does not read the imports of
                                  this language, or the call crosses languages),
                                  "import unknown" (no record: index again).
                                  A solid arrow where only some pairs have an
                                  import says "N, M with import". Test code is
                                  left out and counted; --include-tests draws
                                  it. At most 40 directories, those with the
                                  most calls; the rest are named. Comments
                                  under the picture count what is not in it.
                                  Only calls are drawn: an import that is never
                                  called is not an arrow. --json gives the same
                                  with up to 3 caller and callee pairs per
                                  arrow (lines are where the functions are
                                  defined, not where the call is). Read-only.
  diff-impact <git-ref>           The functions the working tree changed since
                                  <git-ref> (a branch, tag or commit), read from
                                  the indexed graph: for each, whether the
                                  change reached its signature line (the first
                                  line of the definition) or only the body, its
                                  direct callers, and which changed functions
                                  have no test among their callers. Changed
                                  lines in no function, and changed files that
                                  are not source code, are listed too. For a
                                  changed type or type member (property, field,
                                  constant, enum value) it adds the files that
                                  mention it, matched BY NAME: others of the same
                                  name are listed too, aliases are missed; 20
                                  files per member in text, all in --json
                                  (TypeScript / JavaScript, Python, Go, Java, C#,
                                  Rust and PHP; another language is said to be
                                  unsupported). Not
                                  analysed, and named with what to run (exit 1,
                                  report in full): a source file edited after
                                  the index (run "egr index <dir>
                                  --incremental" first), one the graph does not
                                  hold, a deleted one, one that failed to parse,
                                  a function with no recorded end line. A
                                  graph written before end_line existed is
                                  refused: "egr index <dir>" once adds it. A ref git
                                  does not know is an error (exit 1). The test
                                  judgment is a guess from the file path (the
                                  graph has no test marker) and only direct
                                  callers count; the output says so. Read-only.
  affected-tests <git-ref> [--depth N] [--list] [--json]
                                  The test files to run first for what the
                                  working tree changed since <git-ref>: the
                                  changed functions (found as diff-impact
                                  finds them, same rules), and the test
                                  functions that reach each one through up to
                                  --depth N calls (default 10, also the most),
                                  grouped by test file with the function
                                  reached and the number of calls; a changed
                                  test file is listed itself. Then
                                  "narrowed: true|false" with every reason the
                                  list may not stand in for the suite: a
                                  changed function no test reaches, a changed
                                  file that is not source code (config,
                                  dependencies, docs, prompts; except a
                                  document (.md, .txt, an image, LICENSE ...)
                                  that no test and no source file mentions by
                                  name or folder and that is no fixture,
                                  translation or config), a changed line in no
                                  function, a file that could not be
                                  analysed; on the walk, a function whose call
                                  sites the index could not all link (several
                                  functions carry its name, or a call sits in
                                  no function); a --depth that stopped the
                                  walk while callers remain (a chain longer
                                  than 10 calls always does); an index that
                                  recorded none of this (run egr index <dir>
                                  again). A changed import or top-level
                                  const / let / var that is not exported is
                                  traced to the functions of the same file
                                  that use it, and their tests are listed
                                  (JavaScript and TypeScript only: in every
                                  other language such a line stays "in no
                                  function"; top-level code that runs, an
                                  exported name, a name no function uses, and
                                  a use outside any function stay too).
                                  --list prints only the test file
                                  paths, one per line, or exactly ALL (reasons
                                  on stderr) when narrowed is false, and also
                                  exactly ALL on ANY failure (the error on
                                  stderr, exit status not 0); when nothing
                                  changed, stdout is empty and the exit status
                                  is 0. Exit 0 for both answers; 1 for a ref
                                  git does not know, a bad --depth, a
                                  directory that is not a git work tree, a
                                  locked graph, or a file edited after the
                                  index (run "egr index <dir> --incremental"
                                  first).
                                  Its accuracy has not been measured yet:
                                  treat the list as tests to run
                                  first, and do not skip the other tests on
                                  the strength of it (a test that reaches the
                                  code through a route, a dynamic import or a
                                  mock is not in the call graph). Read-only.
  anchor <path> [--direction both|called-by] [--dry-run] [--json]
                                  Write what the graph knows about each
                                  function as a comment block directly above
                                  its first line, in every indexed file under
                                  <path> (a file or a directory), so a tool
                                  that only greps or reads files sees it:
                                  "calls:" and "called-by:" (CALLS edges),
                                  "in-class:", and, in the block of the file's
                                  first function, "file-defines:" and, where
                                  the graph has IMPORTS edges (C/C++ #include,
                                  shell source), "file-imports:" and
                                  "file-imported-by:". There is no inheritance
                                  edge in the graph and no line for a class,
                                  so neither is written. --direction called-by
                                  writes only "called-by:" (for a large
                                  repository; the default is both). --dry-run
                                  writes nothing and reports the bytes the
                                  blocks would add for both directions.
                                  Refused, nothing written, exit 1: a graph
                                  that is behind its files (run "egr index
                                  <dir> --incremental" first), whose last index
                                  run did not end, or with no manifest. Writing
                                  makes the graph behind again (the lines
                                  moved): index again before the next anchor.
                                  A definition inside a string, template or
                                  macro, a file of test callbacks (it,
                                  describe), PHP, or a definition whose line
                                  does not hold its name is left alone and
                                  listed. All files or
                                  none: a write that fails puts every file
                                  back and exits 1. Reads the graph, writes
                                  source files.
  anchor --strip <path> [--dry-run] [--json]
                                  Take out every block "egr anchor" wrote under
                                  <path>, leaving each file byte for byte as it
                                  was before (CRLF, BOM, tabs, a missing final
                                  newline). Needs no graph. A line that only
                                  looks like a marker, or a block that was
                                  edited, is not removed and is listed.
  refs check <path...>            Check file-path/symbol references (in
                                  backticks) inside Markdown files or
                                  directories against the graph + git —
                                  present | moved (+ new location) | missing |
                                  unresolvable (e.g. a reference into a repo
                                  this graph does not index). Read-only;
                                  never writes the graph or the files checked
  cochange <file> [--limit N] [--commits N] [--max-files N] [--repo <dir>]
                                  Files that changed together with <file> in
                                  the local git history, most often first
                                  (path relative to the current directory, or
                                  --repo <dir>; results are repository-root
                                  paths). Reads only git, never the graph, and
                                  uses no model. Looks at the last --commits
                                  (default 200) non-merge commits that touched
                                  the file and skips a commit that changed more
                                  than --max-files (default 30) files; merge
                                  commits are not counted and renames are NOT
                                  followed. No history, or not a git repository
                                  = 無法判定 (exit 1), never an empty list. A
                                  file name that starts with "-": egr cochange
                                  -- -name.py  (options go before the "--")
  lint <dir> [--exclude <glob>]... Two ways the replacement relations of the spec/decision
                                  documents under <dir> disagree with themselves
                                  (the same documents "index --docs" reads): (1) a
                                  document whose status says Superseded (or Replaced)
                                  while no document declares "supersedes: <its id>"
                                  in its front matter; (2) a document with a live
                                  status that still cites, through related/depends_on/
                                  impacts/impacted_by/implements or a [[ref]], a
                                  decision that is superseded. A status is the
                                  front-matter "status", else the first status line
                                  (e.g. "> **狀態**: Draft") before the first "## ".
                                  Reads the documents, never the graph, writes
                                  nothing, uses no model. Findings over documents
                                  that were all judged exit 0 (it reports, it does
                                  not block). A document with no status is 無法判定
                                  (cannot determine) - not judged, not a pass - and so
                                  is a folder with no spec/decision document: exit 1
                                  with the full report, findings or not. --json adds
                                  status: findings | undetermined | clean
  gc [--dry-run]                  Remove per-branch graphs for deleted branches
  page-refs <static-file> [--json]
                                  Which pages (.aspx .ascx .master .cshtml .html
                                  .htm) pull in this script or stylesheet with
                                  <script src> or <link href>: "resolved" when the
                                  URL leads to the file, "name-only" when part of
                                  it is only known at run time. Bundling
                                  configuration and scripts added by code are not
                                  found. Reads the pages, never the graph.
  blindspots                      Files that parsed partially or failed (from
                                  the parse-health manifest) — where the graph
                                  may be missing nodes/edges — the types of
                                  file that were not read at all, and the
                                  commit and branch that were indexed
  signatures                      Unparsed files grouped by cause — hard
                                  failures by error, partial parses by
                                  structural signature (turns "584 files" into
                                  "1 root cause")
  doctor                          What this installation can do on this machine
                                  — languages available, what had to be
                                  compiled, which commands need network
  setup <agent> [--scope project|user] [--remove] [--dir <dir>] [--hook-command <cmd>]
                                  Connect egr to a coding assistant in one step.
                                  <agent> is claude-code (codex is not provided
                                  yet: 尚未提供, exit 1). Registers the MCP server
                                  (".mcp.json" for --scope project, the default;
                                  Claude Code's user config for --scope user),
                                  adds a PostToolUse hook (matcher
                                  Edit|Write|MultiEdit) that runs "egr hook
                                  post-edit" ("<dir>/.claude/settings.local.json",
                                  the personal settings file, for project; the
                                  user settings.json for user), and adds a block
                                  between <!-- egr:begin --> and <!-- egr:end -->
                                  to CLAUDE.md. A hook or MCP server already
                                  there is kept; egr only adds. Each file is
                                  saved before it is changed (under
                                  ".engram/setup-backups", or
                                  "egr-setup-backups" in the user config
                                  directory), what was written is read back, and
                                  a JSON file that is not valid afterwards puts
                                  every file back and exits 1. Running it again
                                  changes nothing. --remove takes out only what
                                  egr added: a file nobody else touched since is
                                  put back byte for byte, one that was changed
                                  keeps the changes, a file egr created and that
                                  holds nothing else is deleted. --dir is the
                                  project directory (default: the current one);
                                  scope user follows CLAUDE_CONFIG_DIR when set.
                                  --hook-command changes the command the hook
                                  runs (default "egr hook post-edit"). Writes
                                  those files and the saved originals only,
                                  never the graph.
  hook post-edit                  The Claude Code PostToolUse hook that "setup"
                                  installs: reads the hook's JSON from stdin and,
                                  for an edited source file, prints the direct
                                  callers of the function(s) the edit landed in
                                  (found by file and position, not by name) and
                                  the top 3 files that changed with it in git
                                  history, as additionalContext. Prints nothing
                                  when there is nothing to say. ANY error (no
                                  index, graph locked, bad JSON) ends with exit
                                  status 0 and no output: it never blocks an
                                  edit (needs "egr" on PATH). The graph is
                                  opened read-only. With a graph it appends one
                                  line per handled edit to hook-usage.tsv beside
                                  it (".engram/": time, session, file,
                                  functions, lines attached, note); with no
                                  graph it writes nothing at all.
  serve [--port 3000]             Run the REST server (routes under /graph/*)
  mcp                             Run the MCP server over stdio (for coding assistants)

Options:
  --json                Output raw JSON
  --graph <name>        Use graph ./.engram/<name>.db (explicit project graph)
  --isolation <mode>    single (default) | git-branch (per-branch graph)
  -h, --help            Show this help
  -v, --version         Show version

Graph DB selection (highest first): ENGRAM_DB env > --graph > --isolation
git-branch (per current branch) > default ./.engram/graph.db.
Env ENGRAM_ISOLATION=git-branch enables per-branch isolation without the flag.

Directories index never walks (fixed; .gitignore is NOT read):
  ${[...SKIP_DIRS].join(", ")}

Excluding paths: egr index <dir> --exclude <glob> [--exclude <glob> ...]
  Matched against the path relative to <dir>, '/'-separated on every OS.
    *  any characters except '/'      **  any characters including '/'
    ?  one character                  {a,b}  either; [abc]  one of
  A pattern with no '/' matches an entry's name at any depth
  (".uds-backup-*" skips every such directory). A '/' at the start or in the
  middle anchors the pattern at <dir> ("docs/archive/**", "/logs"). A trailing
  '/' only means directories and does NOT anchor: "logs/" skips every
  directory named logs at any depth, api/logs included; "/logs/" skips only
  <dir>/logs (a leading "./" is dropped, so "./logs/" is not anchored either).
  Excluding a directory excludes everything under it. Applies to code and --docs.
  The summary and --json (excluded.byPattern) count each pattern on its own and
  say "nothing matched" for one that did not; a path two patterns both cover
  counts for both.
  Windows Git Bash rewrites an argument that starts with "/": --exclude "/logs/"
  arrives as "C:/Program Files/Git/logs/" and matches nothing. Run the command
  with MSYS_NO_PATHCONV=1 in front (MSYS_NO_PATHCONV=1 egr index . --exclude
  "/logs/"), or write "//logs/" or "logs/"; a pattern that starts with a Git
  install path and matched nothing is reported with this reason.

Graph written by a newer egr: the graph's parse-health manifest records the newest egr
  that wrote it. When that is newer than the egr you run, every command that opens the
  graph prints a warning on stderr, and "egr index --clean" is refused before anything is
  changed: a rebuild by the older egr resets the SAGE confidence the newer one kept, and a
  re-index does not bring it back. Upgrade egr, or add --allow-downgrade to rebuild anyway.
  A graph with no record (built by an earlier egr) is never warned about or refused.
  Versions compare as semver: 0.16.0-beta.2 is older than 0.16.0.

Incremental index: egr index <dir> --incremental [--changed-from <git-ref>]
  Parses only the files whose content (sha256, not mtime) changed since the last
  index, and writes only the difference: nodes and edges of changed files, plus
  the CALLS edges of UNCHANGED files that now resolve differently because a name
  they call was added, removed or became ambiguous elsewhere. Deleted,
  renamed-away and newly excluded files leave the graph. The result equals
  "egr index <dir> --clean" on the same sources, except in the cases
  listed under "Needs --clean" and "Not judged either" below. The summary line
  "incremental: N file(s) parsed ..." says what was really parsed.
  Every full "egr index <dir>" leaves the state this needs (a sha256 per file
  and a state file), except one made with --scip, which keeps none.
  Indexed in full, with the reason printed:
    - a directory never indexed into this graph;
    - a graph with no state, because the last index used --scip or the state
      file was lost;
    - a newer egr, or a changed tree-sitter grammar version (an OLDER egr than
      the one that wrote the state carries on from it and says so);
    - nodes an older egr wrote for one relative path of two roots.
  A full "egr index <dir>" removes the nodes of a file the directory held at its
  last index and no longer holds (deleted, renamed away, newly --exclude'd) and
  prints "pruned: N file(s) ..."; with --docs it does the same for a spec or
  decision whose document is gone. Inside a file that stays it removes what
  tree-sitter wrote for it earlier and the run did not write again: a function or
  class deleted from it, a call, import or "implements" no longer made, and
  prints "pruned in files that remain: N node(s) and M edge(s) ...". Only
  "egr index <dir>" does this, not the MCP tools index_code and index_docs.
  Rows a --scip overlay wrote (provider "scip") are not tree-sitter's and stay.
  Needs --clean, in two cases:
    (a) The graph was built by an older egr, a file was deleted, and a full "egr
        index" of that older egr ran after the deletion. The manifest no longer
        lists the file, so nothing names it. Run "egr index <dir> --incremental
        --clean" once: it empties the graph, rebuilds it and starts a fresh state.
    (b) A --scip overlay wrote nodes or edges whose code is gone. A plain index
        does not judge them. Rebuild with "egr index <dir> --clean --scip <file>"
        (--incremental refuses --scip).
  Not judged either, so what was deleted there stays until a full index parses
  the file or --clean: a file this run could not parse (its grammar is not
  installed here), and a node two roots of an older egr's mixed graph share.
  --changed-from <ref> says "the graph describes <ref>": files "git diff <ref>"
  lists (plus untracked, not ignored, files) are compared by hash, every other
  file is taken as unchanged without being read for comparison. A wrong ref gives
  a wrong graph; without it every file is hashed, which is always correct.
  --docs still indexes every document; --scip is refused.

Watch: egr watch <dir> [--debounce <ms>]
  Prints "[watch] ready" once the first catch-up index is done, then one
  "[watch] index done (...)" line per run, with its time and how long it took. A
  change counts when it is to a file "egr index" would read (a source extension, no
  extension at all, or .md with --docs) outside the directories index never walks and
  outside --exclude; the graph's own files never start a run. A run that finds the graph locked by
  another process is retried after 0.5 s, 1 s, 2 s ... up to 15 s, with a log line
  each time. A run that fails for any other reason is logged and watching goes on.
  When the files can no longer be watched (the system's limit is used up) it says so,
  names the command that indexes by hand, and exits 1.
  Stopping (Ctrl-C, or SIGTERM where the platform has one) lets a run in progress
  finish; a second signal kills it. The graph's own files never start a run.
  A file that is new since the index is not seen by the "changed since" hint
  (only files the index already holds are compared), but the watcher indexes it.

Several roots in one graph: a file keeps its path relative to its root as its id
  (src/index.ts), unless another root of the same graph already holds that path.
  Then it is indexed as <last two segments of its root>/<path> (EngramGraph/src/index.ts),
  so two roots that both have src/index.ts are two Module nodes, not one. Ids of a
  graph with one root, or roots that never share a path, are exactly as before. An id
  is kept while its file stays in the index, so the root indexed first keeps the plain
  path. A graph an older egr built from roots that share a path holds one mixed node
  for it: egr prints a WARNING and the fix is one rebuild with --clean.

Exit status: 0 on success; 1 on any error, including a lock held by another
process and an input (symbol, spec id, node id, module path) the graph does not
contain. "(none)" with exit 0 means: it is in the graph and has no results.
"cochange" exits 1 with 無法判定 (cannot determine) when the directory is not a
git work tree, no commit touches the file, or every commit that did was skipped
as too large; "(none)" there means the file has usable history and nothing else
ever changed with it.
"lint" reads documents, not the graph. It exits 0 when every document was judged, with or
without findings (it reports, it does not block); it exits 1 with the full report when a
document has no status or no spec/decision document was found (無法判定, findings or not),
and 1 without a report when it could not run (no <dir>, not a directory).
"refs check" also exits 1 when any reference is "missing" (the full report is
still printed); "unresolvable" does not fail it.

Connect a coding assistant (MCP): claude mcp add egr -- npx -y -p engramgraph egr-mcp
  then confirm with: claude mcp list   (Codex/Cursor/Windsurf, and Windows: see docs/MCP.md)
Run "egr doctor" if a language seems to be missing from your graph.`;

const VERSION = (pkg as { version: string }).version;

function out(data: unknown, json: boolean | undefined, human: (d: unknown) => string): void {
  process.stdout.write((json ? JSON.stringify(data, null, 2) : human(data)) + "\n");
}

/** `id: before → after`, and, only when a rise was held back, how much and why. */
function formatFeedback(u: ConfidenceUpdate, source: string | undefined): string {
  const line = `${u.nodeId}: ${u.before} → ${u.after}`;
  if (u.blocked === undefined) return line;
  const name = sourceName(source);
  // Quoted as JSON: a line break in a name must not start a line that reads like another result.
  const who = name ? `source ${JSON.stringify(name)}` : "the unnamed source";
  return `${line} (${Number(u.blocked.toFixed(4))} not added: ${who} has reached its limit of +${SOURCE_LIMIT} on this node)`;
}

const fmtNodes = (
  rows: Array<{ name?: string; id?: string; file?: string; label?: string; confidence?: number; rank?: number; communityId?: number; noise?: string }>,
): string =>
  rows.length
    ? rows
        .map((r) => {
          const extras = [
            r.file,
            r.label,
            r.confidence != null ? `confidence ${r.confidence}` : undefined,
            r.rank != null ? `rank ${r.rank.toFixed(4)}` : undefined,
            r.noise ? `pushed down: ${r.noise}` : undefined,
            r.communityId != null ? (r.communityId === -1 ? "unclustered" : `community ${r.communityId}`) : undefined,
          ].filter(Boolean);
          return `  ${r.name ?? r.id}${extras.length ? ` (${extras.join(", ")})` : ""}`;
        })
        .join("\n")
    : "  (none)";

/**
 * A human-facing "⚠ possibly incomplete" line for a query whose result sits
 * near blindspot files (XSPEC-334 R2). Uses `blindspotsTotal` (the true count),
 * never the possibly-truncated `blindspots` list length. Empty when the graph
 * is healthy or the result touches no blindspot subtree.
 */
function healthNote(h: IndexHealth | null): string {
  // A manifest that exists but cannot be read is NOT a clean bill of health
  // (XSPEC-373 B8). Both used to render as "" — the mechanism for revealing
  // incomplete results could not report its own failure.
  if (h?.unavailable) {
    return `\n⚠ index health unknown: the parse-health manifest could not be read (${h.unavailable}) — this result is unannotated, not verified`;
  }
  // A graph that is behind its files says so first: it applies to every answer, not only the ones near a blindspot.
  const behind =
    (h?.staleFiles ? `\n${staleNote(h)}` : "") +
    (h?.lastIndexAttempts?.length ? `\n${attemptNote(h)}` : "") +
    (h?.notIndexed ? `\n${notIndexedNote(h.notIndexed)}` : "") +
    (h?.indexedElsewhere ? `\n${indexedElsewhereNote(h.indexedElsewhere)}` : "");
  if (!h?.possiblyIncomplete) return behind;
  return `${behind}\n${incompleteNote(h)}`;
}

/**
 * The same note for `--json`: stdout stays the plain answer scripts parse, so what is wrong with the index goes to
 * stderr. Without it a script reading JSON got an old answer and no sign of it.
 */
function warnJsonHealth(json: boolean | undefined, h: IndexHealth | null): void {
  if (!json) return;
  for (const line of healthNote(h).split("\n")) if (line) process.stderr.write(`egr: ${line}\n`);
}

/**
 * Say so when the graph about to be used was written by a NEWER egr (dev-platform #309). stderr, so `--json` output
 * stays parseable; once per process, because the command opens the graph once.
 */
function warnIfGraphIsNewer(dbPath: string): void {
  const newer = newerGraphVersion(readManifest(manifestPathForDb(dbPath)), VERSION);
  if (newer !== null) process.stderr.write(newerGraphWarning(newer, VERSION) + "\n");
}

/** A graph whose calls were linked by older rules answers, but may name another function: say so, with what to run. */
function warnIfOlderCallRules(dbPath: string): void {
  const older = olderCallRulesNotice(readManifest(manifestPathForDb(dbPath)));
  if (older) process.stderr.write(`[egr] warning: ${older.detail}. Run: ${older.fix}\n`);
}

/**
 * The writable connection this process opened, once it has one. `main().catch` below uses it:
 * a command that fails after it has written (an `index` whose `--scip` file is missing, say)
 * must not leave what it wrote only in the write-ahead log.
 */
let openedForWriting: GraphConnection | null = null;

/**
 * `egr affected-tests ... --list` (XSPEC-541 R3): a CI script that reads only stdout takes an empty stdout for "nothing
 * to run", so EVERY failure under `--list` must still leave stdout exactly `ALL` (exit status and stderr as for any
 * error). `listMode` says this run is that command; until the arguments are parsed it is a guess from the raw words (an
 * unknown option makes `parseArgs` throw before there is a `cmd`), then it is set from what was parsed. `listWritten`:
 * the answer was already printed, so a later failure must not add a second line to it.
 */
/**
 * `egr hook post-edit` (XSPEC-542 R3) is run by an assistant after every edit, and must never be the reason an edit
 * fails: from the first word of the command line, any error (even a bad option) ends with exit status 0 and no output.
 */
const hookMode = process.argv.slice(2)[0] === "hook" && process.argv.slice(2)[1] === "post-edit";

const affectedList = {
  listMode: process.argv.slice(2).includes("affected-tests") && process.argv.slice(2).includes("--list"),
  listWritten: false,
};

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      json: { type: "boolean" },
      docs: { type: "boolean" },
      source: { type: "string" },
      depth: { type: "string" },
      "max-hops": { type: "string" },
      limit: { type: "string" },
      label: { type: "string" },
      port: { type: "string" },
      graph: { type: "string" },
      isolation: { type: "string" },
      clean: { type: "boolean" },
      "allow-downgrade": { type: "boolean" },
      scip: { type: "string" },
      exclude: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      "include-unclustered": { type: "boolean" },
      incremental: { type: "boolean" },
      "changed-from": { type: "string" },
      commits: { type: "string" },
      "max-files": { type: "string" },
      repo: { type: "string" },
      file: { type: "string" },
      path: { type: "string" },
      "max-chars": { type: "string" },
      debounce: { type: "string" },
      "include-tests": { type: "boolean" },
      list: { type: "boolean" },
      scope: { type: "string" },
      remove: { type: "boolean" },
      dir: { type: "string" },
      "hook-command": { type: "string" },
      strip: { type: "boolean" },
      "text-check": { type: "boolean" },
      direction: { type: "string" },
    },
  });

  const [cmd, a1, a2] = positionals;
  affectedList.listMode = cmd === "affected-tests" && values.list === true;

  // A one-shot command whose reader has gone (`| head`, a killed `egr watch` that started this run) still finishes: the
  // checkpoint and the exit status come after the printing. See closed-output.ts. Not for the commands that talk to a
  // client or keep running for a reader, where a vanished reader means stop.
  if (cmd !== "mcp" && cmd !== "serve" && cmd !== "watch") ignoreClosedOutput();
  // Names and text that come from the indexed project are printed for a person, and a person's terminal acts on control
  // characters: they are written out (`\x1b`) at the stream, for every command at once. See safe-output.ts. Not for the two
  // commands that speak a protocol on stdout.
  if (cmd !== "mcp" && cmd !== "serve") escapeTerminalOutput();

  if (values.version) return void process.stdout.write(VERSION + "\n");
  if (values.help || !cmd) return void process.stdout.write(HELP + "\n");

  const num = (v: string | undefined, d: number): number => (v != null ? Number(v) : d);

  // Graph location knobs shared by every command that opens a graph.
  if (values.isolation && values.isolation !== "single" && values.isolation !== "git-branch") {
    throw new Error(`--isolation must be "single" or "git-branch" (got "${values.isolation}")`);
  }
  const loc: GraphLocationOptions = {
    graph: values.graph,
    isolation: values.isolation as IsolationMode | undefined,
  };

  // gc inspects the filesystem, not a graph connection.
  if (cmd === "gc") {
    const r = cmdGc({ dryRun: values["dry-run"] });
    out(r, values.json, (d) => {
      const g = d as GcResult;
      if (g.dir == null) return "gc: not a git repository (per-branch graphs only)";
      const verb = g.deleted ? "removed" : g.orphans.length ? "orphans (dry-run)" : "orphans";
      return `${verb} in ${g.dir}:\n${g.orphans.length ? g.orphans.map((o) => `  ${o}`).join("\n") : "  (none)"}`;
    });
    return;
  }

  // cochange reads the git history, not a graph connection (XSPEC-514 R2). It must stay above `openGraph`:
  // a pure-git question must not create or lock .engram/graph.db, and must work where no graph exists.
  if (cmd === "cochange") {
    if (!a1) throw new Error("cochange requires a <file> (a file name that starts with \"-\" goes after \"--\")");
    const posInt = (flag: string, v: string | undefined, d: number): number => {
      if (v === undefined) return d;
      if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`${flag} must be a positive integer (got "${v}")`);
      return Number(v);
    };
    const r = coChange({
      file: a1,
      repo: values.repo,
      commits: posInt("--commits", values.commits, DEFAULT_COCHANGE_COMMITS),
      maxFilesPerCommit: posInt("--max-files", values["max-files"], DEFAULT_COCHANGE_MAX_FILES),
      limit: posInt("--limit", values.limit, DEFAULT_COCHANGE_LIMIT),
    });
    if (r.status === "undetermined") {
      // "Cannot determine" is not an empty result: stderr + exit 1 in both modes. Under --json stdout also carries
      // the structured status, so a script that parses stdout sees `status: "undetermined"`, never `[]`.
      if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + "\n");
      throw new Error(undeterminedMessage(r));
    }
    out(r, values.json, (d) => formatCoChange(d as typeof r));
    return;
  }

  // lint reads the documents, not a graph connection (DEC-140). Like cochange it stays above `openGraph`: it must
  // not create or lock .engram/graph.db, and it works where no graph exists. It does not block on findings
  // (exit 0 when every document was judged); it exits 1 when it could not judge everything, or could not run.
  if (cmd === "lint") {
    if (!a1) throw new Error("lint requires a <dir>");
    const r = await cmdLint({ dir: a1, exclude: values.exclude });
    out(r, values.json, (d) => formatLint(d as typeof r, a1));
    // The report is printed in full above. A report that could not judge everything (a document with no status, or no
    // spec/decision document at all) is not a pass - with or without findings next to it - so it exits 1, like
    // `cochange`'s 無法判定; stderr says why (also under --json, whose stdout is the JSON alone). Findings over
    // documents that were all judged exit 0: it reports, it does not block.
    if (r.undeterminedReason !== undefined) {
      process.stderr.write(`egr: lint: 無法判定 (cannot determine) — ${r.undeterminedReason}; the report is above (exit 1)\n`);
      process.exitCode = 1;
    }
    return;
  }

  // anchor --strip reads and writes source files, not the graph: above `openGraph` like lint, so it needs no
  // graph, takes no lock, and works where the graph is behind, broken or gone.
  if (cmd === "anchor" && values.strip) {
    if (!a1) throw new Error("anchor --strip requires a <path>");
    if (values.direction !== undefined) throw new Error("--direction belongs to \"egr anchor <path>\"; --strip takes out whatever was written");
    const r = cmdAnchorStrip({ path: a1, codeExts: CODE_EXTS, dryRun: values["dry-run"] });
    out(r, values.json, (d) => formatStrip(d as typeof r));
    return;
  }

  // watch opens no graph connection itself: each index run is a child process that holds the graph for its own
  // lifetime (see watch.ts). It stays above `openGraph` for the same reason cochange does: this process must never
  // be the one holding the lock between runs.
  if (cmd === "watch") {
    if (!a1) throw new Error("watch requires a <dir>");
    const debounceMs = parseDebounceMs(values.debounce);
    const gitDir = graphFollowsBranch(loc) ? gitHeadDir(process.cwd()) : null;
    const w = startWatch({
      dir: a1,
      debounceMs,
      docs: values.docs,
      exclude: values.exclude,
      graph: values.graph,
      isolation: values.isolation,
      dbPath: resolveDbPath(loc),
      branchGraph: gitDir !== null ? { gitDir, currentDbPath: () => resolveDbPath(loc) } : undefined,
    });
    process.on("SIGINT", () => w.stop());
    process.on("SIGTERM", () => w.stop());
    await exitAfterFlush(await w.done);
  }

  // setup edits assistant config files, not the graph (XSPEC-542 R1, R2): above `openGraph` for the same reason as lint.
  if (cmd === "setup") {
    const r = runSetup({ agent: a1, scope: values.scope, remove: values.remove === true, dir: values.dir, hookCommand: values["hook-command"] });
    process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    await exitAfterFlush(r.exitCode);
  }

  // hook: see `hookMode`. It reads the graph read-only itself and never throws.
  if (cmd === "hook") {
    if (a1 !== "post-edit") throw new Error(`hook: unknown hook "${a1 ?? ""}" (known: post-edit)`);
    setTimeout(() => process.exit(0), 12_000).unref(); // a hook that hangs would hold up the edit it is attached to
    const stdin = process.stdin.isTTY ? "" : await readAllStdin();
    const answer = await runPostEditHook(stdin, process.cwd());
    if (answer !== null) process.stdout.write(answer + "\n");
    await exitAfterFlush(0);
  }

  // page-refs reads the parse-health manifest and the pages on disk: above `openGraph` too, so it takes no lock.
  if (cmd === "page-refs") {
    if (!a1) throw new Error("page-refs requires a <static-file>");
    const r = pageRefs(manifestPathForDb(resolveDbPath(loc)), a1);
    out(r, values.json, (d) => formatPageRefs(d as PageRefsResult));
    if (r.status === "incomplete") process.stderr.write(`egr: page-refs: incomplete — ${r.unreadable.length} page(s) not read (first: ${r.unreadable[0]!.page}); the lists may be short\n`);
    return;
  }

  // blindspots reads the parse-health manifest, not a graph connection.
  if (cmd === "blindspots") {
    const r = cmdBlindspots(manifestPathForDb(resolveDbPath(loc)));
    out(r, values.json, (d) => {
      const b = d as BlindspotsResult;
      // Files that were never parsed because the grammar is missing are in neither count above; saying "all parsed
      // cleanly" without them would be true of the files read and false of the project.
      const missing = notInGraphLines(b.skippedLanguages);
      // The types no language covers, which are not blindspots either: nothing tried to parse them.
      const unread = [...notIndexedLines(b.notIndexed), ...indexVersionLines(b.indexVersions ?? [])].map((line) => `\n${line}`).join("");
      if (b.blindspots.length === 0) {
        if (b.filesIndexed === 0 && (b.skippedLanguages ?? []).length === 0 && !b.notIndexed && !b.indexVersions) return "blindspots: no parse-health manifest yet (run `egr index <dir>` first)";
        return (b.skippedLanguages ?? []).length
          ? `blindspots: none among the ${b.filesIndexed} files that were read — but the graph is not the whole project:${missing}${unread}`
          : `blindspots: none — all ${b.filesIndexed} indexed files parsed cleanly${unread}`;
      }
      const head = `blindspots: ${b.blindspots.length} of ${b.filesIndexed} files (${b.partial} partial, ${b.failed} failed) — the graph may be missing nodes/edges here:`;
      const body = b.blindspots
        .map((f) => `  ${f.path} [${f.language}] ${f.failed ? "FAILED" : `partial (${f.errorNodes} error node${f.errorNodes === 1 ? "" : "s"})`}`)
        .join("\n");
      return `${head}\n${body}${missing}${unread}`;
    });
    return;
  }

  // doctor reports on the installation itself — no graph connection needed, so
  // it still works when the graph is missing or unreadable, which is exactly
  // when someone is most likely to run it.
  if (cmd === "doctor") {
    const r = cmdDoctor(resolveDbPath(loc));
    out(r, values.json, (d) => {
      const t = d as DoctorResult;
      const lines = [
        `egr ${t.egrVersion}   node ${t.node}   ${t.platform}`,
        `graph: ${t.graphDb}`,
        "",
        `languages: ${t.available} available, ${t.unavailable} unavailable`,
      ];
      for (const l of t.languages) {
        const mark = l.available ? "✓" : "✗";
        const note = l.available
          ? l.compilesFromSource
            ? " (compiled from source on this platform)"
            : ""
          : ` — ${l.package}: ${l.reason}`;
        lines.push(`  ${mark} ${l.label}${note}`);
      }
      if (t.problems.length > 0) {
        // A problem, not a footnote: files in these languages are not in the graph, and an answer about them reads
        // "nothing found" rather than "not looked at".
        // Grouped by package (TypeScript and TSX are one package) so nine missing grammars are nine lines, and the
        // fix, which is the same for all of them, is said once.
        const groups = new Map<string, DoctorResult["problems"]>();
        for (const p of t.problems.filter((p) => p.package !== undefined)) groups.set(`${p.kind}\u0000${p.package}`, [...(groups.get(`${p.kind}\u0000${p.package}`) ?? []), p]);
        // Problems that are not about a grammar package (an older graph, a path): one entry each.
        const others = t.problems.filter((p) => p.package === undefined);
        lines.push("", `problems: ${groups.size + others.length} — to act on, not to read past`);
        const fixes = new Set<string>();
        for (const g of groups.values()) {
          const first = g[0]!;
          const names = g.map((p) => p.label).join(", ");
          const left = g.find((p) => p.filesNotInGraph)?.filesNotInGraph;
          lines.push(
            first.kind === "language-unavailable"
              ? `  ✗ ${names} (${first.package}): not installed here, so those files are skipped at index time${left ? `; ${left} of this graph's files are not in it` : ""}`
              : `  ✗ ${names} (${first.package}): works now, but this graph was indexed without it${left ? `; ${left} file(s) are not in it` : ""}`,
          );
          fixes.add(first.fix);
        }
        for (const f of fixes) lines.push(`  fix: ${f}`);
        for (const p of others) lines.push(`  ✗ ${p.detail}`, `  fix: ${p.fix}`);
        if (groups.size > 0) lines.push(
          "",
          "An unavailable language means its native module could not be loaded here —",
          "usually because this platform has no prebuilt binary for it (or a wrong one) and the machine",
          "has no C/C++ toolchain to compile one. npm installs egr anyway and leaves that grammar out;",
          "files in that language are skipped at index time and reported there; everything else indexes normally.",
          "Setup steps: https://github.com/AsiaOstrich/EngramGraph#native-dependencies-and-platform-support",
        );
      }
      // Said from what this machine actually has (XSPEC-457 R3), not from a fixed list.
      const network =
        t.networkStatus === "none"
          ? `needs network: none — ${t.algo.detail}`
          : t.networkStatus === "needed"
            ? `needs network: ${t.networkCommands.join(", ")} — ${t.algo.detail} (every other command works offline)`
            : `needs network: cannot be determined — ${t.algo.detail}. ${t.networkCommands.join(", ")} are the commands affected.`;
      const unread = [...indexVersionLines(t.indexVersions ?? []), ...notIndexedLines(t.notIndexed)];
      if (unread.length > 0) lines.push("", ...unread);
      lines.push("", network, "connect an assistant: claude mcp add egr -- npx -y -p engramgraph egr-mcp");
      return lines.join("\n");
    });
    return;
  }

  // signatures reads the parse-health manifest, not a graph connection.
  if (cmd === "signatures") {
    const mp = manifestPathForDb(resolveDbPath(loc));
    const r = cmdSignatures(mp);
    out(r, values.json, (d) => {
      const s = d as SignaturesResult;
      if (s.buckets.length === 0 && s.failureBuckets.length === 0) {
        // Nothing to group does NOT mean "all clean" — differentiate the cases
        // so the message never contradicts `egr blindspots` (an older-egr
        // manifest has partial files but no recorded signatures).
        const b = cmdBlindspots(mp);
        const missing = notInGraphLines(s.skippedLanguages);
        if (b.filesIndexed === 0 && !missing) return "signatures: no parse-health manifest yet (run `egr index <dir>` first)";
        if (b.partial > 0) return `signatures: ${b.partial} partial file(s) but no signatures recorded — this manifest predates signature support; re-run \`egr index\` to populate them${missing}`;
        // The same sentence `egr blindspots` says: the files that were read are not the whole project.
        if (missing) return `signatures: none among the ${b.filesIndexed} files that were read — but the graph is not the whole project:${missing}`;
        return `signatures: none — all ${b.filesIndexed} indexed files parsed cleanly`;
      }
      const sections: string[] = [];
      // Hard failures first, and unconditionally. They used to appear only
      // when there were no partial signatures at all, so one partial file was
      // enough to hide any number of outright failures — which is how 584
      // unparsed C# files sat behind a report about two jQuery files.
      if (s.failureBuckets.length > 0) {
        const head =
          `signatures: ${s.filesFailed} file(s) failed to parse entirely, ` +
          `in ${s.failureBuckets.length} distinct cause(s):`;
        const body = s.failureBuckets
          .map(
            (b) =>
              `  [${b.fileCount}x] ${b.languages.join(", ")}: ${b.reason}\n` +
              b.sampleFiles.map((f) => `      ${f}`).join("\n"),
          )
          .join("\n");
        sections.push(`${head}\n${body}`);
      }
      if (s.buckets.length > 0) {
        const head = `partial parses: ${s.buckets.length} distinct signature(s) across ${s.filesWithSignatures} file(s):`;
        const body = s.buckets
          .map((b) => `  [${b.fileCount}x] ${b.signature}\n${b.sampleFiles.map((f) => `      ${f}`).join("\n")}`)
          .join("\n");
        sections.push(`${head}\n${body}`);
      }
      return sections.join("\n\n") + notInGraphLines(s.skippedLanguages);
    });
    return;
  }

  // Long-running commands manage their own lifecycle (no exit).
  if (cmd === "mcp") return startMcpStdio(resolveDbPath(loc));
  if (cmd === "serve") {
    warnIfGraphIsNewer(resolveDbPath(loc));
    const conn = await openGraph(loc);
    openedForWriting = conn;
    // `serve` runs until it is stopped, and `POST /graph/ingest` writes. Stopping it with Ctrl-C or
    // SIGTERM used to leave those writes only in graph.db.wal; fold them in before the process ends.
    // A second signal while that runs ends the process at once.
    let stopping = false;
    const stop = (): void => {
      if (stopping) process.exit(1);
      stopping = true;
      checkpointOrWarn(conn)
        .catch((err: unknown) => process.stderr.write(`egr: ${err instanceof Error ? err.message : String(err)}\n`))
        .finally(() => void exitAfterFlush(0));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    const app = createServer({ connection: conn, manifestPath: manifestPathForDb(resolveDbPath(loc)) });
    const port = num(values.port, 3000);
    createHttpServer(nodeRequestListener((request) => app.fetch(request))).listen(port, () => {
      process.stdout.write(`EngramGraph REST on http://localhost:${port} (db: ${resolveDbPath(loc)})\n`);
    });
    return;
  }

  // Data commands: open graph, run, print, exit.
  warnIfGraphIsNewer(resolveDbPath(loc));
  if (cmd !== "index") warnIfOlderCallRules(resolveDbPath(loc));
  const conn = await openGraph(loc, { readOnly: READ_ONLY_COMMANDS.has(cmd) });
  if (!conn.readOnly) openedForWriting = conn;
  // Set by a command whose RESULT is a failure verdict although it ran fine
  // (`refs check` found a missing reference). Applied at the single exit below.
  let exitCode = 0;
  switch (cmd) {
    case "index": {
      if (!a1) throw new Error("index requires a <dir>");
      // The parse-health manifest (XSPEC-334 R1b) lives beside this graph's DB
      // file; derive its path from the same resolution the connection used.
      const manifestPath = manifestPathForDb(resolveDbPath(loc));
      const r = await cmdIndex(conn, { dir: a1, docs: values.docs, clean: values.clean, scip: values.scip, manifestPath, exclude: values.exclude, incremental: values.incremental, changedFrom: values["changed-from"], allowDowngrade: values["allow-downgrade"] });
      out(r, values.json, (d) => {
        const s = d as Awaited<ReturnType<typeof cmdIndex>>;
        // The counts carry their denominator (XSPEC-373 R1): `0 specs` alone
        // cannot distinguish "nothing was scanned" from "44 documents were
        // scanned and none could be named", and that ambiguity is the whole
        // defect this line used to have.
        const dupConflicts = (s.knowledge?.conflicts ?? []).filter((c): c is DocIdConflict => c.reason === "duplicate-id");
        const replacedConflicts = (s.knowledge?.conflicts ?? []).filter((c): c is ReplacedDocument => c.reason === "replaced-from-earlier-index");
        const k = s.knowledge
          ? `\nknowledge: ${s.knowledge.specs} specs, ${s.knowledge.decisions} decisions, ${s.knowledge.impacts} impacts, ${s.knowledge.supersedes} supersedes, ${s.knowledge.decisionRelates} decision-relates, ${s.knowledge.relates} relates` +
            ` (${s.knowledge.docsScanned} doc(s) scanned, ${s.knowledge.docsUnresolved.length} unnamed` +
            // Documents set aside because another document owns their id (XSPEC-476 R2).
            // Named in the count so scanned = nodes' sources + unnamed + set aside adds up.
            `${dupConflicts.length ? `, ${dupConflicts.reduce((n, c) => n + c.setAside.length, 0)} set aside: duplicate id` : ""}` +
            // Nodes that an earlier index wrote from another file and this run overwrote (XSPEC-481 R4).
            `${replacedConflicts.length ? `, ${replacedConflicts.length} replaced a copy from an earlier index` : ""})`
          : "";
        // One line per id claimed by more than one document (XSPEC-476 R2). Never
        // collapsed into a count: the reader has to be able to open both files.
        const idSourceLabel = { "front-matter": "front-matter id", filename: "filename", heading: "heading" } as const;
        const kConflicts = dupConflicts
          .map(
            (c) =>
              `\nknowledge: WARNING — ${c.id} is claimed by ${c.setAside.length + 1} documents; kept ${c.kept.path} (${idSourceLabel[c.kept.source]}), ` +
              `set aside ${c.setAside.map((d) => `${d.path} (${idSourceLabel[d.source]})`).join(", ")} — their links are not in the graph. ` +
              `An id goes to the front-matter \`id\` first, then the filename, then a heading that starts with it.`,
          )
          .join("");
        // One line per id this run took over from an earlier run (XSPEC-481 R4): both paths, because
        // the reader has to know which file's content the graph now holds and which one it was.
        const kReplaced = replacedConflicts
          .map(
            (c) =>
              `\nknowledge: WARNING — ${c.id} was indexed from ${c.previous.path} by an earlier index and is now overwritten by ${c.current.path} ` +
              `(${idSourceLabel[c.current.source]}); the graph holds the later document. If both are meant to exist, give one a different id; ` +
              `to rebuild from one directory only, re-run with --clean.`,
          )
          .join("");
        // A prefix rejected over and over is a naming convention this tool does
        // not know — as opposed to a README, which is simply not a spec. See
        // `unresolvedIdClusters` for why neither "unresolved > 0" nor
        // "yield === 0" is the right trigger.
        const clusters = s.knowledge ? unresolvedIdClusters(s.knowledge.docsUnresolved) : [];
        const kWarning = clusters
          .map(
            (c) =>
              `\nknowledge: WARNING — ${c.count} document(s) named \`${c.prefix}-…\` yielded no artifact id ` +
              `(e.g. ${c.samples.join(", ")}). Recognised prefixes are XSPEC/SPEC/DEC/ADR, ` +
              `each followed by a number or a name (e.g. SPEC-42, SPEC-EXTERNAL-AUTH).`,
          )
          .join("");
        // A matched-files-but-zero-resolution result is a real, silent-failure-
        // shaped signal worth surfacing even though it isn't a hard error.
        // The path-separator mismatch that used to be this warning's main
        // justification is fixed now (`code-graph/path-utils.ts`'s
        // `toPosixPath`, applied at both `walkFiles` and `collectExtraction`
        // — XSPEC-333 R3 follow-up — so every path-derived id is
        // `/`-separated on every OS). This has only been verified with
        // string-level unit tests against manufactured Windows-style input
        // (see `test/scip-windows-path-normalization.test.ts`), NOT a real
        // Windows end-to-end run — this sandbox has no Windows host to
        // confirm against. The warning is kept regardless: it's still a
        // useful catch-all for OTHER causes of the same zero-resolution
        // shape that a path-overlap check can't rule out — e.g. `<dir>`
        // happens to contain files whose NAMES coincidentally match the SCIP
        // index's document paths but whose CONTENT differs from what the
        // external indexer actually saw (one concrete way this can happen:
        // the `.scip` file is stale — generated before the source tree was
        // subsequently edited, so the symbols it recorded no longer line up
        // with what's on disk now) — `ingestScipOverlay`'s own path-overlap
        // check only compares path strings, never file content, so it cannot
        // detect this on its own.
        const scipWarning =
          s.scip && s.scip.filesMatched > 0 && s.scip.definitionsResolved === 0 && s.scip.callsEmitted === 0
            ? `\nscip: WARNING — ${s.scip.filesMatched} file(s) matched but 0 definitions/calls were resolved; ` +
              `double-check <dir> is the exact project root the external SCIP indexer ran against.`
            : "";
        const scip = s.scip
          ? `\nscip: ${s.scip.filesMatched}/${s.scip.documentsInIndex} indexed files matched, ` +
            `${s.scip.definitionsResolved} definitions resolved (${s.scip.definitionsUnresolved} unresolved), ` +
            `${s.scip.callsEmitted} calls emitted (${s.scip.callsSkippedNoEnclosingCaller} skipped: no enclosing caller, ` +
            `${s.scip.callsSkippedUnresolvedTarget} skipped: unresolved target)` +
            (s.scip.nameMatchedCallsReplaced > 0 ? `, ${s.scip.nameMatchedCallsReplaced} name-matched call(s) replaced by what the SCIP index resolved` : "") +
            scipWarning
          : "";
        // Parse-health line (XSPEC-334 R1b/R1d): the clean/partial/failed
        // rollup makes silent partial parses visible, and the healed/regressed
        // delta (present when a previous manifest existed) surfaces what a
        // grammar/egr upgrade fixed or broke since the last index.
        const ph = s.parseHealth;
        const delta =
          ph && (ph.healed.length > 0 || ph.regressed.length > 0)
            ? ` (healed ${ph.healed.length}, regressed ${ph.regressed.length} since last index)`
            : "";
        const parse = ph ? `\nparse: ${ph.clean} clean, ${ph.partial} partial, ${ph.failed} failed${delta}` : "";
        // Languages this installation has no grammar for (XSPEC-365 R2). Kept
        // off the `parse:` line on purpose: those counts describe files the
        // engine read and struggled with, and folding "you have no Dart
        // grammar" in there would send the reader to inspect source code when
        // the fix is a toolchain. Silence would be worse still — the files
        // simply wouldn't be in the graph, and `callers()` would answer
        // "nothing calls X" with no hint that a whole language was missing.
        const sk = s.code.skippedLanguages ?? [];
        const skipped = sk.length
          ? "\n" +
            sk
              .map(
                (l) =>
                  `skipped: ${l.files} ${l.label} file(s) — ${l.label} support is not enabled ` +
                  `in this installation (${l.package}: ${l.reason}), so these files are NOT in the graph and queries will not see them. ` +
                  `Everything else was indexed normally. To get ${l.label}: ${TOOLCHAIN_FIX}, then run egr index again; "egr doctor" lists every language missing here.`,
              )
              .join("\n")
          : "";
        // Says explicitly that the counts above EXCLUDE these. Without that
        // clause the line reads as trivia, and the denominator stays wrong in
        // the reader's head — which is the whole failure mode (XSPEC-373 B3).
        const symlinked = s.skippedSymlinkDirs?.length
          ? `\nskipped: ${s.skippedSymlinkDirs.length} symlinked director${s.skippedSymlinkDirs.length === 1 ? "y" : "ies"} not walked ` +
            `(${s.skippedSymlinkDirs.slice(0, 3).join(", ")}${s.skippedSymlinkDirs.length > 3 ? ", …" : ""}) — ` +
            `contents are absent from every count above. Index such a directory as its own root to include it.`
          : "";
        // Linked git worktrees (copies of a repository already in the index, e.g. a Claude Code
        // agent's `.claude/worktrees/agent-*`) are not walked. Named, with the same "absent from
        // every count" clause as the symlinks above: silence here would put a whole checkout
        // outside the denominator.
        const sw = s.skippedWorktrees;
        const worktrees = sw
          ? `\nskipped: ${sw.paths.length} git worktree${sw.paths.length === 1 ? "" : "s"} not walked ` +
            `(${sw.paths.slice(0, 3).join(", ")}${sw.paths.length > 3 ? ", …" : ""}; ${sw.files} file(s)) — ` +
            `a worktree is a second copy of a repository already in the index, and its contents are absent from every count above. ` +
            `Index a worktree's directory as its own root to include it.`
          : "";
        // Unreadable files used to abort the whole index with a bare EACCES;
        // they are skipped now, so they must be named or the file count is
        // quietly short (XSPEC-373 B7).
        const unreadable = s.unreadableFiles?.length
          ? `\nunreadable: ${s.unreadableFiles.length} file(s) matched but could not be read — ` +
            s.unreadableFiles.slice(0, 3).map((f) => `${f.path} (${f.reason})`).join("; ") +
            (s.unreadableFiles.length > 3 ? "; …" : "") +
            `. Not included in any count above.`
          : "";
        // Seen-but-not-indexed source files (XSPEC-414 R1) — always printed
        // (even at 0), unlike the conditional lines above: this is a standing
        // denominator question ("how much of this tree did we not even try to
        // index?"), not an exceptional condition worth hiding on a clean run.
        const uc = s.unindexedCode;
        const unindexed =
          uc.count > 0
            ? `\nunindexed: ${uc.count} source file(s) seen but not covered by any supported language — ` +
              `top extensions: ${uc.topExtensions.map((e) => `${e.ext} (${e.count})`).join(", ")}`
            : `\nunindexed: 0 source file(s) seen but not covered by any supported language`;
        // Files whose extension `detectLanguage` doesn't recognize at all
        // (XSPEC-414 R1) — distinct from `skipped` above (a KNOWN language
        // whose grammar failed to load). Normally empty for `egr index`
        // itself (CODE_EXTS already filters to recognized extensions before
        // any file reaches this far); surfaced here anyway because `code` is
        // the same shape MCP's `index_code` returns, and there it is not
        // normally empty — an MCP client can hand `index_code` any path.
        const su = s.code.skippedUnrecognized ?? [];
        const skippedUnrecognized = su.length
          ? "\nskipped: " +
            su.map((u) => `${u.files} ${u.ext} file(s)`).join(", ") +
            " — unrecognized extension, not parsed as any language."
          : "";
        // What --exclude kept out (XSPEC-457 R5). Always printed when patterns were
        // given, including "0 matched": a pattern that matches nothing is a typo
        // the reader needs to see, and one that matches too much needs its size.
        const ex = s.excluded;
        const excludedLine = ex
          ? `\nexcluded: ${ex.files} file(s) in ${ex.paths.length} path(s) matched --exclude ${ex.patterns.map((p) => `"${p}"`).join(" ")}` +
            (ex.paths.length
              ? ` (${ex.paths.slice(0, 3).join(", ")}${ex.paths.length > 3 ? ", …" : ""}) — not in any count above`
              : ` — nothing matched; check the pattern${ex.byPattern.length === 1 ? (ex.byPattern[0]!.hint ?? "") : ""}`) +
            // With several patterns the total hides which one did nothing, so each is
            // listed on its own (XSPEC-476 R3). A pattern that overlaps another is
            // counted for both. One pattern: the line above already is its answer.
            (ex.byPattern.length > 1
              ? ex.byPattern
                  .map((b) => `
excluded: "${b.pattern}" — ${b.nothingMatched ? `nothing matched; check the pattern${b.hint ?? ""}` : `${b.files} file(s) in ${b.paths} path(s)`}`)
                  .join("")
              : "")
          : "";
        // Next steps, only when the counts above show they would change something
        // (consumer feedback on 0.11.0 — see index-hints.ts).
        const hints =
          callResolutionHint(s.code, Boolean(s.scip)) +
          knowledgeNamingHint(s.knowledge, s.code.implements, clusters.length > 0);
        // What --incremental did (XSPEC-508 R6): the line that says how many files were really parsed.
        const inc = s.incremental;
        const incLine = inc
          ? inc.mode === "full"
            ? `\nincremental: indexed in full — ${inc.reason}; ${inc.reparsed} file(s) parsed, state saved for the next run`
            : `\nincremental: ${inc.reparsed} file(s) parsed (${inc.changed} changed, ${inc.added} new), ${inc.reused} reused unchanged, ${inc.removed} removed; ` +
              `graph updated: ${inc.nodesRemoved} node(s) and ${inc.edgesRemoved} edge(s) removed, ${inc.nodesAdded} node(s) added, ${inc.edgesWritten} edge(s) written` +
              (inc.changedFrom !== undefined ? ` (changed files from git diff ${inc.changedFrom})` : "") +
              (inc.stateWrittenByNewerEgr !== undefined ? ` — the remembered facts were written by egr ${inc.stateWrittenByNewerEgr}, newer than this egr ${VERSION}; carried on from them instead of parsing everything again` : "")
          : "";
        // Files of this root that are gone since its last index, and what was removed with them (dev-platform #507).
        const pr = s.pruned;
        const prunedLine = pr
          ? `\npruned: ${pr.files} file(s) this root held at its last index are gone (deleted, renamed or now excluded); ${pr.nodes} node(s) of them removed from the graph`
          : "";
        // What the files that stay no longer hold (dev-platform #509).
        const pf = s.prunedInFiles;
        const prunedInFilesLine = pf
          ? `\npruned in files that remain: ${pf.nodes} node(s) and ${pf.edges} edge(s) tree-sitter wrote and those files no longer hold (a deleted function or class, a call, import or implements no longer made)`
          : "";
        const kp = s.knowledge?.pruned;
        const knowledgePruned = kp
          ? `\nknowledge: ${kp.specs} spec(s) and ${kp.decisions} decision(s) whose document is gone were removed` +
            (kp.demoted > 0 ? ` (${kp.demoted} kept as a stub: code or another directory's document still points at it)` : "")
          : "";
        // Roots that share a relative path (XSPEC-508 R6): the second one's files carry a root-qualified id.
        const rq = s.rootQualifiedIds;
        const rootIdsLine = rq
          ? `\nids: ${rq.files} file(s) of this root share a relative path with another root of the graph and got root-qualified ids ` +
            `(${rq.examples.map((e) => `${e.path} -> ${e.id}`).join(", ")}${rq.files > rq.examples.length ? ", …" : ""}); the other root keeps the plain path`
          : "";
        const sn = s.sharedNodes;
        const sharedLine = sn
          ? `\nWARNING: ${sn.count} node(s) of this root (e.g. ${sn.examples[0]!.id}) are also held by another root (${sn.examples[0]!.otherRoot}) of this graph: ` +
            `an older egr wrote ONE node for the same relative path of both roots, so their functions and call edges are mixed. ` +
            `Rebuild the graph once (egr index <dir> --clean, or index-all.sh --clean) to separate them.`
          : "";
        return `code: ${s.code.files} files, ${s.code.functions} functions, ${s.code.classes} classes, ${s.code.calls} calls, ${s.code.implements} implements (ambiguous ${s.code.ambiguous}, unresolved ${s.code.unresolved})${k}${knowledgePruned}${kConflicts}${kReplaced}${kWarning}${scip}${parse}${incLine}${prunedLine}${prunedInFilesLine}${rootIdsLine}${sharedLine}${skipped}${skippedUnrecognized}${symlinked}${worktrees}${unreadable}${excludedLine}${unindexed}${hints}`;
      });
      break;
    }
    case "callers":
    case "callees": {
      if (!a1) throw new Error(`${cmd} requires a <symbol>`);
      const depth = num(values.depth, 1);
      // A name several functions share is answered with the definitions it combines (XSPEC-514 R1);
      // a --file with no such definition throws here (exit 1) instead of printing "(none)".
      const ans = cmd === "callers" ? await cmdCallersAnswer(conn, a1, depth, values.file) : await cmdCalleesAnswer(conn, a1, depth, values.file);
      const rows = ans.rows;
      // EGR-SPEC-002: only on request, so that without the flag not a byte of the output changes.
      if (values["text-check"] && cmd !== "callers") throw new Error("--text-check is an option of callers only");
      const text = values["text-check"]
        ? await textCheck(conn, readManifest(manifestPathForDb(resolveDbPath(loc))), ans.symbol, new Set(rows.map((r) => r.id)))
        : undefined;
      // Coarse index-health note (R2): warn a human reader when blindspot files
      // sit near this result — most pointed for `callers` ("nothing calls X,
      // safe to delete" is wrong if X's caller lives in an unparsed file). The
      // anchor includes X's OWN definition file(s) so an EMPTY result (the
      // highest-risk answer) still gets the check; with --file it is that file.
      const anchor = [...(ans.file !== undefined ? [ans.file] : ans.definitions.map((d) => d.file)), ...rows.map((r) => r.file)];
      const health = readIndexHealth(manifestPathForDb(resolveDbPath(loc)), anchor);
      // With a near name in place of the asked one, everything after the first line is about that name.
      const shown = ans.substituted ? ans.symbol : a1;
      const scopeNote = describeDefinitionScope(ans, shown);
      // The same for call sites of the name that the index could not link: a short list, or "(none)", is not all of them.
      const unlinked = cmd === "callers" ? unlinkedCallsNote(readManifest(manifestPathForDb(resolveDbPath(loc))), ans.symbol) : "";
      // --json stays the bare array it has always been, except for a near name and --text-check: scripts parse it (this repo's own
      // release verifier does), and an array cannot carry a statement about itself. So an answer that
      // combines several definitions says so on stderr, in the words of the text output, where a person
      // or an agent reading the terminal sees it and `JSON.parse(stdout)` is untouched. A caller that
      // needs the definitions as data gets them from the MCP tool `call_chain` (`definitions`,
      // `mergedDefinitions`). What is wrong with the index goes to stderr too
      // (`warnJsonHealth`); `egr blindspots` is where a program gets it as data.
      if (values.json && ans.note) process.stderr.write(`egr: ${ans.note}\n`);
      if (values.json && ans.mergedDefinitions > 1) process.stderr.write(`egr: ${scopeNote}\n`);
      if (values.json && unlinked) process.stderr.write(`egr: ${unlinked}\n`);
      warnJsonHealth(values.json, health);
      // A near name is never a bare array: whoever reads the data must see which name it is about.
      const data = ans.substituted
        ? { requestedSymbol: ans.requestedSymbol, symbol: ans.symbol, graph: rows, ...(text ? { textCheck: text } : {}) }
        : text
          ? { graph: rows, textCheck: text }
          : rows;
      // What the answer is for comes first; a note that only qualifies it comes under the header.
      const first = ans.substituted ? `${ans.note}\n` : "";
      const under = !ans.substituted && ans.note ? `  ${ans.note}\n` : "";
      out(data, values.json, () => `${first}${cmd}(${shown}):\n${under}${scopeNote ? `  ${scopeNote}\n` : ""}${fmtNodes(rows)}${unlinked ? `\n  ${unlinked}` : ""}${healthNote(health)}${text ? `\n${formatTextCheck(text)}` : ""}`);
      break;
    }
    case "implementers": {
      if (!a1) throw new Error("implementers requires a <spec-id>");
      // An id the graph has never seen throws inside cmdImplementers (exit 1); what is
      // left here is a spec that IS in the graph, with or without implementers.
      const r = await cmdImplementers(conn, a1);
      const health = readIndexHealth(manifestPathForDb(resolveDbPath(loc)), r.modules.map((m) => m.module));
      warnJsonHealth(values.json, health);
      out(r, values.json, (d) => {
        const res = d as Awaited<ReturnType<typeof cmdImplementers>>;
        const provenance =
          res.origin === "referenced"
            ? "  ⚠ this id is only referenced by another document — no spec document and no code declares it"
            : res.origin === "annotated"
              ? "  ⚠ known only from a code annotation — its document has not been indexed (run `egr index <dir> --docs`)"
              : "";
        const head = `implementers(${res.spec})${res.title ? ` — ${res.title}` : ""}:`;
        const body = res.modules.length
          ? res.modules.map((m) => `  ${m.module}${m.functions.length ? ` (${m.functions.join(", ")})` : ""}`).join("\n")
          : "  (none — this spec is in the graph; no file declares it implements it)";
        return `${head}\n${provenance ? provenance + "\n" : ""}${body}${healthNote(health)}`;
      });
      break;
    }
    case "implemented-by": {
      if (!a1) throw new Error("implemented-by requires a <module-path>");
      // Module ids are always '/'-separated (walkFiles/collectExtraction
      // normalize at indexing time — XSPEC-333 R3 follow-up); normalize a
      // user-typed <module-path> the same way so `implemented-by src\foo.ts`
      // still matches on a Windows shell where that's the natural way to
      // type a path.
      // No module / an ambiguous path throws inside cmdImplementedSpecs (exit 1).
      const r = await cmdImplementedSpecs(conn, toPosixPath(a1));
      const health = readIndexHealth(manifestPathForDb(resolveDbPath(loc)), [r.module]);
      warnJsonHealth(values.json, health);
      out(r, values.json, (d) => {
        const res = d as Awaited<ReturnType<typeof cmdImplementedSpecs>>;
        const via = res.resolvedFrom ? ` (resolved from ${res.resolvedFrom})` : "";
        const body = res.specs.length
          ? res.specs.map((s) => `  ${s.id}${s.title ? ` — ${s.title}` : ""}`).join("\n")
          : "  (none — this module is indexed but declares no spec)";
        return `implemented-by(${res.module})${via}:\n${body}${healthNote(health)}`;
      });
      break;
    }
    case "impact": {
      if (!a1) throw new Error("impact requires a <spec-id>");
      const r = await cmdImpact(conn, a1, num(values["max-hops"], 3));
      out(r, values.json, (d) => {
        const res = d as Awaited<ReturnType<typeof cmdImpact>>;
        return `impact(${res.nodeId}):\n${res.decisions.length ? res.decisions.map((x) => `  ${x.id} [${x.via}] ${x.title}`).join("\n") : "  (none)"}`;
      });
      break;
    }
    case "feedback": {
      if (!a1 || !a2) throw new Error("feedback requires <type> <node-id>");
      const label = values.label ? asConfidenceLabel(String(values.label), "feedback --label") : "Function";
      const source = values.source === undefined ? undefined : String(values.source);
      const r = await cmdFeedback(conn, a1, a2, label, undefined, source);
      // A node that is not there throws inside cmdFeedback (exit 1).
      out(r, values.json, (d) => formatFeedback(d as ConfidenceUpdate, source));
      break;
    }
    case "top": {
      if (!a1) throw new Error("top requires a <label> (Function|Spec|Decision|Doc)");
      const rows = await cmdTop(conn, asConfidenceLabel(a1, "top"), num(values.limit, 10));
      out(rows, values.json, (d) => `top ${a1}:\n${fmtNodes(d as Array<{ name: string; confidence: number }>)}`);
      break;
    }
    case "god-nodes": {
      const rows = await cmdGodNodes(conn, num(values.limit, 10));
      out(rows, values.json, (d) => `god-nodes:\n${fmtNodes(d as Array<{ name: string; label: string; rank: number; noise?: string }>)}`);
      break;
    }
    case "communities": {
      // --limit counts communities (the N largest, whole), not rows — see limitCommunities.
      // Checked before the graph is queried so a bad value costs nothing.
      if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) {
        throw new Error(`communities --limit must be a positive whole number (got "${values.limit}")`);
      }
      const all = await cmdCommunities(conn);
      const report = shapeCommunities(all, {
        limit: values.limit !== undefined ? Number(values.limit) : undefined,
        includeUnclustered: values["include-unclustered"],
      });
      out(report, values.json, (d) => {
        const r = d as CommunitiesReport;
        const cut =
          r.shownCommunities < r.communityCount
            ? `\n(showing the ${r.shownCommunities} largest of ${r.communityCount} communities; --limit counts communities, not rows)`
            : "";
        // Said whether or not any were listed: "not listed" must not read as "there are none".
        const u = r.unclustered;
        const unclustered = `\nunclustered: ${u.count} function(s) have no CALLS edge and belong to no community${
          u.count === 0 ? "" : u.listed ? " (listed above)" : " (not listed; --include-unclustered lists them)"
        }`;
        return `communities:\n${fmtNodes(r.communities)}${cut}${unclustered}`;
      });
      break;
    }
    case "related": {
      if (!a1) throw new Error("related requires a <node-id>");
      const rows = await cmdRelated(conn, a1, num(values.depth, 2), num(values.limit, 10));
      out(rows, values.json, (d) => `related(${a1}):\n${fmtNodes(d as Array<{ name: string; label: string; rank: number }>)}`);
      break;
    }
    case "explore": {
      // The topic is everything after the command, so an unquoted sentence works too.
      const topic = positionals.slice(1).join(" ").trim();
      if (!topic) throw new Error('explore requires a <topic> (a sentence or a few words, for example: egr explore "how does it route requests")');
      const posInt = (flag: string, v: string | undefined, d: number): number => {
        if (v === undefined) return d;
        if (!/^[1-9][0-9]*$/.test(v)) throw new Error(`${flag} must be a positive integer (got "${v}")`);
        return Number(v);
      };
      const limit = posInt("--limit", values.limit, DEFAULT_EXPLORE_LIMIT);
      const maxChars = posInt("--max-chars", values["max-chars"], DEFAULT_EXPLORE_MAX_CHARS);
      // The size limit is checked against what is printed: the JSON for --json, the text otherwise, plus the final newline.
      const measure = values.json
        ? (r: Parameters<typeof formatExplore>[0]) => JSON.stringify(r, null, 2).length + 1
        : (r: Parameters<typeof formatExplore>[0]) => formatExplore(r).length + 1;
      const r = await explore(conn, { topic, path: values.path, limit, maxChars, includeTests: values["include-tests"] === true, includeTestsFlag: "`--include-tests`", manifestPath: manifestPathForDb(resolveDbPath(loc)), measure });
      out(r, values.json, (d) => formatExplore(d as typeof r));
      break;
    }
    case "diagram": {
      if (a1 !== undefined) throw new Error(`diagram takes no argument (got "${a1}"); to limit it to a directory use --path <dir>`);
      if (values.depth !== undefined && !/^[1-9][0-9]*$/.test(values.depth)) throw new Error(`--depth must be a positive integer (got "${values.depth}")`);
      const manifestPath = manifestPathForDb(resolveDbPath(loc));
      const r = await cmdDiagram(conn, { manifestPath, depth: num(values.depth, DEFAULT_DIAGRAM_DEPTH), path: values.path, includeTests: values["include-tests"] === true });
      const { warnings, ...data } = r;
      out(data, values.json, () => formatDiagram(r));
      // stdout is the picture, so what is wrong with the index goes to stderr with and without --json
      warnJsonHealth(true, readIndexHealth(manifestPath, [...new Set(r.edges.flatMap((e) => e.basis.flatMap((b) => [b.callerFile, b.calleeFile])))]));
      for (const w of warnings) process.stderr.write(`egr: diagram: ${w}\n`);
      break;
    }
    case "diff-impact": {
      if (!a1) throw new Error("diff-impact requires a <git-ref> (a branch, tag or commit to compare the working tree with, for example: egr diff-impact origin/main)");
      const r = await cmdDiffImpact(conn, a1, manifestPathForDb(resolveDbPath(loc)));
      out(r, values.json, (d) => formatDiffImpact(d as typeof r));
      // An answer that could not cover every changed file is not a pass: the report is printed in full above, stderr says
      // which files and what to run (also under --json, whose stdout is the JSON alone), and the exit status is 1.
      if (r.status === "incomplete") {
        exitCode = 1;
        for (const n of r.notAnalysed) process.stderr.write(`egr: diff-impact: INCOMPLETE — ${n.file} [${n.reason}]: ${n.detail} (exit 1)\n`);
      }
      break;
    }
    case "anchor": {
      if (!a1) throw new Error("anchor requires a <path> (a file or a directory under an indexed root)");
      if (values.direction !== undefined && values.direction !== "both" && values.direction !== "called-by") {
        throw new Error(`--direction must be "both" or "called-by" (got "${values.direction}")`);
      }
      const manifestPath = manifestPathForDb(resolveDbPath(loc));
      const r = await cmdAnchor(conn, { path: a1, manifestPath, manifest: readManifest(manifestPath), direction: values.direction as Direction | undefined, dryRun: values["dry-run"] });
      out(r, values.json, (d) => formatAnchor(d as typeof r));
      break;
    }
    case "affected-tests": {
      if (!a1) throw new Error("affected-tests requires a <git-ref> (a branch, tag or commit to compare the working tree with, for example: egr affected-tests origin/main)");
      let depth: number | undefined;
      if (values.depth !== undefined) {
        if (!/^[1-9][0-9]*$/.test(values.depth) || Number(values.depth) > MAX_AFFECTED_DEPTH) {
          throw new Error(`--depth must be an integer from 1 to ${MAX_AFFECTED_DEPTH} (got "${values.depth}")`);
        }
        depth = Number(values.depth);
      }
      const r = await cmdAffectedTests(conn, a1, resolveDbPath(loc), depth);
      if (values.list) {
        // The CI form: paths only, or exactly ALL. What made it ALL goes to stderr, so stdout stays comparable.
        const text = formatAffectedTestsList(r);
        if (text !== "") process.stdout.write(text + "\n");
        affectedList.listWritten = true;
        for (const x of r.reasons) process.stderr.write(`egr: affected-tests: narrowed: false — ${x.detail}\n`);
      } else out(r, values.json, (d) => formatAffectedTests(d as typeof r));
      // A file edited after the index is diff-impact's refusal: the report above says "run everything", and the exit
      // status says the index must be brought up to date before the answer can narrow anything.
      if (r.stale.length > 0) {
        exitCode = 1;
        for (const f of r.stale) process.stderr.write(`egr: affected-tests: INCOMPLETE — ${f} [stale]: edited after the graph was indexed; run "egr index <dir> --incremental" and ask again (exit 1)\n`);
      }
      break;
    }
    case "refs": {
      if (a1 !== "check") throw new Error(`unknown refs subcommand: ${a1 ?? "(none)"} — only "refs check <path...>" is supported`);
      const paths = positionals.slice(2);
      if (paths.length === 0) throw new Error("refs check requires at least one <path>");
      const r = await cmdRefsCheck(conn, paths);
      out(r, values.json, (d) => {
        const res = d as RefCheckResult;
        // First line of the report, not a footnote: a reader who sees only the list must not take it for a complete one.
        const incomplete = (res.incompleteReasons ?? []).map((why) => `refs check: INCOMPLETE — ${why}\n`).join("");
        if (res.items.length === 0) {
          return `${incomplete}refs check: no references found in ${res.filesScanned.length} file(s)`;
        }
        const counts = res.items.reduce<Record<string, number>>((acc, it) => {
          acc[it.status] = (acc[it.status] ?? 0) + 1;
          return acc;
        }, {});
        const summary = Object.entries(counts)
          .map(([k, v]) => `${k} ${v}`)
          .join(", ");
        const lines = res.items.map((it) => {
          const extra =
            it.status === "moved"
              ? ` → ${it.location}`
              : it.status === "present" && it.location
                ? ` (${it.location})`
                : it.candidates
                  ? ` [candidates: ${it.candidates.join(", ")}]`
                  : it.reason
                    ? ` — ${it.reason}`
                    : "";
          return `  [${it.status}] ${it.kind} \`${it.raw}\` (${it.sourceFile}:${it.sourceLine})${extra}`;
        });
        return `${incomplete}refs check: ${res.items.length} reference(s) in ${res.filesScanned.length} file(s) (${summary}):\n${lines.join("\n")}`;
      });
      // A result built on a list that could not be read is not a verdict (the same rule as `missing` above, from the
      // other side): the report is printed in full, stderr says what is unknown (also under --json, whose stdout is
      // the JSON alone) and the exit status refuses to call it a pass.
      if (r.incompleteReasons && r.incompleteReasons.length > 0) {
        exitCode = 1;
        for (const reason of r.incompleteReasons) {
          process.stderr.write(`egr: refs check: INCOMPLETE — ${reason}; the result may be wrong, not just partial (exit 1)\n`);
        }
      }
      // A `missing` reference is a finding a script must be able to stop on
      // (XSPEC-476 R4): the report is printed in full above, and the exit status
      // carries the verdict. `unresolvable` is "cannot tell" and does not fail.
      const missingCount = r.items.filter((it) => it.status === "missing").length;
      if (missingCount > 0) {
        exitCode = 1;
        process.stderr.write(`egr: refs check: ${missingCount} reference(s) are missing (exit 1) — the list is above\n`);
      }
      break;
    }
    default:
      throw new Error(`unknown command: ${cmd}\n\n${HELP}`);
  }
  // A command that opened the graph for writing has not proven it could write
  // until something is committed. Several of them (`related` on a seed with
  // no neighbours, `god-nodes` on an empty graph) finish without touching the
  // file, so a lock refusal could surface only in the engine's own exit
  // output — printed, with exit status 0 (XSPEC-457 R2, reported on Windows).
  // CHECKPOINT forces the engine to take and use the write lock now, turning
  // that case into an error; it also folds the write-ahead log into the
  // database file, so the next open (an MCP query, which now opens per call)
  // does not replay it — measured 245 ms vs 49 ms per query on a 4 MB log.
  //
  // A CHECKPOINT that fails for any other reason (disk full) comes after the command did its
  // work and printed its result: it is a warning, not a failure (see `checkpointOrWarn`).
  await checkpointOrWarn(conn);
  // Do not await conn.close() (ryugraph+tree-sitter teardown caveat). Do wait for stdout/stderr: a pipe takes ~64 KiB at once and
  // `process.exit` drops the rest of a larger answer (flush-output.ts).
  await exitAfterFlush(exitCode);
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return Buffer.concat(chunks).toString("utf8");
}

main().catch((err) => {
  // A hook never reports a failure to the assistant that runs it (see `hookMode`): exit 0, nothing printed.
  if (hookMode) return void exitAfterFlush(0);
  // Fail toward running everything: a CI script that compares stdout with ALL must not read an error as "run nothing".
  if (affectedList.listMode && !affectedList.listWritten) process.stdout.write("ALL\n");
  process.stderr.write(`egr: ${err instanceof Error ? err.message : String(err)}\n`);
  // The engine's own text ("Could not set lock on file") does not say who holds
  // it or what to do. Another process has the graph open for writing — an
  // `egr` command still running, or `egr serve`. An MCP server no longer holds
  // it between queries (XSPEC-457 R1).
  if (isLockContention(err)) {
    process.stderr.write(
      "egr: another process has this graph open for writing (an egr command that has not finished, or `egr serve`). " +
        "Wait for it to finish and retry; an `egr mcp` server does not hold the graph between queries.\n",
    );
  }
  // What the command had written before it failed still belongs in graph.db, not only in the log.
  // Best effort and silent: the failure being reported is the one above, and if the graph is locked
  // by another process this cannot take the lock either.
  const writer = openedForWriting;
  const folded = writer ? checkpointOrWarn(writer, () => undefined).catch(() => undefined) : Promise.resolve();
  void folded.finally(() => void exitAfterFlush(1));
});
