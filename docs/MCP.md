# EngramGraph MCP server

> **Language:** English · [繁體中文](../locales/zh-TW/docs/MCP.md) · [简体中文](../locales/zh-CN/docs/MCP.md)

EngramGraph ships a [Model Context Protocol](https://modelcontextprotocol.io)
server (stdio transport) so any MCP-capable coding assistant can use it as a
**code + knowledge graph memory**. It is a thin adapter over the existing,
tested query functions — **zero LLM, deterministic, no Docker**.

The server runs as a local subprocess the assistant spawns over stdio; there is
no network service, no container, no API key.

## Setup

The server binary is `egr-mcp` (equivalently `egr mcp`). It reads the
graph DB from `ENGRAM_DB` (default `./.engram/graph.db`).

### Claude Code

```bash
# From an installed package:
claude mcp add egr -- npx -y -p engramgraph egr-mcp

# Or point at a local checkout's built bin:
claude mcp add egr -- node /abs/path/to/EngramGraph/dist/mcp/stdio.js
```

To pin the graph location, pass the env var:

```bash
claude mcp add egr --env ENGRAM_DB=/abs/path/.engram/graph.db -- npx -y -p engramgraph egr-mcp
```

Verify with `claude mcp list` → `egr … ✓ Connected`.

`-p engramgraph` says which package the `egr-mcp` command comes from. Write it exactly so: without it, npx looks up a package named `egr-mcp` on the npm registry when egr is not installed, and that name is not ours (whoever registers it would run their code on your machine). With `-p`, npx never takes `egr-mcp` for a package name.

To connect Claude Code in one step (the MCP registration, an edit hook and a `CLAUDE.md` block, all removable with `--remove`): `egr setup claude-code`; see [CLI.md](./CLI.md).

**Windows (PowerShell, not WSL).** Reported working on Windows 11 with a global
install (`npm i -g engramgraph`), launching the bin through `cmd /c`:

```powershell
claude mcp add egr --scope local -e "ENGRAM_DB=C:\abs\path\.engram\graph.db" -- cmd /c egr-mcp
```

The `npx -y -p engramgraph egr-mcp` form above has **not** been verified on native Windows. If it
does not connect there, use the global install and the command above.

**Windows: upgrading while `egr-mcp` is running.** Windows will not delete a
native module that a running process has loaded, and `egr-mcp` loads
`ryugraph\ryujs.node`. So `npm i -g engramgraph@<version>` run while Claude Code
(or any MCP client) has `egr-mcp` open still reports success and `egr --version`
prints the new version, but two things are wrong (macOS and Linux can delete open
files, so neither shows up there):

1. npm cannot remove the old package directory. It prints `npm warn cleanup
   Failed to remove some directories … EPERM … ryujs.node` and leaves a renamed
   copy, `%APPDATA%\npm\node_modules\.engramgraph-<hash>`. The name is
   **the same on every upgrade** (npm derives it from the package path).
2. The `egr-mcp` that is already running keeps serving the **old** version until
   its client restarts it. Nothing tells you.

What to do:

1. **Close Claude Code (or the MCP client) before upgrading**, so no `egr-mcp`
   process is left. A remaining one shows up in Task Manager as a `node.exe`
   whose command line ends in `…\node_modules\engramgraph\dist\mcp\stdio.js`.
2. Upgrade.
3. **After every global upgrade, and before the next one: restart every MCP
   client, then delete any leftover `%APPDATA%\npm\node_modules\.engramgraph-*`
   directory.** This is not optional tidying. The leftover is a renamed copy of the
   old package that nothing uses, but it still holds the `ryujs.node` the old
   `egr-mcp` has open, and npm renames the installed package onto that same name
   at the start of the next upgrade. With the leftover in the way the next
   `npm i -g engramgraph@<version>` fails with `EBUSY: resource busy or locked,
   copyfile …`, even though you did not change anything. npm rolls back, but the
   rollback can leave the package half old and half new (JavaScript files from one
   version, `ryujs.node` from another); in one run with three `egr-mcp` processes
   open it left an install that could not start (`ERR_MODULE_NOT_FOUND`). If the
   delete is refused, an `egr-mcp` is still running: close it first. In PowerShell:
   `Remove-Item -Recurse -Force "$(npm root -g)\.engramgraph-*"` (`npm root -g` also finds a non-default prefix; `doctor` prints the absolute path).
4. Check that the restarted client started the new server: ask the assistant to run the `doctor` tool and read its **`server`** field. The
   server compares the version it was started with (`runningVersion`, also
   `egrVersion` and the `serverInfo.version` of its `initialize` answer) with the
   `package.json` of the package this server was started from, read from disk
   *at the moment you ask* (`installedVersion`), and `status` says which case it is.
   With a global install that is the package `npm i -g` replaces. With
   `npx -y -p engramgraph egr-mcp` in a project that has its own `node_modules/engramgraph`, or with
   `npm link`, it is that copy, not the global one: upgrading the global package
   then changes nothing this server reads.

   - `"current"`: the same version.
   - `"stale"`: they differ. `message` says so, for example *this MCP server is
     still running version 0.14.0, but version 0.14.1 is installed … restart the
     MCP client (for example Claude Code)*. This is the server that was started
     before the package changed (an upgrade or a downgrade): restart the client.
     If it is still `"stale"` after the restart, the package at that path was not
     rebuilt or reinstalled (common with `npm link`).
   - `"unknown"`: the installed version could not be read (the `message` starts
     with `cannot determine` and says why, and `installedVersion` is `null`). It
     is **not** a pass: compare `egr --version` with `runningVersion` yourself,
     provided the client starts the same `egr-mcp` that is on your `PATH`.

   `server.upgradeLeftovers` lists every `.engramgraph-*` directory beside the
   installed package (an empty list when there is none, and also when the installed package could not be found or its directory could not be read, so an empty list is not proof that there is no leftover). When it is not empty,
   `message` also says to close the clients, delete those directories and only
   then upgrade again, whatever `status` is: a `"current"` server with a leftover
   is the state in which the next upgrade fails. A fresh `npm i -g` next to a
   leftover may print the same advice from `preinstall` (only for a leftover that no longer has a `package.json`, and only when npm shows script output), but npm hides lifecycle-script
   output by default, so `doctor` is the check to rely on. `preinstall` cannot stop
   the failing upgrade itself: npm has already failed to rename the package onto
   the leftover before the new version's `preinstall` exists to run.

   A server never reports `"current"` because it could not look. `egr doctor` in
   a terminal has no `server` field: it is a fresh process each time, so it is
   always the installed version.

### Codex / Cursor / Windsurf (and other MCP clients)

Add a stdio server to the client's MCP config. The shape varies per client, but
the command/args/env are the same:

```jsonc
{
  "mcpServers": {
    "egr": {
      "command": "npx",
      "args": ["-y", "-p", "engramgraph", "egr-mcp"],
      "env": { "ENGRAM_DB": "/abs/path/.engram/graph.db" }
    }
  }
}
```

## Tools

The table lists all sixteen. **The stdio server (`egr-mcp`, `egr mcp`) is read-only and offers thirteen of them**: every
tool except `index_code`, `index_docs` and `ingest_feedback`, which write to the graph and are marked
*writable only* below. `tools/list` over stdio does not include those three (0.13.0-beta.4 listed them and refused
each call); they exist on a server created on a writable connection, such as `createMcpServer(conn)` in an embedding.
Why, and the terminal command for each, is under "Tools not offered over stdio".

| Tool | Input | Returns |
|------|-------|---------|
| `index_code` *(writable only)* | `files: { path, source }[]` | Indexes source into the code graph (cross-file `CALLS`). Counts of files/functions/classes/calls (+ ambiguous/unresolved). |
| `index_docs` *(writable only)* | `docs: { content, fallbackId? }[]` | Indexes front-matter markdown into the knowledge graph. Counts of specs/decisions/impacts/supersedes/relates/decisionRelates, plus `conflicts`: each id claimed by more than one document, with the document kept and those set aside. |
| `call_chain` | `symbol`, `direction?` (`callers`\|`callees`\|`both`), `depth?`, `file?`, `maxTokens?` | Who calls / is called by a function symbol. "What breaks if I change X?" A name several functions share is answered, not refused: `definitions` lists every one (`{ id, file, startLine }`) and `mergedDefinitions` says how many the answer combines, so `mergedDefinitions > 1` means the callers (and callees) of different functions are in one list. Overloads of one class share a node id and so appear as several entries with the same `id` and different `startLine`. `file` (a path, or its trailing part when that fits exactly one definition file) asks about the definition(s) in that file only, for callers and callees alike; the result then carries `file` (as stored) and `mergedDefinitions` for that file. A `file` that holds no definition of the symbol, or a trailing part that fits several files, is an error result (`isError: true`) naming the files that do define it: **never `callers: []`**. Fields only added: a name with one definition returns what it always did plus `definitions` (one entry) and `mergedDefinitions: 1`. `symbol` may be written `Class.method` (also `::` or `#`): the answer is that class's method only, `requestedSymbol` is what was asked, `symbol` the method name, and a `note` says when the answer may be missing definitions or calls; where it cannot be told (Go, a method defined outside its class) it is an error result. When no function has the name and exactly one name is close as text, the answer is for that name: `note` comes first, with `requestedSymbol`, `symbol` and `substituted: true`. This compares text, not spelling: it can be another function (`…_record` → `…_records`), so check `symbol`. `note`, `requestedSymbol` and `substituted` are absent for a name the graph has. With a small `maxTokens`, `requestedSymbol`, `symbol` and `substituted` stay whole, the sentence for a near name is left out and a note about missing calls is shortened. See [CLI.md](./CLI.md) for the rules. |
| `impact_analysis` | `nodeId`, `maxHops?`, `maxTokens?` | Decisions in a spec's impact chain (`IMPACTS` + multi-hop `SUPERSEDES`). Takes a spec id: an unknown id is an error, and so is an id that is another kind of node (the error names the kind). |
| `ingest_feedback` *(writable only)* | `nodeId`, `type`, `nodeLabel?` (`Function`\|`Spec`\|`Decision`\|`Doc`), `weight?`, `source?` | Evolve a node's SAGE confidence from a feedback event (`test_fail`/`test_pass`/`human_fix`). One source raises a node by at most 0.25 net; the result then carries `blocked` and `blockedReason`. Reports without `source` are one source, shared with the command line and REST. The name is not verified. |
| `implementers` | `specId`, `maxTokens?` | Files declaring `// implements <specId>` and the functions they define. "Which code implements this spec?" Reads `IMPLEMENTS(Module→Spec)` + `DEFINES`. An id no node has answers `origin: null`; an id that is another kind of node (a decision, say) is an error that names the kind. |
| `implemented_specs` | `moduleId`, `maxTokens?` | Specs a file declares it implements. "Which spec governs this code?" `moduleId` is the file's indexed path. Reads `IMPLEMENTS(Module→Spec)`. |
| `related` | `seedId`, `depth?`, `limit?`, `maxTokens?` | The nodes that matter to a seed id, over all edge types (crosses `Function`/`Spec`/`Module`/`Decision`): seeded PageRank from the seed within `depth` links (default 2), each node's share divided by the number of nodes it is linked to in the whole graph, so what the seed is connected to comes before what is used from everywhere. `rank` compares the nodes of one answer only. "What's connected to X?" Its time grows with the number of links within `depth` of the seed. |
| `explore` | `topic`, `path?`, `limit?`, `maxChars?`, `includeTests?` | **When you don't have a symbol name yet (how does X work / where is Y handled), call this first, before grep** (XSPEC-531): takes a plain-language topic (words, not an exact name) and returns, in one answer, the symbols whose names or file paths match, the functions they call and are called by (ranked by seeded PageRank around the matches), the call paths among them (`callPaths`, `A → B → C`) each symbol's source (`snippet`) and, for the most relevant symbols, who is affected if the symbol changes (`impact`). No model. `path` limits the search to files under a directory or file, relative to the directory given to `egr index` (the same form as the file paths in the answer); `limit` (default 12, at most 50: a larger value is lowered to 50, not an error) is the number of symbols listed. **`maxChars` (default 6000, minimum 400, maximum 200000: a value outside that range is clamped, not an error, and the answer's `maxChars` says what was used) bounds the whole answer**; when it does not fit, `impact` lists are shortened and source is left out from the least relevant symbol first, then symbols, and `notExpanded` names what was left out (`symbols`, `snippets`, `impact`, and the `files` next door through `IMPORTS`, each with a `…Total`) while `truncated` is `true`: never a silent cut. A symbol with no `snippet` carries a `snippetNote` (file not known, moved, or changed since it was indexed). `status: "no-match"` means no symbol or file path carried the words, which is not the same as the code not existing; when the topic contains Chinese, Japanese or Korean characters, `message` also says names in code are mostly English and to search again with English keywords (a run of those characters stays one word and is cut only where it meets Latin letters or digits, so `解析parseInvoice流程` is searched as `解析`, `parse`, `invoice`, `流程`). **`impact`: who is affected if you change a symbol** (dev-platform #266). The first five listed symbols that are neither test code nor `noise` carry `impact`, read with the query `call_chain` answers with: `{ "callers": ["ServeHTTP (gin.go:21)"], "callersTotal": 1, "tests": ["TestEngineServeRunsMiddleware (gin_test.go:9)", ...], "testsTotal": 3, "fullList": "call_chain {...}" }`. `callers` are the functions that call the symbol directly and are not test code; `tests` are the functions in test files that reach it through up to 3 calls, the ones that call it themselves first (a helper in a test file that a test goes through is listed too). Each entry is `name (file:line)`, `line` being where the definition starts. A list is cut to 5 entries, and further when the room is short; `callersTotal` and `testsTotal` are the full counts, and `fullList` (present only when a list was cut) is the `call_chain` call, with `direction: "callers"` and `depth: 3`, that returns everything. `impact` takes at most 40% of the room `maxChars` leaves once the answer without source is counted, so source gets the rest; a symbol whose `impact` does not fit is not given one and is named under `notExpanded.impact` (with `impactTotal`, and `impactFullList`, the `call_chain` call to make with that symbol's name, as long as the names are listed), while `truncated` is `true`. **The tests in `impact` are listed whether or not `includeTests` is set**: that argument only decides whether test code is listed as symbols. `callers: []` is what the call edges say, not proof that nobody calls the symbol: a call through an interface, a callback passed as an argument or reflection has no edge. In a JavaScript or TypeScript test file (`test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*` and the like; only there) the callbacks of `it`, `test`, `describe` and their hooks are functions of the graph (named `it: <title>`, `describe: <title>`), so a call inside `it("...", () => { ... })` has a caller; a graph built by an earlier egr gets them when the files are indexed again. **Test code is left out by default** (`*_test.go`, `*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`, `__test__/`, `testdata/`): tests repeat the words of the feature they test, so they out-scored the code and took the room (in a replay on gin, 7 of 12 listed symbols were test functions). They are neither seeds nor part of the call neighbourhood, and `testsLeftOut` counts them; `includeTests: true` lists them like any other code. Functions with a very generic name (`has`, `get`, `set`, `save`, `error`, `config`, `init`, `new` ...) and functions in build/tool configuration files (`vite.config.*`, `*.config.*`, `scripts/`) are ranked low and carry `noise` (`generic-name` or `build-tooling`): they are called from everywhere, so a random walk piles up on them (in a replay on excalidraw `has`, `save`, `error` and `config` were listed). A function or class of a minified file (`*.min.*`, `noise`: `minified-file`) and one with a one-character name (`single-char-name`) are cut the same way, unless the topic is that file or that name (see [CLI.md](./CLI.md)). Their rank is cut to a tenth; they are still listed when there is room, and the rule is lifted for a generic name when the file path carries a word of the topic and for tooling files when the topic is about the build. The exact test-path rules and the full list of generic names are in the code (`isTestPath` and `GENERIC_NAMES` in `src/code-graph/explore.ts`); they can catch more than you expect: `start`, `run` and `open` are on the generic list, and a `testdata/` directory counts as test code, so when a symbol you expected is missing, look at `testsLeftOut` and `noise`. `note` is one sentence on how to read the answer: each `snippet` is the file's own text starting at that line (up to 40 lines, to the next definition), not the whole file, so open the file for the rest, and what was not shown is named under `notExpanded`. `next` lists point queries (`call_chain`) to continue with, never from test code or `noise`. A topic with no searchable word, or a graph with no code, is an error result. Read-only: plain `MATCH` queries and source reads, so the stdio server offers it. Source is read from the files recorded in the parse-health manifest, so a graph filled only through `index_code` has no source to show. See [CLI.md](./CLI.md). |
| `blindspots` | `maxTokens?` | Files that parsed partially or failed, from the parse-health manifest — where the graph may be missing nodes/edges. Use after a query reports `indexHealth.possiblyIncomplete` to find out WHAT is missing. `manifestPresent` distinguishes "nothing wrong" from "never measured". `skippedLanguages` lists the languages whose files are not in the graph at all because the machine that indexed had no grammar for them (`label`, `files`, `package`, `reason`, `fix`); those files are in neither `partial` nor `failed`. With a `maxTokens` too small for that detail they are only named, in `missingLanguages` (see `maxTokens` and `budget` below). `notIndexed` counts, by type, the non-binary files the index saw and did not read because no supported language covers them: `files`, `extensions`, and `unknownRoots`, the folders indexed by an egr that did not record this (unknown, not 0). `indexVersions` says for each indexed folder the commit, branch and uncommitted changes at index time, or why there is none. When `maxTokens` leaves no room for this detail, `notIndexed` keeps only `files` and `rootsUnknown` (the number of such folders) and `indexVersions` is left out; the smallest answer has neither. |
| `signatures` | — | The same files grouped by root cause instead of listed individually — turns "584 files" into "1 problem". Use when `blindspots` returns a long list. An empty grouping only says that nothing among the files that were read could be grouped: with `skippedLanguages` it names the languages whose files are not in the graph (as `blindspots` does). |
| `doctor` | — | Which languages are available and why any are not, `problems` (what has to be dealt with: a language that cannot load here, with the `fix`, and the files of the graph it leaves out; empty when nothing), what was compiled on this machine, which commands need network. `notIndexed` (as in `blindspots`, when there are files egr did not read or a folder whose count is unknown) and `indexVersions` (as in `blindspots`, for a graph with an index record). Also `server: { runningVersion, installedVersion, status: "current" \| "stale" \| "unknown", message, upgradeLeftovers }`: whether this running server is the version installed on disk now (a server started before an upgrade is `"stale"`; see *Windows: upgrading while `egr-mcp` is running*). Does not open the graph, so it answers when indexing itself is what is broken. |
| `cochange` | `file`, `repo?`, `commits?`, `maxFilesPerCommit?`, `limit?` | Files that changed in the same commits as `file`, most often first, from the **local git history** (XSPEC-514 R2): "what else did we usually change with this file?" Reads `git`, not the graph. `commits` (default 200) is how many of the file's most recent non-merge commits to look at; a commit that changed more than `maxFilesPerCommit` (default 30) files is skipped, and the answer says how many were used and skipped. Merge commits are not counted and **renames are not followed**. `file` is relative to `repo` (a directory inside the git work tree; default: the server's working directory) or absolute; results are repository-root paths. `existsAtHead` says whether each path is still in `HEAD`'s tree (`false` for a deleted file and for the old path of a renamed one; `null` = git could not list the tree, not known; files are never filtered by it). Result `{ status: "ok", file, commitsExamined, commitsUsed, commitsSkippedLarge, commitsSkippedShallowBoundary, shallow, totalFiles, cochanged: [{ file, count, existsAtHead }], … }`. When it cannot answer (not a git work tree, no commit touches the file, git failed or timed out, every commit skipped) the result is an error (`isError: true`) whose text carries `status: "undetermined"`, the reason and 無法判定 (cannot determine): **never an empty list**. See [CLI.md](./CLI.md). |
| `page_refs` | `file`, `maxTokens?` | Which pages (`.aspx`, `.ascx`, `.master`, `.cshtml`, `.html`, `.htm`) reference this script or stylesheet with `<script src>` or `<link href>`, read from disk when asked. Two separate lists: `resolved` (the URL leads to the file) and `nameOnly` (part of the URL is only known at run time, only the file name matches). A `/` path that several folders above the page hold, or such a `~/` path with no application root marked, is in `nameOnly` with a `reason`. `note` says what cannot be found (bundling configuration, scripts added by code): an empty list is not proof that nothing uses the file. `status: "incomplete"` with `unreadable` when a page could not be read. Same answer as `egr page-refs` (see [CLI.md](./CLI.md)). |
| `lint` | `dir`, `exclude?: string[]` | Two ways the replacement relations of the spec/decision Markdown documents under `dir` disagree with themselves (DEC-140): `superseded-without-declaration` (a document whose status says Superseded or Replaced while no document declares `supersedes: <its id>` in its front matter) and `live-cites-superseded` (a document with a live status that still cites a superseded decision through `IMPACTS` or `DECISION_RELATES`). Reads the documents `egr index <dir> --docs` would read, **never the graph**; no model, writes nothing. A status is the front-matter `status`, else the first status line (for example `> **狀態**: Draft`, or a table row `| 狀態 | Draft |` / `| **狀態** | Draft |`) before the first `## `; each finding says which (`statusSource`). Findings over documents that were all judged are an ordinary result. A document with no status is **not judged and not a pass**: it is counted in `undeterminable` (無法判定), and when any document could not be judged, or no spec/decision document was found, the result is an **error result** (`isError: true`; the text is the report followed by the 無法判定 sentence) whether or not there are findings, as with `cochange`; never a clean answer. Result `{ status: "findings" \| "undetermined" \| "clean", scanned, supersededStatuses, findings: [{ rule, file, id, status, statusSource, reason, cites?, edge?, supersededBecause? }], counts, undeterminable: { count, files } }`. `exclude` takes the same globs as `egr index --exclude`. An unreadable or non-directory `dir` is an error result without a report. See [CLI.md](./CLI.md). |
| `refs_check` | `paths: string[]` | Check file-path/symbol references (backtick-quoted) inside Markdown files/directories against the graph and `git`. Each reference is `present` \| `moved` (+ new location) \| `missing` \| `unresolvable` (e.g. a reference into a repo this graph does not index — never reported as `missing`). Read-only; never modifies the graph or the files checked. See [CLI.md](./CLI.md) for the extraction rule. |

