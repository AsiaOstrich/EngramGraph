# EngramGraph CLI

> **Language:** English · [繁體中文](../locales/zh-TW/docs/CLI.md) · [简体中文](../locales/zh-CN/docs/CLI.md)

The `egr` CLI indexes a repository into the graph and queries it from the
shell or CI. It is a thin layer over the same tested functions the library and
MCP server use — zero LLM, deterministic.

```
egr <command> [args] [options]
```

## Graph DB location

Every command reads/writes one Kuzu database. Its path is resolved in this
priority order:

1. env `ENGRAM_DB` (a full path; highest), else
2. `--graph <name>` → `./.engram/<name>.db`, else
3. `--isolation git-branch` (or env `ENGRAM_ISOLATION=git-branch`) → a
   per-branch DB `<git-common-dir>/engram/<branch>.db`, else
4. the default single `./.engram/graph.db`.

The directory is created on demand and the schema is ensured on every open
(idempotent), so the first `index` works against an empty repo. See
[Branch / project isolation](#branch--project-isolation) below.

**Windows: a path with non-English characters.** Run egr from the project's own
folder and the default database opens, as long as the names of that folder and the
folders above it are in the language Windows uses for non-Unicode programs (the
system locale): a folder named in Traditional Chinese opens on a Traditional
Chinese Windows. For an MCP server, that folder is the one the server was started
from. This version may not be able to open the database in two cases: the names
have characters that language does not have (a Chinese name on an English Windows,
for example), or the graph is opened from a folder outside (`ENGRAM_DB` points into
a folder with such a name while you run egr somewhere else, for example), so that
its path from there still has non-ASCII characters. Then put the database on an ASCII path with
`ENGRAM_DB`:

```powershell
$env:ENGRAM_DB = "C:\egr\my-project\graph.db"
egr index .
```

Use one path for each project. The variable above lasts as long as that
PowerShell window; set it again in a new one. An MCP server takes it from its
own environment, set in your assistant's configuration. When such a database
cannot be opened, egr prints this advice after the engine's own message. `egr
doctor` lists the second case (`graph-path-non-ascii`) whether or not the database
opens; it does not check for the first.

## Global options

| Option | Description |
|--------|-------------|
| `--json` | Emit raw JSON instead of the human-readable summary |
| `--graph <name>` | Use `./.engram/<name>.db` — an explicitly named project graph |
| `--isolation <mode>` | `single` (default) or `git-branch` (one graph per branch) |
| `-h`, `--help` | Show usage |
| `-v`, `--version` | Show the package version |

## Commands

### `index <dir> [--docs] [--clean [--allow-downgrade]] [--scip <path>] [--incremental [--changed-from <git-ref>]]`

Recursively indexes source files under `<dir>` into the **code graph**
(tree-sitter → `Function` / `Class` / `Module` nodes + cross-file `CALLS`).
With `--docs`, also indexes `*.md` files into the **knowledge graph**
(front-matter → `Spec` / `Decision` + `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES`;
only the `supersedes` field makes a `SUPERSEDES` edge).

- GitHub Spec Kit folders (`--docs`): `specs/001-name/spec.md` has no id for egr to read (its heading is
  `# Feature Specification: …`), so a project that uses Spec Kit gets `knowledge: 0 specs`. `egr index` then
  names one of the project's own files in a `hint:`, and the front-matter that makes it a spec: put these three
  lines at the very top of that file (the number is the folder's):

  ```
  ---
  id: SPEC-001
  ---
  ```

  Recognising the layout without that is not in this version.
- Which document is which id (`--docs`): a document is a spec or decision when
  its front-matter `id`, its filename, or its first `#` heading **starts with**
  `XSPEC-`, `SPEC-`, `DEC-`, `ADR-` (or `XADR-`) followed by a number or a name.
  Punctuation before the id in a heading is ignored (`# [XSPEC-476] Fix`), a word
  before it is not: `# Deploy SOP (ADR-006)` is about ADR-006, it is not ADR-006.
  When several documents claim one id, the front-matter `id` wins over the
  filename, which wins over a heading; the smaller path decides a tie. The others
  are left out of the graph (their links too) and each conflict is printed in the
  summary and listed under `knowledge.conflicts` with `--json`.
  That is within one run. Across runs — `egr index dirA --docs --clean`, then
  `egr index dirB --docs`, both holding `ADR-903` — the later document still
  overwrites the earlier one (the rule is unchanged), but the run says so: a
  `knowledge: WARNING — ADR-903 was indexed from <dirA path> by an earlier index
  and is now overwritten by <dirB path>` line, and an entry in
  `knowledge.conflicts` with `reason: "replaced-from-earlier-index"`, the `kind`
  (`Spec`/`Decision`), `previous.path` and `current.path` (absolute real paths — a symlinked directory and its target are the same file, so indexing through one and then the other does not warn). The
  graph remembers the path in `Spec.path` / `Decision.path`; indexing the same
  file again is not a conflict, and a node with no recorded path (indexed by an
  earlier egr, or only ever a `[[ref]]` stub, or written by MCP `index_docs`,
  which is given no path) is overwritten without a warning. The first `egr`
  command of this version that opens a graph made by an earlier one **for
  writing** (for example `index`, `feedback`, `god-nodes`; read-only
  queries and the MCP server never migrate) adds the two columns in place and
  keeps a one-time backup beside it (`<graph>.pre-migration-backup`), as with
  every column added before. Next to the backup sits a small
  `<graph>.pre-migration-backup.pending-columns` file listing the columns that
  backup was taken to protect, so a retried migration reuses it instead of
  copying the database again; delete both together once you no longer need the
  backup.
- Code extensions: `.ts .tsx .js .jsx .mts .cts .mjs .cjs .cs .py .go .java
  .kt .kts .rs .cpp .cc .cxx .hpp .h .hh .rb .php .dart` (`.d.ts` excluded).
- Skipped directories: `node_modules`, `dist`, `.engram`, `.git`, `coverage`,
  `bin`, `obj`, `__pycache__`, `.venv`, `venv`, `vendor`, `target`, `build`,
  `htmlcov`, `.mypy_cache`, `.pytest_cache`, `.ruff_cache`.
  This list is fixed: `.gitignore` is **not** read. A generated or vendored
  directory under another name (e.g. `packages/`) is indexed like any other.
- `--clean`: drop the graph's data before indexing. Indexing is otherwise an
  upsert (MERGE) that also removes what the directory no longer holds: the
  nodes of a **file** that was deleted, renamed away or newly `--exclude`d since
  the last index of this directory (and, with `--docs`, of a **document** that
  is gone; see "Files and documents that are gone" below), and, inside a file
  that stays, the functions, classes and call, import and `// implements`
  edges tree-sitter wrote for it that it no longer holds (see "Inside a file
  that stays" below). What it does not remove, and `--clean` rebuilds from
  scratch to prune: nodes and edges a `--scip` overlay wrote (rebuild with
  `--clean --scip <file>`), and a file deleted before a full index of an older egr
  ran (that run rewrote the manifest without it, so nothing names the file).
- **A graph written by a newer egr.** The graph's parse-health manifest
  (`<graph>.parse-manifest.json`) records the newest egr version that has written
  it (`graphEgrVersion`; versions compare as semver, so `0.16.0-beta.2` is older
  than `0.16.0`). When that is newer than the egr you run, every `egr` command that
  opens the graph prints a warning on stderr (the MCP server does not; stdout, and
  `--json`, stay the answer alone). The warning starts `[egr] warning: this graph was
  last written by egr <version>, which is newer than this egr <version>`, and ends
  `Upgrade egr (npm install -g engramgraph@latest) to work with this graph.`
  `--clean` is **refused before anything is changed**
  (`--clean refused: this graph was last written by egr <version>, newer than this
  egr <version>` ... `The graph was not emptied.`): it
  empties the graph and rebuilds it with the egr that is running, which resets the
  SAGE `confidence` the newer egr kept, and a re-index does not bring that back.
  Upgrade egr (`npm install -g engramgraph@latest`), or add `--allow-downgrade` to
  rebuild anyway (the confidence is reset, and the record becomes the running egr).
  `--allow-downgrade` does nothing without `--clean`. An older egr's plain or
  `--incremental` write goes ahead with the warning and does not lower the record.
  A graph with no record (built by an earlier egr, or its manifest is gone) is
  treated as unknown and older: never warned about, never refused.
- **Did the run end?** `egr index` records how each run ends in the same manifest,
  and a query says so when a root's last run failed or never finished. It is not
  only for `egr watch` users: see "Did the last index run end?" under `watch`
  below.
- `--incremental`: parse only the files whose **content** changed since the last
  index of this directory, and write only the difference. Changed means a
  different sha256 of the source text — not mtime, which a grammar upgrade or a
  time-preserving checkout leaves untouched. The graph ends up the same as
  `egr index <dir> --clean` over the same sources (nodes and edges alike), and a
  deleted, renamed-away or newly `--exclude`d file leaves the graph. CALLS are
  resolved across files, so an **unchanged** file's edges can move too — `b.ts`
  calls `foo`, and `a.ts` (changed) now defines a second `foo`: the name is
  ambiguous and `b.ts`'s edge goes; or `a.ts` now defines `newFn` which `b.ts`
  calls: the edge appears. That is handled by keeping, per file, the few facts
  the resolution reads (function names, call records, import targets) in
  `<graph>.incremental-state.json` next to the graph, and running the same
  resolution over the old and the new facts; only the difference is written.
  Unchanged files are not parsed, and a function that still exists in a changed
  file is updated in place, so SAGE `confidence` survives. The summary says what
  was done: `incremental: 4 file(s) parsed (3 changed, 1 new), 5 reused
  unchanged, 1 removed; …` (`incremental.reparsed` etc. with `--json`). On the
  egr repository itself (210 files), a full rebuild took about 26 s and an
  incremental index after editing 3 files about 0.4 s.

  **How it behaves now.**
  - Every full `egr index <dir>` leaves the state this needs, with or without
    `--incremental` (since 0.17). It costs a sha256 per file and the state file;
    the parser still runs once and the graph it writes is the same as before. The
    one exception is `--scip`: the overlay's edges are not part of what the state
    remembers, so such a run writes no state and removes the directory's.
    `--incremental` itself is refused with `--scip`; `--docs` still indexes every
    document.
  - **It indexes in full instead — and prints the reason — when** this directory
    was never indexed into this graph; there is no state to use (the directory
    was last indexed with `--scip`, or the state file was lost: `no incremental
    state yet (…)`); the graph was indexed again since by a run that kept no
    state (`--scip`; the state is tied to the manifest by a token); the graph
    holds fewer files than the state remembers (it was emptied or replaced); egr
    is NEWER than the one that wrote the state, or a tree-sitter grammar version
    differs (so a grammar upgrade re-parses everything; an OLDER egr than the one
    that wrote the state carries on from it, with the warning above and
    `stateWrittenByNewerEgr` in `--json`, instead of parsing everything again).
  - **What a full index removes, and what still needs `--clean`.** A full
    `egr index <dir>` removes the nodes of a file this directory held at its
    last index and no longer holds (deleted, renamed away, newly `--exclude`d;
    see "Files and documents that are gone" below), and, inside every file that
    stays, what tree-sitter wrote for it earlier and the run did not write
    again (a deleted function or class, a call, import or `// implements` no
    longer made; see "Inside a file that stays" below; since 0.17). So,
    whatever order you run them in, full index, edit or delete, full index,
    `--incremental` ends with the graph `egr index <dir> --clean` gives
    (`egr callers` on a deleted function exits 1, `no function named`,
    unless a near name is answered instead, which the first line says), and the
    state the full index writes does not remember what was removed. Two cases
    still need `--clean`:
    - A file deleted while a full index of an older egr ran after the deletion:
      that run rewrote the manifest without the file, so nothing names it. Run
      `egr index <dir> --incremental --clean` once (it empties the graph,
      rebuilds, and starts the state).
    - What a `--scip` overlay wrote (a `Function` or `Class` node, or a `CALLS`
      edge, whose `provider` is `scip`): a plain index does not judge it, so it
      stays when the code it described is gone. Rebuild with
      `egr index <dir> --clean --scip <file>` (`--incremental` refuses
      `--scip`).

    Two more things a full index does not judge, so what was deleted there
    stays until a full index parses that file or you run `--clean`: a file this
    run could not parse (for example its grammar is not installed on this
    machine), and a node two roots of an older egr's mixed graph share (see
    "Inside a file that stays" below).

  **Upgrading from an earlier egr.** Before 0.17 only a run made with
  `--incremental` left a state, so a graph built by plain `egr index` runs of an
  earlier egr has none: the first `--incremental` run indexes in full (`no
  incremental state yet`) and starts the state from there. Since 0.17 that full
  run also removes what the files that stay no longer hold (see "Inside a file
  that stays" below), so a function an earlier egr's plain runs left behind goes
  too. What it cannot remove is a file deleted before an earlier egr's last full
  index (that run rewrote the manifest without it: the graph still holds the
  file, and no record names it any more), so add `--clean` once for that. A state file written
  by an older egr whose state format differs is named as such
  (`incremental state was written by an older egr (state version 1, now 3)`; a
  newer egr's file says `newer`, and a file that is damaged says it could not be
  read), and the run indexes in full. A graph built by an older egr from roots
  that share a relative path also indexes in full (see "Several roots in one
  graph" below).
- **Files and documents that are gone** (since 0.17). A full `egr index <dir>`
  (and an `--incremental` run that fell back to one) removes, for every file the
  directory held at its last index that is not there now (deleted, renamed
  away, or newly matched by `--exclude`), its Module, its functions and classes,
  all their edges, and a `// implements` spec stub nobody implements any more.
  The run says so: `pruned: 1 file(s) this root held at its last index are gone
  (deleted, renamed or now excluded); 2 node(s) of them removed from the graph` (`pruned.files`, `pruned.nodes`
  with `--json`; absent when nothing was removed). Before, such a file stayed:
  `egr callers` kept answering for a function in a file that no longer exists.
  Which files "the directory held" comes from the parse-health manifest's
  section of this directory, not from the graph, so a directory's index never
  touches another directory's files, and an id another directory's section lists
  too (nodes an older egr mixed) is left alone. Only the CLI's `egr index <dir>`
  (with or without `--docs`) removes anything: the MCP tools `index_code` and
  `index_docs` are handed files, not a directory, and never remove. A graph whose manifest section
  was already rewritten without the file (a full index of an earlier egr after
  the deletion) cannot name it: `--clean` once.
  With `--docs` the same holds for documents: a Spec or Decision node that was
  read from a document under `<dir>` (its `path`, the absolute location the
  document had) and that no document of this run declares any more is removed,
  with the edges the documents declared. It stays as a stub when something else
  still points at it: code that declares `// implements` it (an `annotated`
  stub), or a link from a document that remains, in this directory or another
  (a `referenced` stub), which is what `--clean` would leave. The summary says `knowledge: 1 spec(s)
  and 0 decision(s) whose document is gone were removed` and `--json` has
  `knowledge.pruned` (`specs`, `decisions`, `demoted`). Without `--docs` no
  document was read, so none is judged; a node an earlier egr wrote without a
  `path` belongs to no directory and stays.
- **Inside a file that stays** (since 0.17). A full `egr index <dir>` (and an
  `--incremental` run that fell back to one) parses every file of the directory,
  so what it has just written is everything tree-sitter finds there. What
  tree-sitter wrote for those files earlier and the run did not write again is
  removed: a function or class the file no longer defines, a `CALLS` edge it no
  longer makes (also one in an **untouched** file whose callee name stopped
  resolving, because another file now defines the same name), an `IMPORTS` edge,
  an `IMPLEMENTS` edge and the spec stub nobody implements any more. The graph
  is then the one `egr index <dir> --clean` gives, node for node and edge for
  edge, and the state the run writes is exact. The run says so: `pruned in
  files that remain: 1 node(s) and 1 edge(s) tree-sitter wrote and those files
  no longer hold (…)` (`prunedInFiles.nodes`, `prunedInFiles.edges` with
  `--json`; absent when nothing was removed). The edge count includes the edges
  that went with a removed function. Before, `egr callers` kept answering for a
  function deleted from a file that stays, and only `--clean` removed it.
  **What `--scip` wrote is not touched:** a `Function` or `Class` node, or a
  `CALLS` edge, whose `provider` is `scip` is kept even though tree-sitter did
  not write it again (it goes with `--clean`); a row with no recorded provider
  (an earlier egr wrote it) counts as tree-sitter's, since SCIP always records
  its own. A node both roots of an older egr's mixed graph claim (see "Several
  roots in one graph" below) is not judged. Neither is a file this run could not
  parse (its language's grammar is not installed on this machine, or the parse
  failed): whatever the graph holds for it stays, so a machine that lacks a
  grammar does not erase that language's functions. An `--incremental` run that used its
  state reports what it removed under `incremental` instead. Only the CLI's
  `egr index <dir>` does this, not the MCP `index_code`, which is handed files.
- **Several roots in one graph** (`egr index a/src`, then `egr index b/src`, into
  one database — dev-platform indexes seven). A file's id is its path relative to
  its root (`src/index.ts`). If **another root of the same graph already holds
  that id**, the file is indexed as `<last two segments of its root>/<path>`
  instead (`b/src/index.ts`; the summary prints `ids: …` and `--json` has
  `rootQualifiedIds`), so two roots that both have `index.ts` are two Module
  nodes, each with its own functions and call edges, not one. A graph with one
  root, or roots that never share a path, keeps every id exactly as before —
  nothing to rebuild. An id is kept for as long as its file stays in the index
  (it is recorded in the parse-health manifest), so the root indexed **first**
  keeps the plain path, and rebuilding a graph in another order can give other
  ids. `egr callers` and the other queries print the id as the path, so a
  qualified file shows its root. `--scip` is refused for a root that has
  qualified files (the overlay builds plain-path ids). A graph that an older egr
  built from roots sharing a path holds ONE mixed node for it; egr prints a
  `WARNING` and `--incremental` indexes in full — rebuild once with `--clean`
  (or `index-all.sh --clean`) to separate them.
- `--changed-from <git-ref>` (with `--incremental`): take the list of changed
  files from `git diff <ref>` (tracked files that differ in the working tree)
  plus untracked, non-ignored files, instead of hashing every file. It states
  that the graph describes `<ref>`; files git lists are compared by hash, files
  it does not list are taken as unchanged. A ref that is not what was indexed
  gives a wrong graph — leave the flag out and every file is hashed, which is
  always correct. An unknown ref is an error (exit 1) that names it.
- `--exclude <glob>` (repeatable): keep matching paths out of the index, for
  code and for `--docs` alike. It exists because the skip list above is fixed
  and `.gitignore` is not read — a project root that holds `.uds-backup-*`
  directories would otherwise count every backup document. The summary always
  says what it kept out (`excluded: N file(s) in M path(s) matched --exclude …`),
  including `nothing matched` when a pattern is mistyped. With several patterns
  each is also reported on its own (`excluded: "zzz-*" — nothing matched; …`,
  and `excluded.byPattern` with `--json`: `pattern`, `paths`, `files`,
  `nothingMatched`), so a typo cannot hide behind a pattern that matched plenty;
  a path two patterns both cover counts for both. Patterns are matched
  against the path relative to `<dir>`, `/`-separated on every OS: `*` any
  characters except `/`, `**` any characters including `/`, `?` one character,
  `{a,b}` either, `[abc]` one of. A pattern with no `/` matches an entry's name
  at any depth (`.uds-backup-*`); a `/` at the start or in the middle anchors it
  at `<dir>` (`docs/archive/**`, `/logs`). A trailing `/` means directories only
  and does **not** anchor: `logs/` excludes every directory named `logs` at any
  depth (`api/logs` too); `/logs/` excludes only `<dir>/logs`. A leading `./` is
  dropped, so `./logs/` is not anchored either. Excluding a directory excludes
  everything under it. The patterns of the last run are recorded per root in
  the parse-health manifest, and `refs check` leaves those paths out when it
  searches the git history.
  **Windows Git Bash** rewrites an argument that starts with `/`:
  `--exclude "/logs/"` reaches `egr` as `C:/Program Files/Git/logs/`, which
  matches nothing. Put `MSYS_NO_PATHCONV=1` in front of the command
  (`MSYS_NO_PATHCONV=1 egr index . --exclude "/logs/"`), or write `//logs/`
  (Git Bash passes it on as `/logs/`), or `logs/` (no leading slash, any
  depth). A pattern that starts with a Git install path and matched nothing is
  reported with this reason on its `nothing matched` line (and as `hint` in
  `excluded.byPattern` with `--json`). *Not run on Windows by the author of this
  note:* egr's side is tested (a pattern given in the rewritten form matches
  nothing and gets the hint; `//logs/` and `/logs/` exclude the same directory);
  that `MSYS_NO_PATHCONV=1` and `//` stop Git Bash's rewriting is the consumer's
  report and Git for Windows' documented behaviour.

```bash
egr index ./src
egr index . --docs
egr index ./src --clean   # rebuild from scratch
egr index ./src --incremental   # re-parse only what changed since the last index (a full index counts, except with --scip)
egr index ./src --incremental --changed-from origin/main   # CI: git says what changed
egr index . --docs --exclude ".uds-backup-*" --exclude "docs/archive/**"
```

Output counts: `files`, `functions`, `classes`, `calls`, plus `ambiguous`
(callee name matched > 1 function and the caller's imports did not pick one —
skipped) and `unresolved` (callee matched none, or is known not to be a function
of the project — skipped); with `--docs`, `specs` / `decisions` / `impacts` / `supersedes` / `relates` / `decisionRelates`.

When a name matches more than one function, the caller's own imports decide
(since 0.17; Python, TypeScript and JavaScript): `from a.util import render`,
`import b.util as bu` then `bu.render()` and `import { render } from "./a"` tie
the call to the `render` of that module, following `__init__.py` and barrel
`index.ts` re-exports. Such an edge has `confidence` 0.7 (a same-file edge 0.8,
a name that is unique project-wide 0.5). When the imports do not name exactly
one definition — `obj.render()` on a variable, two conflicting imports, a
`tsconfig` path alias, a TypeScript package — the call stays `ambiguous` and is
not guessed. Go and the other languages are not covered.

A name that is unique project-wide is not linked either where the languages rule
that function out; these call sites are counted under `unresolved`:

- **Another language.** TypeScript and JavaScript call each other by name, so do
  Java and Kotlin, and C, C++, Swift, Rust and Go (C ABI). Nothing else does: a
  Python `build()` is not a TypeScript `build`. A call into a C,
  C++, Rust or Go function is kept when it is made on a receiver (`lib.add(1)`) or
  when the calling file imports that name (`from mylib import add`, then `add(1)`):
  ctypes, a native add-on, wasm. In Python, a variable that holds what `ctypes.CDLL`
  (or `PyDLL`, `WinDLL`, `OleDLL`, `cdll.LoadLibrary`) gave is linked to a C, C++, Rust or Go function only.
- **A function the calling file has no name for** (TypeScript, JavaScript): one
  declared inside a function, or a top-level function an ES module does not
  export. A bare call from another file does not reach it, unless the module
  hands it out as a value (`export const api = { f }`) and the caller imports
  that module. A call on a receiver (`x.f()`) reaches it from a file that
  loads the module (`import`, a barrel, `require`, `import()`, a path alias), with
  one exception below for scripts and CommonJS files.
  Exported under any form (`export { f as g }`, `export default f`,
  `module.exports`, `exports.f =`, `globalThis.f = f`), or a top-level
  function of a script or a CommonJS file: linked by name as before. So is a call
  on a receiver to a function that a script or a CommonJS file passes around as a
  value (`window.widget = { paint }`, then `widget.paint()`). A file that
  did not parse cleanly is left as before too. One kind of true call is lost
  this way: a function passed into another module in an object or a field and called there
  (`deps.now()`), where that module does not import the function's file.

- **A method of another file, for a bare call** (TypeScript, JavaScript, Python):
  `join(a, b)` is a name the file declares or imports, never the `join` method of a
  class. The same holds for a variable passed as an argument (`f(path)`). Kept where
  the file takes the method off its object under the same name (`const { join } =
  paths`, `const join = paths.join`, `join = getattr(paths, "join")`), imports the
  name from a module of the project, or (Python) has `from module import *` of the
  module that defines the class. Other ways to take it off (`join, split = p.join,
  p.split`, `operator.attrgetter`) are not read, and that call is lost. Not covered: a call on an object egr knows nothing
  about (`parts.join("\n")` on an array), which is linked with `confidence` 0.4.

Where two or more functions of one file have the same name and a body (C#, Java, PHP,
Ruby; since 0.20), a call of that name goes to the one the file says, else it has no link
and is counted under `ambiguous`:

- on the caller's own object or class (`this.save()`, `$this->save()`, `self::save()`,
  `static::save()`, `self.save`, and `save()` alone in C#, Java and Ruby): the method of
  the caller's class, else of the class it extends, else (Java) of an interface it
  implements, all in this file; `save()` alone in C# and Java also looks in the classes
  around it;
- on the parent (C# `base.`, Java `super.`, PHP `parent::`) or on a class of the file by
  its name (`A.save()`, `A::save()`): the method of that class;
- `save()` alone in PHP, and in Ruby where the class has none: a function of the file that
  is in no class.

A call on a variable (`a.save()`) gets no link, whatever type is written for `a`. Neither
does a call that something outside the file could answer first: the class extends one of
another file or one written with its namespace, uses a trait or a mixed-in module, or the
call is inside `new X() { ... }`. An interface of another file is not taken into account,
and in C# a parent is taken for an interface when its name starts with `I` and a capital.
Overloads are not told apart. For a call from another file all the functions of the name are candidates, so it
usually gets no link; a PHP or Ruby call with nothing before the name goes to the one that
is in no class.

Two more kinds of call are never linked to a project function by name (since 0.17),
however unique the name is; they are counted under `unresolved`:

- **A method called on a literal** (`"".join(parts)`, `b"..".decode()`,
  `[1, 2].index(x)`; Python, TypeScript, JavaScript): it is the language's own
  method.
- **A Python name imported from outside the project**: `from urllib.parse import
  urlencode` then `urlencode(...)`, or `import json` then `json.dumps(...)`. Outside
  means an absolute import that resolves to no file of the index and whose first
  segment is no directory or file name the project's Python files use (so a
  namespace package or a `sys.path` layout is not treated as outside). A bare call
  to a function the file itself defines still goes to that definition. A name
  taken *from* an outside module and then called on (`from flask import
  current_app` then `current_app.f()`) is not covered: it can be an object of a
  project class. When the indexed directory is itself a package (it holds an
  `__init__.py`), names that start with its own are the project's:
  `egr index site-packages/pip` reads `pip._internal.x` as `_internal/x.py`.

A call on a receiver goes by the class of the receiver where the source says it
(Python, TypeScript, JavaScript):

- `self.x()` / `cls.x()` / `this.x()` goes to the method `x` of the class the
  caller is written in, else of what that class extends; `super.x()` /
  `super().x()` starts at the parent. Parents are followed in the file and
  through the project's own imports, several Python parents in Python's order.
- `new C().x()`, `C().x()`, `C.x()`, a local variable or parameter whose class is
  written down (`const o = new C()`, `o = C()`, `o: C`, `C | null`,
  `Optional[C]`, `Union[C, None]`, `Type[C]`, `Readonly<C>`, `Partial<C>`,
  `Pick<C, K>`, `Omit<C, K>`, `Awaited<C>`, `InstanceType<typeof C>`, `Mocked<C>`)
  and `this.f.x()` / `self.f.x()` whose field's class is written
  down (in Python also as an annotation in the class body, `f: C`) go to the
  method of `C`, or of what `C` extends. A variable or field that has an
  annotation and is written more than once is of the annotated class. `Any` and
  `object` count as no annotation. A field that only binds the method again
  (`this.x = this.x.bind(this)`) is not one.
- Which class the name `C` means is read from the scopes around the call, as the
  language does it. A class inside a function is meant only there, and a
  parameter, a variable, an import in the function or a type parameter called `C`
  hides the class `C` further out. A `let` or `const` belongs to the block it is in,
  a `var` to the function.

A call gets no edge only where something says that the project's function `x` is
not meant. It is then counted as `ambiguous` when the project has a function of the
name. What says so:

- the class of the receiver, or the receiver itself, comes from a Python module
  outside the project (`typing` aside: an object of the project can be a
  `Callable`), or from a module of Node.js (`node:fs`, `events`, `fs/promises`).
  Without `node:`, a file of the project that the import can mean (`events.ts`)
  comes first;
- it is a class of the language (`Map`, `Promise`, `str`, `ValueError`);
- it is imported by its name from a package, and the project exports nothing of that
  name (TypeScript, JavaScript; see below);
- its type is `ReturnType<typeof f>`: what `f` gives is not read;
- the class extends one of these, and no class of the project among its parents has
  `x`. Python's `object`, `ABC`, `Generic`, `Protocol` and `unittest.TestCase` are
  looked past for a method they do not have;
- the class is defined twice in one scope (`if` / `else`) and only one of the two has
  the method;
- it is `super.x()` and no class can be read to start above.

An `instanceof` or `isinstance` that names a class of the project takes such a reason
back: with `err: Error`, `if (err instanceof ApiError) err.toProblem()` is matched by
name, with `confidence` 0.4, when an `ApiError` can have that method. A guard that
names a class of the language, of Node.js or of a package takes nothing back. The
guard has to hold where the call is:

- in the branch it leads to (`if`, `else if` / `elif`, `else` below a negated one,
  `while`, `? :`, `... if ... else ...`), and to the right of `&&` / `and`, or of a
  negated one before `||` / `or`;
- in the rest of the block behind `if (!(err instanceof ApiError)) return`, or
  `throw` / `raise`, `continue`, `break`, and behind Python's `assert isinstance(...)`;
- not once the variable or field (`this.err`, `self.err`) is written again, and in a
  function inside the branch only for a variable that is written at most once.

Of several classes (`isinstance(err, (A, B))`, `A | B`, `a instanceof A || a
instanceof B`) one has to be the project's. Not read as a guard, so the call stays
without an edge: a function that is one (`err is ApiError`, `assert(...)`,
`assertIsInstance`), a condition kept in a variable, `switch (true)`, `match`, and a
variable typed `Error` that is given a `new ApiError()`.

Where the class cannot be told, or is known and has no method `x`, the call is
matched by name, with `confidence` 0.4: `C` is hidden by something that is not a
class, or is bound to a class and to something else in one scope (`C = wrap(C)`,
`try: from fast import C` with a class in the `except`); a parent cannot be found;
the method is given to the class from elsewhere (`Object.assign(C.prototype, m)`);
`x` is a field, or `this` is an object literal (`this.save = repo.save.bind(repo)`:
what a field holds is not read, so a field that was handed in can be linked to an
unrelated function when the project has only one called `x`).
A method of a class that stands behind a parent from outside the project (`class
T(Ext, Mixin)` and `super().x()`) is linked with `confidence` 0.4 too, because `Ext`
may have an `x` itself; what is sure to come before `Ext` is linked as usual.

A parent that the source does not name (`extends mk()`, `extends Mix(Base)`,
`with_metaclass(Meta, Base)`, or a name bound to what a call returns, `Base =
declarative_base()`) may have any method. The method is looked for in the
classes among the call's arguments. Failing that, it is linked, with
`confidence` 0.4, when the classes of the project have exactly one method `x`
(the caller's class aside); not when that class is inside a function the
caller's class is not in.

A base class or mixin that calls a method only its subclasses have is linked when
all of them have the same one, with `confidence` 0.4.

A variable written with two classes, or with something that cannot be read and no
annotation, is not guessed. When the class cannot be told and the caller's own
file has two or more class methods called `x`, none of them is picked: the call is
counted as `ambiguous` (and `affected-tests` says so), unless an import names one
(`util.x()`). The same holds for a call from another file, when one file has two or
more class methods called `x`. With one such method it is linked as before. An
interface is not a class: on a receiver typed by one, or by a class egr does not
find, the call is matched by name, with `confidence` 0.4.

egr does not read `tsconfig` or `package.json`, so a TypeScript or JavaScript class
brought in by a path alias or a package name (`import { Base } from "@/lib/base"`)
goes by its name, with `confidence` 0.4:

- the project has one class of that name: it is that one;
- it has several: the one of the file whose path ends like the import (`lib/base`),
  if there is one such file, else none is picked;
- it has none, and exports nothing else of the name either (a function, a variable, a
  namespace, a type, an interface, an enum): the class is somebody else's.
  `this.setState()` below React's `Component` is then not linked to a `setState` of
  the project, however unique. When the project does export the name, or the import
  is a default import or one of the whole module, the call is matched by name, with
  `confidence` 0.4.

Known limits, first where a call can get a wrong edge:

- a package from outside and one of the workspace look the same to egr, so
  `import { Client } from "pg"` is taken for the project's `Client` when it has one
  class of that name;
- the project has two versions of a module side by side (`v3/`, `v4/`) with classes of
  the same names: a call in one can be linked to the class in the other.

And where a call that means the project's function gets no edge:

- its receiver is typed `ReturnType<typeof f>`, `Function`, or, in Python, by a mock
  from outside the project (`MagicMock`);
- its receiver is typed by an interface, a protocol or a base class that the language,
  Node.js or a package defines, and a class of the project implements it (TypeScript:
  `logger: LoggerService` from a package, `s: Storage`; Python: `h: logging.Handler`);
- the caller's file has two methods of the name, and what says which is meant is not in
  the calling class or function itself: a field whose type is written in the parent
  class, or a variable that holds what a function with a written return type gives
  (`function open(): Db`);
- a Python project is installed under another name than its directory has, and imports
  itself by that name (`from shop.cart import Cart` for `lib/cart.py`): that looks like
  a module from outside.

A very long line of single inheritance is slow: 800 classes, each extending the one
before, take some seconds.

A class is followed through `require` as through `import`: `const B =
require("./b")`, `const { B } = require("./lib")`, `require("./lib").B` and
`lib.B`, with what the module gives (`module.exports = X`, `module.exports = {
X }`, `module.exports = class {}`, `exports.X = X`, `module.exports =
require("./y")`, `__exportStar`). A name a module exports a class under
(`export { Impl as B }`, `export const B = Impl`, `exports.B = Impl`) means that
class, also when the module has another class `B`. A `require` of a package name
goes by the class name, as an import does. A default export passed on by another
file is followed. Not followed: a `require` whose path is not a string literal,
`await import()`, and TypeScript's `import X = require()`. Before all this, every such call went to the file's last function named `x`. Go, PHP, C#, Java, Ruby and
the other languages do not have these rules: a call there is still matched by
name, so in a file where two classes have a method of one name it can reach the
wrong one.

A call on a receiver whose type nothing here can tell (`value.decode()`,
`transport.handle_request()`, `f().decode()`) is still linked when only one
function of the project carries the name, because it may be a true caller, but
with `confidence` 0.4, the lowest this resolver writes. `callers` lists it; a
SCIP overlay replaces it where the SCIP index knows the type.

#### `--scip <path>` — overlay a SCIP index for higher-precision CALLS

tree-sitter's own name-based CALLS resolution is deliberately conservative:
when a callee name matches more than one function across the repo it skips
the call rather than guessing (`ambiguous` in the output above). A [SCIP]
index — produced by a real compiler/type-checker-backed indexer for the
language in question — carries unambiguous symbol references, so `--scip`
overlays it on top of the tree-sitter pass to resolve calls tree-sitter alone
can't, and to upgrade the confidence of ones it already resolved.

Since 0.17 the overlay also **replaces** tree-sitter's name matches it disagrees
with. When the SCIP index has a function reference on the callee's name token at
every call site of a name in a caller, tree-sitter's edges from that caller to
functions of that name are removed and the SCIP edges stand: `b64encode(s).decode()`
that the index resolved to `bytes.decode` is no longer a caller of the project's
`decode`. A call site the index has no function reference for (an untyped
receiver, a parameter holding a function) keeps tree-sitter's edge. The index
summary line then ends with `, N name-matched call(s) replaced by what the SCIP
index resolved`. One exception keeps tree-sitter's edge: `self.m()` (`cls.m()`,
`this.m()`) that the index resolved to a library method, in a class that has a
project subclass (as the index records it) defining `m` — at run time `self` can
be that subclass. Through any other receiver, a call the index resolves to a
library method that a project class overrides still loses the edge to the
override: where the SCIP index has an answer, its answer is taken. A later
`egr index` without `--scip` (including `--incremental` and `egr watch`) writes
tree-sitter's name matches back; index with `--scip` again to remove them.
A graph an earlier egr indexed also holds the edges the earlier rules drew. The
first full `egr index <dir>` of this egr removes the ones tree-sitter wrote and
the current rules no longer draw (see "Inside a file that stays" above); the
edges a `--scip` overlay wrote stay, so if you use SCIP rebuild once with
`egr index <dir> --clean --scip <file>`.

[SCIP]: https://github.com/sourcegraph/scip

```bash
# 1. Produce the .scip file yourself, with an indexer for your language.
#    egr does NOT invoke dotnet/java/maven or any other build toolchain —
#    that step is entirely your own build environment's responsibility.
dotnet tool install --global scip-dotnet   # once
scip-dotnet index MyProject.csproj --output index.scip

# 2. Point egr at it. --scip always runs a full tree-sitter pass first, then
#    overlays the SCIP data — a single command is a complete, from-scratch
#    index; you do not need to have run a plain `egr index` before this.
egr index . --scip index.scip
```

**Older ASP.NET projects (Windows).** On a solution with an old-style ASP.NET
web application, `scip-dotnet` can leave the web project itself out and still
exit with status 0, so the exit status does not show it: read the indexer's own
output. Setting `VSToolsPath` to the Visual Studio folder that holds the web
application build targets lets it load the project:

```powershell
# An example: the folder depends on the Visual Studio version and edition you have.
$env:VSToolsPath = "C:\Program Files\Microsoft Visual Studio\2022\Community\MSBuild\Microsoft\VisualStudio\v17.0"
scip-dotnet index MySolution.sln --output index.scip
```

This is how `scip-dotnet` and MSBuild behave, not egr; egr's tests do not run it.

Requirements and failure modes:

- **`<dir>` must be the SAME project root the external indexer was run
  against.** A SCIP index's occurrence paths are relative to that root; if
  they don't match `<dir>`'s own file paths, `egr` fails with a "none of the
  N document path(s) ... matched any source file under `<dir>`" error rather
  than silently ingesting nothing. SCIP paths are always `/`-separated by
  spec; `egr`'s own paths are normalized to `/` as well regardless of host
  OS, so this comparison is designed to line up on Windows too, not just
  POSIX — verified with string-level unit tests against simulated
  Windows-style paths (no real Windows host to test against in this
  project's own CI). If `--scip` reports 0 definitions/calls resolved
  despite matching files, a warning is printed; one possible cause is a
  stale `.scip` file — generated before the source tree was subsequently
  edited, so it no longer matches on content even though the paths agree.
- A missing or non-SCIP file at `<path>` fails with a clear "file not found"
  or "could not be parsed as a SCIP protobuf index" error.
- A graph DB whose `CALLS` (or `Function`/`Class`) table predates a schema
  change like this one's `provider`/`confidence` columns is migrated
  **automatically and non-destructively** the moment an `egr` command opens it
  for writing (read-only queries never migrate): missing columns are added in place via `ALTER TABLE ... ADD` (existing
  rows keep every other property they already have), after first checkpointing
  and backing up the DB file to a `.pre-migration-backup` sibling (never
  overwriting a prior backup). No `--clean`, no deleting the DB file required
  to stop hitting the schema error — `--clean` still only deletes row data via
  `DETACH DELETE`, never table schema, but that's no longer the mechanism that
  closes this gap. When a migration actually runs, `egr` prints a one-line
  notice on stderr naming the column(s) added and the backup path.
  `Function.provider`/`Class.provider`/`CALLS.provider` are backfilled to
  `"tree-sitter"` on migrated rows (a known historical fact, not a guess —
  tree-sitter was the only extraction provider before these columns existed),
  so a plain `egr index` re-index right afterwards fully un-freezes them; a
  `CALLS` edge's `confidence` is deliberately left `NULL` (we don't know which
  resolution tier a historical edge was), so a SCIP overlay's ability to
  *upgrade* that specific edge still needs one such plain re-index first. This
  does NOT change the separate, pre-existing fact that a plain re-index resets
  `Function.confidence` (SAGE's feedback-adjusted score) back to its `1.0`
  default regardless of migration — this feature only prevents that value
  from being destroyed by the migration itself, not by ordinary re-indexing
  after it. See `src/graph-db/schema-migration.ts` for the full mechanism and
  its documented limits.
- Currently verified against `scip-dotnet` (C#) and `scip-java` (Java)
  output; any SCIP-conformant indexer for a tree-sitter-supported language
  should work the same way in principle (the merge logic is language-generic),
  but this has not actually been tried against a third indexer.

Output adds a `scip` block: `documentsInIndex` (documents in the `.scip`
file), `filesMatched` (how many of those overlapped `<dir>`'s own files —
less than `documentsInIndex` is normal, e.g. compiler-generated files an
indexer sees but `egr` deliberately skips), `definitionsResolved` /
`definitionsUnresolved`, `callsEmitted`, and the two skip counters
`callsSkippedNoEnclosingCaller` / `callsSkippedUnresolvedTarget`. If files
matched but resolution came back at zero, the human-readable output adds a
`WARNING` line rather than silently reporting an all-zero result as success.

### `watch <dir> [--debounce <ms>] [--docs] [--exclude <glob>]...`

Keep the graph in step with the files, without running `egr index` by hand. It
first catches up with `egr index <dir> --incremental`, prints `[watch] ready`,
then watches `<dir>` and, `--debounce` ms (default 500) after the last change to a source file,
runs **that same incremental index** again. There is no second indexing path: the
trigger is new, the index is the one described under `--incremental` above (it
hashes every file, parses the ones whose content changed, writes only the
difference). Runs until you stop it (Ctrl-C, or SIGTERM where the platform has one; Windows has none). Measured on macOS on a
91-file tree with `--debounce 300`: a saved edit was returned by a query 0.75 to
1.0 s later (three runs; this includes the 0.3 s debounce and starting the query).

```bash
egr watch .                        # leave it running in a terminal, or under a process manager
egr watch ./src --debounce 1000 --exclude "generated/**"
# [watch] watching /work/proj (debounce 500 ms); catching up first with: egr index . --incremental
# [watch] index done (initial): incremental: indexed in full — no parse-health manifest yet (first index of this graph); 210 file(s) parsed, state saved for the next run
# [watch] ready
# [watch] index done (src/model.ts): incremental: 1 file(s) parsed (1 changed, 0 new), 209 reused unchanged, 0 removed; graph updated: 0 node(s) and 0 edge(s) removed, 0 node(s) added, 3 edge(s) written [2026-12-17 16:20:31, took 0.9 s, 1.4 s after the change]
```

- **What a line says.** What changed, the summary `egr index` printed, and in brackets when
  the run ended, how long it took (waiting for a locked graph included) and how long that was
  after the first change. To keep a record: `egr watch . >> watch.log 2>&1`.
- **What starts a run.** A change to a file `egr index` would read: a source
  extension, a file with **no** extension (a shell script with a shebang is
  indexed by its content), and `.md` only with `--docs`. Not: anything under a
  directory index never walks (`node_modules`, `.git`, `.engram`, `dist`, …; see
  `egr --help`), so the graph's own files cannot start a run of their own; anything
  `--exclude` leaves out (the same globs as `egr index`); every other extension;
  the graph's own files (`<graph>.db`, its `.wal`, the parse-health manifest and the
  incremental state), wherever the graph is, even inside `<dir>` under a name
  with no extension.
  A run that finds nothing to do costs the hashing and nothing else. `--docs`,
  `--exclude`, `--graph` and `--isolation` are passed on to the index run.
  A steady stream of saves does not postpone a run for ever: it starts at the
  latest after 5 s (or four debounces, if longer).
- **The graph is held only while a run is in flight.** Each run is a child
  process (`egr index <dir> --incremental`, started with the same `node` and the
  same `egr`), so the writer's lock exists for the length of one run and its exit
  releases it. `egr mcp` and terminal queries work between runs, and a manual
  `egr index` can run while `egr watch` is idle. A query that arrives *during* a
  run waits for it like any other query (the MCP server retries for about 5 s).
  The watcher process itself never opens the graph.
- **When the graph is locked by someone else** (another `egr index`, `egr serve`,
  a long query) the run is refused, the watcher logs `[watch] graph is locked by
  another writer; retry 1 in 500 ms (…)` and tries again after 0.5 s, 1 s, 2 s,
  … at most 15 s apart, for as long as it takes. Nothing is lost: the next
  successful run indexes everything that changed since the last good one. Any
  other failure of a run is printed on stderr (`[watch] index failed (…); watching on:
  …`) and the watcher keeps watching; the next change tries again. If the
  **first** catch-up fails, `egr watch` exits `1` (a graph it cannot write is not
  worth watching).
- **The catch-up command it prints is the one it runs.** `catching up first with: egr index . --incremental --docs
  --exclude 'gen/**'` carries every option that is passed on (`--docs`, `--exclude`, `--graph`, `--isolation`), and
  an argument a shell would split or expand is quoted, so the line can be pasted. The same command is the one the
  failure messages name for indexing by hand.
- **Stopping on request is not a failure.** Ctrl-C (or `SIGTERM`) while the first index run waits for a lock another
  process holds logs `[watch] stopping: not waiting for the lock any more` and ends with exit `0`, with no `failed`
  line; while a run is in progress it lets that run finish first. A run that really fails keeps exit `1`.
- **When the files can no longer be watched, it stops and says so** (exit `1`),
  instead of running on without seeing anything: `[watch] stopped: the file watcher
  failed (…), so changes are no longer seen. …`, what to raise or close, and the
  command that indexes by hand (`egr index <dir> --incremental`). When it is so from
  the start, the message is `egr: cannot watch <dir>: …` and nothing is indexed.
  - **Linux** watches one directory at a time, so it needs as many watches as there
    are directories `egr index` walks (`node_modules`, `.git` and whatever `--exclude`
    leaves out cost none). The limit is `fs.inotify.max_user_watches`, shared by all
    programs of the user; when it is used up the error says `ENOSPC`, which here does
    not mean the disk. A directory created while it runs counts too: if it cannot be
    watched, `egr watch` stops then.
  - **macOS and Windows** watch the whole tree with one system watch.
  - Until 0.17 an error was logged and the watcher went on, and on Linux a limit that
    was too low at the start was not noticed at all (measured with 30 directories and a
    limit of 20 watches: edits in 21 directories were never seen).
- **Branch switches.** With one graph for all branches (the default) a checkout is a
  burst of file changes: one debounce, then one run for all of it (a checkout that
  takes longer than 5 s can need a second one). With `--isolation git-branch` the new
  branch has another graph; the repository's `HEAD` is watched as well, so that graph
  is brought up to date even when the switch changed no file (`git switch -c new`).
- **Worktrees.** Edits in a linked git worktree inside `<dir>` start no run: `egr
  index` does not walk into it, because it is a copy of code that is already indexed.
  To follow a worktree, run `egr watch` in it; with the default graph location each
  worktree has a graph of its own (`.engram/graph.db` in the directory you start it in).
- **It follows the working directory only**, not earlier commits. `egr cochange` (which
  files change together) and `egr refs check` (which commit removed a name) read history.
- **Stopping** (Ctrl-C, or SIGTERM where the platform has one) lets a run in
  progress finish (it says so), then exits `0`; a second signal kills the run and
  exits `1`. A terminal's Ctrl-C goes to every process in the foreground process
  group, so each run is started in its own process group: only the watcher hears
  it, and the run it is waiting for is not interrupted. (Checked on macOS by
  sending SIGINT to the whole group while the first catch-up index was running.
  On Windows there is no SIGTERM, and whether Ctrl-C leaves a run alone there is
  not tested.) If the watcher is killed hard (SIGKILL, a closed terminal), a run
  already started is not killed with it: it finishes on its own and releases the
  graph. The run's stdout and stderr are pipes to the watcher, which are closed
  by then; `egr index` ignores the write error that causes (a closed pipe, as with
  `egr index … | head`) and goes on to fold the write-ahead log and exit `0`.
  **If you restart the watcher and see `[watch] graph is locked by another writer;
  retry …`, the run the old watcher left behind is still going.** Wait: the new
  watcher retries by itself and carries on once that run ends. How long that
  takes is about how long that one index run takes, plus a retry gap of at most 15 seconds.
  What happens when the pipe is closed, and with `detached` and Ctrl-C, is not tested on Windows.
- **Is a language missing from the graph?** When the machine that indexed had no grammar for a language, `egr index` ends with `skipped: N <Language> file(s) — … these files are NOT in the graph …` and what to install, and says nothing about a language the project has no file in. The same fact is kept in the parse manifest, so later answers carry it: `egr blindspots` (and the MCP tool, `skippedLanguages`) says "none among the N files that were read — but the graph is not the whole project" instead of "all parsed cleanly" (`egr signatures` and its MCP tool say the same, with the same `not in the graph:` lines and `skippedLanguages` in the answer), and a query whose answer sits in or under a directory that holds such files says `⚠ possibly incomplete: TypeScript files near this result are not in the graph …` (`indexHealth.possiblyIncomplete` with `missingLanguagesNear`, and `indexHealth.skippedLanguages` for the whole graph). `egr index --json` carries `code.skippedLanguages` (`language`, `label`, `package`, `reason`, `files`); the exit status is the same as without it, `0`. Installing the toolchain and running `egr index <dir>` again (also `--incremental`, also `--changed-from`) brings the files in and removes the record.
- **Files of a type egr does not read.** A file whose type no supported language covers (`.aspx`, `.cshtml`, `.sql` …) is not in the graph; documents that `--docs` read are not counted among them. `egr index` ends with how many there were, and the counts are kept in the parse manifest per indexed folder: `egr blindspots` and `egr doctor` list every type of non-binary file with its count (`notIndexed` in `--json` and in the MCP tools). When some of them are pages, templates, styles or SQL — code can be used from those — `callers`, `callees`, `implementers`, `implemented-by`, `explore`, `diff-impact`, `affected-tests` and `diagram` say so too: `⚠ not indexed: 2 file(s) of types egr does not read (.aspx 2) — this answer did not look in them …`. Documents, data and pictures do not add that line, and it does not set `possiblyIncomplete`. With `--json`, only `explore`, `diff-impact` and `affected-tests` carry it as data (`indexHealth.notIndexed`: `files`, `extensions`); the others print the line on stderr and their stdout is what it was. `diagram` prints it on stderr with or without `--json`, and `affected-tests --list` does not print it. A folder indexed by an older egr has no counts: `blindspots` and `doctor` say they are unknown (`unknownRoots`), not 0, until `egr index <dir>` is run again.
- **Which version of the code is indexed?** `egr index` records, per indexed folder, the commit and branch checked out when the run began and whether there were uncommitted changes (the graph's own files do not count); a folder that is not a git project, or a git that is missing or fails, is recorded with that reason and never fails the index. `egr blindspots` and `egr doctor` always show it (`indexVersions` in `--json`). The commands named above say something only when the folder is now at **another commit** than the one indexed: `⚠ the index is of branch main at 1a2b3c4d5e6f, the working folder is now at branch next at 7f8e9d0c1b2a — run …`, and another branch at the same commit adds nothing. With `--json`, only `explore`, `diff-impact` and `affected-tests` carry it as data (`indexHealth.indexedElsewhere`: `indexed` and `current`, each with `commit` and `branch`); the others print the line on stderr and their stdout is what it was. `diagram` prints it on stderr with or without `--json`, and `affected-tests --list` does not print it. It asks the local `git` on each such query (no network). `egr watch` updates the record after a commit too, even when no file in the folder changed. A folder indexed by an older egr says "version unknown" until indexed again.
- **Is the index behind right now?** Every answer that reads the parse-health
  manifest — the text of `callers`, `callees`, `implementers`, `implemented-by`,
  `explore`, and `indexHealth` in `explore --json` and in the MCP tools
  `call_chain`, `implementers`, `implemented_specs`, `explore` — says so when
  indexed files are newer than the index: `indexHealth.staleFiles` is how many,
  `indexHealth.staleSample` names up to 20 of them, and the text says `⚠ index is
  behind: 1 file(s) changed since this graph was indexed (a.ts) — …`. With
  `egr watch` running it is non-zero only between a save and the end of the run
  that follows it. The number is for the whole graph, not for the answer, and it
  is absent (on a graph with nothing else to report there is no `indexHealth` at all) when
  nothing is behind. **What it compares:** each file the manifest lists, by
  modification time against the moment the index run began; a file that is gone
  counts too. **What it does not see:** a file created since the index (it is not
  in the manifest; the watcher indexes it, but nothing counts it first), and a
  changed Markdown document (documents are not in the manifest). A file that was
  touched without a change counts until the next run, which compares hashes.
  The check costs one `stat` per indexed file (the MCP server reuses the answer for 1 s).
- **Did the last index run end?** `egr index` writes a record into the same manifest
  (`indexAttempts`, one entry per index root) when a run starts and another when it
  ends: `succeeded`, or `failed` with the reason. A query that reads the manifest
  says so when a root's last run did **not** end well:
  `` ⚠ the last index run of /work/proj (started 2026-11-24T06:30:00.000Z) failed: <reason> — … run `egr index /work/proj` again ``,
  or, for a run that wrote a start and no ending (its process
  was killed, the machine lost power, the terminal was closed),
  `… wrote no ending: it was stopped before it finished — …`. In JSON this is
  `indexHealth.lastIndexAttempts`, one entry per such root: `root`, `outcome`
  (`"failed"` or `"interrupted"`), `startedAt`, `fix`, and, for `failed` only,
  `finishedAt` and `error` (an `interrupted` run has no end time and no reason). It
  states what happened, not whether the graph is old. A run whose process is still alive is in progress and is not reported. A
  graph whose last run succeeded, and a manifest an earlier egr wrote (no record),
  add nothing: **the absence of this line is not proof that the last run
  succeeded**, only that nothing recorded says it did not. The record is written by
  `egr index` itself, so a post-commit hook, a shell start, `egr watch` and a
  manual run are all covered. It is not written when the graph is locked by another
  writer (the run never starts), and a manifest that cannot be written only
  produces a warning on stderr; the index does not fail because of it.
- **Limits.** It uses Node's `fs.watch`: with `recursive: true` on macOS and Windows, one directory at a time on Linux (see above). Every run hashes every
  file, so on a very large tree a run costs what reading the tree costs, not
  what the change costs. **Not tested on Windows**; what happens there when
  another program holds a file open is not verified.

### `diagram [--depth N] [--path <dir>] [--include-tests] [--json]`

The calls between the directories of an indexed project, as a Mermaid `flowchart` on stdout. It reads the graph and the parse manifest, writes nothing, uses no network and no model.

```bash
egr index .
egr diagram > architecture.mmd
#  %% egr diagram: calls between directories (depth 2); …
#  %% solid: a calling file imports the called file. dotted: …
#  flowchart LR
#    n0["src/a"]
#    n1["src/b"]
#    n2["src/c"]
#    n0 -->|"3, 2 with import"| n1
#    n2 -.->|"1, no import"| n1
```

- **A node is a directory.** `--depth N` (default 2) is how many directory levels make one node: `src/a/deep/x.ts` is in `src/a` at depth 2 and in `src` at depth 1. A file at the top is in `.`. `--path <dir>` (relative to the directory given to `egr index`) limits the picture to what is under it, and the levels are then counted below it; calls with one end outside are counted under the picture, not drawn. A graph that holds several indexed directories puts each one's name in front of its nodes.
- **An arrow is a call from one directory to another**, labelled with the number of (calling function, called function) pairs.
- **The line says what backs it.** It is **solid** when, for at least one of its calls, the calling file imports the called file, directly or through a re-export. Otherwise it is **dotted**, and the label says why:

  | Label | Meaning |
  |-------|---------|
  | `no import` | Python, TypeScript or JavaScript: no import of the file was found. The link rests on the name. |
  | `import possible` | Something could stand for the file and the source does not say: a path alias or a package name that ends like the file's path, the imported module re-exports from that file but egr cannot tell whether this name comes from it, or a Python `import a.b` that did not resolve and ends like the file's path. |
  | `import n/a` | egr does not read the imports of the language (Java, Kotlin, C#, Go, PHP, Ruby, Rust, Swift, Dart; some of them also need none inside a package), or the call crosses languages. For C, C++ and shell, an `#include` or `source` that names the called file makes a solid line; anything else is `n/a`. |
  | `import unknown` | The graph has no record (indexed by an older egr). stderr says which command writes it. |

  A solid arrow where only some of the pairs have an import says so: `50, 40 with import`.
- **Solid does not mean every call is right.** The record is per pair of files. A call that egr linked by name to the wrong function still counts in the number, and is counted "with import" when the calling file imports that file for something else. Calls on a receiver are the usual case (`args.join()` linked to a project method `join`). Read `--json` `basis` before relying on one arrow.
- **Test code is left out** (told by path, as `explore` does) and counted under the picture; `--include-tests` draws it.
- **At most 40 directories** are drawn, those with the most calls. The others are named under the picture, with what to do (lower `--depth`, narrow with `--path`). Mermaid itself stops at 500 arrows unless `maxEdges` is raised; egr says so on stderr.
- **Under the picture**, as `%%` comments (they do not show when the picture is rendered): the number of nodes and arrows by kind, the call sites with no arrow, the files that did not parse, the test code left out. A file changed since the index is said on stderr, and so is a file that did not parse when it is among the pairs given as `basis`; the count under the picture has all that did not parse.
- **Only calls are drawn.** A dependency that is imported and never called (a type, a constant) has no arrow. A call made outside every function has no caller and is only counted.
- **`--json`** gives `depth`, `path`, `includeTests`, `nodes` (`directory`, `functionPairs`), `edges` (`from`, `to`, `functionPairs`, `importEvidence`: `yes` | `possible` | `no` | `not-applicable` | `unknown`, `evidenceCounts`, `basisTotal`, `basis`: up to 3 pairs with `callerFunction`, `callerFile`, `callerDefinitionLine`, `calleeFunction`, `calleeFile`, `calleeDefinitionLine` and their own `importEvidence`), `omitted`, `incomplete` and `needsReindex`. The graph records no line for a call, so both lines are where the functions are **defined**.
- After upgrading, `egr index <dir>` (with or without `--incremental`) writes the import record. `--depth` must be a positive integer, and a `--path` that holds no indexed file is an error (exit 1). A graph with no call across directories prints a picture that says so and exits 0.

### `page-refs <static-file> [--json]`

Which pages pull in this script or stylesheet. Pages are `.aspx`, `.ascx`, `.master`, `.cshtml`, `.html` and `.htm` (any letter case) under the indexed folders, with the `--exclude` of the last index and the folders an index always skips; what is read is `<script src>` and `<link href>`. Read from disk when you ask: nothing is added to the graph or to the time an index takes, and no lock is taken. The file is given as a path from where you are, or from an indexed folder.

```bash
egr page-refs js/x.js
# page-refs js/x.js: 3 resolved, 1 name-only (6 page(s) read)
#
# resolved (the URL leads to this file):
#   a.aspx:3  ~/js/x.js?v=3
#   c.cshtml:2  @Url.Content("~/js/x.js")
#   sub/b.html:1  ../js/x.js
#
# name-only (may be this file: part of the URL is known only at run time, or the reason after it):
#   d.aspx:1  <%= cdn %>/x.js
#
# Only <script src> and <link href> written in pages are read. …
```

- **`resolved`**: a relative URL, one starting with `/` or `~/`, `ResolveUrl("~/…")` in `<%= %>` and `@Url.Content("~/…")` that lead to this file. `~/` starts at the application root and `/` at the web site's root; both are looked for between the page and the indexed folder (also under a `wwwroot`). When one folder there holds the path, that is it. When several do, a `~/` path goes to the application root, which a project file (`.csproj`, `.vbproj`), `Global.asax` or a `wwwroot` folder marks; a `/` path is never decided this way, since those do not say where the web site starts. What stays undecided is listed under `name-only` with that reason. Letter case is ignored where no file has the exact name. The URL is printed as written, query string included, so you can see whether a version parameter changed.
- **`name-only`**: part of the URL is only known at run time (`<%= %>`, `@Model…`, `{{ }}`, `${ }`) and the rest ends in this file's name, or a `~/` or `/` path that could be this file or another (`reason` says so). A candidate to check, not a finding; listed apart and never added to `resolved`.
- References inside comments (`<!-- -->`, `<%-- --%>`, `@* *@`) and inside the body of a script do not count. A URL to another server is not listed.
- **What it does not find**: bundling configuration (for example `BundleConfig`), `ScriptReference` controls, scripts or styles added by code while the page runs, imports from CSS or JavaScript. Every answer says so: **an empty list is not proof that nothing uses the file**.
- A page that cannot be read, or is over 2,000,000 bytes, is listed and the answer is marked incomplete (`status: "incomplete"`, `unreadable`).
- Exit status `0` with or without references, and also when the answer is incomplete (said on stderr); `1` when the file is not there, is outside the indexed folders, is a relative path that more than one indexed folder has (and that is no file from where you are), or nothing has been indexed.
- `--json` carries `file`, `root`, `status`, `resolved` and `nameOnly` (`page`, `line`, `url`, `match`, `root` when the graph holds several folders, and `reason` on a `nameOnly` entry for a `~/` or `/` path that could not be decided), `pagesRead`, `unreadable` and `note`. The MCP tool `page_refs` answers the same.

### `explore <topic> [--path <dir-or-file>] [--limit N] [--max-chars N] [--include-tests] [--json]`

When you don't have a symbol name yet (how does X work / where is Y handled), run this first, before grep (XSPEC-531). Every other
query needs a name you already have (a function, a spec id); this takes the
sentence. `<topic>` is a sentence or a few words (everything after `explore`, so
quotes are optional). No model is used. It prints, in one answer:

1. the symbols whose **names or file paths** match the words (camelCase,
   snake_case and plurals are folded, question words such as "how" and "does"
   are dropped);
2. the functions they call and are called by, two hops out, ranked by seeded
   PageRank around the matches;
3. the call paths among the listed symbols (`ServeHTTP → handleHTTPRequest → Next`);
4. each symbol's source, read from the file between its recorded line and the
   next definition in that file (at most 40 lines);
5. for the most relevant symbols, **who is affected if you change them**
   (the `Impact` block): the functions that call each one directly, and the tests that
   reach it.

```bash
egr explore "how does it route requests through its middleware chain"
egr explore "where is the session token validated" --path src/auth --max-chars 3000
```

`--path` limits the search to files under a directory or a file, relative to the
directory you gave to `egr index` (the same form as the file paths in the
output). `--limit` (default 12, at most 50) is the number of symbols listed.
**`--max-chars` (default 6000, minimum 400, maximum 200000) bounds the whole
output**, in text and in `--json`. A value outside these ranges is clamped, not
an error: `--limit 100` lists 50 symbols, `--max-chars 100` is raised to 400 and
`--max-chars 500000` is lowered to 200000 (`--json` says which in `maxChars`). When the answer does not fit, source is left out from the least
relevant symbol first, then symbols, and a `Not expanded` section names what was
left out (`--json`: `notExpanded`, with `truncated: true`). Nothing is cut
silently. The last section, `Next:`, gives point queries (`egr callers <name>`) to continue with, never from test code or from a symbol that was ranked low as noise.

**Impact: who is affected if you change a symbol** (dev-platform #266). For the first five symbols that are neither test code nor ranked low as noise, the answer has an `Impact` block with two lists, read with the same query as `egr callers` and the MCP tool `call_chain`: `callers`, the functions that call the symbol directly (not test code), and `tests`, the functions in test files that reach it through up to 3 calls, the ones that call it themselves first. A test file does not have to hold only test functions: a helper in it that a test goes through is listed too. Each entry is `name (file:line)`, `line` being where the definition starts. `--json` has it as `impact` on the symbol: `{ "callers": ["ServeHTTP (gin.go:21)"], "callersTotal": 1, "tests": ["TestEngineServeRunsMiddleware (gin_test.go:9)", ...], "testsTotal": 3 }`, and `fullList` (only on a list that was cut) with the `call_chain` call that returns everything; in text it is the line `full list: egr callers <name> --depth 3 --file <file>`. A list is cut to 5 entries, or fewer when the room is short; `callersTotal` and `testsTotal` are always the full counts, and `(+N more)` says so in text. The section may take at most 40% of the room `--max-chars` leaves once the answer without source is counted, so source gets the rest; a symbol whose section does not fit is named in `Not expanded` (`--json`: `notExpanded.impact`, with `impactTotal`) as `impact left out for: ...`, and `egr callers <name> --depth 3` gives it in full (`--json`: `notExpanded.impactFullList` is the same query as a `call_chain` call, as long as the names are listed). **The tests are listed with or without `--include-tests`**: that switch only decides whether test code is listed as symbols. `callers: none found in the graph` is what the call edges say, not proof that nobody calls it: a call through an interface, a callback passed as an argument or reflection has no edge. In a JavaScript or TypeScript test file (`test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*` and the like; only there) the callbacks of `it`, `test`, `describe` and their hooks are functions of the graph (named `it: <title>`, `describe: <title>`), so a call inside `it("...", () => { ... })` has a caller; a graph built by an earlier egr gets them when the files are indexed again.

**Test code is left out by default** (`*_test.go`, `*.test.*`, `*.spec.*`, and files under `test/`, `tests/`, `__tests__/`, `__test__/`, `testdata/`): tests repeat the words of the feature they test, so they out-score the code and take the room. They are neither listed nor used to walk the calls, and the answer says how many were left out (`--json`: `testsLeftOut`). `--include-tests` lists them like any other code. Functions with a very generic name (`has`, `get`, `save`, `error`, `config`, `init`, `new` ...) and functions in build/tool configuration files (`vite.config.*`, `*.config.*`, `scripts/`) have their rank cut to a tenth (`--json`: `noise`) and are still listed when there is room. **Minified files and one-character names** are cut the same way, in `explore` and in `god-nodes`: a function or class of a file named `*.min.*` (`--json` `noise`: `minified-file`), and one whose name is a single character, such as `$` or `t` (`single-char-name`). The cut is lifted when the topic is that file or that name: the file's name in the topic (`bootstrap.bundle.min.js`, or `bootstrap.bundle.min`), a one-character name as a word of its own (`a` and `I` only as code: `` `a` `` or `a()`), and a name of two or more characters when it is the whole topic or written as code (in backticks or followed by `()`). A topic of one character alone still has no searchable word and is an error, as before. `god-nodes` has no topic, so it lifts nothing. **These rules can catch more than you expect:** `start`, `run` and `open` are on the generic list, and a `testdata/` directory counts as test code, so when a symbol you expected is missing, look at `testsLeftOut` and `noise`. The full rules are `isTestPath` and `GENERIC_NAMES` in `src/code-graph/explore.ts`, and in the `explore` row of [MCP.md](./MCP.md). The output ends its listing with one sentence (`--json`: `note`): each snippet is the file's own text starting at that line (up to 40 lines, to the next definition), not the whole file, and what was not shown is named under `Not expanded`.

`NO MATCH` (`--json`: `status: "no-match"`, exit `0`) means no symbol or file
path carried the words. It is not the same as "the code does not do this": the
name may use other words, or the code may not be indexed. When the question
contains Chinese, Japanese or Korean characters the message also says that names in
code are mostly English and to search again with English keywords; there is no
word segmentation for those scripts, so a run of them stays one word, and it is cut
only where it meets Latin letters or digits (`解析parseInvoice流程` is searched as
`解析`, `parse`, `invoice`, `流程`). A symbol shown without
source says why: the file is not known (a graph filled through MCP `index_code`
has no index root), it has moved, or it has changed since it was indexed (run
`egr index` again). A topic with no searchable word, an empty graph, or a bad
`--limit` / `--max-chars` exits `1`.

Read-only: plain `MATCH` queries and source reads, with the ranking computed in
process (no ALGO extension), so it works while another process reads the graph
and needs no network.

### `callers <symbol> [--depth N] [--file <path>] [--text-check]`

Functions that (transitively, up to `--depth`, default 1) call `<symbol>`.
"What breaks if I change this?"

```bash
egr callers callChain --depth 2
```

A symbol the graph does not contain is an **error** — exit `1`, `no function
named "X" is in the graph`, with near names when there are any — not `(none)`.
`(none)` with exit `0` means the function answered for is in the graph and nothing
calls it. Since 0.20 two forms described below are answered although no function has
that name: `Class.method`, and a long name with exactly one near name.
(Through 0.12.0 both printed `(none)` and exited `0`.)

**A name that several functions share is answered, and the answer says so.** A
symbol is matched by name, so `render` defined in two files has the callers of
both in one list. That list used to look like the callers of one function. Now
the output says how many definitions it combines and lists each one as
`file:line`:

```text
callers(render):
  ⚠ merged: "render" is defined 2 times (a/render.ts:2, b/render.ts:2); this answer combines all 2. Narrow it to one with --file <path>.
  pageA (a/render.ts)
  pageB (b/render.ts)
```

`--file <path>` asks about the definition(s) in that file only (callers reached
through `--depth` are those of that definition). The path is the one `egr`
prints, with `./`, an absolute path, or just the trailing part accepted when it
fits exactly one definition file (`a/render.ts`, not `render.ts` if two files end
that way). The answer then says it is one of several
(`narrowed to the definition at a/render.ts:2 (1 of 2 definitions of "render")`).
**A file that holds no definition of the symbol is an error** — exit `1`, naming
the files that do define it — and so is a trailing part that fits several files;
neither is ever printed as `(none)`. A file that defines the name more than once
(two classes with a `paint` method, or **two overloads of one class**: `validate(A)` and
`validate(B)` in one C# file have the same node id, so they are one node in the graph) cannot
be split by `--file`; the answer says so instead of pretending to have chosen one. The
overloads' lines are recorded when the file is indexed (`Function.definition_lines`; an older
graph gets the column the next time a command that writes opens it, and reports the overloads
after the file is indexed again). The same holds for every language whose two definitions get
one id: C#, Java, Kotlin, C++, Swift, Go (methods of two types with one name), and a Python or
Ruby redefinition. Giving each overload its own node is not done yet.

`--json` is the bare array it always was, with two exceptions: an answer for a near
name (below) and `--text-check` print an object. Scripts parse the array, and an
array cannot say anything about itself. When the answer combines several
definitions, the same `⚠ merged: …` sentence is written to **stderr** (stdout is
untouched, so `JSON.parse` of it works as before; a script that discards stderr
does not see the warning). To get the definitions as data, use the MCP tool
`call_chain` (`definitions`, `mergedDefinitions`). A name with one definition
prints exactly what it always printed, on both streams, except for the next line.

**The answer says when calls of that name are missing from it.** The index skips a
call it cannot link to one function (`ambiguous`, see `index`) and one that sits
outside every function. When there are such call sites of the name, a last line gives
their number, for the name in the whole graph, also with `--file`:

```text
callers(setState):
  update (use.ts)
  ⚠ 2 more call site(s) of the name "setState" were not linked to a function, so their callers are not listed; search the source for the name to find them.
```

With `--json` this line goes to **stderr** too, and the array is unchanged. It is
absent when no call of the name was skipped as ambiguous or made outside a function,
and for a graph whose index has no record of it (an egr before 0.19, or the MCP
`index_code` tool). Calls that the language rules out (see `index`) are not counted. The MCP tool `call_chain`
does not give the number yet.

**`Class.method` asks about that class's method only** (since 0.20).
`egr callers DecoratorInfos.build` (also `DecoratorInfos::build` and
`DecoratorInfos#build`; an outer class can be written in front, `Outer.Inner.method`)
answers for the `build` of `DecoratorInfos` and no other. A class that has the method
in several files is answered like a shared name, and `--file` narrows it. A name the
graph has exactly as written is taken as written. `callees` and the MCP tool
`call_chain` read it the same way. When it cannot be answered, the error says why, and
nothing else is answered in its place:

- the class is there without the method: up to five of its methods are listed
  (inherited ones are not: the graph does not hold inheritance), and the classes that
  have the method;
- the class is not found: the error lists the classes (or plain functions) that have
  the method, if any;
- **Go**: a method is written outside its type, so the graph holds it without one, and
  the `Close` of two types in one file is one node. `Server.Close` is refused and says
  it cannot tell; ask for `Close`. The same holds for a C++ method defined out of line
  (`void A::save()`) and a Kotlin extension function. Where the class also has the
  method inside its body, that one is answered and a line says which definitions are
  left out.

The part before the method is a class, not a module, package or file (`module.func`
is not read). This only narrows which definition is asked about; it links no more
calls than before.

In Rust, C++, Kotlin, Swift and the other languages where egr links a call by its name
alone, a file with two methods of one name gives the calls inside it to one of them.
The answer for such a method says so.

**A name close as text, with one near name, is answered for that name** (since 0.20).
This compares text, it does not check spelling: a different function with a similar
name (`fetch_user_account_record` → `fetch_user_account_records`) can be taken, so
read the first line. It happens only when all of these hold: no function has the name;
it is not written as `Class.method`; the "Did you mean" rule finds exactly one name;
both names have at least 12 characters and the same number of words (unless only
separators or capitals differ); at least 85% is unchanged (edit distance
against the length of the longer name); leading underscores are the same, and so are
all numbers in the name; and in each word that differs, the shared beginning is at
least 70% of the longer word (`decorative` for `decorator` yes, `transfer` for
`transform` no). With `--file`, the near name must be defined in that file. The first
line says what was answered:

```text
no function named "_decorative_infos_for_class" is in the graph — these are the results for "_decorator_infos_for_class".
callers(_decorator_infos_for_class):
  uses_it (deco.py)
```

The exit code is `0`. With `--json` the output is then
`{"requestedSymbol": "...", "symbol": "...", "graph": [...]}` and not the bare array, so
a script cannot take the callers of one name for those of another; the sentence also
goes to stderr. What writes to the graph (`feedback`) takes ids exactly as written.

**`--text-check` searches the files for what the graph does not link** (since 0.20).
It reads the files of the index as they are on disk and lists, after the usual answer,
the lines that say `<symbol>(` and have no link in the graph. Without the flag the
output does not change by a byte.

```text
$ egr callers alpha --text-check
callers(alpha):
  beta (a.ts)
  ⚠ 1 more call site(s) of the name "alpha" were not linked to a function, so their callers are not listed; search the source for the name to find them.
text check: lines that say "alpha(" and have no link in the graph. Text matches, NOT verified callers (each can be another thing of the same name):
  top.ts:3
  searched 2 indexed file(s), 0 of them changed since the index. Not found: files added since, not indexed or excluded; calls under another name or without parentheses.
```

**These are text matches, not callers.** A line can call another function, a method of
the same class, or a parameter that happens to have the name. Read it before you count
on it. An empty list does not show that nothing else calls the symbol.

- At most 20 lines are listed, with the total. A file changed after the index is marked
  `[changed since index]`; an indexed file that is gone is counted.
- Left out: comments and strings (code inside `${...}` or an f-string is searched),
  definitions and signatures, and calls inside a function that the graph already links
  to the name.
- Only counted: calls written on something (`x.alpha(`, `A::alpha(`); calls in a file
  that imports the name from outside the project (with `import` from a built-in Node.js
  module; in Python a module that no file of the index answers to, packages included; a
  name from an npm package is listed); with `--file`, calls in functions that the graph
  links to another definition.
- Not found: a call under another name (`import { alpha as b }`), without parentheses
  (Ruby, shell) or through a value; `alpha[int](1)` in Go, `alpha!()`, type arguments
  that hold parentheses, and a `(` on the next line; and any call in a file that was added
  after the index, excluded, or written in a language egr does not index.
- A file that cannot be parsed here is counted, and its lines are listed as they are,
  comments and strings included.
- With `--json` the output is an object, not the bare array:
  `{"graph": [...], "textCheck": {"name", "matches": [{"file", "line", "changedSinceIndex"}], "total", "notListed", "searched"}}`.
  `graph` is what the array holds without the flag. `notListed` counts `onSomething`,
  `importedFromOutside` and `linkedToAnotherDefinition`; `searched` holds `files`,
  `changedSinceIndex`, `missing`, `unreadable`, `unparsed` and `rootsNotHere`.

On 5,625 indexed JavaScript and TypeScript files, eight names took 0.75 to 1.31 s with the flag and about 0.40 s without it (macOS, one run each; every file there was at most 20 KB). Larger files take longer: on a project of only 694 files, but with much larger ones among them, one very common name took 1.2 to 1.6 s.

### `callees <symbol> [--depth N] [--file <path>]`

Functions that `<symbol>` (transitively, up to `--depth`, default 1) calls.

```bash
egr callees createMcpServer
```

> `--depth` is clamped to `1..10`. A symbol is matched by **name**; if a name is
> reused across files, all matches are considered. `callees` follows the same
> rules as `callers` for a shared name: the output says how many definitions it
> combines, `--file` narrows it, a file with no such definition is an error, and
> `--json` is the bare array with the warning on stderr, as for `callers` (an
> answer for a near name is an object there too).

### `impact <spec-id> [--max-hops N]`

Decisions in the impact chain of a spec — which `Decision` nodes affect this
`Spec`, via the direct `IMPACTS` edge plus a multi-hop `SUPERSEDES` chain
(`--max-hops`, default 3, clamped to `1..10`).

```bash
egr impact SPEC-001
egr impact SPEC-001 --max-hops 5 --json
```

Each result row shows the decision `id`, how it was reached (`direct` |
`supersedes`), and its `title`.

`impact` and `implementers` take a **spec** id only. For an id the graph holds as
something else (a decision such as `ADR-001`, a doc, a function) they exit `1`,
say which kind of node it is, and point to `egr related <id>`, which lists what
is connected to it. An id no node has is reported as not in the graph.

### `feedback <type> <node-id> [--label L] [--source NAME]`

Evolve a node's SAGE confidence from one feedback event.

- `<type>`: `test_fail` (negative, weight 1.0), `test_pass` (positive, 0.4),
  `human_fix` (positive, 0.6), `status_change` (neutral).
- `--label`: `Function` (default) | `Spec` | `Decision` | `Doc`.
- The node is matched by **id** (for `Decision` / `Spec` the id is e.g.
  `ADR-1` / `SPEC-1`; for `Function` it is the scope-qualified id such as
  `src/a.ts#a`).
- `--source`: who reports. Without it, or with an empty or blank value, the
  report belongs to the one unnamed source.

```bash
egr feedback test_fail "src/api/server.ts#createServer"
egr feedback human_fix ADR-002 --label Decision
egr feedback test_pass "src/api/server.ts#createServer" --source ci
```

**One source cannot raise a node without end.** What one source added to a node
minus what it took away, counting only amounts that took effect, is at most
0.25. It can give back all it took off (one exception below); another name has its own
allowance; lowering is not limited. All reports without a name are one source,
whether they come from the command line, the MCP tool or `POST /graph/ingest`.
**The name is not verified:** a new name gets a new allowance, so this stops
repetition, not someone posing as somebody else.

When part of a rise is held back, the output says how much and why, and `--json`
carries `blocked` and `blockedReason: "source-limit"`:

```text
src/api/server.ts#createServer: 0.5 → 0.5 (0.1 not added: source "ci" has reached its limit of +0.25 on this node)
```

On a graph made by an earlier version, what a node is missing from 1.0 counts as
taken by the unnamed source, so reports without a name can bring it back to 1.0.
The same goes for a node an earlier version writes to after this one lowered it: only
reports without a name can give everything back, and a named source starts again
with an allowance of 0.25.
This adds no migration and no backup of its own. A node that never had a confidence starts at
0.5 and one source takes it to 0.75.

Prints `before → after`. An id/label the graph does not contain is an error
(exit `1`, `no Function node with id "X" is in the graph`).

### `top <label> [--limit N]`

Highest-confidence nodes of a label, confidence-descending.

- `<label>`: `Function` | `Spec` | `Decision` | `Doc`.
- `--limit`: default 10, clamped to `1..1000`.

```bash
egr top Function --limit 20
egr top Decision --json
```

### `communities [--limit N] [--include-unclustered] [--json]`

Function-call clusters (Louvain over `CALLS` edges), one row per member with
its `communityId`. On a real project that is every function in the graph —
megabytes of `--json`. `--limit N` keeps the **N largest communities**, each
with all of its members (largest first on ties, the smaller community id);
it counts communities, not rows, because half a cluster is not a cluster. The
text output says `showing the N largest of M communities` when it cut
something. `N` must be a positive whole number.

A function with no `CALLS` edge (nothing calls it, it calls nothing) belongs to
no community; the engine labels all of them `-1`. On a real project that was
1,813 functions, which came out as the largest "community" and filled every
`--limit`. They are therefore **not a community**: not counted by `--limit` or
in `M`, and **not listed** unless you pass `--include-unclustered` (then they
are marked `unclustered`, `communityId` `-1`). Their number is always reported:
the last line of the text output is `unclustered: N function(s) have no CALLS
edge and belong to no community`.

`--json` prints a report, not a bare array (changed in 0.13.0-beta.5):

```json
{
  "communities": [{ "id": "…", "label": "Function", "name": "ringOne", "communityId": 0 }],
  "communityCount": 2,
  "shownCommunities": 1,
  "unclustered": { "count": 3, "listed": false }
}
```

`communities` holds the rows as before (with `--include-unclustered`, the
`-1` rows too); `communityCount` is the real communities in the graph and
`shownCommunities` how many of them `communities` holds. Needs the ALGO
extension (see below).

```bash
egr communities --limit 5 --json
egr communities --limit 5 --include-unclustered
```

### `refs check <path...> [--json]`

Check file-path and symbol/function references (in backticks) inside
Markdown files or directories — memory notes, CLAUDE.md/AGENTS.md, any
`.md` — against the graph and `git`. Read-only: it does not modify the
graph or the files it checks (see EGR README, ["What EngramGraph does not
store"](../README.md#what-engramgraph-does-not-store) — this is a checker,
not a second memory store). Each reference gets one of four answers, never
guessed:

- `present` — still resolves.
- `moved` — the file/symbol is in the graph or on disk, at a different
  location. Rename detection uses `git log --diff-filter=R -M`; a plain
  file not in the graph at all (a config file, a doc) is still checked this
  way.
- `missing` — not found in the graph, and no rename was found either.
- `unresolvable` — not enough information to say present or missing (e.g.
  the reference names a repo this graph was never told to index — never
  reported as `missing`, which would be a false claim of certainty).

Extraction is deliberately conservative: only backtick-quoted tokens are
considered, a bare word with no path shape or `(...)` call shape is not
extracted at all, and same-named functions in different files are reported
as candidates rather than guessed at.

A call-shaped token is checked as a symbol only in the form `name()` or
`a.b()`. One that contains whitespace, an operator character
(`+ - * % < > = ! & | ^ ~ ? : , ;`) or anything between its parentheses —
`Sum(SendCnt)`, `min(x, y)`, `Count(a) + Count(b)` — is an expression quoted
from some other language, not a symbol of the repository: it is reported
`unresolvable` and nothing is searched for it. A `missing` symbol names the
commit where its definition last changed, and that commit contains the
definition text.

A symbol is `missing` only when its definition is found in the git history of
a place the index could have looked at. History under the fixed skip list
(`dist`, `build`, `vendor`, `node_modules`, …), in minified files (`*.min.*`)
and under the `--exclude` patterns the root was last indexed with (recorded in
the parse-health manifest) does not count: a front-end bundle's
`date:function(t){…}` is not evidence that PHP's `date()` was ever a function of
the repository. Names that belong to a language or its standard library (PHP
`date`, `count`, `trim`; JavaScript `parseInt`, `map`; C# `ToString`; Python
`len`; the list is `src/cli/builtin-functions.ts`) and that the graph does not
define are `unresolvable`, with the reason, and the history is not searched for
them — a project that defines its own `count` is answered by the graph as usual.
The price is stated, not hidden: a repository function that really was deleted
and shares such a name is reported `unresolvable`, not `missing`. A `missing`
symbol's reason ends with `(defined in <path>)` — the file, relative to the
index root, whose diff in that commit holds the definition — so the reader can
judge it.

**Exit status**: `1` when any reference is `missing` (the full report is still
printed), `0` otherwise — `unresolvable` never fails the run. Until 0.13.0 the
status was `0` either way.

```bash
egr refs check MEMORY.md
egr refs check ./notes --json
```

### `cochange <file> [--limit N] [--commits N] [--max-files N] [--repo <dir>] [--json]`

Files that changed in the same commits as `<file>`, most often first, read from the **local git history** (XSPEC-514 R2). The call graph cannot see a file that has to change with another for a reason no call expresses (a test, a document, a schema, a sibling module); the history can. It reads only `git`: no model, no network, and **the graph is not opened**, so it works with no `.engram/graph.db` and while another process holds the graph.

```bash
egr cochange src/model.py --limit 5
#  cochange(src/model.py): 41 commit(s) used of the last 44 non-merge commit(s) that touched it (limit 200); 3 skipped for changing more than 30 files
#    17  src/schema.py
#    12  tests/test_model.py
#    ...
egr cochange --json -- -odd-name.py      # a file name that starts with "-": options first, then "--", then the name
```

- **What is counted.** Of the last `--commits` (default 200) **non-merge** commits that touched the file, every commit that changed **more than `--max-files` (default 30) files** is skipped: a sweep says nothing about which files belong together. A commit of exactly 30 files is used; the count includes `<file>` itself. Each remaining commit adds one to every *other* file it changed. `--limit` (default 10) keeps the top of the ranking; ties are ordered by path. The three numbers are positive integers, anything else is an error.
- **The denominators are part of the answer.** The first line says how many commits were used and how many were skipped for size; `--json` carries `commitsExamined`, `commitsUsed`, `commitsSkippedLarge`, `commitsSkippedShallowBoundary`, `maxCommits`, `maxFilesPerCommit`, `totalFiles` (before `--limit`) and `cochanged: [{ file, count, existsAtHead }]`.
- **Renames are not followed**, and merge commits are not counted (`renamesFollowed: false`, `mergesIncluded: false` in `--json`). A rename is a delete of the old path and an add of the new one, so the history before a rename is credited to the old name, not the new one. Following a rename would need a similarity guess, and a guess is not history. Asking about the new name starts its history at the rename.
- **Is it still there?** Every row carries `existsAtHead` (`--json`; the text output marks `(not at HEAD)`): whether the path is still in the tree of `HEAD`, from one `git ls-tree` for the whole answer. A file that was deleted, and **the old path of a renamed file**, are `false`: that is expected, since renames are not followed. Such files are **listed, counted and ranked like any other**, nothing is filtered. If git cannot list `HEAD`'s tree the field is `null` (text: `(HEAD unreadable)`), meaning not known; it is never defaulted to `true` or `false`. It is about the committed tree, not the working directory.
- **Paths.** `<file>` is relative to the current directory (or to `--repo <dir>`, a directory inside the work tree) or absolute; the results are paths relative to the repository root. A file name that starts with `-` goes after `--` (the options before it), is never read as an option by git, and a name with `*` or `[` is that file, not a pattern.
- **A shallow clone** (`git clone --depth N`, the default of most CI checkouts) says `shallow: true` and prints a note: the history before its depth is absent, so counts are lower bounds. Its boundary commit, which git shows as if it had added every file, is left out and counted in `commitsSkippedShallowBoundary`.
- **無法判定 (cannot determine) is exit 1, never an empty list.** The directory is not inside a git work tree; no commit reachable from `HEAD` touches the file (never committed, or a path that does not exist); the path is a directory or outside the repository; `git` is missing, fails, or does not finish within 60 s (it is killed); or every commit that touched the file was skipped (as too big, or as the shallow boundary). The message goes to stderr as `egr: cochange: 無法判定 (cannot determine) — <reason>`; with `--json`, stdout also carries `{ "status": "undetermined", "file", "reason" }`. `(none)` with exit `0` means the file has usable history and nothing else ever changed with it.
- Measured, not promised: on 40 later commits of one repository, adding the two files this ranks first to the call graph's answer raised the F1 from 0.20 to 0.23 (experiment 3, facts F27; one repository, not yet a result of XSPEC-514 R4). It is a signal to read next to the call graph, not a replacement for it.

### `diff-impact <git-ref> [--json]`

The functions your working tree changed since `<git-ref>`, read from the **indexed graph** (DEC-152 L1; the idea of answering "who is hurt by this PR" in one call is borrowed from CodeGraph's `pr_context`). Reviewers and agents used to ask `callers` one symbol at a time; this asks git which lines differ, finds the functions those lines are in, and answers for each: did the change reach the **signature line** or only the **body**, who calls it **directly**, and does any **test** call it. Read-only: it runs `git diff` and plain graph queries and writes neither.

```bash
egr index . --incremental          # bring the graph up to the files you edited
egr diff-impact origin/main
#  diff-impact vs origin/main (working tree): 3 changed function(s) in 1 file(s); 2 file(s) differ in all
#
#  src/calc.ts
#    add (src/calc.ts:1-3)  signature line changed (and the body)
#      direct callers (1):
#        testAdd (test/calc.test.ts:2) [test]
#    scale (src/calc.ts:5-8)  body only
#      direct callers (1):
#        compute (src/app.ts:2)
#    helper (src/calc.ts:10-12)  body only
#      direct callers: (none in the graph)
#
#  no test caller: scale, helper
#  … (abridged: the real output also lists the files that are not source code, and ends with two lines explaining "signature" and the test judgment)
egr diff-impact HEAD~3 --json      # the same, as data
```

- **What counts as changed.** `git diff -U0 <git-ref>` against the working tree (staged and unstaged edits), plus untracked files that are not ignored (a new file is entirely new). A function is changed when a changed line falls inside its `start_line` to `end_line`; a function nested in another is reported with it. Changed lines that sit in **no** function (top-level code, imports) are listed under "changed lines in no function" (`outsideFunctions`), including lines deleted there.
- **Signature or body.** `signature`: a changed line covers the **first line** of the definition (`signatureChanged`; a new function is marked `added`). `body`: only later lines changed. This is the first line only: a change to the second line of a multi-line parameter list is a `body` change, and a function written on one line has its signature and body on that line, so any change to it is `signature`.
- **Direct callers** are the functions with a call edge to it, from the graph, with the file and line of each caller and the confidence of the edge. The edge that says "this file defines this function" is not a call and is not counted; a function's call to itself is left out. The test is **direct callers only**: a function a test reaches through another function has no test caller here.
- **Which callers are tests is a guess from the file path** (for example `test/`, `tests/`, `__tests__/`, `*_test.*`, `*.test.*`, `*.spec.*`, `test_*.py`, plus `examples/` and `benches/`, where a caller exercises the function too), because the graph has no test marker. The output says so. The blocks below are only produced in test files (`test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*` and the like), not in `examples/` or `benches/`. In a JavaScript or TypeScript test file the callbacks of `it`, `test`, `describe` and their hooks are functions of the graph (named `it: <title>`, `describe: <title>`, `beforeEach: <anonymous>@<line>`), so `it("...", () => add(1, 2))` is a test caller of `add`. An anonymous block in another language (RSpec's `it "..." do`) is not seen. A function in a test file is not listed under "no test caller" (`untestedFunctions` in `--json` holds the ids).
- **The graph has to match the files.** The graph holds the line numbers of the files **as they were indexed**. A source file edited after the index (the same file-time rule as the "index is behind" note) is **not analysed**: it is listed under "NOT analysed" with `egr index <dir> --incremental` as the command to run, and the answer is `incomplete`. Also listed there: a source file no index run holds, a deleted file (its functions are no longer in a current graph), a file that failed to parse, and a function with no recorded end line. Changed files that are not source code (`README.md`) are named under `ignoredFiles` with the reason, not skipped silently.
- **Exit status.** `0` when every changed source file was analysed, with or without findings. `1` with the **full report on stdout** and one `egr: diff-impact: INCOMPLETE — <file> [<reason>]: <what to run>` (`<reason>` is one of `stale`, `not-in-graph`, `deleted`, `parse-failed`, `unknown-range`) line per file on stderr when some file could not be analysed (also under `--json`, whose `status` is `"incomplete"` and `notAnalysed` lists them). `1` with no report when the command could not run: a ref git does not know, a directory that is not a git work tree, a graph that another process holds locked, or a graph written before `Function.end_line` existed (a query does not change the graph: run `egr index <dir>` once, which adds the column and fills it for the files it reads; `--clean` is not needed).
- `--json` carries `ref`, `status`, `filesChanged`, `functions` (`id`, `name`, `file`, `startLine`, `endLine`, `change`, `signatureChanged`, `bodyChanged`, `added`, `isTest`, `callers` [`id`, `name`, `file`, `line`, `isTest`, `confidence`], `hasTestCaller`), `untestedFunctions`, `outsideFunctions`, `ignoredFiles`, `notAnalysed`, `testJudgment`, `typeMemberUsers` (below) and, when the graph's index health has something to say near the answer, `indexHealth`.
- Not covered by this command (decided, not forgotten): a suggested reviewer (git blame statistics) and the documents a changed file name matches (that is `egr refs check`).

#### Changed type members (`typeMemberUsers`)

When a changed line is in no function but inside a type (a property, a field, a constant, an enum value, the header of a class), the report also lists the files that mention it (XSPEC-551):

```bash
# after editing the property `total` of the class `Order`
egr index . --incremental     # a file edited after the index is not analysed
egr diff-impact HEAD
#  changed type members, and the files that mention them (matched BY NAME, not by the graph):
#    Order.total (src/order.ts:2)
#      mentioned in 2 other file(s) (Order and total):
#        src/invoice.ts:14
#        test/order.test.ts:8 [test]
```

- **It is a name match, not a resolved reference.** The graph has no "uses this type" relation, so these files are kept apart from the callers: `functions` and `outsideFunctions` are exactly what they were without it, and `affected-tests` does not use it. A file that mentions another type or member **of the same name is listed too**. A file that uses the member **without naming the type** (an inferred type), or through an alias, reflection or a string, **is missed**. Expect many of the listed files to need no change.
- **What is looked up.** A line of a member: the files that mention the type name **and** the member name. The type's own declaration line, or a line whose member cannot be told (an indexer, an operator, an unnamed tuple field, a PHP `use Trait;`): the files that mention the type name. A blank line, a comment, a docstring, a line of brackets only or of attributes / decorators only: nothing. A line that declares one member inside another counts for the outer one (`nested: { deep: number }` is `nested`); names side by side (`int a, b;`) are each looked up. The file that declares the type is never listed itself. Only identifiers in the syntax tree count, so a name in a comment or a string is no mention, while one inside an interpolated expression is.
- **Deleted and renamed members** are read from the file as it was at `<git-ref>` and looked up by the name they had (`removed`; the new name is `added`). A type that is new or gone gets one entry for itself and none per member. A deleted or renamed method is not looked up by its old name and is said to be so (`deleted-function`); a method signature of a TypeScript or Go interface is looked up. A deleted **file** stays under "NOT analysed", as before.
- **Languages:** TypeScript / JavaScript, Python, Go, Java, C#, Rust and PHP. Files are searched within one language family (a C# change never lists a Java file; TypeScript and JavaScript are one family). Any other language is listed as `unsupported-language`, which does not mean nothing uses the type. Not covered in any language: top-level constants (`export const X`), an attribute assigned in a Python method (`self.x = ...`) or a PHP constructor-promoted property or a TypeScript constructor parameter property (all are lines of a function), the header of a Rust `impl` block (`impl-block`), and the relation between an interface and its implementations.
- **Searched when asked.** The files the index lists are read from disk at that moment, so nothing is added to the graph or to `egr index`, and a change that reaches no type reads no file but the changed ones. What could not be searched is said: an indexed file that cannot be read (`search.unreadable`), source files of the repository the index does not list (`search.notIndexed`), a file whose broken syntax hides whether it is a user (`undetermined`), changed lines that were not looked up (`notTraced`), and a changed file that was not analysed at all (`notAnalysed`, for example one edited after the index), whose types were not looked up. `complete` is `false` in each case; the exit status is the one described above. `.d.ts` files are not indexed, so they are neither searched nor counted as missing. A graph that holds several indexed directories is searched in all of them.
- **Length.** The text lists at most 20 files per member and says how many more there are; `--json` has all of them (`search.notIndexed` gives the count and at most 20 names in both).
- `typeMemberUsers` in `--json`: `match` (always `"name"`), `note`, `complete`, `entries` (`type`, `typePath`, `member` (`null` for the type itself), `change` (`changed`, `added`, `removed`), `file`, `lines`, `oldLines` when only deleted lines led there, `users` [`file`, `line`, `isTest`], `undetermined`), `notTraced` (`file`, `reason`, `lines`, `oldLines`, `detail`; `reason` is one of `unsupported-language`, `syntax-errors`, `unreadable`, `deleted-function`, `impl-block`, `unnamed-type`) and `search` (`filesSearched`, `unreadable` [`file`, `reason`], `notIndexed` {`count`, `sample`}). `users[].file` is the name the graph uses, as in `callers[].file`; `entries[].file` is relative to the repository.

### `affected-tests <git-ref> [--depth N] [--list] [--json]`

The test files to **run first** for what your working tree changed since `<git-ref>` (XSPEC-541; `vitest related` does this by imports for TypeScript, this does it by the call graph, function by function, for every language egr indexes). It finds the changed functions exactly as `diff-impact` does (same rules, same refusals), walks up the graph's call edges from each one through up to `--depth N` calls (default 10, which is also the most; a chain longer than 10 calls ends in `walk-truncated` and `narrowed: false`; `explore`'s `impact` keeps its own default of 3), and keeps the functions in test files. Read-only. After an upgrade, the first answer may be `narrowed: false` with `call-sites-not-recorded`: run `egr index <dir>` once and ask again.

```bash
egr index . --incremental          # bring the graph up to the files you edited
egr affected-tests origin/main
#  affected-tests vs origin/main (working tree), tests within 10 call(s) of a changed function: 1 test file(s)
#    a.test.ts
#      reaches g (src/b.ts) in 2 call(s) via testF
#
#  narrowed: true — every change the call graph can see is reached by a listed test
#  … (abridged: the output ends with the note that the list's accuracy has not been measured)
egr affected-tests origin/main --list    # a.test.ts   (or exactly ALL)
```

- **Its accuracy has not been measured yet.** Treat the list as the tests to run first for quick feedback, and **do not skip the other tests on the strength of it**. A test that reaches the code through an HTTP route, a dynamic import, a mock or reflection is not in the call graph, and a test written as an anonymous block outside JavaScript and TypeScript files (RSpec's `it "..." do`) has no caller node, so it is not found. (In a JavaScript or TypeScript test file the callbacks of `it`, `test`, `describe` and their hooks are functions of the graph, so those are found, unless the callback is passed by reference or wrapped by something not in the list: see the CHANGELOG entry for XSPEC-544.) A missed test is a bug let through. Test files are told by path (`test/`, `tests/`, `__tests__/`, `*_test.*`, `*.test.*`, `*.spec.*`, `test_*.py` ...).
- **Each test file** says which changed function it reaches, in how many calls (the fewest), and through which of its test functions. A changed file that is itself a test file is listed (`changed: true`), whether or not it reaches a changed function.
- **`narrowed: true|false`**, with every reason. It is `false` (run the whole suite) when any of these holds: a changed function that is not test code and that no test reaches within the depth (`untested-function`); a changed file that is not source code egr indexes, such as configuration, dependencies, documents or prompts (`non-source-file`, except the documents described in the next paragraph); a changed line in no function, such as top-level code, an import or a constant (`outside-function`); a changed source file `diff-impact` could not analyse (`not-analysed`); a call site the call graph holds no edge for on the walk, or a walk cut short (`ambiguous-call-sites`, `top-level-call-sites`, `walk-truncated`, `call-sites-not-recorded`: next paragraph). A changed function that shares its name with another function of the same file (two classes with a `run` method) counts as reached by no test: the walk goes by name and file, so a test it finds may reach the other one; such tests are still listed.
- **A test the call graph cannot see is a reason too** (`ambiguous-call-sites`, `top-level-call-sites`, `walk-truncated`, `call-sites-not-recorded`). The walk up from a changed function only follows the edges the index could draw, and `narrowed: true` says the walk found everything, so what the index could not draw must be able to block it. `egr index` records, per name, the call sites it could not link, in the parse manifest, and `affected-tests` checks every function the walk meets (the changed ones and every caller found): **`ambiguous-call-sites`**: several functions of the project carry that name, so calls to it from files that define none of them were skipped (`r.ServeHTTP(w, req)` with two `ServeHTTP` in the project; the reason says how many call sites), and so was a call on a receiver that landed on the calling file's own function of that name while other functions carry it too (a test file with a fake `Run` that also calls the real `a.Run()`: the receiver's type is not known). **`top-level-call-sites`**: a call to that name sits in no function (a package-level `var x = sync.OnceValue(func() T { return New() })`, module-level code, a class body outside a method; the same holds for a Python or JavaScript module's top level), so it has no caller node. The name is matched, not the function, because the index does not say which function a skipped call meant: every function of that name blocks, which can only add fallbacks, never a missed test. **`walk-truncated`**: `--depth` stopped the walk while a function at the last depth still has callers (a larger `--depth` reads further; at `--depth 10`, the default and the most, a longer chain can only be covered by the whole suite). **`call-sites-not-recorded`**: an index root has no such record (written by an older egr, or built only through the MCP `index_code` tool; run `egr index <dir>` once, with or without `--incremental`). Calls that the language rules out (see `index`) are not recorded and do not block. Still not seen, as the note says: a test that reaches the function through an interface, a function value stored elsewhere (such as a function passed into another module in an object or a field and called there), a callback or reflection.
- **A changed import or constant is traced, not always a reason** (XSPEC-545 R1; JavaScript, TypeScript and TSX only, every other language keeps `outside-function`). A changed line outside every function that defines a name (an `import` binding, or a top-level `const` / `let` / `var`) makes the functions of the same file that use the name count as changed functions, and their tests are found with the same walk and depth. When every one of those functions is reached by a test (or is test code), the line gives no `outside-function` reason and the test files are listed. The reason stays when the line is top-level code that runs (`init()`, or an initializer with a call, `new`, `await` or a function); when the name is exported (`export const`, `export { X }`, `export default X`, `module.exports` / `exports.`), because another file may use it and that is not followed; when no function uses the name, or a use is outside every function (another top-level initializer, a top-level callback, a class field); when the hunk deletes lines; and when the line is a comment, a blank line, a class or a type. A name is found by its text, so a function with a parameter of the same name counts as a user (more tests are listed, never fewer). When in doubt it blocks.
- **A changed document that no test and no source file mentions is not a reason** (XSPEC-545 R2). Only a file that looks like a document may be let through: `.md`, `.mdx`, `.markdown`, `.rst`, `.adoc`, `.txt`, an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`, `.webp`, `.ico`), or a file without an extension named like `LICENSE`, `NOTICE`, `AUTHORS`, `CODEOWNERS`, `README` or `CHANGELOG`. **Every other file that egr does not index keeps `non-source-file`**: a `.sh`, `.sql`, `.css`, `.html`, `.json`, `.yml`, or a source file in a language egr does not index (`.swift`, `.lua`), because a program or a test can read it without naming it. A document gives no reason when **no test source and no source file of the program mentions its file name or the path of the folder it is in** (or of a folder above it). What is scanned is read from the work tree as it is now, from the files git lists (tracked, or untracked and not ignored; `node_modules` is skipped): every source file, meaning a file with an extension egr indexes (a program that names `readFileSync("src/prompts/x.txt")` reads it at run time, so its text counts like a test's), and the test configuration whatever its extension: `vitest.*`, `jest.*`, `playwright.*`, `cypress.*`, `karma.*`, `ava.*`, `.mocharc*`, `mocha.opts`, `pytest.ini`, `tox.ini`, `setup.cfg`, `pyproject.toml`, `conftest.py`, `phpunit.xml*`, and `package.json` (only its `scripts`, `jest`, `vitest`, `mocha`, `ava`, `c8`, `nyc`, `lint-staged` and `husky` keys, because `"files": ["CHANGELOG.md"]` says nothing about a test). Other files under `test/` (data, a large fixture) are not scanned, so they cannot switch the feature off. The match is a plain substring and ignores case, so `a.md` is found inside `data.md`; that can only block more, never less. A folder of one segment is matched as `docs/` (the bare word `docs` is in every test), a folder of two or more segments as written (`docs/guide`); a file at the top of the repository is matched by name only. **The reason stays, mentioned or not,** for a fixture (`fixture` or `testdata` in the path, `__snapshots__`, `__mocks__`), a translation (a `locale`, `i18n` or `l10n` folder), configuration and dependency or build lists of any language (`package.json`, lock files, `requirements*.txt`, `constraints*.txt`, `go.mod`, `Cargo.toml`, `pom.xml`, `*.csproj`, `tsconfig*`, `*.config.*`, `.env*`, `Dockerfile*`, `docker-compose*`, `Makefile`, `CMakeLists.txt`, any dot-file or file under a dot-folder such as `.github/`), and a file in a test directory or named like a test. **If any file that has to be scanned cannot be read, or is larger than 4 MiB, the reason stays for every file in that run;** a file that git lists but that is deleted from the work tree is skipped; the reason also stays when git cannot list the files. **Not seen:** a test or program that builds the path from pieces or reads a folder without naming it, and a file named only in a language egr does not index. When in doubt it blocks. `--list` still prints only `ALL` when any reason is left.
- **The graph's own files are not changes.** With the default graph location (`./.engram/graph.db`) the database and the files beside it sit in the work tree, untracked. They, any file beside the graph named after it, and anything under an `.engram` directory are not counted as changed files; they are named in `graphFilesIgnored`.
- **`--list`** prints the test file paths only, one per line, for a CI script. When `narrowed` is false, stdout is exactly `ALL` and the reasons go to stderr, so `if [ "$(egr affected-tests origin/main --list)" = ALL ]` runs everything. When stdout is not `ALL`, the list is the tests to run first and the other tests must still run: until its accuracy is measured, do not treat it as grounds for skipping any. With `--json`, `--list` wins. **Any failure under `--list` also leaves stdout exactly `ALL`** (a ref git does not know, a missing `<git-ref>`, a bad `--depth` or option, a locked graph, a file edited after the index, any other failure): the error goes to stderr and the exit status is not 0, so a script that reads only stdout runs everything instead of nothing. **When nothing changed, stdout is empty and the exit status is 0**: there is nothing to test.
- **Exit status.** `0` for both answers (`narrowed` true or false is not an error). `1` when a changed source file was edited after the index: the report is still printed (`narrowed: false`, `ALL` under `--list`) and stderr says `egr: affected-tests: INCOMPLETE — <file> [stale]: ... run "egr index <dir> --incremental"`. `1` with no report when the command could not run: no `<git-ref>`, a `--depth` that is not an integer from 1 to 10, a ref git does not know, a directory that is not a git work tree, or a graph another process holds locked. Under `--list` stdout is still exactly `ALL` for each of these.
- `--json` carries `ref`, `depth`, `narrowed`, `reasons` (`kind`, `file`, `function` for `untested-function` and the call-site reasons, `detail`), `tests` (`file`, `changed`, `reaches` [`function`, `functionId`, `functionFile`, `hops`, `via`]), `stale`, `graphFilesIgnored`, `note`, `testJudgment` and, when the graph's index health has something to say near the answer, `indexHealth`.
- CLI only; there is no MCP tool for it yet.

### `anchor <path> [--direction both|called-by] [--dry-run] [--json]` and `anchor --strip <path>`

Writes what the graph already knows about each function as a comment block directly above it, so an assistant that only greps or reads files sees who calls what without having to ask (the idea is borrowed from the CodeAnchor paper, arXiv:2606.26979). It reads the graph and **writes your source files**; `--strip` takes every block out again, byte for byte.

```bash
egr index . --incremental                 # the graph must be current: anchor refuses a graph that is behind
egr anchor proj/                          # writes the blocks; the graph is now behind (the lines moved)
#  anchor: 3 block(s) for 3 definition(s) in 2 changed file(s) of 2 under proj/ (direction: both)
#    bytes: source 268, blocks add 379 (141.4%); both directions would add 379, called-by only 184
#    note: 2 file(s) changed, so the graph is now behind them (and its line numbers moved): run `egr index <dir> --incremental` before the next ...
egr anchor --strip proj/                  # every file is back to the bytes it had
#  strip: 3 block(s) removed from 2 file(s) of 2 scanned under proj/ (379 bytes)
```

What a block looks like (this is the real output for a two-file TypeScript project; Python, Ruby and shell use `#`):

```ts
export class Shape {
  // egr:anchor v1 begin
  // in-class: Shape
  // calls: helper (src/b.ts)
  // called-by: compute
  // file-defines: area, compute
  // egr:anchor v1 end 11b9148e
  area(): number {
    return helper(2);
  }
}
```

- **Which lines.** `calls:` and `called-by:` are the CALLS edges out of and into the function (the other file is named in parentheses; no line numbers, so the text does not change when lines move). `in-class:` is written when the function's id is `<Class>.<name>` and the file has a Class node of that name. `file-defines:`, `file-imports:` and `file-imported-by:` (the DEFINES and IMPORTS edges of the file) are written once per file, in the block of its first definition. Each list shows at most 8 names, then `+N more`, sorted, so a second run gives the same text.
- **What is not written, because the graph does not hold it.** *Inheritance*: there is no inheritance edge in the schema and `egr index` does not read `extends`, so no inheritance line is written and none is guessed from source text. *A block above a class*: the Class table has no line, so only functions are placed. *Imports outside C/C++ and shell*: IMPORTS edges are drawn for `#include` and `source` only, so for other languages the two `file-imports` lines never appear. Test blocks (`it`, `describe` callbacks) get no block of their own, but a call from one shows in the `called-by` of the function it tests.
- **Where.** On its own lines directly above the first line of the definition (the line the graph gives), indented like it, with the file's own line ending. In Go that puts the block inside the function's doc comment group while it is there. A comment that is about the next line (`eslint-disable-next-line`, `@ts-ignore`, `@ts-expect-error`, `prettier-ignore` and the like) stays next to it: the block goes above that comment. A definition whose line is text between JSX tags gets no block and is listed (`unsafe-position`), since the page would show it.
- **Languages.** `//` for TypeScript, TSX, JavaScript, C#, Go, Java, Kotlin, Rust, C, C++, Dart and Swift; `#` for Python, Ruby and shell. A file that holds test callbacks (`it`, `describe`, hooks) is left as it is and listed (`test-blocks`): the graph names such a callback by its line and column (`file#test@12:3`), so a block above any function of that file would give them other ids on the next index and the graph would differ by more than its line numbers. PHP files are left as they are and listed (`unsupported-language`): a `.php` file is HTML with code islands, and a line placed by its line number cannot be shown to sit inside one. A definition whose first line is inside a string, template literal, heredoc, comment or macro is left alone and listed (`unsafe-position`), as is one whose line does not hold its name (`not-placed`). Nothing is skipped silently: every skip is in the output, and in `--json` as `skipped`.
- **Refusals (exit 1, nothing written).** A graph that is behind its files (the same `index is behind` rule `callers`, `explore` and `diff-impact` use), whose last index run failed or did not end, whose index health cannot be read, or that has no parse-health manifest. The blind spot of that rule is the same too: a file created after the last index is not in the graph and gets no block. Writing makes the graph behind again (the files are newer and their lines moved), so a second `egr anchor` needs `egr index <dir> --incremental` in between; it then takes the old blocks out first, reads the graph's lines as the lines of the anchored file, and writes the same blocks at the same places.
- **All or nothing.** The new content of every file is computed first, and each is checked: stripped again, it must equal the file without blocks. Then the files are written in place (mode kept), each is read back, and if one write fails, a file changed while egr was working, or a file does not read back as written, every file already written is put back (bytes and times) and the command exits 1 naming the file and what was restored.
- **Exact removal.** A block is `begin`, 1 to 6 key lines, and `end <hash>` (the first 8 hex digits of SHA-256 over the key lines), each a line of its own. `--strip` removes only blocks that are intact in that sense, whatever their indentation; a line that merely looks like a marker, or a block someone edited, is **kept and listed with its line number** (in the file as it is after stripping), because "nothing of ours is left" is what a delivery check wants to know. It exits 0 either way. A verbatim copy of a whole intact block is indistinguishable from ours and is removed. Bytes are handled as bytes: a BOM, CRLF, a missing final newline, tabs and a file that is not UTF-8 come back unchanged. `--strip` needs no graph.
- **Text from the project.** Names and paths go into the comment after escaping: control characters, line separators (U+2028/U+2029, which end a comment in JavaScript), bidirectional overrides and backslashes are written as `\x1b`, `\u2028`, `\u202e`, `\x5c`, and a path that holds both `implements` and a spec id is broken up so that the block cannot make the indexer draw an IMPLEMENTS edge.
- **Does re-indexing change the graph?** Not apart from line numbers. Tested on a fixture project, and by hand on a copy of EngramGraph's own source and tests (322 files): the full dump of the graph (functions, classes, modules, specs, CALLS, IMPORTS, DEFINES, IMPLEMENTS, with confidence and provider) is identical before `anchor`, after `anchor` and `egr index --incremental`, and after a second `anchor` and index, and the second `anchor` writes the same bytes as the first. In the fixture project: the nodes and edges of a project (functions, classes, modules, specs, CALLS, IMPORTS, DEFINES, IMPLEMENTS, with their confidence and provider) are the same after `anchor` and `egr index --incremental` as before, except `start_line`, `end_line`, `definition_lines` and `definition_end_lines`, which count the lines of the anchored file. After `--strip` they need the same index run again.
- **`--direction called-by`** writes only the `called-by:` line (no `calls:`, `in-class:` or file lines). **`--dry-run`** writes nothing and reports the bytes the blocks would add in both directions (`bytesAddedBoth`, `bytesAddedCalledByOnly` in `--json`).
- **Large repositories.** The default is both directions. The paper this borrows from found that in large repositories only "who calls me" holds up, but its limits (35k / 120k lines) were not copied, and there is no automatic switch. Measured here (`--dry-run`, with at most 8 names per line, over the files that can take a block, test files with callbacks left out): EngramGraph's own source and tests, 323 files in the graph of which 157 can take a block, 882 blocks, adds **13.1%** to their bytes with both directions and **9.5%** with `called-by` only; universal-dev-standards (commit 628063c3, 913 files in the graph of which 472 can take a block, 3,047 blocks, 5,065,222 bytes) adds **15.9%** and **10.4%**. Leaving out `calls:` saves 27% and 35% of the added bytes. Two repositories are two points, not a line, and the growth rises with size in both modes, so no size is named as the limit; and bytes are not what the paper blames (it blames hub functions pulling search results to the top), which this does not measure. Use `--direction called-by` for a large repository, and `--dry-run` to see what it costs.
- **What a block can be wrong about.** It states what the graph has. A call the index could not resolve (`egr index` says how many) is not in it, and a call resolved by name alone is shown like one resolved through an import: the CALLS `confidence` is not written.
- **Exit status.** `0` on success (also when some files were left alone and listed). `1` for every refusal above, a failed write (after putting the files back), a path that does not exist or holds no indexed file, a bad `--direction`, and a missing `<path>`.
- CLI only; there is no MCP tool for it.

### `setup <agent> [--scope project|user] [--remove] [--dir <dir>] [--hook-command <cmd>]`

Connect egr to a coding assistant in one step (XSPEC-542). `<agent>` is `claude-code`; `codex` is **not provided yet** (`egr setup codex` prints `尚未提供` and exits 1, and changes nothing). It reads and writes the three files below and the saved originals of the files it changes (second bullet below), and nothing else; it does not open the graph.

```bash
egr setup claude-code                 # this project: .mcp.json, .claude/settings.local.json, CLAUDE.md
egr setup claude-code --scope user    # for every project of this user
egr setup claude-code --remove        # take out exactly what the first line added
```

| What | `--scope project` (default; in `--dir`, else the current directory) | `--scope user` |
|------|------|------|
| MCP server `egr` (`npx -y -p engramgraph egr-mcp`) | `.mcp.json` | `~/.claude.json`, or `$CLAUDE_CONFIG_DIR/.claude.json` when that is set |
| PostToolUse hook, matcher `Edit\|Write\|MultiEdit`, command `egr hook post-edit` (timeout 15 s) | `.claude/settings.local.json` | `~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json` |
| A block between `<!-- egr:begin -->` and `<!-- egr:end -->` | `CLAUDE.md` | `~/.claude/CLAUDE.md`, or `$CLAUDE_CONFIG_DIR/CLAUDE.md` |

- **Existing settings are kept; egr only adds.** A hook someone else registered stays where it is and egr's group goes after it. An entry already named `egr` under `mcpServers` is never overwritten. The project-scope hook goes to `settings.local.json` (Claude Code's personal, not-committed settings file), so a teammate who does not have egr does not get a hook that cannot run; `--scope user` puts it in your own settings.
- **A file is saved before it is changed** (`.engram/setup-backups/` for project scope, `egr-setup-backups/` in the Claude config directory for user scope, mode 0600), and **what was written is read back**: if a JSON file is not valid afterwards, or `CLAUDE.md` does not hold exactly one egr block, every file this run changed is put back (the ones it created are deleted) and the command exits 1 with the reason on stderr. A JSON file that is not valid to begin with is refused before anything is written. JSON files keep their indentation, line endings and final newline.
- **Running it again changes nothing** (the output says `unchanged` for each file). A `CLAUDE.md` block from an older egr is replaced in place.
- **`--remove` takes out only what egr added.** A file that is exactly what `setup` made from its saved original (nothing else touched it since) is **put back byte for byte**. A file that has changed since keeps every change: only egr's hook, MCP entry and block are taken out (a hook group shared with another hook keeps the other hook; an `egr` entry that is not egr's is kept). A file egr created and that holds nothing else is deleted. One that existed before and holds nothing else is left as `{}` (a JSON file) or empty (`CLAUDE.md`). The saved originals go away with the remove, and so do the backup directory and `.engram/` above it when they are empty (never when anything else is in them).
- **`--hook-command <cmd>`** changes the command the hook runs (default `egr hook post-edit`, which needs `egr` on `PATH`; the output warns when it is not).
- Claude Code's own documentation lists `Edit` and `Write` as its file-editing tools; `MultiEdit` stays in the matcher for versions that have it.
- Close Claude Code before `--scope user`: it rewrites `~/.claude.json` itself.

### `hook post-edit`

The Claude Code PostToolUse hook that `setup claude-code` installs (XSPEC-542). Claude Code runs it after every edit and sends the call as JSON on stdin; it is not meant to be typed. For an edit of a source file it prints, as `additionalContext` for the agent, the **direct callers** of the function(s) the edit landed in as `name (file:line)`, and, next to them, the **top 3 files that changed together** with the edited file in git history (changed together at least twice, and still in `HEAD`).

```bash
echo '{"tool_name":"Edit","cwd":"/work/proj","tool_input":{"file_path":"/work/proj/src/b.ts","old_string":"x + 1","new_string":"x + 2"}}' | egr hook post-edit
# {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"EngramGraph: direct callers of the function(s) you just edited, found by file and position (not by name):\n- g (src/b.ts:1) has 1 direct caller(s): f (src/a.ts:2)\nFiles that most often changed together with src/b.ts in git history: src/c.ts (4x). ..."}}
```

- **The function is found by file and position, never by name.** The file as it is now is parsed again under its graph id, so the function and its current lines are known even though the graph was indexed before the edit; the lines the edit wrote (a `Write` is the whole file) pick the innermost function around them. Callers are the graph's CALLS edges into that function's id, so two functions that share a name in different files or scopes are not combined. The callers' own lines are the graph's (as of the last index, which the text says).
- **It says nothing when there is nothing to say**: not a source file, the edit is in no function, the file is not in the index, or the changed function has no direct caller. The co-changed files are shown only next to callers.
- **It never blocks and never fails: ANY error ends with exit status 0 and nothing on stdout or stderr** (no graph, a graph another process holds locked, bad JSON, a file that is gone, an option it does not know), **provided `egr` is on `PATH`**: a command the shell cannot find is the shell's error, which nothing in egr can catch. It opens the graph read-only and never creates one, and **with no graph it writes nothing at all** (not even the `.engram/` directory).
- **A record of its use**: with a graph, every handled edit of a source file appends one line to `hook-usage.tsv` beside it (`.engram/`): time, session, file, functions, lines attached, and a note saying why nothing was attached (or `error: <kind>`).
- Only direct callers; a call inside an anonymous callback has no caller in the graph, except in a JavaScript or TypeScript test file, where the callbacks of `it`, `test`, `describe` and their hooks are functions of the graph. A function added since the last index is not in the graph and so has no callers to show.

### `lint <dir> [--exclude <glob>]... [--json]`

Two ways the replacement relations of the spec/decision documents under `<dir>` disagree with themselves (DEC-140). It reads the same Markdown documents `egr index <dir> --docs` reads (same walk, same `--exclude` globs, same id rules) with the same parser, in memory: **no model, no network, the graph is not opened or written** (it works with no `.engram/graph.db` and while another process holds it), and **findings do not block** (it exits 0 when every document could be judged).

```bash
egr lint docs/
#  lint: 41 Markdown file(s) in docs/: 38 named spec/decision document(s), 3 without an id
#  status read as superseded: superseded | replaced | 已取代 | 被取代 (front-matter `status`, else the status line of the opening section)
#    [live-cites-superseded] specs/XSPEC-12.md - XSPEC-12 has status "Draft" and still cites DEC-7 (IMPACTS), which is superseded: DEC-9 declares `supersedes: DEC-7`
#    [superseded-without-declaration] decisions/DEC-3.md - DEC-3 has status "Superseded", but no document declares `supersedes: DEC-3` in its front matter, so the graph still treats it as live
#  findings: 2 (1 superseded-without-declaration, 1 live-cites-superseded)
#  無法判定 (cannot determine): 5 document(s) have no status in their front matter or opening section; not judged, not counted as passing (e.g. ...; --json lists all)
#  result: findings, and the answer is incomplete: 5 of 38 named document(s) have no status in their front matter or opening section and were not judged (exit 1)
egr lint docs/ --json --exclude "archive/**"
```

- **Where a status comes from.** The front-matter `status` field wins. When the front matter has none, the **first status line in the opening section** is used: the first match before the first `## ` heading of `> **狀態**: X`, `**狀態**: X`, `- **狀態**: X`, the same with `Status` or `状态`, with a half-width `:` or a full-width `：`, or a table row `| **狀態** | X |` or, not bold, `| 狀態 | X |` / `| Status | X |` / `| 状态 | X |` (the label must be the whole first cell; a plain `狀態: X` inside a sentence is still not a status, and neither is a cell that only contains the word, such as `| 狀態說明 | X |`; a row that is the header of its table, with the `|---|---|` line under it, names a column and is skipped); a line inside a fenced code block, and any line after the first `## `, is not a status (a body quotes statuses all the time). Leading symbols (`✅`, `⚠️`, `**`, a backtick) are dropped and a qualifier is kept: `Superseded（被 DEC-9 取代）` reads as superseded, `Draft（下一版）` as live. Each finding says which one it read (`statusSource`: `front-matter` or `body`). This is read by `lint` only: `egr index` and the graph still store the front-matter `status`, so a Spec whose status is only in the body is still `unknown` in the graph.
- **`superseded-without-declaration`.** A document whose status begins with `Superseded` or `Replaced` (or `已取代`／`被取代`; case-insensitive, at a word boundary, so `Superseded（DevAP 已退場）` counts and `supersededness` does not; `Deprecated` is **not** on the list, since a deprecated document need not have a successor) while **no document declares `supersedes: <its id>`** in its front matter. This compares *declarations*, not graph edges: between two specs there is no `SUPERSEDES` edge (Spec → Spec is always `RELATES`), so every superseded spec would be reported. A declaration by any document counts, for a decision and for a spec alike. A mention under `related`, `depends_on` or in the body is not a declaration.
- **`live-cites-superseded`.** A document whose status is known and not superseded, which cites a decision as part of its basis (an `IMPACTS` edge from a Spec to a Decision, or a `DECISION_RELATES` edge from a Decision; the edge is the one `egr index --docs` would build for that reference) and that decision is superseded: a document among those scanned declares `supersedes` for it (a `SUPERSEDES` edge), or its own status says superseded. A decision's own `supersedes:` of another decision is a replacement, not a citation. A decision that no scanned document defines (only referenced) has no status to read and is superseded only by a declaration.
- **A status it cannot read is not a pass.** A document with no status in its front matter or opening section, or with `unknown`, is not judged either way. It is counted as `無法判定 (cannot determine)` (`undeterminable` in `--json`, with the files), and **a report with any of them is never `clean`**. A folder in which no document resolves to a spec/decision id (an empty folder, or only READMEs) is `undetermined` too, with its denominator printed: zero findings over zero documents is not a verdict.
- **`--json`.** `{ status: "findings" | "undetermined" | "clean", undeterminedReason? (set whenever the answer is incomplete, findings or not), scanned: { documents, named, unnamed, setAside }, supersededStatuses, findings: [{ rule, file, id, status, statusSource, reason, cites?, edge?, supersededBecause? }], counts, undeterminable: { count, files } }`. `file` is relative to `<dir>`.
- **Exit status**, aligned with `cochange`: `0` when every document was judged, with or without findings (it reports, it does not block); `1` with the **full report on stdout and `egr: lint: 無法判定 (cannot determine) — <reason>` on stderr** when some document could not be judged or no spec/decision document was found, **findings or not** (findings next to unjudged documents exit 1 and print both); `1` with **no report** when the command could not run (no `<dir>`, `<dir>` is not a directory, a file that cannot be read). "Found something" alone is never a failing exit. A repository that wants findings to fail a build tests `.status` of `--json`.

### `gc [--dry-run]`

Garbage-collect per-branch graphs whose branch no longer exists. Inspects
`<git-common-dir>/engram/`; a `<name>.db` is an orphan when no current local
branch maps to `<name>`. `--dry-run` lists without deleting. No-op outside a git
repo.

```bash
egr gc --dry-run
egr gc
```

### `doctor`

What this installation can actually do on this machine — the first thing to run
when a language is missing from your graph.

```bash
egr doctor
egr doctor --json
```

Reports the egr/Node version and platform, the graph DB path, every language
with whether its native module loaded (and the reason if it did not), which
native dependencies this platform had to compile from source, whether any
command will need network access **on this machine**, and the MCP registration
command.

**`problems`.** After the language table, `egr doctor` lists what has to be dealt with, one entry per language: a language whose grammar is not installed on this machine (`language-unavailable`: its files are skipped at index time and are not in the graph), and a language whose grammar is installed now but whose files the graph still lacks because it was indexed without it (`graph-needs-reindex`: run `egr index <dir>` again). Each entry says what it is and what to run (`fix`: install Python 3, make and a C++ compiler, then reinstall engramgraph), and when the graph's parse manifest knows how many files were left out, it says that too (`filesNotInGraph`). The same list is `problems` in `doctor --json` and in the MCP `doctor` tool, and it is empty when nothing needs doing. **`doctor` still exits 0 with problems**: it reports the installation, and scripts and the MCP tool rely on that, so read `problems`, not the exit status. On Linux ARM64 without a compiler, nine grammar packages (`bash`, `c-sharp`, `cpp`, `go`, `java`, `javascript`, `python`, `ruby`, `typescript`) are not installed and show up here; Dart does too on every platform but `linux-x64` when there is no C/C++ compiler: with Python 3, `make` and a C++ compiler, npm builds the Dart grammar and it is available. A graph whose calls were linked under older rules is listed too (`graph-older-call-rules`, with its directories in `roots` and no language): one indexed by egr 0.19 or earlier that holds TypeScript, JavaScript, Python or more than one language. Its calls can go to a function of the same name that the call cannot mean (a method of another class, a function private to another file, a function in another language) until you run `egr index <dir>` again. Every command that opens such a graph says the same on stderr (`[egr] warning: this graph was indexed by an older egr`), with the command to run. On Windows, a database whose path still has non-ASCII characters when written relative to the current folder is listed as well (`graph-path-non-ascii`, with no language; see [Graph DB location](#graph-db-location)).

The network line is worked out from what is on disk, not from a fixed list.
`god-nodes` and `communities` need ryugraph's ALGO extension; it
normally comes from inside the `ryugraph` package that `npm install` brings with
`engramgraph` (`extensions/<platform>-<arch>/libalgo.ryu_extension`), and is loaded by path with no download.
Without that file and without a copy in ryugraph's `~/.ryu` cache, the commands try to download it; egr first asks `extension.ryugraph.io` and gives up after 5 seconds if it does not answer, instead of waiting about 75 seconds for the download itself to fail.
`doctor --json` has `algo.source` (`bundled-package` | `user-cache` | `download`
| `undetermined`), `networkStatus` (`none` | `needed` | `undetermined`) and
`networkCommands` (empty unless a download is needed). On a platform where it
cannot tell, it says so rather than guessing.

It does not open the graph, so it still answers when the graph is missing or
unreadable — which is when people run it.

> **Why this is a command and not an install-time message.** It was one, and it
> reached nobody: npm suppresses lifecycle-script output by default and npm ≥ 11
> gates those scripts behind an approval prompt, so the notice appeared zero
> times on a real `npm install -g`. A command you type cannot be suppressed by
> a package manager.

### `serve [--port 3000]`

Run the REST server (Hono) over the graph DB. Routes are mounted under
`/graph/*` plus `GET /health`. Long-running — manages its own lifecycle.
See [API.md](./API.md) for the route surface. `serve` holds the graph open for
writing (`POST /graph/ingest` changes confidence), so it refuses other writers
while it runs; on Ctrl-C or SIGTERM it folds the write-ahead log into `graph.db`
and exits 0.

```bash
egr serve --port 3000
```

### `mcp`

Run the MCP server over stdio for coding assistants. Identical to the
`egr-mcp` bin. Long-running. See [MCP.md](./MCP.md) for assistant setup.

```bash
egr mcp
```

## Branch / project isolation

By default all commands share one `./.engram/graph.db`. Because `.engram/`
is gitignored and lives in the work tree, **`git checkout` does not swap it** —
different branches share the same graph. Three ways to isolate:

1. **`--isolation git-branch`** (or set `ENGRAM_ISOLATION=git-branch` once in
   your shell): each branch gets its own `<git-common-dir>/engram/<branch>.db`,
   which survives checkouts and never pollutes the work tree. Branch names are
   sanitized with a hash suffix so `feature/x` and `feature-x` never collide.
   Use `egr gc` to reclaim graphs of deleted branches.
2. **`--graph <name>`**: an explicit, git-independent project graph — handy for
   a detached HEAD or when branch names are ad-hoc.
3. **`git worktree`**: each branch checked out in its own directory naturally
   gets its own `./.engram/graph.db` — zero flags, the cleanest isolation when
   branches map to long-lived separate projects.

> **MCP caveat**: the MCP server binds to one graph path at startup (it logs the
> path to stderr). It does **not** follow a later `git checkout` — reconnect/restart
> the server (or launch it with `--graph` / `ENGRAM_ISOLATION`) to switch. It does
> not hold the graph open between queries, so `egr index` and the other terminal
> commands work while it is running (see [MCP.md](./MCP.md)).

## CI example

```bash
export ENGRAM_DB="$PWD/.engram/graph.db"
egr index ./src --docs
# Fail the job if a high-risk symbol gained new callers, query with --json, etc.
egr callers paymentGateway --depth 3 --json > callers.json
```

## Exit codes

`0` on success; `1` on error (the message is written to stderr as
`egr: <message>`). Errors include a graph that another process holds locked and
an input the graph does not contain — a symbol (`callers`, `callees`), a spec id
(`impact`, `implementers`), a node id (`feedback`, `related`) or a module path
(`implemented-by`). Through 0.12.0 several of these printed a message and exited
`0`; scripts that relied on that must now handle exit `1`. `(none)` with exit `0`
always means "it is in the graph and has no results". Exceptions (0.20):
`Class.method`, and a long name whose one near name passes the conditions under
`callers`, are answered and exit `0`; for a near name the first line says which. `cochange` reads git, not the graph: it exits `1` with `無法判定 (cannot determine)` when the directory is not a git work tree, no commit touches the file, or every commit that did was skipped; its `(none)` means the file has usable history and nothing else ever changed with it. `diff-impact` reads the graph and git: it exits `1` with the full report when some changed source file could not be analysed (edited after the index, not in the graph, deleted, failed to parse), and `1` without a report for a ref git does not know, a directory that is not a git work tree, a locked graph, or a graph written before `Function.end_line` existed. `lint` reads documents, not the graph: it exits `0` when every document was judged, with or without findings (it reports, it does not block), and `1` with the full report when a document has no status or no spec/decision document was found (無法判定), findings or not; `1` without a report means it could not run. `setup` exits `1` when a file it would change is not valid JSON or a file it wrote does not read back valid (every file is then put back), and always for `codex` (not provided yet); `hook post-edit` exits `0` on every error and prints nothing.
