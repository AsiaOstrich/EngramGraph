# EngramGraph API

> **Language:** English · [繁體中文](../locales/zh-TW/docs/API.md) · [简体中文](../locales/zh-CN/docs/API.md)

Library reference for `engramgraph`. Everything below is exported from
the package root:

```ts
import { /* ... */ } from "engramgraph";
```

The package is ESM-first with a CJS build; types are bundled. Runtime: Node ≥ 22.

## graph-db — Kuzu abstraction

### `class GraphConnection`

- `static open(dbPath: string): GraphConnection` — open (or create) a Kuzu
  database at `dbPath`. On Windows, when the path has non-ASCII characters, do not
  change the working directory until the graph is closed.
- `query(cypher: string, params?: Record<string, KuzuValue>): Promise<GraphRow[]>`
- `close(): Promise<void>` — see the teardown caveat in
  [CONTRIBUTING.md](../CONTRIBUTING.md); prefer a long-lived connection.

### `initSchema(conn): Promise<void>`

Idempotently creates the 6 node + 8 relationship tables. Also exported:
`NODE_TABLE_DDL`, `REL_TABLE_DDL`, `NODE_TABLES`, `REL_TABLES`.

### `clearGraph(conn): Promise<void>`

Delete all data while keeping the tables (`DETACH DELETE` per node table), so a
re-index prunes nodes no longer present (the MERGE writer never deletes).

### `resolveDbPath(loc?)` / `openGraph(loc?)`

Resolve a graph DB path / open it (creating dirs + schema). `loc` is a string
path or `GraphLocationOptions = { dbPath?, graph?, isolation?, cwd? }`.
Priority: `dbPath` > env `ENGRAM_DB` > `graph` name → `.engram/<name>.db` >
`isolation: "git-branch"` (per current branch) > default `.engram/graph.db`.
`IsolationMode = "single" | "git-branch"`.

### `writeFragment(conn, fragment: GraphFragment): Promise<void>`

Persist a provider-agnostic `{ nodes, edges }` fragment. Rows are written in
batches (one `UNWIND` statement per label, further split by the type of the
values, per `WRITE_BATCH_SIZE` = 500 rows, not one query per node or edge) and
the fragment is **one transaction**: if any batch fails, nothing of the fragment
stays in the graph and the error names the batch (`writeFragment: batch 2 of 5:
...`). The transaction ends at the fragment: one `egr index` writes several
fragments (code, documents, a SCIP overlay), so the whole run is not atomic and
fragments already committed stay when a later one fails. Two `writeFragment`
calls on the same connection are queued, one after the other. Overwrite rules
(`provider` / `confidence` / `origin`) are unchanged.

### Schema (DDL)

```
NODE Function(id, name, file, start_line, confidence, provider, definition_lines, end_line, definition_end_lines)   PK id
NODE Class(id, name, file, provider)                              PK id
NODE Module(id, path)                                             PK id
NODE Spec(id, title, status, confidence, origin, path)            PK id
NODE Decision(id, title, date, confidence, origin, path)          PK id
NODE Doc(id, title, status, confidence, origin)                   PK id
NODE FeedbackLedger(key, sources, score, node_ref)                PK key

REL CALLS(Function → Function, call_count, confidence, provider)
REL IMPORTS(Module → Module)
REL DEFINES(Module → Function)
REL IMPLEMENTS(Module → Spec)
REL IMPACTS(Decision → Spec)
REL SUPERSEDES(Decision → Decision)
REL RELATES(Spec → Spec)
REL DECISION_RELATES(Decision → Decision)
REL REFERENCES(Doc → Doc)
```

Types: `GraphRow`, `GraphNode`, `GraphEdge`, `GraphFragment`, `NodeLabel`,
`RelLabel`, and the per-node `FunctionNode` / `ClassNode` / `ModuleNode` /
`SpecNode` / `DecisionNode` / `DocNode`.

## code-graph — source → graph

tree-sitter parses `.ts` / `.tsx` / `.js` into `Function` / `Class` / `Module`
nodes and resolves `CALLS` edges. Function ids are **scope-qualified** and
stable across re-indexing — `file#outer.helper`, `file#Class.method`.

- `extractCodeGraph(source: string, opts: ExtractOptions): Extraction` — parse
  one file to a fragment (no DB write). `ExtractOptions = { filePath, language? }`.
- `extractProject(files: ProjectFile[]): ProjectExtraction` — parse a repo,
  resolving CALLS across files.
- `indexFile(conn, source, opts: ExtractOptions): Promise<IndexResult>` —
  extract + write one file. `IndexResult = { module, functions, classes, calls }`.
- `indexProject(conn, files: ProjectFile[]): Promise<ProjectIndexResult>` —
  index a whole repo (cross-file CALLS). `ProjectIndexResult = { files,
  functions, classes, calls, ambiguous, unresolved }` (ambiguous = callee name
  matched > 1 function and the caller's imports did not pick one; unresolved =
  matched none, or is known not to be a project function (a method called on a
  literal, a Python name imported from outside the project, a function in another language,
  one private to another module, or, for a bare call in Python, TypeScript or JavaScript, a method of a class in
  another file; see CLI.md) — both skipped).