Every tool returns a text content block of JSON; on failure it returns
`error: <message>` with `isError: true`.

**`maxTokens` and `budget`: a size limit on the answers that are lists** (DEC-146, since 0.18). `call_chain`, `impact_analysis`, `related`, `implementers`, `implemented_specs`, `blindspots` and `page_refs` take an optional `maxTokens`. Without it the answer is as long as the graph makes it: on one multi-repo graph, a depth-3 `call_chain` of five of the most-called functions gave 63,000 to 600,000 tokens, and a client that finds that too long cuts it or stores it in a file without EGR knowing, so a cut answer reads like a complete one. With `maxTokens` the **whole text of the answer**, frame and `budget` included, stays within the limit, in tokens approximated as characters / 4 (an estimate, there is no tokenizer: allow a few percent against your own count); a value under 100 is raised to 100, not refused. The order is fixed. Entries of one list count once only when they have the same id and the same line (two functions that start on the same line are two entries). Entries are consumed in the order the tool already lists them (`call_chain`: file, name, line, id, the callers before the callees), **except that `call_chain` with `maxTokens` puts the nearer ones first**: the entries 1 call away before those 2 calls away, and so on, across the callers and the callees, and the order above inside one distance; without `maxTokens` the order is the one it always had. If everything fits whole, nothing is cut. If not, the entries that do not fit whole are given as one short string in `<list>Locators` (`callersLocators`, `calleesLocators`, `decisionsLocators`, `nodesLocators`, `modulesLocators`, `specsLocators`, `blindspotsLocators`, `resolvedLocators`, `nameOnlyLocators`): `"<file>:<line>"` when the graph holds a file and a line, `"<file>"` when it holds only a file (a module, a blind spot), and the id when it holds neither (a decision, a spec, a related node). A locator is a fraction of a whole entry, so the limit is spent like this: first the most whole entries such that the locators of **all** the rest still fit in the same limit; only when the locators of everything cannot fit either, whole entries take at most 75% of the limit, the locators the rest, and what is left over is only counted. **Every answer of these seven tools carries `budget: { truncated, kept, locatorsOnly, dropped }`, with or without `maxTokens`**: `truncated: false` is a complete list, `true` means it is not (`kept` entries whole, `locatorsOnly` as locators, `dropped` not shown; the three add up to the entries after counting each id at each line once). When something has to be cut, the fields around the list may use at most a quarter of the limit. A `call_chain` on a name that many functions share would otherwise spend the limit on `definitions`: there the field is replaced by `definitionsLocators` (up to 20 places, `"<file>:<line>"`, to pick a `file` from) and `definitionsNotShown` (how many are missing). That also happens for a name with a single definition when the limit is tight, so `definitions` can be missing from a limited answer that has one. If that is still too much, what stays is what identifies the question and the index-health flags (`possiblyIncomplete`, `unavailable`, `staleFiles`); when not even that fits (the least a limit can be is 100 tokens), `call_chain`, `implementers` and `implemented_specs` keep a smaller frame: `indexHealth` is cut to `possiblyIncomplete` and the first names of `missingLanguagesNear` (`missingLanguagesNearNotShown` counts the rest), and the question to the symbol, spec or file asked about, clipped. One exception: when `call_chain` was asked another name than the one it answers (`Class.method` or a near name), `requestedSymbol` and `symbol` stay whole, with `substituted` or a short `note` that calls can be missing; if that does not fit, the language names are dropped first, and the two names are clipped only when they alone are too long (at `maxTokens: 100`, somewhere between 75 and 175 characters for the two together, depending on what else has to be said). A limit the first frame fits still gets that frame. In every one of these cases `truncated` is `true` even when every entry is whole, and **`truncated: true` with `locatorsOnly: 0` and `dropped: 0` is not "nothing is missing"**: all the entries are there, and fields around them (a `title`, the detail of `indexHealth`, `definitions`) were left out. `budget.frameCut: true` says so; it is in `budget` only when fields of the frame were left out (a smaller frame that holds every field of the whole one is not a cut of the frame), so an answer without it has its whole frame. A limit too small even for the smallest frame gives `{ budget }` alone, with `frameCut: true`: `kept: 0` with the count in `dropped` is an answer, not an error, and `dropped: 0` there only means the list was empty. `blindspots` is the tool where the frame matters most: its `skippedLanguages` (package, reason, fix) is the detail of the answer without a limit, so when even the frame with it does not fit the limit it is replaced by `missingLanguages`, the names of the languages that are not in the graph (at most 4, each cut to 16 characters; `missingLanguagesNotShown` says how many names are left out), and `frameCut` is `true`. Call it without `maxTokens` for the detail. **`related` answers `{ seedId, nodes, budget }`** where it used to answer the bare array of nodes (a field next to the nodes needs an object); its nodes of equal rank now come ordered by id, so "the first N" is the same N on every call.

