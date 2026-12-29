# Engine dependencies

EngramGraph stores its graph in an embedded graph database, today **ryugraph** (`@asiaostrich/ryugraph`, a security
repack of ryugraph 25.9.1, which is a Kuzu fork). The engine may be replaced one day (the candidate that was measured
is LadybugDB). This page lists every place where egr was written against **measured engine behaviour** rather than
against a documented interface, so that a replacement starts from a list, not from a grep.

It is a contributor document. Three checks keep it honest:

| Check | What it enforces | Where |
|---|---|---|
| `npm run check:engine-seam` | only the engine layer (section 1) references the engine package | `scripts/check-engine-seam.mjs`, run in CI |
| `test/engine-contract.test.ts` | the engine behaviours in section 2 still hold, measured on the real engine | `npm test` |
| `test/engine-dependencies-doc.test.ts` | every row of section 2 still points at a line that holds its anchor, and every source file that names the engine is listed here | `npm test` |

**When you add code that depends on how the engine behaves** (an error text you match, a flag position, a file it
leaves on disk, a type it infers), add a row to section 2 in the same pull request, and, if the behaviour can be
measured, a test to `test/engine-contract.test.ts`.

## 1. The engine layer

Only these may name the engine package (`"ryugraph"`) in code. Everything else goes through them.

| Path | Role |
|---|---|
| `src/graph-db/` | loading, connections, locks, backup, migration, writes |
| `src/structural-memory/algo-extension.ts` | finds the ALGO extension file inside the engine package |

The engine's own type for a parameter or a row value is `EngineValue` in `src/graph-db/types.ts`; the rest of the
code, including `clients/node-sdk`, uses that name. (Before XSPEC-549 R5 four files imported `RyuValue` directly;
LadybugDB calls it `LbugValue`.) The list of files above is `CONFIG.allowed` in `scripts/check-engine-seam.mjs`; change
both together.

## 2. Inventory