`ProjectFile = { path, source, language? }`; `language` is inferred from the
path extension when omitted.

### Queries

- `callers(conn, name: string, depth = 1, file?: string): Promise<CallNode[]>` —
  functions that transitively call `name` (depth clamped `1..10`). `file` is the
  stored file of one definition (see `resolveDefinitionFile`); without it every
  definition of the name answers together.
- `callees(conn, name: string, depth = 1, file?: string): Promise<CallNode[]>` —
  functions `name` transitively calls.
- `callChain(conn, symbol: string, direction: CallDirection = "both", depth = 1,
  file?: string): Promise<CallChainResult>`. A `file` that holds no definition of
  `symbol` throws `DefinitionFileError`.

`CallNode = { id, name, file }`. `CallDirection = "callers" | "callees" | "both"`.
`CallChainResult = { symbol, direction, depth, callers, callees, definitions,
mergedDefinitions, file? }` — `definitions` is every function of that name,
`{ id, file, startLine }`; `mergedDefinitions` is how many the answer combines
(more than 1 means the callers of different functions share one list); `file` is
set when the answer was narrowed. Definitions that share a node id (two overloads of one class,
a redefinition) are one row in the graph and several entries here: the same `id`, a different
`startLine` each, read from `Function.definition_lines` (a graph indexed before that column
existed reports one definition until it is indexed again). The REST route `POST /graph/call-chain` returns
the same fields and does not take `file`.

## knowledge-graph — spec/decision markdown → graph

A **reference** knowledge adapter: spec documents → `Spec`, decision / ADR
documents → `Decision`, relationship front-matter + `[[ref]]` links →
`IMPACTS` / `SUPERSEDES` / `DECISION_RELATES`. Only the `supersedes` field makes a
`SUPERSEDES` edge; any other Decision → Decision reference is `DECISION_RELATES`.

- `indexKnowledgeDocs(conn, docs: KnowledgeDoc[]): Promise<KnowledgeIndexResult>`
  — `KnowledgeDoc = { content, fallbackId? }`; result counts
  `{ specs, decisions, impacts, supersedes, relates, decisionRelates }`.
- `parseKnowledgeDoc(doc): ParsedKnowledgeDoc | null` — parse one doc (no write);
  `null` if no id can be resolved (from front-matter `id`, the `fallbackId`, or
  the body).
- `classifyRef(id): ClassifiedRef` — classify an id as `Spec` or `Decision`.
- `impactAnalysis(conn, nodeId: string, maxHops = 3): Promise<ImpactAnalysisResult>`
  — decisions in a spec's impact chain; `maxHops` (SUPERSEDES depth) clamped
  `1..10`. `ImpactAnalysisResult = { nodeId, decisions: ImpactNode[] }`,
  `ImpactNode = { id, title, via: "direct" | "supersedes" }`.
- `XspecDecKnowledgeSource` — the reference `KnowledgeSource` instance.

### Front-matter schema

Knowledge ingestion reads a leading `---` YAML-ish front-matter block:

| Field | Meaning |
|-------|---------|
| `id` | Node id (else `fallbackId`, else inferred from body) |
| `title` | Node title |
| `status` | Node status (default `unknown`) |
| `related`, `depends_on`, `impacts`, `impacted_by`, `supersedes`, `implements` | Relationship fields → `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES` edges. Only `supersedes` (exactly this spelling) builds `SUPERSEDES`; `related`, `depends_on`, `impacts`, `impacted_by`, `implements` between two decisions build `DECISION_RELATES` |

A value may be written on one line or over several: a list (`- ADR-001`, indented or
not; a comment after an item is not read), a flow list continued on the next lines
(`[ADR-001,` / `ADR-002]`), or a `|` / `>` block. This is not a full YAML parser.
A key nested under another key (for example `status:` inside an `evidence:` list)
belongs to that key and is not read.

Inline `[[ref]]` links in the body are also extracted as references. A body link
between two decisions is `DECISION_RELATES`, never `SUPERSEDES` (a mention is not a
replacement). Re-indexing a decision replaces its own outgoing `SUPERSEDES` /
`DECISION_RELATES` edges with what its document says now.

## sage — self-evolving confidence

Confidence lives in `[MIN_CONFIDENCE, MAX_CONFIDENCE]` = `[0.1, 1.0]`. A signal
moves it by `weight × STEP` (`STEP` = 0.25), clamped.