**`indexHealth` on a code query.** `call_chain`, `implementers`, `implemented_specs`
and `explore` add an `indexHealth` field when there is something to say about the
graph behind the answer, and nothing otherwise (a graph that parsed cleanly, is up
to date, left no page, template, style or SQL file unread and is at the indexed commit adds no field): `possiblyIncomplete` (+ `blindspots`) when the answer is near
files that parsed partially or failed, and `staleFiles` (+ `staleSample`, up to 20
names) when indexed files are **newer than the index** or gone from disk, so the answer
may describe their old content. `staleFiles` counts the whole graph, not just the
answer; it does not see files created since the index. `indexHealth` can now be present on a graph that parsed cleanly, so judge completeness by `possiblyIncomplete`, not by whether `indexHealth` exists. `lastIndexAttempts` lists the roots whose last `egr index` run failed or started and never wrote an ending (each entry has `root`, `outcome` (`"failed"` or `"interrupted"`), `startedAt` and `fix`; a `failed` one also has `finishedAt` and `error`, an `interrupted` one has neither); it states that fact and the command to run, and does not say the graph is old. `skippedLanguages` lists the languages whose files are not in the graph because the machine that indexed had no grammar for them (one entry each: `language`, `label`, `files`), counted for the whole graph, and `skippedLanguagesFix` says what to do; the package and the reason are in `blindspots` and `doctor`; when the answer sits in or under a directory that holds such files, `possiblyIncomplete` is `true` and `missingLanguagesNear` names the languages (`blindspots` and `blindspotsTotal` stay about parse failures only). A graph whose last run succeeded adds nothing, so its absence does not prove the run succeeded. Run `egr index <dir>
--incremental`, or keep `egr watch <dir>` running in a terminal (it re-runs that index
after each change and works alongside this server: the graph is held only while an
index run is in flight). See `watch` in [CLI.md](./CLI.md).

