# EngramGraph

> **Language:** English · [繁體中文](./locales/zh-TW/README.md) · [简体中文](./locales/zh-CN/README.md)

[![npm](https://img.shields.io/npm/v/engramgraph)](https://www.npmjs.com/package/engramgraph)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen.svg)](https://nodejs.org)

**In 30 seconds:** EngramGraph builds a local map of your code, plus the specs and decisions behind it. You or your AI coding assistant can use the map to see which code calls a function, which decisions relate to a spec, and which files changed together. You can build the map on your own machine without an AI model. Open source, MIT license.

> Open-source **code + knowledge graph memory engine**, combining CodeGraph
> structural code understanding with a confidence-feedback layer modelled on
> [SAGE](https://arxiv.org/abs/2605.12061) self-evolving graph memory (on a
> hand-built test graph, ranking improves when feedback is supplied; no automatic
> feedback source ships yet).

**License:** MIT · **Runtime:** Node.js ≥ 22 · **Graph DB:** [Kuzu](https://kuzudb.github.io/) (embedded, Cypher) · **No LLM required** (deterministic) · **Works offline** — the graph-algorithm extension behind `god-nodes` / `communities` is installed with the package on Windows x64, Linux x64, Linux ARM64 and macOS ([details](#troubleshooting-misleading-native-binary-errors))

EngramGraph is a general-purpose engine. The defaults ("single repo + generic
markdown") work out of the box for any project; project-specific behaviour is
supplied through pluggable adapters. SAGE confidence feedback is entered by hand:
`egr feedback` in a terminal, or `ingest_feedback` on a writable (embedded) MCP
connection — the standard read-only `egr mcp` server does not offer it. No
automatic signal source ships yet.

## Why a graph?

Vector search ("find me similar memories") and graph traversal ("find me
structurally related nodes") are complementary. EngramGraph adds the graph half:

> "I want to change `execute()` → the engine walks: callers → related specs →
> the decisions behind them."

## Install

```bash
npm install -g engramgraph
```

This puts the `egr` CLI on your `PATH` so the Quickstart commands below work from
any directory. Or run the CLI without a global install:

```bash
npx engramgraph index ./src
```

`npm install` prints several `npm warn ERESOLVE overriding peer dependency` lines about `tree-sitter` (grammar packages that name an older `tree-sitter` as their peer); they are expected and harmless, because npm installs the one `tree-sitter` that `engramgraph` pins and every grammar `egr` uses loads with it (`egr doctor` lists them).

### Connect it to your coding assistant (MCP)

`egr` also ships an MCP server, so an assistant can query the graph — and update
it — without you running anything by hand. **This is not registered
automatically**, and deliberately so: a package that writes itself into your
assistant's tool configuration during `npm install` has granted itself tool
access without being asked.

One command for Claude Code:

```bash
claude mcp add egr -- npx -y -p engramgraph egr-mcp
```

In one step, with an edit hook and a `CLAUDE.md` block as well: `egr setup claude-code` (`egr setup claude-code --remove` puts everything back; details in [docs/CLI.md](./docs/CLI.md)).

Confirm it took — the install is not the evidence, this is:

```bash
claude mcp list   # egr … ✓ Connected
```

For a project everyone on the team should get, use `--scope project` instead;
that writes a `.mcp.json` you can commit, and each person is prompted to approve
it once. Keep the entry portable — an absolute path to one machine's Node
install is the usual reason a checked-in `.mcp.json` silently does nothing on
someone else's laptop. `ENGRAM_DB` defaults to `./.engram/graph.db`, so it can
usually be omitted.

Codex / Cursor / Windsurf, all 13 tools, and an example flow:
**[docs/MCP.md](./docs/MCP.md)**.

> **Indexing is a terminal job, not an assistant one.** The stdio server is
> read-only, so it does not offer the tools that write — `index_code`,
> `index_docs`, `ingest_feedback` (see "MCP" below). Index with
> `egr index ./src` (add `--docs` for specs and decisions); that works while the
> server is running and the server sees the result on its next query.

### Native dependencies and platform support

EngramGraph has **two** independent native dependencies, and they fail in different
ways. Knowing which one you hit tells you whether the install is broken or merely
missing one language:

| | Package(s) | Required? | If no prebuilt binary exists for your platform |
|---|---|---|---|
| **Graph database** | [`ryugraph`](https://github.com/predictable-labs/ryugraph) | **Yes** | Built from source via `cmake-js`. If that fails you have no working `egr` at all. |
| **Language grammars** | `tree-sitter` + 15 grammar packages | Per language | Built from source via `node-gyp`. If that fails, **only that language** is unavailable — `egr` installs and indexes everything else. |

Prebuilt coverage as of `engramgraph@0.18.0`:

| Platform | Graph DB | Grammars | What you get |
|---|---|---|---|
| Linux x64, glibc ≥ 2.38 (Ubuntu 24.04+, Debian 13+) | ✅ prebuilt | ✅ all 16 prebuilt | Everything, no compiler needed |
| macOS ARM64 (Apple Silicon) | ✅ prebuilt | ⚠️ Dart compiles | Everything if you have a C/C++ toolchain; otherwise all languages **except Dart** |
| macOS x64 (Intel) | ✅ prebuilt | ⚠️ Dart compiles | Same as above |
| Windows x64 | ✅ prebuilt | ⚠️ Dart compiles | Same as above — see [Windows](#windows-enabling-the-dart-grammar) for the two traps that make this harder than it sounds |
| Windows ARM64 | ❌ **no prebuilt** | ⚠️ Dart compiles | Needs a toolchain even for the graph database; untested |
| Linux ARM64, glibc ≥ 2.38 (Ubuntu 24.04+, Debian 13+) | ✅ prebuilt (since 0.17) | ⚠️ Dart and 9 more compile | **Installs without a compiler, but without eleven languages** (TypeScript, TSX, JavaScript, Python, Go, Java, C#, C++, Ruby, Bash, Dart: ten grammar packages, because TypeScript and TSX share one; `egr doctor` counts the languages and prints C++ as `C / C++`): `egr index` and `egr doctor` name each one that is missing (see [below](#linux-arm64-and-the-missing-languages)). With Python 3, `make` and a C++ compiler installed **before** `npm install`, every language works. Rust, **C** (not C++: C++ is the one that is missing), PHP, Swift and Kotlin work either way. Measured in a `linux/arm64` container on Debian 13: install, `index`, `callers`, `doctor`, and `god-nodes` and `communities` with the download host blocked |
| Linux x64 or ARM64, glibc < 2.38 (Ubuntu 22.04 LTS with 2.35, Debian 12 "bookworm" with 2.36) | ❌ **broken upstream** | x64: ✅ all 16 prebuilt; ARM64: as in the row above | `ryugraph`'s binary needs glibc **2.38 or newer** (measured: the highest `GLIBC_` symbol version in its Linux x64 and arm64 binaries is `GLIBC_2.38` in both; a `linux/arm64` Debian 12 container refused to load the arm64 one) — newer than these still-common LTS distros ship. Check yours with `ldd --version` |

**Linux x64 is the only platform where every language installs with no compiler.** Everywhere
else, `npm install` tries to compile at least the Dart grammar, because
[`@vokturz/tree-sitter-dart`](https://www.npmjs.com/package/@vokturz/tree-sitter-dart)
publishes a prebuilt binary for `linux-x64` only. On Linux ARM64 it tries nine more (see
below). These grammars are **optional dependencies**: if a build fails, npm continues, the
install succeeds, and `egr` tells you which language is unavailable when you index. npm hides the
output of install scripts unless you ask for it, so there is no notice during a normal `npm install`
(the `preinstall` script prints one, and it shows with `npm install --foreground-scripts`, in CI logs,
and with `npm_config_foreground_scripts=true`). Where you do see it: `egr doctor` lists every missing
language under `problems:`, and `egr index` ends with a `skipped:` line for each missing language the
project has files in.

> **Why Dart specifically.** Every other grammar in this project ships a binary for each of the
> six platform/arch pairs (the Linux ARM64 ones are often wrong, see the next section).
> Dart is the exception because it is the only npm Dart grammar
> that is ABI-compatible with this project's pinned `tree-sitter` core — the two
> alternatives that *do* ship full prebuilds load cleanly and then throw inside
> `Parser.setLanguage`. `src/code-graph/grammars.d.ts` records the four-candidate
> comparison. It is a known-bad trade, kept because the alternatives are worse, and
> worth revisiting if a better-maintained package appears.

#### Linux ARM64 and the missing languages

Nine of the grammar packages ship an x86-64 file under the name `linux-arm64`: `bash`, `c-sharp`,
`cpp`, `go`, `java`, `javascript`, `python`, `ruby` and `typescript` (read from the ELF headers
of the versions egr pins, 2026-12-17; `rust` had the same defect until 0.23.3, which egr pins from 0.18).
The file does not load, so npm tries to compile the grammar from source. That needs Python 3, `make`
and a C++ compiler.

**From 0.18 those nine are optional dependencies.** Without a toolchain npm leaves them out and
`npm install` still succeeds (measured: exit 0 in a `linux/arm64` `node:22-trixie-slim` container with no
compiler), and egr works with what is left: Rust, C, PHP, Swift and Kotlin. It does not stay quiet about
the rest:

- `egr index` ends with `skipped: N TypeScript file(s) — … these files are NOT in the graph …` for each
  missing language the project has files in, and what to install. A language the project has no file in is
  not mentioned. The exit status (0) and the `--json` output keep their shape.
- `egr doctor` lists every missing language under `problems:` with the fix. It still exits 0: read the list.
- `egr blindspots` says what was left out instead of "all parsed cleanly", and a query whose answer sits
  next to the left-out files says `possibly incomplete` (`indexHealth.possiblyIncomplete` over MCP).

To get those languages, install Python 3, `make` and a C++ compiler, reinstall `engramgraph`, and run
`egr index <dir>` again. On `node:22-trixie-slim` that is
`apt-get update && apt-get install -y python3 make g++` first (the full `node:22-trixie` image has them).
Measured with those packages installed first: `egr doctor` reports all 16 languages available; the install took about a minute.

The Linux ARM64 row affects **Docker Desktop on Apple Silicon Macs** (defaults to
`linux/arm64`) and **AWS Graviton / other ARM64 Linux hosts**. Until ryugraph
`25.9.1-asiaostrich.3` (what engramgraph depends on from 0.17) the arm64 engine was the x86-64
binary under the arm64 filename ([predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48)),
and `egr` failed there; `.3` ships a real aarch64 build, made on a native arm64 runner. If you
still see `built for x86-64, but this machine runs arm64`, your install carries an older ryugraph:
upgrade `engramgraph`. Forcing `--platform linux/amd64` also works around the old defect (at the
cost of emulation). The image must have glibc 2.38 or newer on either architecture: the default
`node:22` image is Debian 12 (glibc 2.36) and fails there with the glibc error below, so use
`node:22-trixie` (measured: `docker run --platform linux/arm64 node:22-trixie` installs the package,
loads the engine and answers `index`, `callers` and `doctor`).

Also note: npm ≥ 11 gates native install scripts (including `ryugraph`'s) behind an
approval prompt by default. If `npm install` prints `npm warn allow-scripts`, run
`npm approve-scripts --all` and reinstall — otherwise the native binary is never
copied into place.

> **How these rows were checked.** The `ryugraph` findings come from direct
> investigation on 2026-07-10; the Windows x64 row from a real install on Windows 11
> on 2026-08-04; the grammar coverage from reading the published packages' shipped
> `prebuilds/` directories, re-asserted on every test run by
> `test/language-support.test.ts`. Earlier revisions of this table cited
> [`release-compat-check.yml`](.github/workflows/release-compat-check.yml) as an
> automated release gate — **that citation was wrong**: the workflow raced the publish
> job and gave up before the package reached npm, so its matrix never once executed and
> no release has actually been gate-verified. Repairing that gate is tracked separately;
> until it runs, treat this table as manually checked, because that is what it is.

#### Windows: enabling the Dart grammar

Installing the C++ toolchain on Windows has two traps that produce the **same** error
message, `gyp ERR! find VS - missing any VC++ toolset`:

1. **`node-gyp` 11.x does not recognise Visual Studio 2026 (v18)** — and 11.x is what
   npm 11 bundles, so this is the common case. Its Visual Studio finder hard-codes
   version 15/16/17 → 2017/2019/2022 and discards anything else, reporting a machine with
   a complete VS 2026 MSVC install as `unknown version "undefined"`. Neither
   `VCINSTALLDIR` nor `msvs_version` gets around it on that version. Two ways out:
   **install the C++ workload into Build Tools 2022** (works regardless of node-gyp
   version), or **upgrade node-gyp** — 12.x does recognise VS 2026 (verified in CI: it
   reports `checking VS2026 (18.8.x)` and offers `2026` as a valid `msvs_version`). The
   exact 11.x→12.x version where support landed is unverified; check your own with
   `npx node-gyp --version`.
2. **Adding the `VCTools` workload does not install a compiler.** Inside that workload,
   `Microsoft.VisualStudio.Component.VC.Tools.x86.x64` is *Recommended*, not *Required* —
   so a machine can report "Visual Studio C++ core features" while having no compiler at
   all. Select it (and a Windows SDK) explicitly.

Via the Visual Studio Installer: pick **Visual Studio Build Tools 2022** → Modify →
check **Desktop development with C++** → confirm **MSVC v143 … build tools** and a
**Windows 11 SDK** are checked on the right. Or from an elevated shell, not run from the
installer's own directory:

```powershell
& "C:\Program Files (x86)\Microsoft Visual Studio\Installer\setup.exe" modify `
  --installPath "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools" `
  --channelId VisualStudio.17.Release `
  --productId Microsoft.VisualStudio.Product.BuildTools `
  --add Microsoft.VisualStudio.Workload.VCTools `
  --add Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
  --add Microsoft.VisualStudio.Component.Windows11SDK.26100 `
  --passive --norestart
```

**Verify by what `node-gyp` prints, not by the installer's exit code.** The installer
returning 0 does not mean the compiler landed — that is exactly the state trap 2
produces. Re-run the install and look for this line:

```
gyp verb find VS - found VC++ toolset: v143
```

Its presence is the whole signal. Its absence is the failure, whichever trap caused it.

**Why macOS Intel isn't in the automated release gate.** (This is about the gate's
*design*; separately, the gate has not been executing at all — see the note above.)
Excluding Intel Mac isn't an oversight, it's a deliberate call. Two independent facts
point the same direction:

- **GitHub's own Intel Mac (`macos-13`) hosted runners currently have severe queue
  capacity constraints.** A real test run on 2026-07-10 sat in `queued` for ~50 minutes
  without ever starting. GitHub Actions' `timeout-minutes` cannot bound this — it only
  starts counting once a job actually begins executing, not while queued — so there is
  no reliable way to cap how long a release could be stuck waiting on this runner.
- **Apple's own support lifecycle is winding down.** macOS 26 "Tahoe" is the last major
  release with Intel Mac support; macOS 27 "Golden Gate" (expected September 2026) drops
  Intel entirely, with only security-only updates continuing on macOS 26 until roughly
  2029. Intel Mac is a sunsetting platform on both Apple's and GitHub's side.

Given that, blocking every release on a runner that may never become available — for a
platform winding down anyway — didn't make sense. Instead, `macos-x64-intel-manual` in
[`release-compat-check.yml`](.github/workflows/release-compat-check.yml) runs Intel Mac
verification as a **best-effort, non-blocking** job: triggerable manually via
`workflow_dispatch` whenever someone wants to check it, `continue-on-error: true` so it
never fails a release, and excluded from the `release: published` trigger so a real
release is never left waiting on it. If you specifically need Intel Mac support
confirmed, trigger that job manually and check its result — but the release process
itself doesn't depend on it.

#### macOS: enabling the Dart grammar

If the Dart build fails at the **link** step with
`ld: tapi error: malformed file … libSystem.B.tbd: unknown architecture arm64e…`, the
grammar is fine — your toolchain is mixed. `xcode-select` points at an older Xcode whose
`ld` cannot read the newer SDK that Command Line Tools installed. Run the install once
with the Command Line Tools toolchain:

```bash
DEVELOPER_DIR=/Library/Developer/CommandLineTools npm install -g engramgraph
```

This changes nothing system-wide; it applies to that one command. To make it permanent,
`sudo xcode-select -s /Library/Developer/CommandLineTools` (or update Xcode so its `ld`
matches the SDK). Checked on 2026-11-30 on macOS 27.2 (Apple Silicon): without the prefix
the link fails; with it the Dart grammar builds and loads.

### Troubleshooting: misleading native-binary errors

Native binary loading failures on Linux surface through Node's `dlopen`, whose error
text doesn't always describe the real cause:

| Error you see | What it usually means |
|---|---|
| `ryujs.node: cannot open shared object file: No such file or directory` (file *does* exist per `ls`) | Wrong CPU architecture — the binary at that path is for a different platform/arch than the one you're running on. Since 0.17 egr reads the binary's ELF header and, when it is built for another architecture, prints `egr: could not load the graph database engine …` followed by `the engine's binary (ryujs.node) is built for x86-64, but this machine runs arm64`. On Linux ARM64 that is the old upstream packaging error (ryugraph before `25.9.1-asiaostrich.3`, see the paragraph under the matrix above): upgrade `engramgraph`, or run it as x86-64 (see the workaround above) |
| `.../libc.so.6: version 'GLIBC_2.38' not found` | Your distro's glibc is older than what the prebuilt binary requires: **2.38 or newer** (see matrix above; `ldd --version` shows yours). Since 0.17 egr prints this as `egr: could not load the graph database engine …` followed by `This usually means the system's glibc is too old …`, and `egr --help` / `--version` still answer |
| `npm warn allow-scripts ... not yet covered by allowScripts` | npm ≥ 11 blocked the install script that copies the native binary — run `npm approve-scripts --all` then reinstall/rebuild |
| `gyp ERR! find VS - missing any VC++ toolset` (Windows) | No usable MSVC compiler. Two different causes produce this identical line — see [Windows: enabling the Dart grammar](#windows-enabling-the-dart-grammar). Note this is **not fatal**: it only costs you Dart |
| `gyp ERR! find VS unknown version "undefined" found at ...\18\BuildTools` | **node-gyp 11.x** doesn't recognise Visual Studio 2026. Install the C++ workload into **Build Tools 2022**, or upgrade node-gyp to 12.x |
| A wall of `node-gyp` output ending in `npm error code 1`, on Windows/macOS | The Dart grammar failed to compile. Expected without a C/C++ toolchain, and survivable — every other language still works |
| `<Language> support is not enabled in this installation` (at index time; for example `Dart`, or `TypeScript` on Linux ARM64 without a compiler) | The above, seen from the other end. `egr` is working; that language's grammar isn't installed here, and its files are not in the graph. `egr doctor` lists it under `problems:` with the fix |
| `... the installed ryugraph has no ALGO extension at extensions/<platform>-<arch>/libalgo.ryu_extension ... fell back to downloading` | `god-nodes` and `communities` need ryugraph's ALGO extension. It ships inside the `ryugraph` package, one file per platform in `extensions/<platform>-<arch>/`, so a normal install needs no network. This message means the `ryugraph` that is installed is older than `25.9.1-asiaostrich.4` and does not have the file — most often an internal npm mirror that serves an older version. Make the mirror serve `@asiaostrich/ryugraph@25.9.1-asiaostrich.4` or newer, then reinstall `engramgraph`. Only when no extension exists for your platform does egr download it from `extension.ryugraph.io`; the error then prints the offline build steps. If it says `Could not reach extension.ryugraph.io`, the host did not answer within 5 seconds and egr did not try the download, which would have waited about 75 seconds; the offline build steps are in the same message, and an extension already in `~/.ryu` is used without asking the host |

If you hit something not covered here, please check
[predictable-labs/ryugraph's issues](https://github.com/predictable-labs/ryugraph/issues)
before assuming it's an EngramGraph bug — most native-loading failures originate in the
`ryugraph` dependency, not this package.

### Dependency vulnerability warnings (`npm audit`, deprecated packages)

Up to engramgraph 0.13.0, a plain `npm install` printed `npm warn deprecated tar@6.2.1` and
reported one critical and several high advisories. They all came from one chain:
`ryugraph@25.9.1` (the embedded graph-DB engine) declares `cmake-js ^7.3.0`, and every
cmake-js 7.x depends on `tar ^6`. cmake-js 8 fixes it, but ryugraph's range cannot reach it,
and an `overrides` entry in this package does not reach your install
([predictable-labs/ryugraph#49](https://github.com/predictable-labs/ryugraph/issues/49)).

engramgraph now depends on [`@asiaostrich/ryugraph`](https://github.com/AsiaOstrich/ryugraph/tree/asiaostrich/v25.9.1),
a security repack of `ryugraph@25.9.1`: upstream's own tarball and engine binaries, byte for
byte (except the Linux arm64 one, below), with `cmake-js` raised to `^8.0.0`. It is declared as an npm alias
(`"ryugraph": "npm:@asiaostrich/ryugraph@25.9.1-asiaostrich.4"`), so it still installs at
`node_modules/ryugraph`. One engine file differs from upstream: since `.3` the Linux arm64 binary is
a native aarch64 build instead of upstream's x86-64 file under that name
([predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48)). A consumer install no longer carries the tar/cmake-js advisories; the
release gate (`npm run audit:ship`) checks that against a packed tarball installed into an
empty directory, and `security/accepted-advisories.json` no longer accepts them. engramgraph
returns to upstream `ryugraph` once upstream publishes a release with a fixed range.

If you pinned the old workaround (`"overrides": { "cmake-js": "^8.0.0" }`) in your own
project for engramgraph's sake, it is no longer needed.

## Quickstart

```bash
# 1. Index a repo into the graph (code + optional docs)
egr index ./src --docs
#    Keep paths out of it with a glob (repeatable): backups, generated code, archives
egr index . --docs --exclude ".uds-backup-*" --exclude "docs/archive/**"
#    Windows Git Bash turns a leading "/" into C:/Program Files/Git/ — for --exclude "/logs/"
#    put MSYS_NO_PATHCONV=1 in front of the command (or write "//logs/")
#    Big repo, re-indexing often? --incremental parses only the files whose content changed
#    since the last index (a full `egr index` counts too, except with --scip) and ends with the graph
#    a --clean rebuild would give (a missing state, or a changed egr/grammar version, indexes in full and says why).
#    A full `egr index` removes the nodes of a file deleted since the last index of that directory, and, inside
#    the files that stay, the functions, classes and call/import/implements edges they no longer hold. What a
#    --scip overlay wrote is kept: only --clean removes that (see docs/CLI.md, `--incremental`)
egr index ./src --incremental

# 2. "What breaks if I change this function?"
egr callers myFunction --depth 2

# 3. "Which decisions sit behind this spec?"
egr impact SPEC-001

# 4. "Which files did we usually change together with this one?" (reads git, not the graph)
egr cochange src/model.ts --limit 5

# 5. "Does any document still say Superseded without anything declaring the replacement,
#    or cite a decision that was superseded?" (reads the documents, not the graph; findings alone do not fail it)
egr lint docs/

# 6. "Keep the graph current while I edit." Catches up once, then re-runs the incremental
#    index after each change to a source file; an answer says "index is behind" in between
egr watch .

# 7. "Which directory depends on which?" A Mermaid picture; solid arrows have an import behind them
egr diagram > architecture.mmd

# 8. "Show an assistant who calls what without it having to ask." Writes a comment block above each
#    function from the graph, and takes it out again byte for byte (needs a current graph; see docs/CLI.md `anchor`)
egr anchor src/ && egr anchor --strip src/

# 9. "Which pages load this script or stylesheet?" (reads the pages on disk, not the graph)
egr page-refs js/x.js
```

The graph DB lives at `ENGRAM_DB` (default `./.engram/graph.db`).
Full command reference: **[docs/CLI.md](./docs/CLI.md)**.

### Embedded usage (in-process, zero HTTP)

> **Library use** (Embedded / REST below) needs a local dependency, not the
> global CLI — install with `npm install engramgraph` (no `-g`) so
> `import ... from "engramgraph"` resolves.

```ts
import { EmbeddedClient } from "engramgraph";

const client = new EmbeddedClient();   // SingleRepoIsolation by default
await client.init();                   // opens graph.db + ensures schema
const rows = await client.query("MATCH (f:Function) RETURN f.name AS name");
await client.close();
```

### REST usage

```ts
import { createServer, GraphConnection } from "engramgraph";

const conn = GraphConnection.open("./.engram/graph.db");
const app = createServer({ connection: conn });   // Hono app; routes under /graph/*
// GET /health → { status: "ok" }
```

Or just `egr serve --port 3000`. API reference: **[docs/API.md](./docs/API.md)**.

## Three modes

| Mode | Entry | Use case |
|------|-------|----------|
| **Embedded** | `EmbeddedClient` | Same-process, zero HTTP overhead (e.g. same-process integration) |
| **REST** | `createServer()` (Hono) / `egr serve` | Standalone graph service; routes under `/graph/*` |
| **MCP** | `egr-mcp` (stdio) / `egr mcp` | Plug-and-play for coding assistants (Claude Code, Codex, Cursor, ...) |

## MCP — use EngramGraph from a coding assistant

EngramGraph ships an MCP server (stdio) so any MCP-capable assistant can use
it as a code + knowledge graph. Zero LLM, deterministic, **no Docker**. It has
16 tools in two sets, and **the stdio server (`egr-mcp`, `egr mcp`) is
read-only: it lists the 13 that read** — the graph queries (`call_chain`,
`impact_analysis`, `implementers`, `implemented_specs`, and `explore`, which
takes a plain-language question such as "how does it route requests" and
returns the matching symbols, their call paths, their source and who is
affected if you change them (callers and tests) in one answer;
call it first, before grep, when you do not yet have a symbol name), diagnostics
(`blindspots`, `signatures`, `doctor`), a Markdown reference checker
(`refs_check`, DEC-115 — see below) and a git-history query for files that
changed together (`cochange`, XSPEC-514 — it reads git, not the graph) and a
document consistency check (`lint`, DEC-140 — it reads the Markdown, not the graph). `related` ranks what matters
to a node id and only reads, and `page_refs` says which pages (`.aspx`,
`.cshtml`, `.html` …) pull in a script or stylesheet. The other 3 write to the graph —
`index_code`, `index_docs` and `ingest_feedback` — so `tools/list` over stdio does not include them, and the
server's `instructions` name the terminal command for each: `egr index <dir>`,
`egr index <dir> --docs`, `egr feedback <type> <node-id>`.
They exist only on a server created on a writable connection (embedding
`createMcpServer(conn)`). Every tool declares MCP annotations
(`readOnlyHint`/`destructiveHint`/`idempotentHint`/`openWorldHint`) so a client
can tell what it's about to run. Every server's `instructions` also say which
tool to start with for which kind of question (`explore` for "how does X work",
`call_chain` for "who calls this", and so on); `explore` leaves test code out
unless you ask (`includeTests`, or `--include-tests` in the CLI) and ranks generic names and build-config files
low. Since 0.17 `explore` asks Claude Code to load it from the first turn instead of
on demand (`_meta` `anthropic/alwaysLoad`): with it deferred, 0 of 8 runs on one
project called it; with it loaded, 8 of 8 did. That is one project, two
questions, one model and one Claude Code version, and it shows the assistant uses
`explore` when it can see it, not that its answers are better. On a second project (gin,
two simpler questions) it was called 0 times loaded or deferred: when the assistant can
answer by reading files, loading `explore` does not make it use it. The cost is that its
definition (about 3,200 characters) is in every conversation, and a run cost 0.10
USD (about 16%) and 0.02 USD (about 5%) more than with it deferred. Set
`ENGRAM_MCP_ALWAYS_LOAD=none` to turn it off (evidence, limits and what turning
it off costs in **[docs/MCP.md](./docs/MCP.md)**).

```bash
# Claude Code, from an installed package:
claude mcp add egr -- npx -y -p engramgraph egr-mcp
```

In one step, with an edit hook and a `CLAUDE.md` block as well: `egr setup claude-code` (`egr setup claude-code --remove` puts everything back; details in [docs/CLI.md](./docs/CLI.md)).

The server holds the graph only while a query is running, not for as long as
your editor is open — so `egr index`, `egr feedback`, `egr god-nodes` and the
other terminal commands work alongside it, on Windows too, and the next query
sees what they wrote. A query that meets a writer mid-way waits briefly and then
says the graph is busy; it never answers with an empty result it could not look up.

Full setup (Claude Code / Codex / Cursor / Windsurf), which tools each mode
offers with their annotations, and an example flow: **[docs/MCP.md](./docs/MCP.md)**.

### Checking whether a memory note's code references still hold (DEC-115)

AI memory/notes cite code by file path or symbol name, and code moves without
the citation updating itself. `egr refs check` reads Markdown (a memory file,
CLAUDE.md/AGENTS.md, a directory of notes) and reports each reference as
`present` | `moved` (+ new location, via the graph and `git`) | `missing` |
`unresolvable` (not enough information — e.g. a reference into a repo this
graph was never told to index; never conflated with `missing`). Read-only —
it never writes to the graph or the files it checks (see
["What EngramGraph does not store"](#what-engramgraph-does-not-store) below).
It exits `1` when any reference is `missing` (the report is still printed in
full), so a script can stop on it; `unresolvable` does not fail the run.

```bash
egr refs check MEMORY.md
```

Full extraction rule and examples: **[docs/CLI.md](./docs/CLI.md)**.

## Core vs Adapter boundary

| Layer | Contents | External usability |
|-------|----------|--------------------|
| **Generic Core** | CodeGraph (tree-sitter → graph), SAGE evolution, Kuzu abstraction, REST/MCP/Embedded modes, node-sdk | Zero project-specific dependency |
| **Pluggable Adapters (interfaces)** | (1) knowledge source (2) isolation model (3) SAGE signal source | Core ships the interfaces; defaults for (1) and (2), while the bundled signal sources for (3) are placeholders that return no events |

### The three adapters

1. **Knowledge source** — `KnowledgeSource → { nodes, edges }`.
   Default: `MarkdownKnowledgeSource` parses any front-matter markdown
   (`id` / `title` / `status` + `[[ref]]` links) into generic `Doc` nodes.
2. **Isolation model** — `IsolationModel.dbPath(ctx) → string`.
   Default: `SingleRepoIsolation` (one `graph.db`, no org concept).
   Opt-in: `OrgProjectIsolation` (`org-{orgId}/project-{projectId}/graph.db`).
3. **SAGE signal source** — `SignalSource → FeedbackEvent[]`.
   `GitHistorySignalSource` and `TestExitCodeSignalSource` are placeholders that
   return no events; supply your own source, or enter feedback with
   `egr feedback` in a terminal, or `ingest_feedback` on a writable (embedded)
   MCP connection — the standard read-only `egr mcp` server does not offer it.
   One source cannot raise a node without end: what it adds minus what it takes
   off is at most 0.25 per node. Name the reporter with `--source` (MCP and REST:
   `source`); reports without a name are all one source. The name is not
   verified, so this stops repetition, not impersonation.

## Graph schema

6 node tables — `Function`, `Class`, `Module`, `Spec`, `Decision`, `Doc`.
9 relationship tables — `CALLS`, `IMPORTS`, `DEFINES`, `IMPLEMENTS`, `IMPACTS`,
`SUPERSEDES`, `RELATES`, `DECISION_RELATES`, `REFERENCES`. See **[docs/API.md](./docs/API.md)** for the
full DDL and the front-matter schema that drives knowledge ingestion.

## What EngramGraph does not store

The graph is a derived artifact. `rm -rf .engram/graph.db && egr index` must
rebuild it losslessly — that is the line. Anything whose only copy would live
inside the graph does not belong there.

So EngramGraph does not store personal experience, environment or machine
state, or facts about people. There is no free-form note field and there will
not be one. Those things are real and worth keeping — they just belong in the
notes you write by hand, which EngramGraph is meant to sit alongside rather
than replace.

What it does store is what a parser can rederive from your repository: code
structure, and the spec/decision documents your repository already contains.

## Status

This list is the order the project was built in. It records what each phase added when it was done, so some
numbers in it are the numbers of that day; where they have changed the current number follows in
parentheses.

- [x] **Phase 1** — scaffold (MIT, Node 22, ESM+CJS, tsup, vitest), Kuzu
      abstraction + idempotent schema (6 NODE / 7 REL tables then; 6 node tables and
      9 relationship tables now, see [Graph schema](#graph-schema)), three adapter
      interfaces + generic defaults, Hono `GET /health`, `EmbeddedClient`
- [x] **Phase 2** — CodeGraph: tree-sitter extractor/indexer, cross-file `CALLS`
      resolution, scope-qualified function ids
- [x] **Phase 3** — KnowledgeGraph: front-matter markdown → `Spec` / `Decision`
      + `IMPACTS` / `SUPERSEDES` edges
- [x] **Phase 4** — SAGE evolution layer mechanics: confidence feedback (`STEP` 0.25,
      floor 0.1), `topByConfidence`, `rankedImpact`
- [ ] **Phase 4b** — automatic signal sources, and evidence that confidence
      ranking beats simple baselines on real projects: the ranking gain is
      shown on a hand-built test graph with supplied feedback; two replays on
      real decision-record histories (Nov 2026) found too few staleness events
      for a fair test, so this is on hold
- [x] **Phase 5** — REST routes (`/graph/call-chain`, `/graph/impact-analysis`,
      `/graph/ingest`), MCP server (5 tools then; 16 now, 13 of them on the stdio server, see
      [MCP](#mcp--use-engramgraph-from-a-coding-assistant)), standalone `egr` CLI

## Contributing

See **[CONTRIBUTING.md](./CONTRIBUTING.md)** for dev setup, the build/test/health
loop, and the kuzu + tree-sitter teardown caveat. Changes are tracked in
**[CHANGELOG.md](./CHANGELOG.md)**.

## License

MIT — see [LICENSE](./LICENSE).

The package also redistributes the SCIP schema (`scip.proto`) and code generated from it, which are Apache-2.0 licensed, and two MIT-licensed pieces compiled into the build, `zod` and tsup's CommonJS shim. The license texts and notices are in [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md), which ships in the package.
