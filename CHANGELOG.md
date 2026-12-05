# Changelog

All notable changes to `engramgraph` are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

*These entries are planned for 0.17 (the version in `package.json` is still 0.16.0). Documentation that says "since 0.17" refers to them.*

### Added

- **`egr affected-tests`: a changed import or top-level constant no longer forces "run everything" when a tested function of the same file uses it** (XSPEC-545 R1; planned for 0.17; JavaScript, TypeScript and TSX only). Before, every changed line outside a function gave `outside-function`, so a pull request that touched an `import` or a `const` always got `narrowed: false` (measured by XSPEC-544 R4: 20 of 20 recent pull requests of EGR and UDS had such a line). Now the line is read as a name (an `import` binding, or a top-level `const` / `let` / `var`), the functions of the same file that use the name count as changed functions, and their tests are found with the same walk and `--depth`. When every one of those functions is reached by a test (or is test code) the line gives no reason and the test files are listed. **The reason stays** (when in doubt it blocks) for top-level code that runs (`init()`, an initializer with a call / `new` / `await` / a function), an exported name (`export const`, `export { X }`, `export default X`, `module.exports`: another file may use it, and that is not followed), a name no function uses, a use outside every function (another top-level initializer, a top-level callback, a class field), a hunk that deletes lines, a comment, a blank line, a class or a type, a file that does not parse, and every other language. Names are matched by text, so a function with a parameter of the same name counts as a user: that adds tests, never drops one. Not changed: `--list` still prints only `ALL` when any reason is left, and `diff-impact`'s own output. **Not measured yet:** how many of the 20 pull requests become `narrowed: true`, and whether a test is missed, is XSPEC-545 R3; until then the list is still "run these first". A changed file egr does not index still gives `non-source-file` unless R2 below clears it.
- **`egr affected-tests`: a changed document that no test and no source file mentions no longer forces "run everything"** (XSPEC-545 R2; planned for 0.17). Before, every changed file egr does not index (a `.md`, a text file, an image) gave `non-source-file` (measured by XSPEC-544 R4: 19 of 20 recent pull requests of EGR and UDS had one, 232 in all). Now **only a file that looks like a document** may be let through: `.md`, `.mdx`, `.markdown`, `.rst`, `.adoc`, `.txt`, an image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`, `.webp`, `.ico`), or a file without an extension named like `LICENSE`, `NOTICE`, `AUTHORS`, `CODEOWNERS`, `README` or `CHANGELOG`; every other file egr does not index (`.sh`, `.sql`, `.css`, `.html`, `.json`, `.yml`, a source file in a language egr does not index) keeps the reason. A document gives no reason when **no test source and no source file of the program mentions its file name or the path of its folder** (or of a folder above it). Scanned, from the files git lists, read from the work tree as it is now: every file with an extension egr indexes (a program that names `src/prompts/x.txt` reads it at run time, so its text counts like a test's), and the test configuration whatever its extension (`vitest.*`, `jest.*`, `playwright.*`, `cypress.*`, `karma.*`, `ava.*`, `.mocharc*`, `mocha.opts`, `pytest.ini`, `tox.ini`, `setup.cfg`, `pyproject.toml`, `conftest.py`, `phpunit.xml*`, and in `package.json` only `scripts`, `jest`, `vitest`, `mocha`, `ava`, `c8`, `nyc`, `lint-staged`, `husky`, so `"files": ["CHANGELOG.md"]` does not count). Other files under `test/` (data, a large fixture) are not scanned, so they cannot switch the feature off. The match is a plain substring and ignores case (`a.md` is found inside `data.md`, which can only block more); a folder of one segment is matched as `docs/`, a folder of two or more as written (`docs/guide`); a file in the repository root is matched by name only. **The reason stays whether or not the file is mentioned** for a fixture (`fixture` or `testdata` in the path, `__snapshots__`, `__mocks__`), a translation (`locale`, `i18n`, `l10n` folder), configuration and dependency or build lists of any language (`package.json`, lock files, `requirements*.txt`, `go.mod`, `Cargo.toml`, `pom.xml`, `*.csproj`, `tsconfig*`, `*.config.*`, `.env*`, `Dockerfile*`, `docker-compose*`, `Makefile`, `CMakeLists.txt`, any dot-file or file under a dot-folder such as `.github/`), and a file in a test directory or named like a test. **If any file that has to be scanned cannot be read or is larger than 4 MiB, the reason stays for every file in that run**; a file git lists but the work tree no longer has is skipped; and the reason stays when git cannot list the files (when in doubt it blocks). **Not seen:** a test or program that builds the path from pieces or reads a folder without naming it, and a file named only in a language egr does not index. Not changed: `--list` still prints only `ALL` when any reason is left. **Not measured yet:** how many of the 20 pull requests become `narrowed: true`, and whether a test is missed, is XSPEC-545 R3; on EGR's own repository only `AGENTS.md` of its documents is let through today (every file under `docs/` is named by some test), so the effect there is small; until R3 the list is still "run these first".
- **A call inside an anonymous `it(...)` / `test(...)` / `describe(...)` callback now has a caller, so `affected-tests`, `callers`, `explore`'s impact and `diff-impact` find JavaScript and TypeScript tests** (XSPEC-544 R1-R3, R5; planned for 0.17). Before, a function that no name is bound to was not a function of the graph, and a call inside one was dropped (`extractor.ts`: no enclosing function): `it("adds", () => { add(1, 2) })` left `add` with no test caller, which is how most JavaScript and TypeScript tests are written. Now, **in a test file** (the same path rule as everywhere else: `*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/` ...) of JavaScript, TypeScript or TSX, every arrow function or function expression passed directly to `it`, `test`, `describe`, `beforeEach`, `afterEach`, `beforeAll`, `afterAll` or mocha's `before`, `after`, `context`, `specify` is a `Function` node. That includes `.only`, `.skip`, `.todo`, `.concurrent`, `.sequential`, `.failing`, `.fails`, `.runIf(c)`, `.skipIf(c)` and tables (`it.each(rows)("title %s", fn)`, also with a template literal). Calls inside it are linked by the usual rules; a call belongs to the innermost block around it, a hook is a block of its own, and a named function inside a block keeps its own calls.
  - **Name and id:** the name is `<kind>: <title>` (`it: adds`, `describe: parseConfig`, `beforeEach: <anonymous>@12`; the title is the first argument when it is a plain string or a template without `${}`, else `<anonymous>@<line>`), the id is `<file>#test@<line>:<column>` of the callback. The kind is in the name on purpose: `describe("parseConfig", ...)` is the commonest title there is, and a node named exactly `parseConfig` would show up in `egr callers parseConfig` as a second definition of the function. A block is only ever a caller: no call is resolved *to* one. The graph still has no test marker; a block is a test because its file is.
  - **What changes in the numbers and in the other commands:** the `functions` count of a run includes the blocks, and `unresolved` now counts the calls inside them that go nowhere in the project (`expect(...)`, `.toBe(...)`), which were dropped before. `diff-impact` and `affected-tests` list a changed block as a changed test function, and a changed line inside one is no longer "in no function" (so `narrowed` is no longer forced to `false` by an edit inside an `it` callback).
  - **Not changed:** every file that is not a test file (R3, pinned by a regression test that compares the nodes and call edges of the same sources under non-test paths with the ones an earlier egr wrote), every other language, a callback passed by reference (`it("x", runCase)`), an anonymous block in another language (RSpec's `it "..." do`, which is still not seen), and any wrapper that is not in the list above: `fit`, `xit`, `xdescribe`, Playwright's `test.describe` and `test.step`, or another framework's own. A call inside such a wrapper belongs to the nearest block that is recognised around it (measured: a call inside `fit("...", () => ...)` is attributed to the enclosing `describe: math`), or to no function when there is none.
  - **An existing graph:** an `egr index <dir>` of the test files adds the blocks (nothing an earlier egr wrote needs to be removed, so `--clean` is not required for the upgrade). The incremental-index state version is now 4: the first `--incremental` run after upgrading parses every file again and says why, so an unchanged test file is not left without its blocks.
  - **A block's id carries its line, so it moves when the file does:** insert a line above an `it(...)` and the block has a new id. `egr index <dir> --incremental` (and `egr watch`) removes the node of the old line, as it does for any node that is gone, **but only when the graph already has an incremental state**. A plain `egr index <dir>` adds and updates but does not remove (as for every node), so it leaves the block at its old line next to the new one, and `callers` lists the test twice. On a graph that was built by a plain `egr index <dir>`, the first `--incremental` run prints "indexed in full — no incremental state yet" and does not remove the old node either: run `egr index <dir> --clean` once (later `--incremental` runs then keep it right).
  - **Not measured yet (R4):** how many of the "no test reaches it" reasons of `affected-tests` this removes on real repositories is measured separately and is not in this entry.
- **`egr setup claude-code`: one step to connect egr to Claude Code, and `--remove` to take it out again; `egr hook post-edit`: the hook it installs, which attaches the callers of what an agent just edited** (XSPEC-542 R1-R3). `setup` registers the MCP server (`.mcp.json`, or Claude Code's user config with `--scope user`), adds a PostToolUse hook (matcher `Edit|Write|MultiEdit`, command `egr hook post-edit`; in `.claude/settings.local.json` for project scope, the user `settings.json` for user scope) and a block between `<!-- egr:begin -->` and `<!-- egr:end -->` in `CLAUDE.md`. Hooks and servers that are already there are kept and egr only adds; each file is saved before it is changed and read back after (a JSON file that is not valid afterwards puts every file back and exits 1); running it again changes nothing. `--remove` takes out only egr's entries: a file nobody changed since is put back byte for byte, one that was changed keeps the changes, a file egr created and that holds nothing else is deleted. `egr setup codex` prints `尚未提供` and exits 1: Codex is not provided yet. `hook post-edit` reads the hook's JSON on stdin, finds the function(s) the edit landed in by file and position (the current file is parsed again under its graph id, so the index being older than the edit does not matter, and a function that shares its name with another is not combined with it), and prints its direct callers as `name (file:line)` plus the top 3 files that changed together with the edited file in git history (at least twice, still in `HEAD`; shown only next to callers). It prints nothing when there is nothing to say and **any error (no index, a locked graph, bad JSON) exits 0 with no output** (provided `egr` is on `PATH`), so it cannot block an edit; the graph is opened read-only, and with a graph every handled edit appends a line to `.engram/hook-usage.tsv` beside it, while with no graph nothing at all is written. Its effect on what agents do has not been measured yet (XSPEC-542 R4). Claude Code's documentation lists `Edit` and `Write` as its file-editing tools; `MultiEdit` is in the matcher for versions that have it. **The MCP registration, and every `claude mcp add` line in the documentation and in `--help`, now uses `npx -y -p engramgraph egr-mcp` (the package name used to be left out):** `egr-mcp` is not a package of ours on the npm registry, so when egr was not installed npx looked that name up there, and whoever registered it would have run their code on the user's machine; `-p engramgraph` names our package as the source of the command.
- **`startMcpStdio` is now exported from the package entry (`import { startMcpStdio } from "engramgraph"`)** (XSPEC-542; API addition). It starts the MCP stdio server on the graph `ENGRAM_DB` names, as the `egr-mcp` bin does. It exists for `shim/egr-mcp/`, a separate package named `egr-mcp` that only starts this server: the name `egr-mcp` on npm is now ours, so nobody else can register it and have it run for someone who left the package name out. `shim/` is not part of the `engramgraph` package (`files` lists `dist` and a few files only) and is published by hand (see its README).
- **`egr affected-tests <git-ref>`: the test files to run first for a change, and whether every change the call graph can see is reached by a listed test** (XSPEC-541 R1-R3). It finds the changed functions as `diff-impact` does (same rules and refusals), walks up the call edges from each through up to `--depth N` calls (default 3, at most 10; the walk `explore`'s `impact` uses, now one shared function), and lists the test files reached, each with the changed function it reaches, the fewest calls and the test functions it goes through; a changed test file is listed itself. Then `narrowed: true|false` with every reason it is false: a changed non-test function no test reaches, a changed file that is not source code (configuration, dependencies, documents, prompts), a changed line in no function, a file `diff-impact` could not analyse. A changed function that shares its name with another function of the same file counts as reached by no test (the walk goes by name and file). The graph's own files in the work tree (the default `./.engram/graph.db` and the files beside it) are not counted as changes; they are named in `graphFilesIgnored`. `--list` prints only the paths, one per line, or exactly `ALL` (reasons on stderr) when narrowed is false, and also exactly `ALL` on any failure (the error on stderr, exit status not 0), so a script that reads only stdout runs everything instead of nothing; when nothing changed it prints nothing and exits 0; `--json` gives the same answer as data. Exit 0 for both answers; 1 for any failure: a file edited after the index (the report is still printed, `ALL` under `--list`), a missing `<git-ref>`, a ref git does not know, a bad `--depth`, a directory that is not a git work tree, or a graph another process holds locked. **Its accuracy has not been measured yet** (XSPEC-541 R4): the help text and the output say to run these first and not to skip the other tests on the strength of the list. A test reached through an HTTP route, a dynamic import, a mock, or written as an anonymous block outside JavaScript and TypeScript (RSpec's `it "..." do`) is not in the call graph. (Anonymous `it(...)` callbacks in JavaScript and TypeScript test files are: see the XSPEC-544 entry below.) CLI only; no MCP tool yet. `explore`'s `impact` now asks the call edges once per depth (1, 2, 3) instead of twice; its answer is unchanged.
- **`egr diff-impact <git-ref>`: which functions the working tree changed since a ref, and who is exposed** (dev-platform #197, DEC-152 L1; the idea is borrowed from CodeGraph's `pr_context`). For each function a changed line falls in, it says whether the change reached the **signature line** (the first line of the definition) or only the **body**, lists the function's **direct callers** from the graph's call edges, and names the changed functions **no test calls**. Text and `--json`; read-only. Changed lines that sit in no function, and changed files that are not source code, are listed, not dropped. **A source file edited after the index is not analysed**: its function ranges are those of the old file, so it is named under "NOT analysed" with the `egr index <dir> --incremental` to run, the answer is `incomplete` and the exit status is 1; the same goes for a source file the graph does not hold, a deleted file, a file that failed to parse and a function with no recorded end line. A ref git does not know is an error. **Which callers are tests is a guess from the file path** (the graph has no test marker), only direct callers count, and an anonymous block outside JavaScript / TypeScript test files has no caller node, so a test written that way is not seen; the output says so. To record where a function ends, the graph has two new `Function` columns, `end_line` and `definition_end_lines`: **a graph indexed by an earlier egr has no end lines until it is indexed again, and `diff-impact` refuses it, and a plain `egr index <dir>` is the fix** (a query does not change the graph; `--clean` is not needed). Not borrowed: suggested reviewers, and matching changed file names to documents (`egr refs check` covers that). CLI only; there is no MCP tool for it yet.
- **`explore` now says who is affected if you change a symbol, tests included** (dev-platform #266). For the first five symbols it lists (never test code or a symbol ranked low as noise), the answer has an `Impact` block: the functions that call the symbol directly (`callers`), and the functions in test files that reach it through up to 3 calls (`tests`), each as `name (file:line)`. In `--json` and over MCP it is `impact` on the symbol: `callers`, `callersTotal`, `tests`, `testsTotal`, and `fullList` (the `call_chain` call that returns everything) when a list was cut; in text it is the `Impact` block. It uses the same query as `egr callers` and `call_chain`. The tests are listed with or without `--include-tests` / `includeTests`: that switch only decides whether test code is a symbol. The answer still stays within `maxChars` (default unchanged, 6000): the section may take at most 40% of the room left after the rest of the answer without source, lists are shortened to fit, and a symbol whose section does not fit is named under `notExpanded.impact` (`impactTotal`) together with the `call_chain` call that gets it in full (`impactFullList`). Tests are found when a named function calls the code, which is how Go tests are written, or, in a JavaScript or TypeScript test file, when the callback of an `it` / `test` / `describe` (or a hook) does (XSPEC-544, below). `callers: []` is what the call edges say, not proof that nobody calls the symbol: a call through an interface, a callback passed as an argument or reflection has no edge. Without it the assistant had to follow `explore` with `call_chain`, and in 16 recorded runs it never did.
- **`egr index` now records how each run ended, and a query says so when the last run failed or never finished** (DEC-108 D1). The graph's parse-health manifest holds one record per index root (`indexAttempts`): `started` before a run touches anything, then `succeeded`, or `failed` with the reason. A query that reads the manifest (`callers`, `callees`, `implementers`, `implemented-by`, `explore`, and the MCP tools `call_chain`, `implementers`, `implemented_specs`, `explore`) adds a line when a root's last run failed, or started and never wrote an ending because the process was killed, the machine lost power or the terminal was closed. In JSON it is `indexHealth.lastIndexAttempts` (`root`, `outcome`: `"failed"` or `"interrupted"`, `startedAt`, `fix`, and for `failed` only `finishedAt` and `error`); in text it is a line such as `` ⚠ the last index run of <root> … — run `egr index <root>` again ``. It states the fact and the command; it does not say the graph is old. A run whose process is still alive is in progress and is not reported. **A graph whose last run succeeded, or whose manifest an earlier egr wrote (no record), adds nothing: the absence of the line does not prove the run succeeded.** The record is written by `egr index` itself, so a hook, a shell start, `egr watch` and a manual run are all covered. Not covered: a run that could not start because another process held the graph. A manifest that cannot be written is a warning on stderr; the index does not fail because of it.
- **`explore` now tells you what to do when a question in Chinese, Japanese or Korean finds nothing** (dev-platform #280). The no-match message says that names in code are mostly English and to search again with English keywords (text, and `message` in `--json` and MCP). A run of those characters is still one word, but it is now cut where it meets Latin letters or digits, so `解析parseInvoice流程` finds `parseInvoice`.

### Changed

- **`egr index` writes the graph in batches, one transaction per fragment: a full index of gin went from about 51 s to about 1.5 s (median of 3 runs, loaded machine)** (XSPEC-547 R1, R3; planned for 0.17). Before, `writeFragment` awaited one read and one `MERGE` per node and per edge, so the time of an index was round trips to the engine (parsing was under 1 s of the time measured on gin, by XSPEC-547's CPU profile). Now a fragment is written as a few statements per label: the stored `provider` / `confidence` / `origin` of the rows about to be written are read back with one `UNWIND` query per chunk, the overwrite rule is applied in JavaScript as before, and the rows that may be written go out as one `UNWIND $rows AS r MERGE ... SET ...` per chunk of `WRITE_BATCH_SIZE` (500) rows. A fragment of 1,000 nodes and 1,999 edges is now 13 statements (a test fails above 50). **The graph that comes out is the same:** every overwrite rule is unchanged (same provider updates in place, a different provider needs strictly higher confidence, SAGE's `confidence` on an existing node is kept, a declared document is not downgraded by a stub), and the result is compared node by node, edge by edge and property by property with what the row-by-row writer left, on a fixed fixture project indexed twice through `egr index`, on a fragment sequence that hits every branch of the rule, and on two real projects (gin, 4,945 rows; this repository, 12,788 rows: identical, byte for byte after sorting).
  - **A fragment is one transaction (R3), and the transaction ends there:** if any batch fails, nothing of that fragment stays in the graph, `egr index` exits 1, and the message says which batch (`writeFragment: batch 2 of 5: Function nodes (500 rows) failed, nothing of this fragment was written (earlier fragments of the same run may already be committed): <engine message>`; a failure to open the transaction reads `writeFragment: opening the transaction failed, ...`). **One `egr index` writes several fragments** (the code, then with `--docs` the documents, then a `--scip` overlay; an incremental run writes one after its deletions), **so the whole run is not atomic: the fragments already committed stay when a later one fails.** The edits `egr index` makes outside `writeFragment` (`--clean`, the SCIP overlay's removal of name-matched calls, the incremental delta's deletions) are separate statements and are not in that transaction. Two `writeFragment` calls on one connection are run one after the other, never inside each other's transaction.
  - **Measured** (2026-12-05, one machine, macOS, Node 22, `egr index .` into an empty graph, load average about 4 from other work, so read these as order of magnitude, not as the quiet-machine figure of XSPEC-547 R2): gin (`--depth 1` clone, 99 indexed files, 1,360 functions, 2,030 calls) 50.9 s, 54.8 s, 38.2 s before (median 50.9 s) and 1.59 s, 1.53 s, 1.51 s after (median 1.53 s); this repository at the same commit (289 files, 3,319 functions, 5,687 calls) 134.6 s before (one run) and 2.67 s, 2.51 s, 2.49 s after (median 2.51 s).
  - **Rows share a statement only when their values have the same type, and list their fields in the same order.** The driver (`ryugraph` 25.9.1) types an `UNWIND` list by its first row, and a list that starts with the integer `1` and continues with `0.5` stores `0.5` as an INT64 and reads back `4602678819172647000`, silently. It also reads the fields of each row by position, not by name: two rows with the same keys in another order are stored in each other's columns, silently. The writer groups rows by the type of each value (integer, fraction, string, null) and always binds them in the order of the group, so neither can happen; tests pin both. Not changed: the public signature of `writeFragment`; the schema; any query command.
- **`egr callers` no longer lists a call that plainly goes elsewhere as a caller of the project's function of the same name, and a SCIP overlay now replaces tree-sitter's name matches instead of only adding beside them** (dev-platform #392, decisions 822A and 825A; planned for 0.17). Found on httpx: `b64encode(s).decode()` was a caller of the project's `decode`, and `urlencode` imported from `urllib.parse` a caller of the project's `urlencode`. Now `urlencode` imported from outside the project, and a method called on a literal, are not linked with or without `--scip`. `b64encode(s).decode()` (a method called on a call result) is removed **only with `--scip`**, where the index resolved it to `bytes.decode`; without `--scip` it is still listed as a caller, with `confidence` 0.4 (see "Still linked" below).
  - **`--scip`:** where the SCIP index has a function reference on the callee's name token at every call site of a name in a caller, tree-sitter's edges from that caller to functions of that name are removed and the SCIP edges stand. A call site the index says nothing about (an untyped receiver, a parameter holding a function, a `local` symbol) keeps tree-sitter's edge. The index summary line ends with `, N name-matched call(s) replaced by what the SCIP index resolved` when N > 0; the text before it is unchanged. Exception: `self.m()` / `cls.m()` / `this.m()` resolved to a library method keeps tree-sitter's edge when a project subclass of the caller's class (per the index's `is_implementation` relationships) defines `m` (flask: `SessionMixin(MutableMapping).permanent` calling `self.get()`, overridden by `SecureCookieSession.get`). Known loss: through any other receiver, a call the index resolves to a library method that a project class overrides no longer reaches the override. A later `egr index` without `--scip` (also `--incremental`, `egr watch`) writes the name matches back; index with `--scip` again.
  - **Without SCIP:** a method called on a literal (`"".join()`, `b"".decode()`; Python, TypeScript, JavaScript) and a Python name imported from outside the project (`from urllib.parse import urlencode`, `import json` + `json.dumps()`) are not linked by name; they count as `unresolved`. "Outside" is an absolute import that resolves to no indexed file and whose first segment no Python file of the project uses as a directory or file name. A bare call to a function the file itself defines still goes there. `self.x()` / `cls.x()` / `this.x()` goes to the caller's own class's `x` when that class defines it in the file, not to the file's last `x`.
  - **Still linked, with less confidence:** a call on a receiver nothing here can type (`value.decode()`, `transport.handle_request()`) whose method name only one project function carries keeps its edge, now with `confidence` 0.4 (was 0.5); `callers` still lists it, because the same shape is how a polymorphic true caller looks. The same call on a project module the file imports (`from . import util` + `util.f()`) is now 0.7, like other import-resolved edges.
  - **An existing graph keeps the edges an earlier egr wrote:** `egr index` adds and updates edges but does not remove one the new rules no longer draw, so rebuild once with `egr index <dir> --clean` (with `--scip <file>` if you use it).
  - **Not changed:** without `--file`, `callers <name>` still combines every definition of the name, so a file's own `self.close()` or same-file `trace()` is still listed when another file's `close` / `trace` is what you meant; `--file <path>` separates them. `--json` is the same bare array. Tested with a synthetic SCIP index shaped like scip-python's output, not with scip-python itself.
- **`egr index` now ties a call to the definition its own file imports when several functions share the name** (dev-platform decision 736A; planned for 0.17). Before, a call whose name matched more than one function, with none in the caller's file, was dropped as `ambiguous`, so `egr callers <name> --file <one definition>` could not list a caller that imports exactly that definition. Now `from a.util import render`, `import b.util as bu` then `bu.render()`, `from pkg import util` then `util.render()`, a relative import (`from .sub import render`), and `import { render } from "./a"` / `import * as ns from "./a"` pick the `render` of that module, following `__init__.py` and barrel `index.ts` re-exports (`from .x import y`, `export { y } from`, `export *`). Such an edge has `confidence` 0.7 (same-file 0.8, a name that is unique project-wide 0.5). Python, TypeScript and JavaScript only; Go and the other languages are unchanged. Only calls that were `ambiguous` can change: on pydantic no edge that existed went away, and `unresolved` stayed the same.
  - **Measured on pydantic** (commit 6449f80, 3,316 code files, `egr index .`): `calls` (edges) 11,214 -> 14,458; `ambiguous` 14,910 -> 10,933 call sites; `unresolved` 39,626 -> 39,626. 3,977 call sites (3,244 edges) were linked by an import. 20 of them drawn at random (seed 736) were each checked by hand against the source: 20 right; a second draw of 20 from edges that do not go to `core_schema.py`: 20 right. This is a sample, not proof that no wrong edge exists.
  - **Limits:** 3,140 of the 3,244 new edges go to one file (`pydantic_core/core_schema.py`, called from tests as `core_schema.xxx_schema()`), so the gain on a repository is as concentrated as its import style. What stays ambiguous on pydantic (10,933 call sites) is mostly a method called on a variable (`v.validate_python(...)`, about 6,900 sites): an import cannot say what type a variable holds, which is what a SCIP overlay (`--scip`) is for. A call is only linked when the imports name exactly one definition: a package outside the repo, two imports of one name from different places, `self.x()`, a `tsconfig` path alias, a default import and `import x as y` renames are left ambiguous (as of the entry above, a Python package outside the repo is counted as `unresolved` instead, and `self.x()` goes to the caller's own class first). A call made on a module that the caller also defines a function of the same name in its own file still goes to the same-file definition. In Python every import in a file, also inside functions, counts as one scope. TypeScript was checked only on egr's own `src` (10 edges, all right) and on test fixtures.
  - The incremental-index state version is now 3 (the call records carry their receiver and the files their imports): the first `--incremental` run after upgrading indexes in full and says why.
- **`explore` now asks Claude Code to load it from the first turn by default; `ENGRAM_MCP_ALWAYS_LOAD=none` turns that off** (XSPEC-531 R2-R4, dev-platform decision 733A; planned for 0.17). Behavior change: before 0.17 this was off unless `ENGRAM_MCP_ALWAYS_LOAD=explore` was set; now the `explore` tool definition carries the `_meta` key `anthropic/alwaysLoad: true` when the variable is not set. See `docs/MCP.md`, "Which tool to start with, and loading `explore` up front". `test/explore-adoption.test.ts` reads `tools/list` from the built stdio server for each case.
  - **How to turn it off:** `ENGRAM_MCP_ALWAYS_LOAD=none` in the environment the client starts `egr-mcp` with (`claude mcp add egr --env ENGRAM_MCP_ALWAYS_LOAD=none -- npx -y -p engramgraph egr-mcp`). A variable that is set replaces the default list `explore`, so an empty value or a list without `explore` also turns it off, and `explore` in the list (the old way to turn it on) still works. Turning it off means the assistant sees `explore` only if it searches for it, which it did not in the measurement below.
  - **What it costs:** the definition of `explore` (about 3,200 characters) is in every conversation that has the server connected, used or not. Per run it cost 0.10 USD (about 16%) and 0.02 USD (about 5%) more than with `explore` deferred (0.71 against 0.61 USD, 0.42 against 0.40), and about the same as with no EGR (0.71 against 0.72, 0.42 against 0.43). Other tools stay deferred.
  - **Why:** measured with Claude Code 2.1.330 and claude-opus-5-5 on excalidraw, two "how does X work" questions, 4 runs each (8 per setting): with `explore` deferred, **0 of 8 runs called it**; loaded from the first turn, **8 of 8 called it, once each**.
  - **Limits of that evidence:** one project, two questions, one model, one Claude Code version; all settings answered both questions fully, so it shows `explore` gets used when it is visible, not that the answers are better; an earlier aborted batch on Claude Code 2.1.329 had one loaded run that did not call it.
- **The summary of `egr index --incremental` now says how many nodes it added** (dev-platform #280). `egr watch` prints the same line. It reads `graph updated: 0 node(s) and 0 edge(s) removed, 2 node(s) added, 1 edge(s) written`; `--json` has `nodesAdded` (function, class and module nodes the graph did not have before). Before, a new file showed only its edges.

### Fixed

- **A large answer piped out of `egr` was cut at 65,536 bytes, with exit status 0** (dev-platform decision 875). `egr callers from_string --depth 1 --json > f.json` wrote the whole answer (72,379 bytes on jinja), `egr callers from_string --depth 1 --json | cat` wrote the first 65,536 and a JSON that does not parse. `egr` ends every command with `process.exit`, which drops what is still queued on a pipe (a pipe takes about 64 KiB at once on macOS and Windows; a file is synchronous, so a redirect to a file looked fine). Every exit that follows output (the end of a command, `egr watch`, `egr serve` on a signal, the error path) now waits for stdout and stderr to be flushed first; a reader that is gone (EPIPE) does not hold it up. Still not awaited: `conn.close()` (the ryugraph + tree-sitter teardown). The `egr-mcp` fatal-exit path (a few lines on stderr) is unchanged.
- **Installing engramgraph no longer installs `cmake-js` or `tar` at all.** engramgraph now depends on [`@asiaostrich/ryugraph@25.9.1-asiaostrich.2`](https://github.com/AsiaOstrich/ryugraph/tree/asiaostrich/v25.9.1): the same engine binaries as `25.9.1-asiaostrich.1`, with `cmake-js` (needed only to build ryugraph from source) moved to `devDependencies`. `asiaostrich.1` still pulled `cmake-js ^8.0.0`, and through it `tar`, into every install.

- **The cross-platform check after a release waited for the version listing but not for the package file** (dev-platform #307). On 0.16.0 the wait passed, `npm install` then got a 404 for the tarball, and all four platforms went red without having been tested. The wait (`scripts/wait-for-npm-package.sh`) now ends only when the URL from `npm view <spec> dist.tarball` answers a HEAD request; if it runs out it reports "NO platform was tested", not a broken platform. Release workflow only; no change to the package.
- **An older egr no longer quietly empties a graph a newer egr wrote** (dev-platform #309). The graph's parse-health manifest now records the newest egr version that wrote it (`graphEgrVersion`; semver order, a pre-release is older than its release). When that is newer than the egr you run, every `egr` command that opens the graph warns on stderr, and `egr index --clean` is refused before anything is changed, because the rebuild would reset the SAGE confidence the newer egr kept and a re-index does not bring it back. `--allow-downgrade` rebuilds anyway. A graph with no record (built by an earlier egr) is never warned about or refused. `egr index --incremental` now parses everything again only when egr is NEWER than the one that wrote the state; an older egr carries on from the state with a warning (`stateWrittenByNewerEgr` in `--json`) instead of rebuilding on every switch between versions.
- **`egr watch .` printed a command that does not run from where you started it** (dev-platform #280). The "catching up first with" line showed the folder's name (`egr index proj --incremental`); it now shows the path as you typed it (`egr index . --incremental`).

## [0.16.0] - 2026-11-22

> **Stable Release**: the same content as 0.16.0-beta.2 below, which passed the Windows release verification (run 44991211685, installing 0.16.0-beta.2 from npm). It brings `egr explore` / MCP `explore`, `egr watch` and `indexHealth.staleFiles` (see 0.16.0-beta.1), and the documentation fix of 0.16.0-beta.2. Behavior changes: `explore` leaves test code out by default, and every MCP server now sends `instructions`. Known issue: on macOS arm64 a fresh install may build without Dart support (see 0.16.0-beta.2).

## [0.16.0-beta.2] - 2026-11-22

*Preview on the `next` dist-tag. Documentation only on top of 0.16.0-beta.1, so that 0.16.0 can be published from the same content after the Windows release verification: the README (three languages) and `docs/API.md` say plainly that no automatic SAGE feedback source ships, and a test pins that wording.*

### Changed

- **The README and `docs/API.md` (English, Traditional Chinese, Simplified Chinese) now say plainly that EngramGraph ships no automatic source of SAGE feedback** (PR #33). SAGE confidence feedback is entered by hand: `egr feedback` in a terminal, or `ingest_feedback` on a writable (embedded) MCP connection; the standard read-only `egr mcp` server does not offer it, and the bundled signal sources are placeholders that return no events. `test/signal-source-docs.test.ts` pins this wording. No code, command or output changes.

### Known issue

- **On macOS arm64, a fresh `npm install` may build EngramGraph without Dart support** (#278 in the planning tracker). `@vokturz/tree-sitter-dart` has no prebuilt binary for darwin-arm64, so it compiles with node-gyp and that build can fail on a current Xcode and Python; it is an optional dependency, so the install finishes and every other language works. This predates 0.16.0. Windows builds it from source successfully.

## [0.16.0-beta.1] - 2026-11-20

*Preview on the `next` dist-tag. New since 0.15.1: `egr explore` / MCP `explore` (one call for "how does X work"), `egr watch` and `indexHealth.staleFiles`. Behavior changes: `explore` leaves test code out by default, and every MCP server now sends `instructions`.*

### Changed

- **`explore` leaves test code out by default, ranks generic names and build-config files low, and says how to read its answer** (XSPEC-531 follow-up). Behavior change: `explore` no longer lists test code by default; pass `includeTests: true` (MCP) or `--include-tests` (CLI) to restore it. Replaying real questions on two projects showed the answer's limited room going to code near the words but not the answer. On gin ("route request through middleware handlers chain Next", `maxChars` 12000), 7 of the 12 listed symbols were test functions: test names repeat the feature's words, so they out-scored the code and, through the calls they make, pulled more test helpers in, while `combineHandlers` was not listed. On excalidraw ("render canvas elements static scene update"), `has`, `save`, `error` and `config` were listed: they are called from everywhere, so a random walk piles up on them. Now: **test files** (`*_test.go`, `*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`, `__test__/`, `testdata/`, `test_*.py`, `*_spec.rb`, `*Test.java`; the full rules are `isTestPath` in `src/code-graph/explore.ts`) are neither seeds nor part of the call neighbourhood unless `includeTests` (MCP) / `--include-tests` (CLI) is given, and the answer counts what it left out in `testsLeftOut` (a topic that matched only test code says so in `message` instead of a bare `no-match`); **functions with a generic name** (a fixed list: `has`, `get`, `set`, `save`, `error`, `config`, `init`, `new` ...; not "short names", because gin's `Use` and `Next` are the answer) and **functions in build/tool config files** (`vite.config.*`, `*.config.*`, `scripts/` ...) get a tenth of the rank and a `noise` field (generic names such as `start`, `run` and `open` are pushed down too; the full list is `GENERIC_NAMES` in `src/code-graph/explore.ts`), are still listed when there is room, and are forgiven when the file path carries a word of the topic (generic names) or the topic is about the build (tooling files); `next` never recommends test code or `noise`; seeds with equal scores are ordered by how much of the name the topic covers; a new `note` sentence says each snippet is the file's own text starting at that line (up to 40 lines, to the next definition; not the whole file) and that what was not shown is named under `notExpanded`. After the change the gin answer lists no test function and includes `combineHandlers`, `handle` and `Next`; it does **not** list `Use` or `addRoute`. `Use` shares no word with the topic and is reached only as a distant neighbour. `addRoute` is a seed when the question names it (`explore "add route"` lists both definitions first), but here the word `handlers` and the file name `routergroup.go` (it carries `route`) give other functions a higher score and the eight seed places fill before it; choosing the best match for each word of the question first was tried and did not bring it in, and the call `group.engine.addRoute(...)` is not recorded as a `CALLS` edge, so no neighbour leads to it either. The excalidraw answers no longer list `has`, `save`, `error` or `config`; `triggerRender` and `sceneNonce` are not functions in the graph, so no `explore` answer can list them.
- **Every MCP server now sends `instructions`, not only the read-only one** (XSPEC-531 follow-up): a short table from the kind of question to the tool to start with (how does X work → `explore`, who calls this → `call_chain`, which spec constrains this code → `implemented_specs`, do the documents still match the code → `refs_check`), and `doctor` / `blindspots` for when the index may be out of date. A read-only server still sends its paragraph about the commands to run in a terminal after it. **This changes what every client of every `egr mcp` receives at `initialize`, writable servers included, and there is no switch to turn it off.**

### Added

- **`ENGRAM_MCP_ALWAYS_LOAD=explore` asks the client to load `explore` from the first turn** (XSPEC-531 follow-up). It adds the `_meta` key `anthropic/alwaysLoad: true` to the tool definition, which Claude Code uses to skip deferring it. **Off by default**: it puts the definition (about 2,500 characters) into every conversation, used or not. See `docs/MCP.md`, "Which tool to start with, and loading `explore` up front".

- **`egr explore "<topic>"` and the MCP tool `explore` answer "how does X work / where is Y handled" in one call** (XSPEC-531). Every other query needs a name the asker does not have yet (a function for `call_chain`, a spec id for `impact_analysis`, a node id for `related`), so an assistant that is only asked how something works had no tool to start with and fell back to grep. `explore` takes the sentence. No model is used: the words are cut the way names are written (camelCase, snake_case, runs of capitals, plurals and tenses folded, question words dropped), the functions and classes whose **name or file path** carries them become seeds (a name hit outweighs a path hit; at most 8), the neighbourhood is walked along `CALLS` in both directions two hops out (`DEFINES` and `IMPORTS` tie functions to files and files to files in the ranking), ranked by seeded PageRank around the seeds, and the answer is the symbols (name, kind, file, line), the call paths among them (`ServeHTTP → handleHTTPRequest → Next`), each symbol's source and the next point queries to run (`call_chain`). **The ranking is computed in process, not by `related`**: `related` installs the algo extension and builds a projected graph, which writes, and the stdio server does not offer it; `explore` reads with plain `MATCH` queries and reads source files, so the read-only stdio server offers it (11 tools there now, 15 on a writable server; `egr explore` is listed in `READ_ONLY_COMMANDS` and run on a read-only connection by `test/read-only-command-list.test.ts`). **Size:** `maxChars` (`--max-chars`; default 6000, minimum 400, a smaller value is raised and the answer's `maxChars` says what was used) bounds the whole answer as it is printed, not just the source. When it does not fit, source is left out from the least relevant symbol first, then symbols, and `notExpanded` (`Not expanded` in the text) names what was left out, with totals, while `truncated` is `true`. **Honest empties:** no symbol or path carrying the words is `status: "no-match"` (exit 0) with a sentence saying that this is not the same as the code not existing, never an empty list; a topic with no searchable word, or a graph with no code, is an error. A symbol shown without source carries a `snippetNote`: the source is read from the roots the parse-health manifest recorded, so a graph filled only through `index_code` has none, and a file that moved or changed since it was indexed is not read at the recorded line (`egr index` again). `--path` limits the seeds to files under a directory or file. **Limits:** the graph keeps a start line but no end line, so a function's source runs to the next definition in its file, at most 40 lines; a Go method's name is the bare method name (`ServeHTTP`), as everywhere in this graph; matching is by name and path words, so a topic whose code uses none of them (or names it in another language) is a `no-match`. `call_chain`, `implementers` and `related` now say in their descriptions to use `explore` when there is only a question. Not tested on Windows.
- **`egr watch <dir>` keeps the graph in step with the files** (an index that is quietly out of date is a reason to stop trusting a graph). It catches up once with `egr index <dir> --incremental`, prints `[watch] ready`, then watches `<dir>` and, `--debounce <ms>` (default 500) after the last change to a source file, runs **that same incremental index** again; there is no second indexing path. **Each run is a child process** (`egr index <dir> --incremental`, started with the same `node` and `egr`), not a connection the watcher keeps: the graph's single writer lock exists for the length of one run and its exit releases it, so `egr mcp` and terminal queries work between runs (the same reason XSPEC-457 made the MCP server hold the graph per query), and a daemon that lives for days never accumulates native handles. `GraphLease` is the reader's short hold and is unchanged; what the watcher reuses from it is `isLockContention`: a run refused because another process holds the graph is logged (`[watch] graph is locked by another writer; retry 1 in 500 ms`) and retried after 0.5 s, 1 s, 2 s, … at most 15 s apart, never an exit; any other failure of a run is logged and watching goes on, and only a failing first catch-up exits `1`. **What starts a run:** a change to a file `egr index` would read (a source extension, no extension at all, `.md` with `--docs`) outside the directories index never walks (so the graph's own `.engram/` cannot start a run) and outside `--exclude`. `--docs`, `--exclude`, `--graph` and `--isolation` are passed on to the index run. The graph's own files (`<graph>.db`, `.wal`, the parse-health manifest, the incremental state) never start a run, wherever the graph is: a graph kept inside the watched directory under a name with no extension would otherwise look like a source file with no extension. Ctrl-C (or SIGTERM; Windows has no SIGTERM) lets a run in progress finish and exits 0; a second one kills the run and exits 1. **Why that holds for a terminal's Ctrl-C:** a terminal sends Ctrl-C to every process in the foreground process group, so a child started the plain way would be killed by the same signal while the watcher waits for it; each run is therefore started `detached` (its own process group), and only the watcher hears Ctrl-C. `test/egr-watch.test.ts` sends SIGINT to the whole group during the first catch-up index and reads back that it finished (exit 0, `index done (initial)`, the project's functions in the graph); with the plain spawn it ends `the initial index failed`, exit 1. On Windows `detached` gives the child its own hidden console, which is what should keep a console Ctrl-C from it: not tested. **A killed watcher does not stop the run it started:** the run's stdout and stderr are pipes to the watcher, and once the watcher is gone (SIGKILL, a closed terminal) the run's first write to them fails with EPIPE; that used to be an uncaught exception that ended the run with exit 1 at the line that prints its summary, before the CHECKPOINT. Every one-shot `egr` command (not `mcp`, `serve` or `watch`) now ignores a write error that means the reader is gone, so `egr index <dir> | head` and an orphaned run both finish: write-ahead log folded, exit 0. Any other write error is still fatal. `test/egr-watch.test.ts` kills only the watcher during the first catch-up index and reads back that the orphan exited 0, the graph holds the last file's functions and the next `egr index --incremental` parses 0 files; it ended exit 1 before. A watcher restarted while the orphan still runs logs `graph is locked by another writer` and waits for it. On Windows the behaviour of `detached` and of Ctrl-C, and of a closed pipe, is not tested. **Measured (macOS, 91 files, `--debounce 300`):** 0.75 to 1.0 s from a saved edit to a query that returns it. Not tested on Windows. `test/egr-watch.test.ts` runs `egr watch` as a child process on a scratch project and reads the new function back with `egr callers`; its lock case holds the graph from another process and checks the log line, that the watcher stays alive and that the function appears once the lock is released.
- **`indexHealth.staleFiles` says when the index is behind the files**. An answer built from a file edited after the last index described the old file and did not say so. `indexHealth` (on `call_chain`, `implementers`, `implemented_specs`, `explore`, the REST `call-chain` route, and as `⚠ index is behind: N file(s) changed since this graph was indexed (…)` in the text of `callers`, `callees`, `implementers`, `implemented-by` and `explore`) now carries `staleFiles` (how many indexed files are newer than the index, or gone from disk) and `staleSample` (up to 20 of them) when it is at least 1; a graph that is up to date and parsed cleanly still adds no field, and `explore`'s `no-match` carries it too, because a function added since the index is exactly what produces a "no match". **What it compares:** each file the parse-health manifest lists, by modification time, against the moment its index run *began* (the manifest section gets a new optional `startedAt`; an older section falls back to `indexedAt`). **What it does not see:** a file created since the index (not in the manifest), and a changed Markdown document. The number is for the whole graph, not for the answer. It costs one `stat` per indexed file; the MCP server reuses one manifest's answer for 1 s. With `egr watch` running it is non-zero only between a save and the end of the run that follows. **`indexHealth` now also appears on a graph that parsed cleanly, whenever files are behind.** Before, no `indexHealth` meant nothing to report about blindspots; it no longer means "complete". Judge completeness by `indexHealth.possiblyIncomplete`, not by whether `indexHealth` is present. The descriptions of `call_chain`, `implementers`, `implemented_specs` and `explore` say what `staleFiles` means and say this.

## [0.15.1] - 2026-11-05

> **Stable Release**: the same content as 0.15.1-beta.2 below, which passed the Windows release verification (run 42047644318), the cross-platform compatibility check (run 42046998796) and a macOS check from the npm install (index, `callers`, and the MCP `doctor` reporting a leftover). The Windows behaviour of the leftover check was verified on a real machine with 0.15.1-beta.1, which differs from beta.2 only in one sentence of the `doctor` message.

## [0.15.1-beta.2] - 2026-11-05

*Preview on the `next` dist-tag. One wording fix on top of 0.15.1-beta.1, from its Windows retest: `doctor` says the next upgrade can fail with EBUSY while an `egr-mcp` holds the leftover open.*

### Changed

- **`doctor` now says the next upgrade *can* fail with EBUSY while an `egr-mcp` still holds the leftover open, instead of saying it always fails**, matching the `preinstall` warning. The Windows retest of 0.15.1-beta.1 had a leftover in place and an upgrade that still succeeded, because nothing in the leftover was locked any more.

## [0.15.1-beta.1] - 2026-11-05

*Preview published to the `next` dist-tag for Windows verification. One change on top of 0.15.0: `doctor` and the docs tell you to delete a `.engramgraph-*` leftover before the next Windows global upgrade.*

### Changed

- **`doctor` now says when an earlier Windows global upgrade left a `.engramgraph-*` directory that makes the next upgrade fail with EBUSY, and docs/MCP.md makes deleting it a required step** ([#26](https://github.com/AsiaOstrich/EngramGraph/issues/26)). Upgrading while `egr-mcp` runs leaves `%APPDATA%\npm\node_modules\.engramgraph-<hash>` (the old tree, with the `ryujs.node` the server holds open). npm names that directory from a hash of the package path, so it is the same name on every upgrade; the next `npm i -g` has to rename the installed package onto it and fails with `EBUSY ... copyfile`, and the rollback can leave the package half old, half new. Three changes: **`docs/MCP.md`** (and both translations) now says that after every global upgrade, and before the next one, every MCP client must be restarted and `.engramgraph-*` deleted; it was written as optional cleanup. **`doctor` -> `server`** gets `upgradeLeftovers`, the names of `.engramgraph-*` directories beside the installed package (`[]` when none, so the field is always present), and `message` ends with what to do whenever it is not empty, for `current` and `stale` alike. **`preinstall`** prints the same advice when it runs beside such a directory. **What `preinstall` cannot do:** stop the failing upgrade. npm retires the installed copy first and runs the new version's `preinstall` last (measured with npm 10.9.9 in a scratch `--prefix`); with a leftover in the way npm fails at the rename and the hook never runs. It also sees npm's own in-flight copy of the previous version on every ordinary upgrade, so a directory that still has its `package.json` is not reported (a leftover that kept its `package.json` is therefore missed: a missing warning, never a false one). In practice it reaches someone on a fresh install next to a leftover, and only where npm shows script output; `doctor` is the check to rely on. Not tested on Windows.

## [0.15.0] - 2026-11-04

> **Stable Release**: the same content as 0.15.0-beta.2 below, which passed the Windows release verification (run 41790628640), the cross-platform compatibility check (run 41790397407), a Windows smoke test on a real machine and a macOS check from the npm install. Adds `egr cochange`, `egr lint`, `--file` for shared function names and the MCP `doctor` version check, stops reading a mere mention of another decision as a replacement, keeps the graph out of the `.wal` alone, says when one node stands for several same-file overloads, and reads a plain status table row; see 0.15.0-beta.1 and beta.2 for the details.

## [0.15.0-beta.2] - 2026-11-04

*Preview published to the `next` dist-tag for Windows and macOS verification. Two fixes on top of 0.15.0-beta.1: same-file overloads are reported as several definitions, and `lint` reads a plain status row.*

### Fixed

- **`egr callers` / `callees` and the MCP tool `call_chain` now say when one node stands for several definitions in a file: overloads** ([#23](https://github.com/AsiaOstrich/EngramGraph/issues/23)). Two overloads of one class (`validate(CreateOrderRequest)` at line 47 and `validate(UpdateOrderRequest)` at line 119 of one C# file) get the same node id, `<file>#<Class>.validate`, so the graph holds one `Function` row for them; the answer said `mergedDefinitions: 1`, printed no `⚠ merged` line, and listed the callers of both overloads as the callers of one function. The row now records every start line in a new nullable column, **`Function.definition_lines`** (a JSON array such as `"[47,119]"`, written when a file has two or more definitions with one id), and the answer counts definitions, not rows: `mergedDefinitions` is 2, `definitions` has two entries with the same `id` and the two `startLine`s, and the text output and `--json` (on stderr) print `⚠ merged: "validate" is defined 2 times (OrderRules.cs:47, OrderRules.cs:119); this answer combines all 2.` The hint after it no longer says `--file` narrows it when the definitions share a file (`--file` picks a file, not a line, and cannot split them): `Narrow it with --file <path>; definitions that share a file cannot be told apart.` **What this does not do:** the node ids are unchanged, so the callers of the overloads are still in one list; it states that, it does not separate them (a node per overload needs a new id and a migration, and is not part of this change). **Languages:** every language whose two definitions get one id: C#, Java, Kotlin, C++ and Swift overloads, a Python or Ruby redefinition, a JavaScript/TypeScript function declared twice in one scope, and Go (the methods of two types that share a name, which already collapsed to one id). TypeScript overload signatures are not definitions (only the implementation is), so they are not counted. Rust, PHP and Dart already give such definitions different ids. **Upgrading:** the column is added to an existing graph the next time a command that writes opens it (`egr index`, `egr feedback`; a backup is made and the migration is reported on stderr, as for earlier columns), and a file reports its overloads after it is indexed again (`egr index <dir>`; with `--incremental` too, because a different egr version makes it re-read every file). Until then, and on a read-only connection (the MCP server never migrates), such a graph answers as before: one definition. SCIP-provided nodes carry no list and also answer as before. `definition_lines` is `NULL` for a function defined once, so removing an overload and indexing again clears the statement.

- **`egr lint` reads a plain status table row** ([#24](https://github.com/AsiaOstrich/EngramGraph/issues/24)). A spec template that writes the status as a "field | value" row, `| 狀態 | Approved |` or `| Status | Approved |` (also `状态`), counted as `無法判定` and made `egr lint` exit 1, because only the bold `| **狀態** | X |` was read. A table row whose **first cell is exactly** `狀態`, `状态` or `Status` is now the status, under the same rule as before: the first match in the opening section (before the first `## `), nothing in a fenced code block. Nothing else is looser: `狀態: Superseded` inside a sentence is still not a status, and neither is a cell that only contains the word (`| 狀態說明 | X |`, `| 專案狀態 | X |`). A plain row that is the **header** of its table (the next line is the `|---|---|` separator, as in `| Status | Meaning |`) names a column, not a value, and is skipped; such a document is still `無法判定`, which is loud, rather than read as live with the status "Meaning". The shape is read by `lint` only: `egr index` and the graph still store the front-matter `status`.

## [0.15.0-beta.1] - 2026-11-03

*Preview published to the `next` dist-tag for Windows and macOS verification. It adds `egr cochange`, `egr lint`, `--file` for shared function names and the MCP `doctor` version check below, changes how a decision that only mentions another is read, and fixes writes that stayed only in `graph.db.wal`. A minor version because of the new commands and tools.*

### Added

- **`egr callers` / `egr callees` and the MCP tool `call_chain` say when a name is shared by several functions, and `--file` / `file` asks about one of them** (XSPEC-514 R1, dev-platform#64). `callers` matches a function by name, so `render` defined in two files had the callers of both in one list that read like the callers of one function. The answer is not refused; it now says what it is made of. This labels the list, it does not make the list more accurate: the callers of both functions are still in it unless you ask for one with `--file`. **Text:** a line before the rows, `⚠ merged: "render" is defined 2 times (a/render.ts:2, b/render.ts:2); this answer combines all 2. Narrow it to one with --file <path>.` **`--file <path>` / MCP `file`** asks about the definition(s) in that file only (callers reached through `--depth` too); `./`, an absolute path or a trailing part is enough when it fits exactly one definition file, and the answer then says `narrowed to the definition at a/render.ts:2 (1 of 2 definitions of "render")`. **A file that holds no definition of the symbol is an error, never an empty list**: exit `1` (MCP `isError: true`) naming the files that do define it, `"render" has no definition in "x.ts" — this is not the same as "nothing calls it"`; a trailing part that fits several files is refused the same way and lists them. A file that defines the name more than once (two classes with a `paint` method) cannot be split by a file; the answer says `a file cannot tell them apart` and `mergedDefinitions` stays above 1. `callees` follows the same rules, and MCP `file` narrows `callers` and `callees` alike. **Compatibility:** a name with one definition prints exactly what it printed before, and MCP `call_chain` only gains fields (`definitions: [{ id, file, startLine }]`, `mergedDefinitions`, and `file` when asked); the REST `POST /graph/call-chain` and the embedded `callChain()` gain the same two fields and do not take `file` yet. **CLI `--json` is still the bare array, always**: an array cannot carry "this combines 2 functions", and scripts parse it (this repository's own release verifier does), so the merged statement is written to **stderr** in the same words as the text output; a script that discards stderr does not see it, and `call_chain` over MCP is the way to get `definitions` as data. Not in this change: ranking or tiering of the callers, and merging with `cochange`.

- **`egr lint <dir>` and the MCP tool `lint`: two ways the replacement relations of your spec/decision documents disagree with themselves** (dev-platform DEC-140). When a document says it was replaced but the graph does not know, an answer to "which decisions sit behind this spec?" treats the replaced one as live, and nothing notices. `egr lint docs/` reports (1) **`superseded-without-declaration`**: a document whose front-matter `status` begins with `Superseded` or `Replaced` (or `已取代` / `被取代`; `Deprecated` is not on the list) while **no document declares `supersedes: <its id>`** in its front matter (declarations are compared, not graph edges: between two specs there is no `SUPERSEDES` edge, so comparing edges would report every superseded spec); and (2) **`live-cites-superseded`**: a document whose status is live that still cites, as part of its basis (the `IMPACTS` or `DECISION_RELATES` edge `egr index --docs` would build for the reference), a decision that is superseded (a scanned document declares `supersedes` for it, or its own status says so). It reads the same Markdown documents `egr index <dir> --docs` reads (same walk, `--exclude`, id rules and parser), in memory: **no model, no network, the graph is not opened or written**, so it works with no `.engram/graph.db` and while another process holds it. **A status is the front-matter `status`, else the first status line before the first `## `** (`> **狀態**: X`, `**狀態**：X`, `- **Status**: X`, a table row `| **狀態** | X |`; full- or half-width colon; leading symbols such as `✅` dropped, a qualifier like `Superseded（被 DEC-9 取代）` kept; the front matter wins when both exist; a line inside a code fence or after the first `## ` is not a status), and each finding says which it read (`statusSource`). Only `lint` reads the body line: `egr index` and the graph still store the front-matter `status`. **Findings do not block: when every document was judged it exits 0, findings or not. A status it cannot read is not a pass:** a document with no status is counted as `無法判定 (cannot determine)` (not judged either way, listed in `--json` `undeterminable`), and when any document could not be judged, or no spec/decision document was found, `egr lint` prints the full report, says `無法判定` on stderr and **exits 1 (as `cochange` does), findings or not**; the MCP tool returns an error result with the report. Exit 1 with no report means it could not run (no `<dir>`, not a directory). `--json` carries `status` (`findings` | `undetermined` | `clean`), `undeterminedReason` whenever the answer is incomplete, the denominators (`scanned`), the status words read as superseded, and every finding with the file, the ids and the reason. The stdio MCP server now offers **10 tools** (14 on a writable connection). Internal: `parseKnowledgeDoc` now also returns the document's `status` and `bodyStatus`, and the edge a reference becomes is decided by one exported function, `edgeForRef`, used by both `ingest` and `lint`; no graph schema or `egr index` output changes.

- **`egr cochange <file>` and the MCP tool `cochange`: which files changed together with this one, from the local git history** (XSPEC-514 R2). The call graph cannot see a file that has to change with another for a reason no call expresses (a test, a document, a schema, a sibling module); the history can. It lists the files that were committed together with `<file>`, most often first, with how many commits it counted: `egr cochange src/model.py --limit 5`, or `egr cochange --json -- -odd-name.py` for a name that starts with a dash. It reads only `git` (no model, no network) and **does not open the graph**, so it works with no `.engram/graph.db` and while another process holds it. **The rules, all stated in the answer:** it looks at the last `--commits` (default 200) **non-merge** commits that touched the file and **skips a commit that changed more than `--max-files` (default 30) files** (a sweep says nothing about which files belong together; exactly 30 is used); the result carries `commitsExamined`, `commitsUsed` and `commitsSkippedLarge`. **Renames are not followed** (`renamesFollowed: false`): a rename is a delete and an add, so history before it stays under the old name. A shallow clone is reported (`shallow: true`, counts are lower bounds) and its boundary commit, which git shows as adding every file, is left out. **Cannot determine is an answer, an empty list is not:** outside a git work tree, with no commit that touches the file, with `git` missing, failing or not finishing within 60 s, or when every commit that touched the file was skipped, `egr cochange` prints `無法判定 (cannot determine) — <reason>` on stderr and exits 1 (with `--json`, stdout also carries `{ "status": "undetermined", … }`); the MCP tool returns an error result with the same text. `(none)` with exit 0 means the file has usable history and nothing else ever changed with it. **Each row says whether the path is still in `HEAD`** (`existsAtHead` in `--json`, `(not at HEAD)` in the text), from one `git ls-tree` for the whole answer: a deleted file and the old path of a renamed file are `false` (expected, since renames are not followed), they are still listed, counted and ranked; if the tree cannot be listed the field is `null` (not known), never a default. The git calls take the path after `--` and as a literal path (a name that starts with `-`, or holds `*`, is a file), ignore the `GIT_DIR`-style variables a hook exports, and are killed at the timeout. The stdio MCP server now offers **9 tools** (13 on a writable connection). `callers` is unchanged and its output does not include co-change; merging the two signals is a later step that waits for a validation on commits the experiment did not use. On one repository, the two files this ranks first, added to the call graph's answer, raised the F1 on 40 later commits from 0.20 to 0.23 (experiment 3): a signal to read next to the call graph, not yet a measured improvement across repositories.

- **The MCP `doctor` tool says whether the running server is the version that is installed** ([#18](https://github.com/AsiaOstrich/EngramGraph/issues/18)). An `egr-mcp` started before `npm i -g engramgraph@<newer>` keeps serving the version it started with until its MCP client restarts it, and nothing said so (on Windows the upgrade also leaves a locked `.engramgraph-*` directory, see docs/MCP.md). The `doctor` result now has `server: { runningVersion, installedVersion, status, message }`: the version the process started with against the `package.json` of the `engramgraph` package it was started from, read from disk **on every call** (with `npx -y -p engramgraph egr-mcp` in a project that has its own `node_modules/engramgraph`, or with `npm link`, that is the local copy, not the global one). `status` is `current`, `stale` (the message names both versions and says to restart the MCP client, for example Claude Code) or `unknown` (the installed version could not be read: the message starts with `cannot determine`, `installedVersion` is `null`; never reported as current). `egr doctor` in a terminal is unchanged. Nothing is deleted or modified by this; the Windows steps (close the client before upgrading, delete the leftover `.engramgraph-*` afterwards) are in docs/MCP.md.

### Changed

- **A decision that only mentions another decision no longer replaces it** ([#19](https://github.com/AsiaOstrich/EngramGraph/issues/19)). `egr index --docs` used to write a `SUPERSEDES` edge for every Decision → Decision reference, whatever it came from: a decision listed under `related:` of another, or linked with `[[DEC-x]]` in its body, was recorded as replacing it, so "what does this decision replace?" answered with plain mentions and impact chains that follow `SUPERSEDES` reached decisions that were never replaced. Now each reference remembers where it was written, and **only the `supersedes` front-matter field (exactly that spelling, lower case) builds `SUPERSEDES`**. Every other Decision → Decision reference (`related`, `depends_on`, `impacts`, `impacted_by`, `implements`, or a `[[ref]]` in the body) becomes a new **`DECISION_RELATES`** edge (`Decision` → `Decision`, 9th relationship table; an existing graph gets the table the next time a command opens it for writing). A decision named under both `related:` and `supersedes:` is a replacement, once. Spec → Spec (`RELATES`), Decision ↔ Spec (`IMPACTS`) are unchanged. `egr index --json` and the MCP `index_docs` result gain `decisionRelates` beside `supersedes`, and the summary line prints `N decision-relates`. **If your decision documents say "supersedes" only in prose, as in `supersedes [[DEC-1]]` in the body, they no longer produce a `SUPERSEDES` edge: put the id in the `supersedes:` field.** **Existing graphs heal on the next plain `egr index <dir> --docs`**, without `--clean` (which would also reset SAGE's learned confidence): re-indexing a decision now replaces that decision's own outgoing `SUPERSEDES` / `DECISION_RELATES` edges with what its document says today, which also removes an edge whose reference was deleted from the document. Only decisions whose document was read in that run are rewritten, so indexing one directory leaves the edges of decisions elsewhere alone; an old wrong edge from a decision whose document is not re-indexed stays until it is. Multi-line YAML lists under a field (`supersedes:` followed by `- DEC-1` lines) are still not read, as before: write the list on one line, `supersedes: [DEC-1, DEC-2]`.

### Fixed

- **What a command or `egr serve` wrote no longer stays only in `graph.db.wal`** (risk `egr-graph-lives-only-in-wal`: a 4096-byte `graph.db` that opened alone with `Table Function does not exist`, while the 11.9 MB `.wal` was the whole graph; deleting the `.wal`, or backing up `graph.db` alone, lost it). A command that finishes normally has folded the log into `graph.db` since 0.13.0 (a CHECKPOINT before exit) and still does. Three paths did not, and now do: (1) **a command that fails after it has written**, such as `egr index <dir> --scip missing.scip`, whose code pass is already in the graph when the missing file ends the command with exit 1; (2) **`egr serve`**, which writes through `POST /graph/ingest` and runs until it is stopped: on SIGINT or SIGTERM it now folds the log into `graph.db` and exits 0 (it used to be killed with the log unfolded); (3) **a CHECKPOINT that itself fails** (disk full, I/O error) after the command has done its work no longer turns a successful command into exit 1 or hides what it printed: it prints `egr: warning: could not fold the write-ahead log into graph.db (…)` on stderr and keeps the command's exit status. A **lock refusal** at that step still fails the command, as before (it is how a command that never touched the file learns it did not hold the write lock). **The MCP server is unchanged: it has nothing to fold.** It has opened the graph read-only for the length of one query since 0.13.0, a read-only connection cannot write, and a stopped server leaves no log and no lock; a test now pins this. To check a graph yourself: copy `graph.db` alone (without `graph.db.wal`) to another directory and run `egr top Function` on the copy with `ENGRAM_DB` pointing at it.

## [0.14.1] - 2026-10-30

> **Stable Release**: the same content as 0.14.1-beta.2 below, which passed the Windows release verification (run 40998498315) and the cross-platform compatibility check (run 40998237287). Skips git linked worktrees, keeps nested function names local, and names the real reason `--incremental` re-indexes after an upgrade; see 0.14.1-beta.1 and beta.2 for the details.

## [0.14.1-beta.2] - 2026-10-30

*Preview of the reason `--incremental` gives after an upgrade, found by the Windows verification of 0.14.1-beta.1 ([#17](https://github.com/AsiaOstrich/EngramGraph/issues/17), [#18](https://github.com/AsiaOstrich/EngramGraph/issues/18)). Published to the `next` dist-tag. Nothing else changes from 0.14.1-beta.1 below, and the incremental-state version stays 2.*

### Fixed

- **`egr index --incremental` says why when the incremental state file is there but cannot be used** ([#17](https://github.com/AsiaOstrich/EngramGraph/issues/17)). After upgrading from 0.14.0 the first run indexed in full, as it should, but printed "no incremental state yet (the graph was built without --incremental, or the state was lost)" although a valid version-1 state from 0.14.0 was present, which sends a user who did use `--incremental` looking for a mistake they did not make. The reason now names the cause: `incremental state was written by an older egr (state version 1, now 2)`, `… by a newer egr (state version 3, now 2) and this egr cannot use it` (after a downgrade), or `the incremental state file could not be read (it is damaged or is not a state file)`. The original sentence is kept for a state file that really is absent. The same text appears in the summary line and in `incremental.reason` of `--json`. What the run does is unchanged: it indexes in full and writes a fresh state.

### Documentation

- **Windows: upgrading while `egr-mcp` is running** ([#18](https://github.com/AsiaOstrich/EngramGraph/issues/18)). `docs/MCP.md` now says what happens (Windows cannot delete the loaded `ryujs.node`, so npm leaves `%APPDATA%\npm\node_modules\.engramgraph-*` behind with an EPERM warning, and the running server keeps serving the old version), and what to do: close Claude Code or the MCP client before upgrading, delete the leftover directory afterwards, and compare `egr --version` with the `serverInfo.version` and the `doctor` tool's `egrVersion` that the server reports about itself. Those two already existed; a test now pins them. No code changed for #18, so a server started before an upgrade is still not told to restart: that is the client's job, and the version it reports is how you see it. `docs/CLI.md` lists the new reasons.

## [0.14.1-beta.1] - 2026-10-30

*Preview of two index-correctness fixes (linked worktrees, nested function names) and the release-gate fixes below. Published to the `next` dist-tag for the Windows release verification. Upgrading resets the incremental-index state (STATE_VERSION 1 to 2), so the first `--incremental` run after it indexes in full.*

### Changed

- **`egr index` no longer walks into git linked worktrees under the index root.** A linked worktree (`git worktree add`, which Claude Code's agents leave behind as `.claude/worktrees/agent-*`) is a second full checkout of a repository that is already being indexed. Walked, every function in it exists twice, so a call to a name that now has two definitions is "ambiguous" and its edge is dropped. Measured on dev-platform's graph: 2,052 of 5,384 indexed code files (38%) were copies in three such worktrees; excluding them removed 11,722 duplicate nodes and wrote 2,884 call edges that had been lost. A directory is a linked worktree when its `.git` is a **file** whose `gitdir:` line points at `.git/worktrees/<name>`. The summary now says what it skipped (`skipped: 3 git worktrees not walked (…; N file(s)) — … absent from every count above`) and `--json` carries `skippedWorktrees: { paths, files }`; `--docs` skips the same directories. **Not affected:** an index root that is itself a linked worktree is indexed as before (the check is made only on subdirectories); a **submodule** (`.git` file pointing at `.git/modules/<name>`) is a different repository's code and is still walked, as before; a directory with a `.git` directory (a nested clone) is still walked. **If you indexed a worktree copy on purpose** from inside its parent, index that directory as its own root. `--incremental` treats the files of a directory that has become a worktree as removed. A user `--exclude` pattern that already names the directory keeps counting it under `excluded:` rather than `skipped:`.

### Fixed

- **A function declared inside another function no longer takes over its name for the whole file and for every other file** (JS/TS and every other language with nested function definitions). The file's bare-name table kept the last definition of a name, so a nested `foo` declared after a top-level `foo` replaced it: another file's `foo()` was bound to the nested one (`b.ts#caller -> a.ts#bar.foo`, measured), and so was a top-level caller in the same file. A nested function is now local: only calls made from inside its enclosing function (innermost scope first) bind to it. Methods of a class are unaffected. A nested function that nothing else defines is no longer reachable by its bare name from other files, so such calls are counted as unresolved rather than bound to it. `--incremental` state written by an earlier egr (it remembered the leaked names) is not used: the first `--incremental` run after upgrading indexes in full.
- **Python `self.run()` does not bind to `_run()` or `Run()`** was checked and **egr does not have this fault**: call names are matched exactly, case and underscores included. No code changed; the check is kept as regression tests (`test/call-binding-names.test.ts`).
- **The cross-platform compatibility check now starts after the publish succeeded, instead of racing it** (`.github/workflows/release-compat-check.yml`). It was triggered by the same `release: published` event as `publish.yml` and waited for the package with a 10-minute registry poll; `publish.yml` now runs the coverage suite before `npm publish` (11m50s measured on 0.14.0-beta.2), so the poll gave up first and v0.13.1 and v0.14.0-beta.2 were never platform-tested (every matrix job skipped, "Package never reached npm"). It is now triggered by `workflow_run` of "Publish to npm", proceeds only if that run succeeded, tests the tag that run shipped (never `latest`), and says in its own run when it was skipped because the publish failed. `workflow_dispatch` with a version is unchanged. Tooling only; the npm package is unchanged. Note that `workflow_run` is read from the default branch, so this takes effect from the first release cut after the merge.
- **`.husky/pre-commit` starts with a shebang** (`#!/usr/bin/env sh`). Husky 9 runs the hook with `sh -e` whatever its first line says, so commits behave as before; editors and shell linters no longer treat the file as having no interpreter. A test now requires every hook under `.husky/` to start with one.
- **`egr refs check` no longer answers confidently from a parse-health manifest it could not read.** The list of indexed roots comes from `<graph>.parse-manifest.json`. When that file existed but was cut off, was not JSON or had the wrong shape, the check took it as "no roots" and carried on: in a graph with several roots, a reference into another root could come out `missing`, and nothing in the output or the exit status said the list had never been read. A damaged manifest now puts an `INCOMPLETE` line first in the report, writes the reason to stderr (also under `--json`, whose stdout stays the JSON alone), adds `incompleteReasons` to the JSON result and to the MCP `refs_check` result, and makes the command exit 1. A graph with **no** manifest file is the ordinary single-repo case and is unchanged: no warning, exit 0.

## [0.14.0] - 2026-10-29

> **Stable Release**: the same content as 0.14.0-beta.3 below, which passed the Windows release verification including the new incremental-indexing steps (run 40886344099). Adds `egr index --incremental` and separate ids for index roots that share a relative path; see 0.14.0-beta.1 for the features.

## [0.14.0-beta.3] - 2026-10-29

*Same package content as 0.14.0-beta.2. The Windows release verification now exercises incremental indexing and roots that share a relative path ([#14](https://github.com/AsiaOstrich/EngramGraph/pull/14)); a stable 0.14.0 must match a preview verified with it, so this preview exists to be that one. Published to the `next` dist-tag.*

## [0.14.0-beta.2] - 2026-10-29

*Same features as 0.14.0-beta.1, which was never published to npm: its release run stopped at the coverage threshold, because the new tests ran the CLI as a child process that v8 coverage does not count. This version adds in-process unit tests for incremental indexing (`incremental.ts` 4.67% → 100% lines) and makes PR CI run `test:coverage` too ([#13](https://github.com/AsiaOstrich/EngramGraph/pull/13)). Published to the `next` dist-tag for the Windows release verification.*

## [0.14.0-beta.1] - 2026-10-29 [not published to npm]

*Preview of incremental indexing. Published to the `next` dist-tag for the Windows release verification; a stable 0.14.0 follows only after that verification passes.*

### Added

- **`egr index --incremental` parses only the files whose content changed and ends with the graph a full rebuild gives** (XSPEC-508 R6). On the egr repository itself (210 files) a full rebuild took about 26 s; an incremental index after editing 3 files took about 0.4 s, and its graph was identical to the `--clean` rebuild of the same sources (2,321 nodes and edges compared). "Changed" is a sha256 of the source text, not mtime. Calls are still resolved across the whole project from small per-file facts kept in `<graph>.incremental-state.json`, so an UNCHANGED file's edges follow a name that became ambiguous, was newly defined or was deleted in another file. Deleted, renamed-away and newly excluded files leave the graph; a function that still exists is updated in place, so SAGE confidence survives. The first run, a changed egr or tree-sitter grammar version, a graph indexed again without `--incremental`, or nodes an older egr wrote for one relative path of two roots (see Fixed) indexes in full and prints the reason. `--changed-from <git-ref>` takes the changed files from `git diff` instead of hashing every file. **Default behaviour is unchanged:** `egr index` without `--incremental` is exactly as before; `--incremental` is opt-in and refused with `--scip`. `egr index --json` gains an `incremental` object (`mode`, `reason`, `reparsed`, `reused`, `changed`, `added`, `removed`, …); the parse-health manifest section gains an optional `incrementalToken`. Library: `extractProjectDetailed` (per-file facts and a parsed/reused count) is exported beside `extractProject`, which behaves as before.

### Fixed

- **Two index roots of one graph that both hold the same relative path (`src/index.ts` of three of dev-platform's seven roots) were ONE Module node, and made `--incremental` index in full every time** (XSPEC-508 R6, decision 134乙). The Module id is the file's path relative to its root, so the second root's `index.ts` was merged onto the first one's node: the functions of both files sat under one Module, same-named functions were one Function node, and call edges of both roots attached to the same ids. Nothing refused it and nothing showed it. A file now keeps its plain path as its id **unless another root of the same graph already holds that id**; then it is indexed as `<last two segments of its root>/<path>` (`asiaostrich-telemetry-server/src/index.ts`). The summary prints an `ids:` line and `egr index --json` gains `rootQualifiedIds`. Calls and imports are still resolved within one root, as before: a call to a name only another root defines is not an edge, with or without the collision. **Migration:** none for a graph with one root, or roots that never share a path: every id is exactly as before, nothing is rebuilt, SAGE confidence stays. An id is recorded in the parse-health manifest (`files[].id`, only when it differs from the path; `rootLabel` per section) and kept for as long as its file stays in the index, so the root indexed first keeps the plain path and a graph rebuilt in another order can get other ids. A graph an **older** egr built from roots that share a path still holds one mixed node for it and egr cannot unmix it: `egr index` prints a `WARNING` (`--json`: `sharedNodes`), `--incremental` indexes in full and says so, and one rebuild (`egr index <dir> --clean`, or dev-platform's `index-all.sh --clean`) gives the roots separate ids. `egr blindspots` and the "possibly incomplete" note now name and match a qualified file by its graph id. The MCP `index_code` tool has no root: what it recorded is not counted as another root, so re-indexing a file through it still updates the node `egr index` wrote. `--scip` is refused, before anything is written, for a root that has qualified files: the overlay builds ids from the plain relative path and would attach edges to the other root's nodes.
- **`egr index --incremental` of one root no longer discards the other roots' incremental state.** The state file holds every root's remembered facts; an incremental run deleted the whole file before editing the graph, so after it every other root of the graph indexed in full once. It now drops only its own root's section (a crash in the middle still leaves that root, and only that root, without state).

## [0.13.1] - 2026-10-24

> **Stable Release**: the same content as 0.13.1-beta.1 below, which passed the Windows release verification. Security fixes only; `src/` is unchanged since 0.13.0.

## [0.13.1-beta.1] - 2026-10-24

*Security-only preview. `src/` is unchanged since 0.13.0; only dependency declarations, the lockfile, the READMEs and the release tooling changed.*

### Security

- **`@modelcontextprotocol/sdk` floor raised from `^1.30.0` to `^1.32.2`, and the lockfile refreshed** ([#10](https://github.com/AsiaOstrich/EngramGraph/pull/10)). `npm audit` on 0.13.0's lockfile reported 1 critical (proxy-addr) and 15 high (the SDK x3, body-parser, fast-uri x5, nanoid x2, postcss, source-map-js, vite, zod); after the change it reports 0 high or critical. Raising the floor means a project that already holds an older lockfile is pulled past the fixed SDK versions on its next update.
- **Installing engramgraph no longer installs `tar@6.2.1` (critical) or `cmake-js@7` (high).** `ryugraph@25.9.1` declares `cmake-js ^7.3.0`, every cmake-js 7.x depends on `tar ^6`, and no newer ryugraph exists. engramgraph now depends on [`@asiaostrich/ryugraph@25.9.1-asiaostrich.1`](https://github.com/AsiaOstrich/ryugraph/tree/asiaostrich/v25.9.1), a repack of upstream's own 25.9.1 tarball with the same engine binaries and `cmake-js ^8.0.0`, declared as the npm alias `"ryugraph": "npm:@asiaostrich/ryugraph@…"` so the install path and imports are unchanged. The `cmake-js` override in `package.json`, which only ever cleaned this repo's own tree, is removed, and so is the `tar` entry in `security/accepted-advisories.json`, so `npm run audit:ship` fails if tar comes back. engramgraph returns to upstream `ryugraph` once a fixed release exists.

## [0.13.0] - 2026-10-22

> **Stable Release**: everything in 0.13.0-beta.1 through beta.5 below, plus the changes since beta.5 listed in this section.

### Fixed

- **`egr index --scip` matches a `.scip` file written on Windows** ([#3](https://github.com/AsiaOstrich/EngramGraph/issues/3)). `scip-dotnet` run on Windows writes `\` into `Document.relativePath` although SCIP requires `/`, so no file under a subdirectory matched and the error told the user to change `<dir>`. Document paths are now normalized on the index itself, and the error says separators are not the cause.

### Documentation

- **The 0.13.0-beta.5 upgrade note said "the first command" migrates an old graph; only a command that opens it for writing does** (0.13.0-beta.5 Windows consumer retest, 2026-10-19). Read-only queries (`top`, `callers`, `blindspots`, `signatures`, …) and the MCP server open the graph read-only and never migrate — unchanged since beta.3 ("Read-only `openGraph` neither creates nor migrates"). The migration happens at the first `index`, `feedback`, `related`, `god-nodes` or other writing command. `docs/CLI.md` (and its zh-TW and zh-CN translations) now say so.
- **The `<graph>.pre-migration-backup.pending-columns` file next to the backup is documented.** It lists the columns the backup was taken to protect, so a retried migration reuses the backup instead of copying the database again (`src/graph-db/schema-migration.ts`). Delete it together with the backup.

## [0.13.0-beta.5] - 2026-10-13

*Fixes for the new findings in the 0.13.0-beta.4 Windows consumer report (XSPEC-481).*

### Fixed

- **`egr refs check` no longer calls a language's built-in function, or a definition found only in a bundle, `missing`** (R1; since beta.4 a `missing` fails the exit status, so this was a CI failure). The report: a document cited PHP's `date()`, and `refs check` said `missing` with a commit whose only link to `date` was `date:function(t){…}` inside a front-end bundle. Now:
  - history under the fixed skip directories (`dist`, `build`, `vendor`, `node_modules`, …), in minified files (`*.min.*`) and under the `--exclude` patterns the root was last indexed with is not evidence that a symbol once existed. The `--exclude` patterns are now recorded per root in the parse-health manifest (`runs[root].exclude`); a graph indexed before this release has none recorded until its next `egr index`, so only the fixed rules apply to it;
  - a name that belongs to PHP, JavaScript, C# or Python (`date`, `count`, `trim`, `parseInt`, `ToString`, `len`, …; one list, `src/cli/builtin-functions.ts`) and that the graph does not define is `unresolvable`, with the reason, and the history is not searched for it. A project that defines its own `count` is answered by the graph as before. **The price, on purpose:** a repository function that really was deleted and shares such a name is now `unresolvable`, not `missing`. Method names that projects commonly give their own functions (`get`, `add`, `remove`, `update`, `find`, `parse`, `Select`, `Count`, a list's `append`, …) are deliberately not on the list;
  - a `missing` symbol's reason ends with `(defined in <path>)`: the file (relative to the index root) whose diff in that commit holds the definition, so the reader can judge it. Not available when the history output was too large to read and git was asked one name at a time.
  Covered by `test/xspec481-r1-refs-check-noise.test.ts` (built CLI against a real git repository; the named commit is read back with `git show`).

### Added

- **`egr index --docs` says when it takes an id over from an earlier index** (R4). `egr index dirA --docs --clean` followed by `egr index dirB --docs`, both holding `ADR-903`, silently let the second replace the first (the beta.4 notes list it as a known limitation). The overwrite rule is unchanged — the later document wins — but the run now prints `knowledge: WARNING — ADR-903 was indexed from <path A> by an earlier index and is now overwritten by <path B> …`, counts it in the summary (`1 replaced a copy from an earlier index`), and lists it under `--json` `knowledge.conflicts` with `reason: "replaced-from-earlier-index"`, `kind`, `previous.path` and `current.path` (the entries for ids claimed twice within one run now carry `reason: "duplicate-id"`). To compare anything the node has to remember where it came from, so `Spec` and `Decision` have a new column `path` (the absolute path the document was read from). **What that means on upgrade:** the first command of this version that opens a graph made by an earlier one adds the two columns in place and keeps a one-time backup beside it (`<graph>.pre-migration-backup`), with a line on stderr — the same mechanism as every column added before; nothing needs re-indexing. A node indexed before that has no path, so the first re-index cannot warn about it. Indexing the same file again is not a conflict. MCP `index_docs` takes no path, so it neither records one nor warns. Paths are recorded and compared by real location (`realpath`; as written when the file no longer exists): the same file indexed once through a symlinked directory (as `cross-project/index-all.sh` does) and once through its real path is one document and does not warn, and the paths named in a warning are the real ones. A path stored before that is compared by its real location too. Covered by `test/xspec481-r4-replaced-docs.test.ts` (built CLI; the paths and the winning title are read back, including from a graph made with the beta.4 schema).
- **`egr index --exclude` says why a pattern that Git Bash rewrote matched nothing** (R5). On Windows, Git Bash turns an argument that starts with `/` into a path under the Git install: the beta.4 help's own example `--exclude "/logs/"` reached `egr` as `C:/Program Files/Git/logs/`, matched nothing, and the summary said only `nothing matched; check the pattern`. A pattern that starts with a drive-letter path through a `Git` directory and matched nothing now gets, on that line (and as `hint` in `excluded.byPattern` with `--json`), the reason and the way out: put `MSYS_NO_PATHCONV=1` in front of the command, write `//logs/`, or `logs/`. The help, `docs/CLI.md` and the READMEs say the same. **Not run on Windows:** this was written on macOS. egr's half is tested (the rewritten pattern given literally matches nothing and gets the hint; `//logs/` and `/logs/` exclude the same directory); that `MSYS_NO_PATHCONV=1` and a leading `//` stop Git Bash's rewriting is the consumer's report and Git for Windows' documented behaviour, to be confirmed on the next Windows run. Covered by `test/xspec481-r5-msys-hint.test.ts` (built CLI).

### Changed

- **Breaking for MCP clients that call them: the read-only stdio server no longer lists `index_code`, `index_docs`, `ingest_feedback` and `related`** (R3). `tools/list` returned 12 tools and these four answered every call with a read-only refusal, so an assistant's first try at indexing or ranking was a call that could not work. Over stdio — `egr-mcp` and `egr mcp` — `tools/list` now has the 8 tools that read (`call_chain`, `impact_analysis`, `implementers`, `implemented_specs`, `blindspots`, `signatures`, `doctor`, `refs_check`); calling one of the four by name is "not found"; and the server's `instructions` (sent at `initialize`) name the terminal command that does each job — `egr index <dir>`, `egr index <dir> --docs`, `egr feedback <type> <node-id>`, `egr related <seed-id>` — all of which work while the server is running. A server created on a writable connection (`createMcpServer(conn)`, embedding) still has all 12. The README and `docs/MCP.md` now say which mode has which tools. **Consequence for earlier notes:** the 0.13.0-beta.4 line "MCP `index_docs` returns `knowledge.conflicts`" holds only for a server that offers `index_docs`; the stdio server does not. `scripts/windows-release-verify.mjs` step 6 now passes both when `related` is refused (releases up to beta.4, and `latest`) and when it is not offered (this release), and still fails when it is offered and answers. Covered by `test/xspec481-r3-mcp-readonly-tools.test.ts` (built stdio server and a real MCP client: the list, then every listed tool called), `test/mcp-diagnostics.test.ts` and `test/windows-release-verify.test.ts`.
- **Breaking (`--json` only): `egr communities --json` prints a report object instead of a bare array** (R2). Functions that have no `CALLS` edge (1,813 of them on the reporting project) used to be labelled community `-1`, which was always the largest and filled every `--limit` — `--limit 3` still printed 2,486 lines (558 KB). They are not a community: `--limit` and the "N of M communities" count now leave them out, they are **not listed** unless `--include-unclustered` is given (then marked `unclustered`), and their number is always reported — the text output ends with `unclustered: N function(s) have no CALLS edge and belong to no community`, and `--json` is `{ communities, communityCount, shownCommunities, unclustered: { count, listed } }`, the rows being under `communities`. A script that read the array must read `.communities`. Covered by `test/xspec481-r2-communities-unclustered.test.ts` (built CLI; indexed fixture with two real communities and three isolated functions).

## [0.13.0-beta.4] - 2026-10-12

*Fixes for the new findings in the 0.13.0-beta.3 Windows consumer report (XSPEC-476).*

### Fixed

- **`egr refs check` could crash or never answer when it looked up a symbol that is in the graph** (affects earlier releases that have `refs check`; found by CI hanging twice before this beta was published). The lookup asked the graph two questions at once on one connection (`Promise.all` over "is it a Function" and "is it a Class"), and the engine does not survive two statements in flight on one connection: about one process in twenty died with SIGSEGV or stayed silent forever (measured on Linux: 21 of 480 runs; 0 of 960 when the same two queries ran one after the other). `GraphConnection.query` now runs statements one at a time in the order issued, whoever calls it, and `close()` waits for the statement that is running. Covered by `test/xspec476-refs-hang.test.ts`.
- **`CHANGELOG.md` is in the published package** (R1). 0.13.0-beta.3 went out without it while the README tells the reader to look there for what changed — which in this release included exit codes. `package.json` `files` now lists it. Covered by `test/packaging.test.ts`, which builds the tarball npm would publish and reads its file list.
- **The MCP server reports the package version** (R5a). `serverInfo.version` in the `initialize` answer was the constant `0.1.0`; it is now the installed `engramgraph` version, so a client's server list and a bug report name the real release. Covered by `test/xspec476-r5-small-fixes.test.ts` (built stdio server, real MCP client).
- **A document is a spec or decision only when its heading *starts with* the id; documents sharing an id no longer overwrite each other within one run** (R2; present since 0.12.0). The rule applies to the documents of a single `egr index --docs` run (or one `index_docs` call); two separate runs over different directories still MERGE into the same node, the later one winning (0.13.0-beta.5 keeps that rule but prints a warning, see R4 there). On a real project a runbook titled "ADR-008 時區重構：Runbook" replaced the genuine ADR-008, a document titled "Unattended Deploy SOP (ADR-006)" became ADR-006, and the `--docs` summary said 6 specs / 20 decisions while the graph held 4 / 12, because two documents with one id were both counted and the last one written won. Now:
  - the first `#` heading names a document only when it begins with the id (punctuation in front is ignored: `# [XSPEC-476] Fix`); the front-matter `id` and the filename are unchanged;
  - when several documents claim one id, the front-matter `id` wins over the filename, which wins over a heading; the smaller path decides a tie, so the result does not depend on directory order. The documents set aside add no node and no links;
  - the summary prints one `knowledge: WARNING — <id> is claimed by N documents; kept … set aside …` line per conflict, `--json` carries them as `knowledge.conflicts`, and MCP `index_docs` returns the same field (only on a server that offers `index_docs` — the stdio server does not, see 0.13.0-beta.5). The counts are taken after this resolution, so they equal the nodes in the graph.
  Covered by `test/xspec476-r2-doc-ids.test.ts` (built CLI `egr index --docs` and `egr top`, built MCP `impact_analysis` for the titles).
- **`egr index --exclude` reports each pattern on its own, and the help states the trailing-slash rule that is actually implemented** (R3). With `--exclude "zzz-nomatch-*" --exclude "docs/deployment/**"` the summary showed one total and the pattern that matched nothing was invisible. Now each pattern gets a line (`excluded: "zzz-nomatch-*" — nothing matched; check the pattern`), `--json` carries `excluded.byPattern` (`pattern`, `paths`, `files`, `nothingMatched`), and a path that two patterns both cover is counted for both — including files under a directory another pattern already excluded. The help said a pattern containing `/` is anchored and a trailing `/` "means directories only"; in fact a trailing `/` does **not** anchor, so `logs/` excluded `api/logs/` as well. The rule is now written as it behaves: `/` at the start or in the middle anchors, `logs/` matches at any depth, `/logs/` only `<dir>/logs`, and a leading `./` is dropped. Covered by `test/index-exclude.test.ts` (built CLI).
- **`egr refs check` no longer reports an expression as a missing reference** (R4). `` `Sum(SendCnt)` `` and `` `min(x, y)` `` came back `missing`, each with the hash of an unrelated commit, because the search for a *definition* of `Sum` found some line shaped like `Sum(…) {` in history. A call-shaped token now counts as a symbol only as `name()` or `a.b()`; one that contains whitespace, an operator character (`+ - * % < > = ! & | ^ ~ ? : , ;`) or anything between its parentheses is `unresolvable`, and neither the graph nor the history is searched for it. A genuinely deleted symbol is still `missing`, with the commit where its definition last changed. Covered by `test/xspec476-r4-refs-check.test.ts` (built CLI against a real repository; the commit is read back with `git show`).
- **`egr refs check` asks the history in batches** (R5c). It ran `git log` once per `missing` path (to name its last commit) and, per symbol and per index root, a `git log -G` scan of the whole history — 12 files, 213 references, 75 seconds on the reported project. The last commit of every path now comes out of the one `git log --name-only` the run already makes, and the definition search covers all of the run's symbols in one `git log -G` per root (split only to stay under the command-line length limit). The number of `git` processes a run starts no longer depends on the number of references: the test records every `git` call of a 24-reference run and of a 2-reference run and finds the same count (28 → 4 on that fixture). The commit named for a symbol is still the newest one whose diff has a line defining *that* symbol — attributed by testing the diff's lines against each symbol's own pattern, not by taking git's first hit for the joined pattern — and a symbol no line defines gets no commit. Covered by `test/xspec476-r5-small-fixes.test.ts` (built CLI with a preload that logs git calls).

### Added

- **`egr communities --limit N`** (R5b). The command printed every function in the graph with its community — 1.3 MB of `--json` on a real project. `--limit N` keeps the N **largest communities**, each with all its members (ties to the smaller community id). It counts communities, not rows, because half a cluster is not a cluster; the text output says `showing the N largest of M communities` when it cut something, and `N` must be a positive whole number. Without `--limit` nothing changes. Covered by `test/xspec476-r5-small-fixes.test.ts`.

### Changed

- **Breaking: `egr refs check` exits `1` when any reference is `missing`** (R4). It used to exit `0` whatever it found, so a script could not stop on it. The report is printed in full as before (and `--json` is unchanged); the exit status is the only difference, plus a one-line note on stderr. `unresolvable` does not fail the run. A script that ran `egr refs check` and only wanted the report must tolerate `1` (or add `|| true`). The MCP `refs_check` tool is not affected.
- **`egr refs check` no longer checks a call with arguments as a symbol** (R4). `` `checkRefs(conn, paths)` `` was looked up by its name and could come back `present` or `moved`; it is now `unresolvable` (an expression). Write `` `checkRefs()` `` to have the symbol checked.
- **A heading that only mentions an id no longer names the document** (R2). A document that was recognised only because its title *contained* an id further along (`# Deploy SOP (ADR-006)`, `# Notes on SPEC-5`) is now unnamed: it leaves the graph and is counted under `unnamed` in the summary. If it should be that artifact, give it a front-matter `id:` or name the file after it.

## [0.13.0-beta.3] — 2026-10-12

*Beta on npm `next`; `latest` stays 0.12.0 until the beta has been tested. Two output corrections found while trying beta.2 (XSPEC-457 R6, R7). Neither changes an exit code.*

### Fixed

- **"Did you mean" only offers names that resemble what you typed** (R6). `egr callers NoSuchFunctionXyz` on a real graph answered *"Did you mean: n, t, T, u, on?"*: a one-letter name is a substring of almost any query, so the hint matched on that and offered names with nothing in common with the input, which reads as a broken tool. A candidate now has to be at least half as long as the longer of the two names, and an edit-distance match may change fewer than half the characters of the shorter one. When no name is that close, the "Did you mean" sentence is left out and only the "not in the graph" explanation remains. One rule serves every symbol-, spec- and module-keyed query, in the CLI (`callers`, `callees`, `impact`, `implementers`, `implemented-by`) and over MCP (`call_chain`, `impact_analysis`). Covered by `test/xspec457-r6-r7.test.ts` (CLI and MCP stdio).
- **`egr index <dir> --docs` no longer lists the documents it indexed as "unindexed"** (R7). A directory holding one spec `.md` got the spec into the graph and, in the same summary, `unindexed: 1 source file(s) seen but not covered by any supported language — top extensions: .md (1)`, which reads as if the document had not been indexed. With `--docs`, a file the document pass took in no longer counts as unindexed (`unindexedCode` in `--json` follows); other unindexed files stay listed. Without `--docs` nothing indexes a `.md`, so it is still listed, as before.

## [0.13.0-beta.2] — 2026-10-09

*Beta on npm `next`; `latest` stays 0.12.0 until the beta has been tested. Replaces 0.13.0-beta.1, which overflowed the stack on any unexpected error inside an MCP tool (below). Windows: run `.github/workflows/windows-release-verify.yml` by hand.*

### Fixed

- **MCP: an unexpected error no longer loses its message** (affects `0.13.0-beta.1` only). The shared error handler of the MCP server (`failFrom`, added in beta.1 with R1) answered `NotInGraphError` and `GraphBusyError` but, for any other error, called itself. A corrupt graph file, an engine or SDK exception or a plain bug therefore overflowed the stack, and the agent read *"Right-hand side of 'instanceof' is not an object"* instead of the cause. Every such error now comes back as an error result (`isError`) carrying the original message. Releases before beta.1 did not have this handler and are not affected. Covered by `test/mcp-unexpected-error.test.ts`, which drives all nine graph-opening tools through a real MCP client with a graph source that throws.

## [0.13.0-beta.1] — 2026-10-09

*Beta on npm `next` (`npm install -g engramgraph@next`); `latest` stays 0.12.0 until this beta has been tested. Verified on Windows by `.github/workflows/windows-release-verify.yml` (run by hand; it does not start on publish): 14 of 14 steps passed on 2026-10-09 (run 37821840964), after the verifier itself was fixed to recognise the new MCP refusal wording.*

*Fixes for the five problems in the 0.12.0 Windows 11 report (XSPEC-457). Two of them change exit codes — read "Changed" before upgrading a script.*

**A running MCP server no longer stands between a terminal and the graph.**

The 0.12.0 entry below says that with the MCP server running, "a full `egr index` all work[s]". It did not, on any platform. The engine takes its lock when the file is **opened**, not when something is written, so a server that held the graph read-only for as long as the editor was open refused every writer for that whole time: `egr index`, `egr feedback`, `egr god-nodes`, `egr communities` and `egr related` all exited 1 with `Could not set lock on file` (reproduced on macOS, reported on Windows 11). Only read-only terminal queries ran alongside it.

### Fixed

- **MCP opens the graph per query, read-only, and closes it** (R1). Nothing is held between queries, so every terminal command works while the server is running, on every platform, and the server's next query sees what the command wrote — no restart. Overlapping tool calls share one open (eight overlapping opens of one file in a process died with `Mmap … failed`). A query that meets a writer retries for about 5 s (`ENGRAM_LOCK_WAIT_MS`) and then answers *"the graph … is being written by another process … this is not an empty result"* — never an empty result. Cost: one open and close per tool call, measured at 21 ms against 1.4 ms on a small graph and 49 ms against 24 ms on a 2,300-function graph.
- **A write command leaves nothing for the next open to replay** (R1). `egr index` and the other commands that open the graph for writing now checkpoint before exiting. The write-ahead log used to stay behind and be replayed on every open: with per-query opens that was 245 ms per query on a 4 MB log, against 49 ms once folded.
- **The MCP refusal for `index_code` / `index_docs` / `ingest_feedback` / `related` works on every platform** (R1): it names the terminal command and says that command works while the server is running, which is now true.
- **`related` no longer swallows the failure of its first write** (R2). A bare `catch` around dropping the previous projection hid any error that was not "no such projection".
- **`egr doctor` says whether *this machine* needs network** (R3), from where the ALGO extension would actually come from (`algo.source`: the platform package, ryugraph's cache, a download, or undetermined), not from a fixed list that named `god-nodes`, `communities` and `related` on machines where all three worked offline. Where it cannot tell, it says so.
- **`egr callers X` for an `X` the graph does not contain says so** (R4) instead of printing `(none)` — the same words as a real function nobody calls. The same for `callees`, `impact`, and MCP `call_chain` / `impact_analysis`. MCP `call_chain` results now carry `symbolFound: true`.
- **`egr index --exclude <glob>`** (R5), repeatable. A project root holding `.uds-backup-*` directories had every backup document counted into `--docs`. The summary reports how many files and paths the patterns kept out, and says `nothing matched` for a pattern that matched nothing. See `egr --help` and `docs/CLI.md` for the pattern language.

### Changed

- **Exit codes (R2, R4) — these were `0` and are now `1`:**
  - `egr callers <symbol>` and `egr callees <symbol>` for a symbol the graph does not contain (was: `(none)`, exit 0);
  - `egr impact <spec-id>` for a spec id the graph has not seen (was: `(none)`, exit 0);
  - `egr implementers <spec-id>` for a spec id the graph has not seen (was: a message, exit 0);
  - `egr implemented-by <path>` for a path that matches no indexed module, or several (was: a message, exit 0);
  - `egr feedback <type> <id>` for a node that is not there (was: `node not found`, exit 0);
  - `egr related <id>` for an id that is not in the graph (was: `(none)`, exit 0).
  
  `(none)` with exit `0` now always means "it is in the graph and has no results". With `--json` these cases print nothing on stdout and the error on stderr, like `egr top BogusLabel`. A script that relied on exit `0` for a missing name must handle `1`.
- **A write command's own lock failure now ends in exit 1 even when it had nothing to write** (R2): after its work, a command that opened the graph for writing checkpoints, which forces the lock to be taken and used. The lock error now also says who may hold it.
- MCP `doctor` / `egr doctor --json` gain `networkStatus` and `algo`; `networkCommands` is empty when nothing needs a download.
- The MCP server no longer requires the graph to exist at startup; each query says "No graph at …" until `egr index` has run.

## [0.12.0] — 2026-09-18

*Release candidates rc.1–rc.5 shipped on npm `next` between 2026-08-11 and 2026-09-18; entries below marked (rc.N) arrived in that candidate. Verified on Windows by `.github/workflows/windows-release-verify.yml` — hosted Windows, no C++ toolchain, the ALGO download host blocked.*

**Two `egr` processes touching one graph did not refuse each other — they destroyed it.**

Every command opened the graph for writing, even a pure query, because opening runs `initSchema`. The engine is single-writer, and writer-versus-writer is not a clean refusal: measured on a real graph, one process wins, the rest are refused, and the database is left answering `Trying to create a vector with ANY type` to everything afterwards. It is unrecoverable except by rebuilding, and the message says nothing about what happened.

This was reachable in ordinary use. An editor's MCP server holds the graph for as long as the editor is open; a `post-commit` hook or a shell-startup freshness check indexes in the background; you run `egr` in a terminal. Any two of those overlapping was enough.

### Added

- **C, Swift and Bash** (rc.5) (XSPEC-414 R2–R4). Functions, structs/unions/enums, and `#include`-derived module relationships for C; functions, classes/structs/enums/protocols and extensions (attributed to the type they extend, including across files) for Swift; function definitions, calls and `source`/`.`-derived module relationships for Bash, with external commands (`grep`, `echo`, ...) never entering the graph. `egr doctor` now lists all three. `.h` routes to C++ when the same indexing run has a C++ source file alongside it, and to C otherwise (previously always C++).
- **`egr index` follows an extension-less shebang script** (rc.5) (`#!/bin/bash`, `#!/usr/bin/env sh`, XSPEC-414 R4) and indexes it as Bash, instead of counting it as an unsupported file.
- **A new `IMPORTS` (Module → Module) relationship** (rc.5), resolved from C's `#include` and Bash's `source`/`.` against the files in the same indexing run; `egr index`'s summary and `--json` output report the count.

- **The algorithm extension installs with the package** (rc.4). `god-nodes`, `communities` and `related` need ryugraph's ALGO extension, which until now was downloaded from `extension.ryugraph.io` on first use — so on a network that cannot reach it they did not work at all. It now ships prebuilt as `@asiaostrich/engramgraph-algo-<platform>`, an optional dependency npm installs only on the matching platform, and loads from there with no network and nothing written to your home directory. Platforms: Windows x64, Linux x64, macOS arm64 and x64. Linux arm64 is not included: ryugraph's own `linux-arm64` engine file is currently an x86-64 binary (predictable-labs/ryugraph#48), so there is nothing correct to build against. Everywhere else, the download still works as before.
- **`egr index` names what it skipped** (rc.4). Files with an extension no grammar handles are counted and reported by extension in the summary and in `--json` (`unindexedCode`), instead of silently lowering the file count.
- **`egr index` says what to do next** (rc.4) when most calls did not resolve (points at `--scip`) and when documents were found but none were recognised as specs or none are implemented in code (states the naming rule and the `// implements` comment).

### Fixed

- **An existing graph could stop opening at all after the extension file moved** (rc.4). Loading the extension writes its absolute path into the graph's write-ahead log, which is replayed on every open; egr exits without a checkpoint, so the record stayed. After a Node version switch, a reinstall, or a cleared `~/.ryu`, every command on that graph — including ones that never use the extension — failed with `Failed to load library`. 0.11.0's download path had the same defect. egr now checkpoints right after loading. A graph already in that state opens again once the file is back at the path in the error.
- **MCP `index_code` parsed files with no grammar as JavaScript** (rc.4), producing plausible and wrong nodes. They are now skipped and reported.
- **Git-branch isolation followed the caller's `GIT_DIR`** (rc.4) instead of the directory it was given, whenever one was set in the environment — as it is inside every git hook.
- **`--help` and the CLI docs state that the skip list is fixed and `.gitignore` is not read** (rc.4); the help text is generated from the list itself.

### Changed

- **Query commands open read-only** — `callers`, `callees`, `implementers`, `implemented-by`, `impact`, `top`, `blindspots`, `signatures`. (`god-nodes`, `communities` and `related` were on this list in rc.2 and are not: they load the algorithm extension and build a projected graph first, and both are writes. Corrected in rc.3; this entry was not.) A read-only open can be refused; refusal is all it can do. Measured: five concurrent read-only opens all succeed and the graph is intact; a writer and a reader refuse each other cleanly with the graph intact; only writer-versus-writer corrupts.
- **The MCP stdio server holds the graph read-only.** Held for writing, it made every terminal `egr` command fail for as long as the editor was open. Verified end-to-end: with the server running, `top`, `implementers`, `blindspots` and a full `egr index` all work.
- **`index_code`, `index_docs` and `ingest_feedback` over MCP now refuse by name** and point at the CLI equivalent, rather than failing at a lower layer with a lock error an assistant cannot act on.
- **Read-only `openGraph` neither creates nor migrates.** Both are writes. A missing graph now says so and names `egr index`, instead of silently producing an empty one.

## [0.11.1] — 2026-08-11

**`XADR-` matched nothing, and the warning added two releases ago is what found it.**

### Fixed

- **`XADR-NNN` ids are now recognised**, classified as decisions alongside `ADR-NNN` — the same pairing `XSPEC`/`SPEC` already had. Alternation is leftmost-wins, so `ADR` appearing first meant `XADR-001` could only match its trailing `ADR-001` — and `\b` forbids a word boundary inside `XADR`, so it matched *nothing at all*. Three cross-project ADRs had been silently absent from the graph that indexes them.

  Found by `unresolvedIdClusters` (0.10.0), on the repository that wrote it: three upper-case files sharing a refused prefix is exactly the shape that trigger exists for, and this is its first real find.

## [0.11.0] — 2026-08-11

**An agent could be told the answer might be incomplete, and had no way to ask what was missing.**

`indexHealth.possiblyIncomplete` has been attached to MCP query results since 0.8.0, but the three commands that answer the follow-up question — `blindspots`, `signatures`, `doctor` — existed only in the CLI. So an assistant receiving that flag could relay it to a human and stop. Surfacing health to a machine consumer is pointless if the next question has no tool.

### Added

- **`blindspots`** (MCP) — files that parsed partially or failed, from the parse-health manifest. The natural follow-up to `indexHealth.possiblyIncomplete`. Carries `manifestPresent`, because `blindspots: []` alone cannot distinguish "nothing wrong" from "nothing was ever measured".
- **`signatures`** (MCP) — the same files grouped by root cause rather than listed one by one; turns "584 files" into "1 problem".
- **`doctor`** (MCP) — which languages are available and why any are not, what was compiled on this machine, which commands need network. Does not open the graph, so it still answers when indexing itself is what is broken.

Started without a `manifestPath`, `blindspots` and `signatures` return an explicit error saying so — not an empty success. A tool that cannot see must not return the same shape as a tool that looked and found nothing.

## [0.10.1] — 2026-08-11

**Both fixes here are for damage 0.10.0 did, and both were found by the person it was released for.**

### Fixed

- **`egr` was unusable on Windows for anyone with an existing graph.** 0.10.0 adds a column to three tables, so the first open migrates — and the migration backed up the database file while the engine still held it open, failing with `EBUSY: resource busy or locked, read` and leaving zero-byte backups. `backup.ts` had already switched to `openSync` for Windows share flags after an earlier `EBUSY … copyfile` report; that was necessary and insufficient, because share flags decide who may *open* a file and do not defeat a byte-range lock the engine holds. The migration now closes the connection before copying and reopens afterwards. If the backup fails for any other reason, the message names the database, the pending columns, the cause, and two ways out — instead of five words.

- **The warning built to prevent noise emitted thirty-one lines of it.** The unresolved-prefix warning fired against a skills library whose files are named topic-first (`language-options.md`, `bdd-workflow.md`, `testing-pyramid.md`) — none meant to be a spec, and the specs it exists to find were already indexed correctly. Artifact id conventions are near-universally upper case; topic naming is lower case. Matching the prefix case-sensitively took that repository from 31 warnings to 2, both of them real. Samples are de-duplicated (one run reported the same filename three times, being three directories deep), and at most three clusters are reported.

  Trade-off on the record: a project naming specs `Spec-Login.md` now gets no hint. Under-reporting is the right failure — one missed hint costs a search, thirty-one spurious ones cost the reader's attention permanently, including for the warning that would have mattered.

## [0.10.0] — 2026-08-11

**A user's 44 specs were dropped without a word, and every empty answer this tool gave looked exactly like every other one.**

`egr index . --docs --clean` printed `knowledge: 0 specs`. The specs were named `SPEC-EXTERNAL-AUTH`, `SPEC-LOGIN` — semantically, not numbered — and the id pattern required digits, so every document was discarded before becoming a node. No error, no count, nothing to distinguish "44 documents we could not name" from "this repo has no specs". Nine ADRs came through, because they happened to be numbered. Finding the cause took a long bisect.

Underneath it was the same shape in a dozen places: `(none)` meant four different things, a symlinked directory vanished from the file count *and* from the denominator so `blindspots` reported all-clear over it, and a corrupted parse-health manifest rendered identically to a clean bill of health. This release is mostly about making those answers different from each other.

### Added

- **Semantic spec ids.** `SPEC-EXTERNAL-AUTH`, `DEC-BOUNDARY` and similar are now recognised alongside numeric ones. Numeric ids are matched **first and stop at their digits**, so `XSPEC-373-index-result.md` still resolves to `XSPEC-373` and does not swallow the description — existing repos are unaffected.
- **`@SPEC` and `@implements` as implementation markers**, alongside the original `implements`. `@tag` is the Javadoc/JSDoc/XML-doc convention, and no widening of the id pattern helped while this gate only accepted one bare word.
- **A denominator on the knowledge summary** — `(45 doc(s) scanned, 44 unnamed)`. When a prefix is refused repeatedly, it is named with samples: a convention this tool does not know, as opposed to a README, which is simply not a spec.
- **`origin` on Spec/Decision/Doc nodes** — `declared`, `annotated` or `referenced`. A spec asserted only by a `[[ref]]` is no longer indistinguishable from one somebody wrote, and a real document now wins over a stub **in any index order** (it previously depended on which directory was walked last).
- **Skipped and unreadable inputs are reported**: directory symlinks are named and stated to be outside every count, and a file that cannot be read is recorded instead of aborting the whole index.

### Changed

- **`implementers` answers four situations differently**: the id is not in the graph; it exists only because something linked to it; it is known from code but its document was never indexed; or it is real and nobody implements it. Each sends you somewhere different.
- **`implemented-by` accepts the path you have** — absolute, `./`-prefixed, Windows-separated, or a bare filename resolved by unique suffix — and distinguishes "indexed, declares nothing" from "not in the graph". An ambiguous path reports the ambiguity rather than guessing.
- **Index health says when it cannot tell.** An unreadable manifest now prints `index health unknown … this result is unannotated, not verified` instead of the empty string it shared with a healthy graph.
- **`egr top <label>` validates its argument**, case-insensitively, instead of passing it to the database and surfacing a binder exception.

### Fixed

- **Every ordinary `egr index` reset SAGE's accumulated confidence to 1.0.** The extractor re-stamped its starting value on each run, and a same-provider write was unconditionally allowed to overwrite. No rename or migration needed — just re-indexing an unchanged file.
- **A directory symlink was neither walked nor recorded**, so its files were missing from the graph *and* from the file count; `egr blindspots` then reported everything it could see as clean, which it was.
- **A document could take its id from any prose inside it**, or from a directory above it. Resolution is now front-matter → filename → first heading, in that order, trying each until one classifies.
- **Feedback on a node that had never been judged started from maximum confidence** rather than neutral.
- **Comment capture is now asserted per grammar** rather than trusting one shared list of node-type names — the list had silently swallowed Dart's `///` once before.

## [0.9.1] — 2026-08-04

**The 0.9.0 install notices reached nobody, and the release gate that found that out had itself only just started working.**

0.9.0 added a platform preflight to `preinstall` and an MCP registration hint to `postinstall`. On a real `npm install -g engramgraph` — no `--foreground-scripts`, the command people actually type — both appeared **zero times** in 242 lines of output. npm suppresses lifecycle-script output by default, and npm ≥ 11 additionally holds those scripts behind an approval gate, so on a fresh machine they may not run at all. Every test of them passed throughout, because each invoked the hook the way it was written rather than the way anyone installs.

This is the same shape as the C# grammar bug 0.9.0 fixed, applied to 0.9.0's own new feature: the thing being measured was not the thing being shipped. It was caught by the cross-platform gate repaired in 0.9.0, on its first real run.

### Added

- **`egr doctor`** — what this installation can do on this machine: every language and whether its native module loaded (with the reason if not), what this platform had to compile from source, which commands need network access, and the MCP registration command. It does not open the graph, so it still answers when the graph is missing — which is when people run it.
- **`egr --help` now carries the MCP registration command**, the line that used to live in a `postinstall` hook nobody saw.

### Changed

- The skipped-language line at index time now points at `egr doctor` for setup steps, instead of stating the problem and stopping there.
- `preinstall.js` is kept but documented as best-effort: it surfaces in CI logs and under `--foreground-scripts`, and is the only thing that can speak before a compile, but it is no longer treated as the channel that informs users.
- The no-toolchain CI job asserts against `egr doctor` rather than install output. Its first version also never reached a compile at all — npm ≥ 11 had blocked the install scripts — so it was asserting against an install where node-gyp had not run. It now approves scripts and rebuilds first, then requires Dart to be reported unavailable *with a reason* and the other twelve languages to still be present.

### Removed

- `postinstall.js`. Rather than keep a mechanism that mostly does not deliver, its content moved to `egr --help` and `egr doctor`.

## [0.9.0] — 2026-08-04

One theme, arrived at from two directions: **what users installed was not what this project tested, and nothing was positioned to notice.**

*Installing was all-or-nothing.* On every platform except Linux x64, `npm install -g engramgraph` compiled the Dart grammar from source — it is the one grammar published without a prebuilt binary for your platform. Without a C/C++ toolchain that build failed, and because Dart was a hard dependency imported statically, the failure was not "Dart is unavailable" but "the install aborts, and `egr` indexes nothing at all". Thirteen languages held hostage by one.

*And the C# parser users received was never the one tested.* `"tree-sitter-c-sharp": "^0.23.1"` spans three published versions that do not share an API. npm resolves a caret to the newest, so every fresh install got 0.23.5 and **no C# file has ever parsed for anyone who installed from npm** — while `package-lock.json` pinned the working 0.23.1 here, keeping the entire test suite green about a version no user would receive.

*Nothing was positioned to notice either one.* `release-compat-check.yml` — the workflow whose whole job is to catch this class of problem — had never executed its matrix once, and the README cited it as proof that Windows worked.

### Added

- **Install-time preflight.** Before any compiler runs, the install says what is about to be built from source on this platform, what it needs, and what happens if it is missing. It judges by prebuilt-binary coverage rather than trying to detect a toolchain — toolchain detection is precisely what misleads here, as node-gyp's own Visual Studio finder demonstrates.
- **Post-install MCP notice.** Installing put `egr-mcp` on your PATH and said nothing about it, so half of what this package does was discoverable only by finding the right README section. Global installs now get the registration command and how to confirm it took. It is not registered automatically, and should not be: a package that writes itself into your assistant's tool configuration during `npm install` has granted itself tool access unasked.
- **`language-support.js`** — one source of truth for which languages exist, which package backs each, and which platforms ship binaries for it. The install hook, the runtime language set, and the docs table all read it, and its claims are re-checked against the installed packages on every test run rather than trusted.
- **A CI job that installs without a usable compiler**, which the existing Windows job could not be — GitHub's Windows runner ships Visual Studio, so it only ever proved the package installs on machines that already have a toolchain.
- **`test/entrypoints.test.ts`** — loads and parses through both published builds, ESM and CommonJS.

### Changed

- **A grammar that fails to load now costs you that language, not the whole tool.** Grammars load lazily, failures are recorded instead of propagated, and a grammar is only considered available once a real `Parser` accepts it — three packages on record `require()` cleanly and then throw inside `setLanguage`.
- **`@vokturz/tree-sitter-dart` is an optional dependency.** Its build can fail without aborting the install.
- **Files skipped for want of a grammar are reported separately from parse health.** A file that failed to parse is source worth inspecting; a file skipped here was never opened. Same symptom, different fix — merging them sends people to read code when they need a compiler.
- **`files` in an index summary counts files actually read**, not files handed in. The two differ only when a language was skipped, and reporting the input count there would claim credit for files never opened.
- **Platform documentation rewritten in all three languages.** The old matrix covered only the graph database, never mentioned the grammars as a second independent native dependency, and marked six rows "Verified via CI" citing a workflow that had never run.

### Fixed

- **C# never parsed for anyone who installed from npm.** `^0.23.1` resolved to 0.23.5, whose exports and peer range belong to a newer tree-sitter ABI; every `.cs` file failed. All thirteen tree-sitter dependencies are now exact versions, and a test fails if any becomes a range again, drifts from the lockfile, or stops binding to a real `Parser`. Two other grammars had the same gap without the same consequence — python resolved to 0.23.6 and rust to 0.23.3, both untested here, both shipping on luck.
- **`egr signatures` hid the failures it exists to group.** Signatures come from a parse tree and a file that threw has none, so hard failures carried none — and the message covering them fired only when there were *no* partial signatures at all, so a single partial file hid any number of failures behind it. One user saw "2 failure types across 2 partial-parse files" while 584 `.cs` files had failed outright. Failures are now bucketed by cause and reported first.
- **Windows could not back up before a schema migration.** `cpSync` goes through `CopyFileEx`, which opens the source without `FILE_SHARE_READ`, and the backup runs while the database is still open. Upgrading 0.7.0 → 0.8.0 hit `EBUSY`, and the only way forward was to move the database aside and rebuild — discarding exactly the data the backup exists to protect.
- **`require('engramgraph')` threw on import.** The CommonJS build compiled `createRequire(import.meta.url)` to `createRequire(undefined)`. Everything in this repo is ESM, so no test touched it.
- **The one command that reaches the network now says so.** `INSTALL ALGO` fetches ryugraph's extension on first use, and its failure was a bare IO exception. It now names the three affected commands (`god-nodes`, `communities`, `related`), states that everything else works offline, and gives the offline build steps.
- **GitHub issue #2 (C# base-list clause + range/index syntax silently zeroing a whole file) does not reproduce** and now has regression tests. The cause was not a C# parser bug: 0.7.0 shipped no C# grammar, so `.cs` fell through to the JavaScript one — which yields believable numbers for C# that resembles JS and nothing at all for syntax that does not. Pinned rather than closed, because a silent zero is what nobody notices coming back.
- **`release-compat-check.yml` never ran its matrix.** It and `publish.yml` both fire on `release: published` and start in the same second, but the package only reaches npm when publish finishes — measured at 3m31s–3m51s against a 2.5 minute wait. Every release since 0.5.0 came up 60–80s short and skipped every platform job at 0s. The wait is now sized against that measurement, and "the package never reached npm" is now reported distinctly from "a platform cannot install it" — previously both were just a red workflow, which is how a gate that had never run went unnoticed for four releases.
- The Intel Mac job no longer joins every manual run, where it dragged in a ~50-minute queue and left the run incomplete long after everything useful had finished.

## [0.8.0] — 2026-07-31

Two themes, both about the same thing: **the index used to be confidently wrong, and nothing said so.** A hand-written AST walker silently dropped what it could not parse, and a parse failure looked exactly like a file with nothing in it.

### Added

#### Language coverage — tag-query engine replaces the hand-written walker (XSPEC-333 R2)

- The AST walker is gone. Symbol extraction now runs on tree-sitter **tag queries**, so a new language is a query file rather than a new hand-written traversal.
- Languages added on that engine: **C#, Python, Go, Java, Kotlin, Rust, C++, Ruby, PHP, Dart**.

#### Semantic resolution — SCIP ingest (XSPEC-333 R3)

- `egr index --scip <path>` overlays a SCIP index on the tree-sitter graph. Where tree-sitter can only guess a call target, a real compiler-backed index resolves it: **SCIP upgrades existing edges rather than only filling gaps**, because tree-sitter now stamps an honest confidence on every CALLS edge it writes.
- Verified on two languages with different toolchains — C# (Roslyn) and Java (scip-java) — to show the design is not shaped around one of them.
- `Function` / `Class` gain a `provider` column; `CALLS` gains nullable `provider` / `confidence`. The writer applies a provenance-aware overwrite policy, so a lower-confidence edge never overwrites a higher-confidence one.

#### Parse-failure observability — you can now see what the index missed (XSPEC-334)

- **`egr blindspots`** — which files the parser failed on, and therefore which parts of your codebase the graph cannot answer questions about. Exposed to queriers as `indexHealth`, not buried in a log.
- **`egr signatures`** — groups parse failures by structural signature, so 200 failures that share one cause read as one problem rather than 200.
- **Per-file tolerance, a health manifest, and a healing diff** — an index run reports what it could not read and what recovered since last time.
- A Tier 1 parse-conformance corpus covering **all 13 grammars**.

### Changed

- **Schema changes now auto-migrate.** Missing columns are added via `ALTER TABLE` on open. 0.7.0 required deleting `.engram/graph.db*` and re-indexing to pick up a schema change; that is no longer necessary. The migration backs up the pre-migration database first, checkpoints before the backup, and is resumable.
- CI gains a coverage gate. The number it enforces is 9 points below the first figure measured — the first measurement was wrong, and the gate is set to the honest one.

### Fixed

- `QueryResult` handles are now closed, releasing native cursor resources.
- C#: `nameof` and named arguments no longer produce false CALLS edges; overload ids no longer collide; `bin/`/`obj/` no longer scanned.
- `walkFiles` paths are normalised to POSIX separators, so the SCIP overlay matches on Windows.
- Several fixes from adversarial review passes on the SCIP and graph-db work — including a stray NUL byte in extracted names, an unreachable schema error, and documentation claims that overstated what was verified.
- `docs/API.md` and `docs/MCP.md` had drifted from the real schema and tool list (a missing rel table, missing provider columns, 3 of 8 MCP tools undocumented in all three languages). Corrected, and the sync guards extended.

## [0.7.0] — 2026-07-13

### Added

- **doc↔doc upstream/downstream edges** (dev-platform XSPEC-331 R2). A spec that
  references another spec — via front-matter `related` / `depends_on` or an
  inline `[[XSPEC-NNN]]` — now produces a `RELATES(Spec→Spec)` edge (previously
  Spec→Spec links were dropped). These land on the **same** Spec nodes that
  `IMPLEMENTS` points at, so the doc graph and the code graph are one connected
  graph: `Function ← Module → IMPLEMENTS → Spec → RELATES → Spec`. `related`
  now traverses spec-to-spec links, and `index --docs` reports a `relates` count.
- `depends_on` is now a recognised relationship front-matter field, and
  relationship-field ids matching the `XSPEC-` prefix are captured (they were
  silently skipped by the old `\bSPEC` boundary).

### Changed

- Schema adds a `RELATES(FROM Spec TO Spec)` rel table. Existing `.engram`
  databases must be rebuilt (`rm .engram/graph.db*` + re-index) to gain it.

## [0.6.0] — 2026-07-13

### Added

- **doc↔code query surface** (dev-platform XSPEC-331 R4), as CLI commands and
  MCP tools:
  - `implementers <spec-id>` — files (and the functions they define) that
    declare `// implements <spec-id>` (spec→code).
  - `implemented-by <module-path>` — specs a file declares it implements
    (code→spec).
  - MCP tools `implementers`, `implemented_specs`, and `related` (the seeded
    structural-ranking query, previously CLI-only) are now exposed so an
    MCP client can answer "which code implements this spec?" / "which spec
    governs this file?" / "what's connected to X?" in-conversation. The MCP
    server now advertises 8 tools (was 5).

## [0.5.0] — 2026-07-13

### Added

- **Code↔spec linkage from `// implements` comments** (dev-platform XSPEC-331
  R1). The extractor now reads `// implements XSPEC-190` / `/* implements
  SPEC-75 */` comments and writes an `IMPLEMENTS` edge so the graph answers
  both "which files implement this spec?" (spec→code, via `Module→DEFINES→
  Function`) and "which spec governs this code?" (code→spec). A stub `Spec`
  target node is created with empty properties so a later `index --docs` pass
  never has its title/status/confidence clobbered. The `index` summary now
  reports an `implements` count.

### Changed

- **`IMPLEMENTS` is now `Module→Spec`** (was `Function→Spec`, which had zero
  writers). The `// implements XSPEC-NNN` convention annotates whole files —
  in a real codebase 233/275 usages sit at file top, including function-less
  type/config files — so the file/Module is the faithful grain; function-level
  queries route through the existing `DEFINES` edge. Existing databases created
  with the old rel-table definition must be rebuilt (drop `.engram/graph.db*`
  and re-index) to pick up the new endpoint types.
- **Artifact-id regex now matches the `XSPEC-` prefix** (dev-platform's
  cross-project specs), in addition to `SPEC-`/`DEC-`/`ADR-`. The `X` is
  preserved: `XSPEC-190` and `SPEC-190` are distinct id namespaces. This also
  means `index --docs` now indexes dev-platform XSPEC documents as `Spec`
  nodes, which the previous `\bSPEC` boundary silently skipped.

## [0.4.1] — 2026-07-12

### Fixed

- `callers()`/CALLS resolution missed a function passed **by reference** as
  a direct call argument (e.g. Fastify's `app.register(pluginFn, opts)`) —
  only literal `fn()` call-expression callees were captured. Found by
  comparing egr against an external tool (colbymchenry/codegraph) on a real
  codebase: `callers` returned nothing for a route-registration function
  invoked this way, across dozens of same-shaped files. The extractor now
  also records a CALLS edge when a known function's bare identifier appears
  as a direct (non-nested) argument in a call's argument list; an
  identifier buried inside an object/array literal argument (e.g.
  `foo({ handler: bar })`) is deliberately still not captured — materially
  weaker signal, out of scope for this fix. No schema change (reuses the
  existing `CALLS` edge; no new property, no migration). See dev-platform
  `cross-project/decisions/DEC-081-codegraph-evaluation.md` v1.1.0,
  `DEC-095-three-way-code-graph-tool-comparison.md`, and
  `cross-project/improvement-backlog.md` L11 for the comparison that found
  this and the design tradeoffs considered.

## [0.4.0] — 2026-07-10

### Added

- `egr god-nodes [--limit N]` — importance ranking via ryugraph's native
  PageRank extension (DEC-027, structural-memory L3; concept borrowed from
  [graphify](https://github.com/safishamsi/graphify)'s `god_nodes`, but
  computed directly against ryugraph's built-in `algo` extension instead of
  a ported implementation).
- `egr communities` — clustering via ryugraph's native Louvain extension
  (DEC-027, L3). Scoped to `Function`/`CALLS` only — ryugraph's Louvain
  rejects heterogeneous projected graphs at runtime ("only supports
  operations on one node table"); PageRank has no such restriction.
- `egr related <node-id> [--depth N] [--limit N]` — seeded-neighborhood
  importance ranking (DEC-028, structural-memory L4a): a depth-bounded BFS
  around the seed id, projected to a filtered subgraph, ranked by PageRank.
  Approximates HippoRAG-style personalized PageRank ("what matters near
  this node") without a hand-written iterative algorithm, and correctly
  crosses node types (e.g. `Function` → `Spec` via `IMPLEMENTS`). Does not
  cover turning a free-text query into seed ids (HippoRAG's OpenIE +
  fact-reranking layer) — out of scope without a semantic/embedding layer.

### Fixed

- Native-addon crash on teardown: opening and closing more than ~6
  cumulative `GraphConnection`s in a single process (each loading the
  ryugraph `algo` extension) could segfault on worker exit, even though
  every individual test assertion passed. The test suite now shares one
  connection per file/describe block instead of one per test.
- Local install docs: `npm install engramgraph` (non-global) does not put
  `egr` on `PATH`. README now recommends `npm install -g engramgraph` for
  CLI use, with a separate note for library (`import ... from
  "engramgraph"`) use cases.

### Known Limitations

- **Linux ARM64**: `ryugraph@25.9.1` ships an incorrect native binary for
  this platform (byte-identical to the x86-64 build) — tracked upstream at
  [predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48).
  Affects Docker Desktop on Apple Silicon Macs (defaults to `linux/arm64`),
  AWS Graviton, and other ARM64 Linux hosts.
- **Linux x64 with glibc < 2.38** (e.g. Ubuntu 22.04 LTS, Debian 12): the
  `ryugraph@25.9.1` native binary requires a newer glibc than these
  still-common LTS distros ship.
- See the README's [Platform support matrix](README.md#platform-support-matrix)
  for the full compatibility table, verification method, and workarounds.
  Both limitations pre-date this release (present since `ryugraph@25.9.1`
  was introduced in 0.3.0) — this release does not introduce or worsen
  either one.

## [0.3.0] — 2026-06-12

### Security

- Replaced abandoned `kuzu@0.11.3` with `ryugraph@25.9.1` (active Kuzu fork
  by Predictable Labs). Eliminates the high-severity vulnerabilities that
  were introduced via kuzu's deprecated transitive deps (`npmlog`, `gauge`,
  `are-we-there-yet`).
- Added an npm `overrides` entry forcing `cmake-js@^8.0.0`, lifting the
  transitive `tar` to a patched version (ryugraph pins `cmake-js@^7.3.0`,
  whose `tar@6.2.1` carries multiple high-severity path-traversal CVEs).
  `npm audit` is now clean (0 vulnerabilities) in this repo. Note that npm
  `overrides` do not propagate to downstream consumers — projects depending
  on `engramgraph` should add the same override until ryugraph bumps
  cmake-js upstream.

### Changed

- `KuzuValue` type renamed to `RyuValue` in all public APIs
  (`GraphConnection.query()`, `EmbeddedClient.query()`).
  Update imports: `import type { RyuValue } from "ryugraph"`.

## [0.2.0] — 2026-05-31

Positions EngramGraph as a standalone, general-purpose engine — docs and source
no longer reference any specific consuming project.

### Changed (BREAKING)

- Renamed export `XspecDecKnowledgeSource` → `SpecDecisionKnowledgeSource`
  (same behaviour, generic name).
- The reference knowledge adapter recognizes `SPEC-` / `DEC-` / `ADR-` id
  conventions; the project-specific `XSPEC-` alias is dropped (`SPEC-` covers the
  generic spec case). Generic spec/decision/ADR classification is unchanged.

### Docs

- Removed project-specific narrative (and example ids) from the README, docs,
  and source comments; the project now reads as a standalone OSS engine.

## [0.1.1] — 2026-05-31

First release via OIDC Trusted Publishing (no token). Renamed from CodeSage /
`@asiaostrich/codesage` to the unscoped `engramgraph`.

### Changed

- Package renamed `@asiaostrich/codesage` → `engramgraph`; CLI `codesage` → `egr`
  (plus `engramgraph` alias, MCP bin `egr-mcp`); env `CODESAGE_DB` → `ENGRAM_DB`
  (legacy honored as fallback); default dir `.codesage/` → `.engram/`.

### Fixed

- Bin paths drop the `./` prefix to silence npm's publish auto-correct warning.

## [0.1.0] — 2026-05-30

First public release. A code + knowledge graph memory engine (SAGE + CodeGraph)
on embedded Kuzu, usable as a library, REST service, MCP server, or CLI.

### Added

- **graph-db** — `GraphConnection` over embedded Kuzu; idempotent schema
  (6 node tables: `Function` / `Class` / `Module` / `Spec` / `Decision` / `Doc`;
  7 relationship tables: `CALLS` / `IMPORTS` / `DEFINES` / `IMPLEMENTS` /
  `IMPACTS` / `SUPERSEDES` / `REFERENCES`); `writeFragment`.
- **code-graph** — tree-sitter extractor/indexer for `.ts` / `.tsx` / `.js`;
  cross-file `CALLS` resolution; scope-qualified, stable function ids
  (`file#scope.name`); `callers` / `callees` / `callChain` queries.
- **knowledge-graph** — front-matter markdown → `Spec` / `Decision` nodes with
  `IMPACTS` / `SUPERSEDES` edges (reference adapter); `impactAnalysis`
  with multi-hop SUPERSEDES traversal.
- **sage** — self-evolving confidence (`STEP` 0.25, range `[0.1, 1.0]`);
  `applyFeedback`, `feedbackForEventType`, `ingestFeedback`, `runEvolution`,
  `topByConfidence`, `rankedImpact`.
- **adapters** — three pluggable interfaces with generic defaults: knowledge
  source (`MarkdownKnowledgeSource`), isolation model (`SingleRepoIsolation` /
  `OrgProjectIsolation`), SAGE signal source (`GitHistorySignalSource` /
  `TestExitCodeSignalSource`).
- **api** — Hono REST server (`createServer`) with `GET /health` and graph
  routes `/graph/call-chain`, `/graph/impact-analysis`, `/graph/ingest`.
- **mcp** — Model Context Protocol server (`createMcpServer`, stdio bin
  `egr-mcp`) exposing `index_code`, `index_docs`, `call_chain`,
  `impact_analysis`, `ingest_feedback`.
- **cli** — standalone `egr` CLI: `index`, `callers`, `callees`, `impact`,
  `feedback`, `top`, `gc`, `serve`, `mcp` (`--json` / `--help` / `--version`).
- **branch / project isolation** — `--isolation git-branch` (or env
  `ENGRAM_ISOLATION=git-branch`) keeps a per-branch graph under
  `<git-common-dir>/engram/<branch>.db`; `--graph <name>` selects an explicit
  named graph; `index --clean` rebuilds to prune deleted nodes; `gc` removes
  graphs of deleted branches. New `GitBranchIsolation` adapter + `clearGraph`,
  `resolveDbPath`, `openGraph` exports. Default stays single-graph (unchanged).
- **embedded** — `EmbeddedClient` for in-process, zero-HTTP use, with a
  high-level facade (`indexCode`, `indexDocs`, `callChain`, `callers`,
  `callees`, `impactAnalysis`, `ingestFeedback`, `topByConfidence`) mirroring
  the REST/MCP surfaces so consumers never need the raw `GraphConnection`.
- Tri-lingual documentation (English / 繁體中文 / 简体中文): README, CLI, MCP,
  API, CONTRIBUTING.

[0.4.0]: https://github.com/AsiaOstrich/EngramGraph/releases/tag/v0.4.0
[0.2.0]: https://github.com/AsiaOstrich/EngramGraph/releases/tag/v0.2.0
[0.1.1]: https://github.com/AsiaOstrich/EngramGraph/releases/tag/v0.1.1
[0.1.0]: https://github.com/AsiaOstrich/EngramGraph/releases/tag/v0.1.0