`indexHealth.notIndexed` is there when the index did not read pages, templates, styles or SQL files (no supported language covers them): how many, by extension, over the whole graph. The answer did not look in them, and code can be used from them; it says nothing about whether this answer is affected, so it does not set `possiblyIncomplete`. Documents, data and pictures do not add it; `blindspots` lists every type.

`indexHealth.indexedElsewhere` is there only when an indexed folder is now at another commit than the one indexed (`indexed` and `current`, each with `commit` and `branch`, and `root` when there are several folders): the answer is about the indexed commit, so run `egr index <dir> --incremental` first. With a `maxTokens` too small for the detail it is `indexedAtAnotherCommit: true`. `doctor` and `blindspots` show the indexed version always (`indexVersions`).

Two failures are answers, not crashes, and neither is ever returned as an empty
result:

- **The name is not in the graph.** `call_chain` for a function the graph does
  not contain, and `impact_analysis` for a spec id it has not seen, return an
  error (`no function named "X" is in the graph — this is not the same as
  "nothing calls it"`), with near names when there are any. A function that is
  in the graph and has no callers returns `callers: []` with `symbolFound: true`.
  Two forms are answered although no function has exactly that name:
  `Class.method`, and a long near name (see `call_chain` above). With
  `substituted: true`, `symbolFound` and an empty `callers` are about `symbol`,
  not about `requestedSymbol`.