- `applyFeedback(conn, event: FeedbackEvent, label: ConfidenceLabel = "Function"):
  Promise<ConfidenceUpdate | null>` — apply one event; `null` if the node is
  absent. `ConfidenceUpdate = { nodeId, label, before, after, blocked?, blockedReason? }`.
  One `source` raises one node by at most 0.25 net (it can give back all it took
  off, unless an earlier egr has written to the node since; lowering is not limited); what was held back is `blocked`, with
  `blockedReason: "source-limit"`. An absent, empty or blank `source` is one
  shared source. The name is not verified. The totals are kept in
  `FeedbackLedger`, which no query or ranking reads.
- `feedbackForEventType(type: IngestEventType): { signal, weight }` — maps
  `test_fail` → negative/1.0, `test_pass` → positive/0.4, `human_fix` →
  positive/0.6, `status_change` → neutral/0.
- `ingestFeedback(...)`, `runEvolution(...)` — batch feedback / evolution loop.
- `topByConfidence(conn, label: ConfidenceLabel, limit = 10): Promise<RankedNode[]>`
  — highest confidence first (`limit` clamped `1..1000`). `RankedNode = { id, confidence }`.
- `rankedImpact(conn, nodeId, maxHops?)` — impact decisions ranked by confidence.

`ConfidenceLabel = "Function" | "Spec" | "Decision" | "Doc"`.
`FeedbackEvent = { nodeId, signal: "positive"|"negative"|"neutral", weight, source? }`.
Constants `STEP`, `MIN_CONFIDENCE`, `MAX_CONFIDENCE` are exported.

## adapters — pluggable interfaces + defaults

- **Knowledge source** — `KnowledgeSource`; default `MarkdownKnowledgeSource`
  (generic front-matter markdown → `Doc` nodes). Helpers `parseFrontMatter`,
  `extractRefs`; type `MarkdownDoc`.
- **Isolation model** — `IsolationModel.dbPath(ctx?: IsolationContext): string`.
  `SingleRepoIsolation` (default, one `graph.db`) | `OrgProjectIsolation`
  (`org-{orgId}/project-{projectId}/graph.db`) | `GitBranchIsolation` (
  per-branch `<git-common-dir>/engram/<branch>.db`, with a fallback model).
- **Signal source** — `SignalSource → FeedbackEvent[]`; `GitHistorySignalSource`,
  `TestExitCodeSignalSource` are placeholders that return no events (supply your
  own source, or enter feedback with `egr feedback` in a terminal, or
  `ingest_feedback` on a writable (embedded) MCP connection — the standard
  read-only `egr mcp` server does not offer it).
  Types `FeedbackEvent`, `FeedbackSignal`.

## api — REST (Hono)

- `createServer(options?: { connection?: GraphConnection }): Hono` — always
  mounts `GET /health`. When `connection` is given, mounts the graph routes:
  `/graph/impact-analysis`, `/graph/ingest`, `/graph/call-chain`.
  `POST /graph/ingest` takes `{ type, functionId | nodeId, nodeLabel?, weight?, source? }`.

## mcp — Model Context Protocol

- `createMcpServer(conn: GraphConnection | GraphSource): McpServer` — registers
  the tools of [MCP.md](./MCP.md): 16 on a writable connection (`index_code`,
  `index_docs`, `call_chain`, `impact_analysis`, `ingest_feedback`,
  `implementers`, `implemented_specs`, `related`, `blindspots`, `signatures`,
  `doctor`, `refs_check`, `cochange`, `lint`, `explore`, `page_refs`), and 13 on a read-only source such as the stdio server's
  (without the three that write: `index_code`, `index_docs`, `ingest_feedback`).

## embedded — in-process client

```ts
class EmbeddedClient {
  constructor(isolation?: IsolationModel, ctx?: IsolationContext);
  init(): Promise<void>;                 // open DB + ensure schema (idempotent)
  query(cypher, params?): Promise<GraphRow[]>;
  // high-level facade — same ops as REST/MCP, no raw GraphConnection needed:
  indexCode(files: ProjectFile[]): Promise<ProjectIndexResult>;
  indexDocs(docs: KnowledgeDoc[]): Promise<KnowledgeIndexResult>;
  callChain(symbol, direction?, depth?): Promise<CallChainResult>;
  callers(name, depth?): Promise<CallNode[]>;
  callees(name, depth?): Promise<CallNode[]>;
  impactAnalysis(nodeId, maxHops?): Promise<ImpactAnalysisResult>;
  ingestFeedback(nodeId, type, nodeLabel?, weight?): Promise<ConfidenceUpdate | null>;
  topByConfidence(label, limit?): Promise<RankedNode[]>;
  close(): Promise<void>;                // shutdown only (teardown caveat)
}
```

Defaults to `SingleRepoIsolation`. Zero HTTP overhead — wraps `GraphConnection`
directly for same-process consumers. Beyond raw `query`, the high-level facade
exposes the same operations as the REST/MCP surfaces, so embedded consumers
(e.g. an in-process host application) never need to hold the raw `GraphConnection`. The
connection is long-lived — `init()` is idempotent; `close()` is shutdown-only.