`Where` is `file:line` at the time of writing; `Anchor` is text that must be on (or within 50 lines of) that line.
`Re-verify` names the contract test (tag in square brackets, in `test/engine-contract.test.ts`) or the existing test or
manual step that tells you whether the behaviour still holds on a new engine. `LadybugDB 0.23.1` is what we measured on 2026-12-07 (`@ladybugdb/core@0.23.1`, egr's full test suite on Linux x64 and arm64);
every entry is an observation you can re-run, not a verdict on that project, and may change in later versions. "not measured" means exactly that.

### Loading and platform

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 1 | `src/graph-db/native.ts:39` | `typeof import("ryugraph")` | the package name `ryugraph` (an npm alias in `package.json`) exports `Database`, `Connection`, and the types egr uses | `npm run typecheck`; to swap, change the alias in `package.json:77` | the type `RyuValue` is called `LbugValue`: 4 files did not compile until renamed (now one line, `types.ts:17`) |
| 2 | `src/graph-db/native.ts:126` | `createRequire(import.meta.url)("ryugraph")` | the module is loadable with CommonJS `require` (egr is ESM), lazily, so `egr --help` works on a machine where the native binary cannot load | `test/native-load-error.test.ts` | loads, but needs OpenSSL 3 on the machine (`libssl.so.3`, `libssl.3.dylib`): without it the module does not load (clean macOS, `node:22-bookworm-slim`) |
| 3 | `src/graph-db/native.ts:136` | `"ryujs.node"` | the native binary is `ryujs.node` in the package root and its CPU architecture can be read from the ELF header (to tell an x86-64 binary shipped under an arm64 name) | `test/native-load-error.test.ts` | the file is `lbugjs.node` |
| 4 | `src/graph-db/native.ts:37` | `REQUIRED_GLIBC = "2.38"` | the highest `GLIBC_` symbol the engine's Linux binaries need, measured on `prebuilt/ryujs-linux-*.node` | `test/native-load-error.test.ts` re-measures against the installed binaries | needs glibc 2.34, plus libssl3 |
| 5 | `src/mcp/installed-version.ts:99` | `ryujs.node` | on Windows a running `egr-mcp` keeps `ryujs.node` open, so npm cannot delete the old directory on upgrade (`preinstall.js:127` handles the install side) | `test/issue26-upgrade-leftover.test.ts`, `test/preinstall.test.ts`; Windows only | not measured (upstream #1708 reports a missing delay-load hook on Windows) |
| 6 | `language-support.js:259` | `package: "ryugraph"` | the engine's list of prebuilt platforms (`prebuilt/ryujs-<platform>-<arch>.node`) | `test/language-support.test.ts` | not measured |
| 7 | `package.json:77` | `"ryugraph": "npm:@asiaostrich/ryugraph@` | the alias is the switch point; `allowScripts` (`package.json:104`) and the CI step "ryugraph alias must be published" (`.github/workflows/ci.yml:29`) name the package | `test/ryugraph-security-fork.test.ts` (expected to go red on a swap, by design) | a swap is `ryugraph@npm:@ladybugdb/core@<v>` |

### Connections, locks and concurrency

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 8 | `src/graph-db/connection.ts:57` | `new ryu.Database(enginePath(dbPath, this.platform), undefined, undefined, readOnly)` | the read-only flag is the **4th positional** argument of `Database` | [engine-readonly-fourth-arg] | not measured |
| 9 | `src/graph-db/connection.ts:126` | `this.conn.prepare(cypher)` | `prepare` + `execute(prepared, params)` for parameterised statements; `query` returns one result or an array (multi-statement); `getAll()` and `close()` on each result | every contract test (helper `rows`) | not measured |
| 10 | `src/graph-db/connection.ts:148` | `r.close()` | each `QueryResult` holds native cursor resources that GC does not free in a bounded way, so egr closes every one | not contract-testable (a resource budget); suite-wide | not measured |
| 11 | `src/graph-db/connection.ts:41` | `private tail` | two statements in flight on one connection crash or hang the process (about 1 in 20 runs, measured on Linux, XSPEC-476), so egr queues them | `test/xspec476-refs-hang.test.ts` | not measured |
| 12 | `src/graph-db/open-error.ts:21` | `could not set lock` | the refusal when another process holds the file has this text (also `lock on file`, and `being used by another process` on Windows), and a **read-only** open is refused too, not only a writer | [engine-lock-ro-refused], [engine-lock-rw-refused] | a read-only open succeeds even while a writer holds the file, and can read empty content mid-write. egr's guarantee "locked means an error, never an empty answer" (XSPEC-374, 457, 541, 542) would need egr's own cross-process lock |
| 13 | `src/graph-db/lease.ts:108` | `RETURN 1 AS ok` | opening does not take the lock; the refusal arrives at the first query (and again at `close()`), so the lease runs one query to move it inside the retry loop | [engine-lock-at-first-query] | not measured (read-only opens are not refused at all) |
| 14 | `src/graph-db/lease.ts:208` | `if (!isLockContention(err)) throw err;` | the lock is released when the holder closes its handles and **stays alive** (`GraphLease.release`, the MCP server), when it ends with `process.exit()` without closing (how `egr` ends), and when it is killed, so retrying for a few seconds is enough. A read-only holder blocks a writer until it closes | [engine-lock-released-on-close], [engine-lock-reader-released-on-close], [engine-lock-released-on-exit], [engine-lock-released-on-kill] | not measured |
| 15 | `src/graph-db/checkpoint.ts:42` | `if (isLockContention(err)) throw err;` | `CHECKPOINT` is the first statement that needs the write lock, so a command that wrote nothing still gets the refusal there | `test/graph-data-reaches-main-file.test.ts`; also [engine-lock-rw-refused] | not measured |
| 16 | `src/cli/index.ts:1587` | `isLockContention(err)` | the engine's text is turned into advice ("another process has this graph open for writing") | `test/cli-exit-codes.test.ts` (a real lock holder) | 8 of its cases do not pass on LadybugDB because the read is served |
| 17 | `src/cli/watch.ts:348` | `isLockContention(stderr)` | the child `egr index` prints the engine's refusal on stderr and `egr watch` recognises it there | `test/egr-watch.test.ts` | not measured |
| 18 | `src/graph-db/lease.ts:132` | `private refs = 0` | every open of the engine reserves a very large address range (`Mmap for size 8796093022208 failed` with 8 overlapping opens in one process), so overlapping callers share one open | `test/mcp-releases-graph.test.ts`, `scripts/mcp-concurrency-verify.mjs`; not in the contract (it would risk the test process) | not measured |

### Files the engine leaves on disk, and exiting

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 19 | `src/graph-db/backup.ts:156` | `copyDbPath(dbPath, target)` | the database is one regular file at the configured path (the code also copes with a directory) | [engine-exit-checkpoint] | databases are not interchangeable: a ryugraph file is "not a valid Lbug database file" and the reverse, so a swap means every user re-indexes |
| 20 | `src/graph-db/backup.ts:158` | `${dbPath}.wal` | the write-ahead log is the sidecar `<db>.wal`; `cmdGc` (`src/cli/run.ts:1393`) removes it and `egr watch` ignores it (`src/cli/watch.ts:149`) | [engine-exit-wal] | not measured |
| 21 | `src/cli/index.ts:1566` | `Do not await conn.close()` | a process that wrote and then ends with `process.exit()` without closing loses nothing: the data is in the `.wal` and the next open replays it | [engine-exit-wal] | `kill -9` mid-index gave the same result on both engines (uncommitted work dropped, graph reopens) |
| 22 | `src/graph-db/checkpoint.ts:40` | `CHECKPOINT;` | the statement exists, folds the `.wal` into the main file and removes the sidecar | [engine-exit-checkpoint] | not measured |
| 23 | `src/graph-db/schema-migration.ts:600` | `await conn.execute("CHECKPOINT")` | same; the pre-migration backup copies the file, so it must be flushed first | [engine-exit-checkpoint] | not measured |
| 24 | `src/graph-db/schema-migration.ts:625` | `if (reopen)` | on **Windows** the engine's lock is a byte-range lock, so reading the database file while it is open fails (`EBUSY`); the connection is closed first | `test/migration-backup-closes-connection.test.ts`; Windows only, not reproducible on macOS or Linux | not measured |
| 25 | `src/cli/flush-output.ts:10` | `does not await` | ending without `await conn.close()` because the engine's teardown can hang when `tree-sitter` is loaded in the same process | `test/cli-exit-codes.test.ts`; **not in the contract** (it needs tree-sitter loaded) | not measured |

### Cypher dialect and the error texts egr parses

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 26 | `src/graph-db/schema.ts:33` | `CREATE NODE TABLE Function(` | DDL form `CREATE NODE TABLE T(col TYPE, ..., PRIMARY KEY(id))`, `CREATE REL TABLE R(FROM A TO B, ...)`, types `STRING`, `INT64`, `DOUBLE` | every contract test (the helpers create tables this way) | the whole suite ran; no Cypher differences found outside ALGO and locks |
| 27 | `src/graph-db/schema.ts:199` | `isAlreadyExistsError(err)` | a duplicate `CREATE ... TABLE` fails with `already exists`; `initSchema` relies on it to be idempotent. The same text is read for a repeated `PROJECT_GRAPH` (`src/structural-memory/query.ts:239`) | [engine-ddl-error-texts] | not measured |
| 28 | `src/graph-db/schema-migration.ts:338` | `CALL table_info('` | `CALL table_info('T') RETURN *` yields rows with a `name` column; a missing table says `does not exist` (`:342`) | [engine-ddl-error-texts] | not measured |
| 29 | `src/graph-db/schema-migration.ts:663` | `ADD IF NOT EXISTS` | `ALTER TABLE T ADD IF NOT EXISTS col TYPE DEFAULT NULL` is accepted and is a no-op the second time | [engine-ddl-error-texts] | not measured |
| 30 | `src/cli/run.ts:302` | `binder exception` | a reference to a column that does not exist is a "Binder exception" naming the column | [engine-ddl-error-texts] | not measured |
| 31 | `src/cli/diff-impact.ts:446` | `Cannot find property` | the same failure reads `Cannot find property <name>` (or `does not have property`) | [engine-ddl-error-texts] | not measured |
| 32 | `src/graph-db/schema.ts:216` | `DETACH DELETE` | `MATCH (n:L) DETACH DELETE n` clears a table; `UNWIND ... MERGE`, `MATCH ... CREATE` and `count(*)` are used throughout | the suite | not measured |
| 33 | `src/structural-memory/query.ts:402` | `async function linksAround` | a query that starts from a list of ids without naming the node table (`MATCH (n) WHERE n.id IN $ids` over several node tables, or the same with a relationship) returns rows of **other** nodes, not the same each time; so `related` names the node table at both ends of every link query. `IN` also takes time in proportion to the list times the table, so a list longer than `MAX_IDS_IN_QUERY` is not sent. `CALL show_tables() RETURN name, type` lists the tables a graph has | `test/structural-memory.test.ts` (not in the contract) | not measured |

### Batched writes

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 34 | `src/graph-db/writer.ts:330` | `UNWIND $rows AS r MERGE` | a list of maps as one parameter, written with one `UNWIND ... MERGE ... SET` statement per chunk | [engine-unwind-same-types], [engine-unwind-same-key-order] | not measured |
| 35 | `src/graph-db/writer.ts:208` | `function typeTag` | `UNWIND` takes the element type from the **first** row: a list that starts with an integer stores a later `0.5` as INT64 and reads back garbage, silently. So rows are grouped by value type. An integer group written into a `DOUBLE` column is fine | [engine-unwind-first-row-type] (characterization), [engine-unwind-same-types] | not measured |
| 36 | `src/graph-db/writer.ts:228` | `function boundProps` | the fields of the maps in an `UNWIND` list are read **by position**, not by name: a row that lists its keys in another order lands in the wrong columns, silently. So every row of a group is bound in the group's key order | [engine-unwind-struct-by-position] (characterization), [engine-unwind-same-key-order] | not measured |

### ALGO extension (`god-nodes`, `communities`)

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 37 | `src/structural-memory/algo-extension.ts:47` | `ALGO_HOST_PACKAGE = "ryugraph"` | the extension file ships **inside the engine package** at `extensions/<platform>-<arch>/libalgo.ryu_extension` (`:88`, `:49`). This layout is a property of the AsiaOstrich repack (`25.9.1-asiaostrich.4`), not of upstream ryugraph | [engine-algo-from-package]; `test/algo-in-ryugraph.test.ts`, `test/algo-extension-bundled.test.ts` | absent (the 0.23.1 package unpacked on 2026-12-07 has no `extensions/` directory); the official extension does not load on Linux or macOS (missing `libnetworkit`, upstream #1190), and the extension built for ryugraph does not load in LadybugDB |
| 38 | `src/structural-memory/algo-extension.ts:32` | `ALGO_EXTENSION_VERSION = "25.9.0"` | the extension version equals the engine's own extension version (not its npm version); a mismatch fails to load | `test/algo-extension-bundled.test.ts` | not measured |
| 39 | `src/structural-memory/algo-extension.ts:98` | `LOAD EXTENSION` | `LOAD EXTENSION "<path>";` loads from any path; double-quoted, forward slashes (a backslash path is a parser error on Windows, a single-quoted path breaks on an apostrophe) | [engine-algo-from-package] | not measured |
| 40 | `src/structural-memory/algo-extension.ts:115` | `extension.ryugraph.io` | the download host used by `INSTALL ALGO`, and its cache directory `~/.ryu/extension/<version>/<platform>/algo/` (`:152`; platform directory names at `:200`) | `test/algo-download-failfast.test.ts` | not measured |
| 41 | `src/structural-memory/query.ts:179` | `INSTALL ALGO;` | fallback when the package has no file: `INSTALL ALGO;` then `LOAD EXTENSION ALGO;` (`:192`) | `test/algo-download-failfast.test.ts` | not measured |
| 42 | `src/structural-memory/query.ts:214` | `forgetLoadedExtensionPath` | the engine writes `LOAD EXTENSION` with its absolute path into the WAL and replays it on every open; if the file moves, **every** command on that graph fails. So egr checkpoints right after the load (a read-only connection writes no such record) | `test/structural-memory.test.ts` (not in the contract) | not measured |
| 43 | `src/structural-memory/query.ts:237` | `CALL PROJECT_GRAPH` | `PROJECT_GRAPH(name, [nodeTables], [relTables])`, `page_rank(name, dampingFactor := x)` returning `node`, `rank` (`:314`), `louvain(name, ...)` returning `node`, `louvain_id` (`:352`), `label(node)`; a repeated projection says `already exists` | [engine-algo-from-package] | not measured |

### Release and CI tooling that names the engine

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 44 | `.github/workflows/ci.yml:57` | `cd node_modules/ryugraph/ryu-source` | CI builds the ALGO extension from the engine's bundled source and copies it to `~/.ryu/extension/25.9.0/linux_amd64/algo/`; `publish.yml:131` and `:235` do the same | the CI run itself | the 0.23.1 package unpacked on 2026-12-07 contains no source tree to build from |
| 45 | `scripts/algo-load-check.mjs:26` | `require("ryugraph")` | release scripts load the engine by name: `scripts/algo-load-check.mjs`, `scripts/mcp-concurrency-verify.mjs:59`, `scripts/windows-release-verify.mjs:160` (the `extensions/` layout), `scripts/algo-compat-check.mjs`, `scripts/algo-package.mjs` (legacy per-platform packages, `.github/workflows/algo-packages.yml`) | `test/algo-compat-check.test.ts`, `test/windows-release-verify.test.ts`, `test/algo-package-script.test.ts` | not measured |

### Opening the file

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 46 | `src/graph-db/connection.ts:53` | `db.init()` | `new Database` does not open the file and `Database.init()` does, so a failure to open arrives there, apart from any statement, and can be described | `test/open-error-non-ascii-path.test.ts` (`open-error-real-engine`: a real open that fails; `open-error-after-open`: a statement that fails afterwards) | not measured |
| 47 | `src/graph-db/open-error.ts:32` | `not a valid Ryu database file` | the engine's texts for a failure to open that is not about the path (damaged file, other storage version, WAL, shadow file, directory, buffer manager) and `Cannot open file ... - Error N:` on Windows; a failure with none of them, on Windows with a non-ASCII path, gets the advice about the path. The engine is given a path relative to the working directory where only that one is ASCII (`enginePath`): on Windows it refuses an absolute path with such characters; the relative one it makes absolute again and converts to the ANSI code page, so it opens when that code page has the characters | read the texts in the engine's source; `test/open-error-non-ascii-path.test.ts` supplies them and does not measure them. The relative path: `test/cli-exit-codes.test.ts` (`open-error-windows-real`, `open-error-windows-code-page`, Windows only) | not measured |
| 48 | `src/graph-db/writer.ts:404` | `function mergeEdgesHead` | with the keys in plain variables and one node matched at a time, both ends of the edges are found by a hash join; `MATCH (a {id: r.f}), (b {id: r.t})` is a cross product with the node table | [engine-edge-ends-join], [engine-edge-ends-cross] (characterization) | not measured |

### Feedback record

| # | Where | Anchor | Depends on | Re-verify | LadybugDB 0.23.1 |
|---|---|---|---|---|---|
| 49 | `src/sage/writer.ts:169` | `offset(id(n)) AS nodeRef` | the row position of a deleted node is not given to a later one, so a record kept for a node does not fit the node created again under the same id. If it were reused, the old record would apply to the new node when the scores also match; no score would be computed wrongly, but a source would start with more or less of its allowance used | [engine-offset-not-reused] | not measured |
| 50 | `src/sage/writer.ts:198` | `WITH n MERGE (l:FeedbackLedger` | one statement that changes a node and then merges another is applied whole or not at all, so the score and its record cannot come apart | [engine-set-merge-atomic] | not measured |

### Mentions that are not dependencies

These files name the engine only in a comment or a message and nothing breaks if the engine changes; they are listed
so the completeness check has an answer for them: `src/code-graph/grammars.d.ts` (a comment about native builds),
`clients/node-sdk/embedded.ts` (a comment), `src/cli/flush-output.ts` (see row 25), `src/graph-db/schema-migration.ts` and `src/graph-db/backup.ts` (comments
recording what was measured on ryugraph 25.9.1), `src/structural-memory/query.ts` (help text that names the engine and
its download host: rows 40 and 41).

## 3. Tests that assert the engine by name

On a swap these go red by design, because they assert the package, not a behaviour (on 2026-12-07 these were 10 of the 48 that did not pass on LadybugDB 0.23.1):
`test/ryugraph-security-fork.test.ts`, `test/native-load-error.test.ts`, `test/algo-extension-bundled.test.ts`,
`test/language-support.test.ts`. Rewrite them for the new engine rather than deleting them.

## 4. Running the contract against another engine

`test/engine-contract.test.ts` talks to the engine package directly. The package is `EGR_ENGINE_PACKAGE` (default
`ryugraph`). In this repository `ryugraph` is an npm alias, so there are two ways:

1. Point the alias at the other engine and run the file (this is also what a real swap looks like). Do it in a
   **throwaway copy of the repository** (not in a git worktree or clone that has the husky hooks set up), and skip
   lifecycle scripts, because `npm install` runs `prepare`, which sets up git hooks:
   `npm install --ignore-scripts --legacy-peer-deps --no-save ryugraph@npm:@ladybugdb/core@<version>` then
   `npx vitest run test/engine-contract.test.ts`. If the engine package has an install step of its own (ryugraph's
   `install.js` copies the prebuilt binary into place), run only that step by hand.
2. Install the other engine under its own name and set the variable:
   `EGR_ENGINE_PACKAGE=@ladybugdb/core npx vitest run test/engine-contract.test.ts` (a name that is not installed fails
   at load with "Cannot find module", checked on 2026-12-07).

The constants that differ between engines are in the block at the top of the file (`READ_ONLY_ARG`, `ALGO_FILE`).
Only `Database(path, bufferPool, compression, readOnly)` and `Connection` / `QueryResult` method names are assumed to
match; if the other engine renames them the first test fails at load, which is the answer. A red test is an itemised
difference: its tag points at the rows above. Tests marked "(characterization)" pin a quirk egr works around; if one of
them goes red the quirk is gone and the workaround can be reconsidered.

The contract was **not** run against LadybugDB when it was written (the machine that wrote it has no OpenSSL 3, which
LadybugDB's binary needs), so the "not measured" cells above are exactly the cells the first such run fills in.

## 5. What the contract does not cover

Each of these was measured once and is guarded elsewhere, or cannot be run safely inside a test process:

- two **writers** at once corrupting the graph (XSPEC-374): the test would have to corrupt a database on purpose;
  rows 12 and 14 cover the refusal that prevents it.
- the Windows byte-range lock and the `EBUSY` on reading an open database file (row 24), and the Windows file held open
  by `ryujs.node` (row 5): they cannot be reproduced on macOS or Linux.
- the engine's teardown hanging when `tree-sitter` is loaded (row 25), overlapping statements crashing a connection
  (row 11), and the address-space reservation per open (row 18): crashes and hangs, not assertions.
- the WAL record that a `LOAD EXTENSION` leaves behind (row 42): needs the whole structural-memory flow.