- **The `file` names no definition of the symbol.** `call_chain` with a `file`
  that does not define the symbol is an error (`"X" has no definition in "path"
  — this is not the same as "nothing calls it"; it is defined in: …`), not
  `callers: []`.
- **Another process is writing the graph.** The query retries for about 5 s
  (`ENGRAM_LOCK_WAIT_MS` changes it) and then returns `the graph … is being
  written by another process … This is not an empty result`.

### Tools not offered over stdio, and why

The stdio server opens the graph **read-only, for the length of one query**, and
closes it again. The engine is single-writer, and the server is long-lived — it
is open for as long as your editor is. If it held a write handle, every `egr`
command you ran in a terminal meanwhile would contend with it, and two writers
on this engine do not merely refuse the loser: they corrupt the database. If it
held a read handle between queries, it would still refuse those commands: the
engine takes its lock when the file is opened, on every platform. (That is what
0.12.0 did, and on Windows 11 it made `egr index`, `egr feedback`,
`egr god-nodes` and `egr related` fail for as long as the editor was open.)

So the server holds nothing between queries — each tool call costs one open and
close, about 20 ms on a small graph, and a terminal command only ever meets a
query that is running right now. Overlapping tool calls share one open. Three
tools can therefore not work here, so they are **not offered**: `tools/list`
omits them (calling one by name is "not found"), and the server's `instructions`
— sent to the client when it connects — name the command that does each job.
That command works while the server is running:

| Tool | Run instead |
|------|-------------|
| `index_code` | `egr index <dir>` |
| `index_docs` | `egr index <dir> --docs` |
| `ingest_feedback` | `egr feedback <type> <node-id>` |

The server sees the result on its next query — no restart needed. A server
started before the first `egr index` answers each query with "No graph at …" and
begins to work as soon as the graph exists.

### Which tool to start with, and loading `explore` up front

Every server, read-only or writable, sends an `instructions` text when a client connects. Besides the terminal commands for the tools a read-only server does not offer (above), it carries a short table from the kind of question to the tool to start with: how does X work / where is Y handled → `explore`; who calls this / what breaks if I change it → `call_chain`; which spec constrains this code → `implemented_specs`; do the documents still match the code → `refs_check`. Because an index is a snapshot, it also names the two checks for "is this answer trustworthy": `doctor` (is the index there and current) and `blindspots` (which files did not parse fully). A tool's own description is read only when the client considers that tool; this text is read once, up front.

Claude Code also defers MCP tool definitions: a definition is fetched only when the assistant searches for the tool, and an assistant that does not search never sees it. A tool can ask to be loaded from the first turn with the `_meta` key `anthropic/alwaysLoad` (a client that does not know the key ignores it). **Since 0.17, `explore` asks by default** (before 0.17 it did not), and you can turn that off with `ENGRAM_MCP_ALWAYS_LOAD=none` (see "How to turn it off" below).

**Why it is on.** Measured with Claude Code 2.1.330 and claude-opus-5-5 on excalidraw, two "how does X work" questions, 4 runs each (8 per setting): with `explore` deferred (the old default) **0 of 8 runs called `explore`**, the assistant read files and used grep as if EGR was not there; with `explore` loaded from the first turn **8 of 8 called it, once each**. The cost of a run was about the same as running with no EGR at all (0.71 against 0.72 USD on one question, 0.42 against 0.43 on the other); compared with the deferred setting (0.61 and 0.40 USD) it was 0.10 USD (about 16%) and 0.02 USD (about 5%) more per run, which is the price of the definition being in context every time. **Limits of that evidence:** one project, two questions, one assistant model, one Claude Code version; every setting, with and without EGR, answered both questions fully (9 of 9 points on one question, 8 of 8 on the other), so it shows that an assistant uses `explore` when it can see it, **not** that its answers are better. An earlier, aborted batch on Claude Code 2.1.329 had one loaded run that did not call `explore`, so 8 of 8 is not a guarantee that every question and every client version will use it. A second check on gin (Claude Code 2.1.332, claude-opus-5-5, two simpler questions, 4 runs each per setting) found **0 calls to `explore` in both settings**: the assistant answered by reading files, and the scores of the two settings were the same or one point apart. So on a question the assistant can answer without the graph, loading `explore` up front does not make it use it. The measurement is in the maintainers' planning notes; it is not a test in this repository.

**What it costs.** The definition of `explore` (about 3,200 characters, description and parameters) is loaded into **every** conversation that has this server connected, whether or not the question needs it, including conversations that never touch code. Other tools stay deferred; only `explore` asks.

**How to turn it off.** Set `ENGRAM_MCP_ALWAYS_LOAD=none` in the environment the client starts `egr-mcp` with:

```bash
claude mcp add egr --env ENGRAM_MCP_ALWAYS_LOAD=none -- npx -y -p engramgraph egr-mcp
```

What you give up by turning it off: the assistant sees `explore` only if it thinks to search for it, and in the measurement above it did not. The variable is a comma-separated list of tool names (case does not matter); **when it is not set the list is `explore`, and when it is set it replaces that list**. So `none`, an empty value, or any list without `explore` leaves `explore` deferred, and `explore` in a list (`ENGRAM_MCP_ALWAYS_LOAD=explore`, which was how to turn it on before 0.17, still works) keeps it loaded. Only `explore` is recognised; naming another tool does nothing. It is read when the server starts, so restart the client after changing it.

### Tool annotations (DEC-115 L2)

Every tool declares the MCP spec's `readOnlyHint` / `destructiveHint` /
`idempotentHint` / `openWorldHint` — hints, not guarantees a client should
skip verifying, but a server that omits them gives a client nothing to go
on. Each one was set by reading the tool's own implementation, not assumed
from its name: `related` read like a query and, up to 0.19.0, wrote to the graph
(it ranked through the ALGO extension); it now only reads.

| Tool | readOnly | destructive | idempotent | openWorld |
|------|:--:|:--:|:--:|:--:|
| `index_code` | false | false | true | false |
| `index_docs` | false | false | true | false |
| `call_chain` | true | false | true | false |
| `impact_analysis` | true | false | true | false |
| `ingest_feedback` | false | false | **false** | false |
| `implementers` | true | false | true | false |
| `implemented_specs` | true | false | true | false |
| `related` | true | false | true | false |
| `blindspots` | true | false | true | false |
| `signatures` | true | false | true | false |
| `doctor` | true | false | true | false |
| `refs_check` | true | false | true | false |
| `cochange` | true | false | true | false |
| `page_refs` | true | false | true | false |
| `lint` | true | false | true | false |
| `explore` | true | false | true | false |

None of these talk to the network (`openWorldHint: false` throughout) — the
graph, the filesystem and `git` are all local. `cochange` is read-only because it
only runs `git rev-parse` and `git log` (with `GIT_OPTIONAL_LOCKS=0`) and writes
nothing, which was checked in its implementation, not assumed from the name; `lint`
is read-only because it only walks a directory and parses its Markdown in memory
(checked the same way). `ingest_feedback` is the only
non-idempotent write: it applies a confidence **delta**, so calling it twice
with the same arguments changes the score twice, not once.

## Example assistant flow

1. **Index** the repo in a terminal: `egr index ./src --docs` (a writable
   embedding of the server can be fed through `index_code` and `index_docs`
   instead; the stdio server does not offer them).
2. **Ask "what calls `execute`?"** → `call_chain` with
   `{ symbol: "execute", direction: "callers", depth: 2 }` returns the callers.
3. **Ask "which decisions sit behind SPEC-001?"** → `impact_analysis` with
   `{ nodeId: "SPEC-001" }` returns e.g. `[ADR-001, ADR-002]`.
4. **Record an outcome**: after a test fails for a function,
   `egr feedback test_fail <node-id>` in a terminal (or `ingest_feedback` with
   `{ nodeId, type: "test_fail" }` on a writable server) lowers that node's
   confidence, so the next ranked query surfaces the more-reinforced nodes first.

## Notes

- The connection is **long-lived**; EngramGraph never closes it per call (a kuzu +
  tree-sitter teardown caveat — see [CONTRIBUTING.md](../CONTRIBUTING.md)).
- The graph is shared with the `egr` CLI and the REST server: index once
  via any mode, query from another.
- Confidence semantics (`STEP` 0.25, floor 0.1) and the full DDL are in
  [API.md](./API.md).
