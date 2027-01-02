---
source: docs/API.md
source_version: 0.7.0
translation_version: 0.7.0
last_synced: 2026-07-16
status: complete
---

# EngramGraph API

> **语言：** [English](../../../docs/API.md) · [繁體中文](../../zh-TW/docs/API.md) · 简体中文

`engramgraph` 的 library 参考。以下全部都从包根目录导出：

```ts
import { /* ... */ } from "engramgraph";
```

包以 ESM 为主并附 CJS build；类型已内置。运行环境：Node ≥ 22。

## graph-db — Kuzu 抽象

### `class GraphConnection`

- `static open(dbPath: string): GraphConnection` — 在 `dbPath` 打开（或创建）Kuzu 数据库。
  在 Windows 上，路径含 ASCII 以外的字符时，图谱关闭前不要改变工作目录。
- `query(cypher: string, params?: Record<string, KuzuValue>): Promise<GraphRow[]>`
- `close(): Promise<void>` — 销毁注意事项见 [CONTRIBUTING.md](../CONTRIBUTING.md)；
  建议使用长生命周期连接。

### `initSchema(conn): Promise<void>`

幂等创建 6 个节点表 + 8 个关系表。另外导出：`NODE_TABLE_DDL`、`REL_TABLE_DDL`、
`NODE_TABLES`、`REL_TABLES`。

### `clearGraph(conn): Promise<void>`

清空所有数据但保留表（对每个节点表 `DETACH DELETE`），让重新索引可清掉已不存在的节点
（MERGE writer 从不删除）。

### `resolveDbPath(loc?)` / `openGraph(loc?)`

解析图谱 DB 路径 / 打开它（建目录 + schema）。`loc` 为字符串路径或
`GraphLocationOptions = { dbPath?, graph?, isolation?, cwd? }`。优先级：
`dbPath` > env `ENGRAM_DB` > `graph` 名 → `.engram/<name>.db` >
`isolation: "git-branch"`（按当前分支）> 默认 `.engram/graph.db`。
`IsolationMode = "single" | "git-branch"`。

### `writeFragment(conn, fragment: GraphFragment): Promise<void>`

持久化一个与供应商无关的 `{ nodes, edges }` 片段。数据行分批写入（每个 label、再按值类型分组，
每 `WRITE_BATCH_SIZE` = 500 行一条 `UNWIND` 语句，而不是每个节点或边一次查询），片段是
**一个事务**：任何一批失败，这个片段就一行都不会留在图里，错误信息会指出是哪一批
（`writeFragment: batch 2 of 5: ...`）。事务以单个片段为界：一次 `egr index` 会写多个片段
（代码、文档、SCIP 叠加），整次运行不是原子的，前面已提交的片段在后面失败时会保留。
同一连接上的两次 `writeFragment` 会排队，一个做完才做下一个。覆盖规则（`provider` / `confidence` / `origin`）不变。

### Schema（DDL）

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

类型：`GraphRow`、`GraphNode`、`GraphEdge`、`GraphFragment`、`NodeLabel`、
`RelLabel`，以及各节点 `FunctionNode` / `ClassNode` / `ModuleNode` /
`SpecNode` / `DecisionNode` / `DocNode`。

## code-graph — 源代码 → 图谱

tree-sitter 将 `.ts` / `.tsx` / `.js` 解析为 `Function` / `Class` / `Module`
节点并解析 `CALLS` 边。函数 id 为**作用域限定**且在重新索引时稳定——
`file#outer.helper`、`file#Class.method`。

- `extractCodeGraph(source: string, opts: ExtractOptions): Extraction` — 将单文件
  解析为片段（不写入 DB）。`ExtractOptions = { filePath, language? }`。
- `extractProject(files: ProjectFile[]): ProjectExtraction` — 解析整个 repo，跨文件解析 CALLS。
- `indexFile(conn, source, opts: ExtractOptions): Promise<IndexResult>` —
  提取 + 写入单文件。`IndexResult = { module, functions, classes, calls }`。
- `indexProject(conn, files: ProjectFile[]): Promise<ProjectIndexResult>` —
  索引整个 repo（跨文件 CALLS）。`ProjectIndexResult = { files, functions,
  classes, calls, ambiguous, unresolved }`（ambiguous = 被调用名称匹配到 > 1 个函数，
  且调用方的 import 也挑不出其中一个；unresolved = 匹配不到，或已知不是本项目的函数（在字面量上调用的方法、从项目外 import 的 Python 名称、另一种语言的函数、别的模块自用的函数、裸调用遇到别的文件的类方法；见 CLI.md）——两者都跳过）。

`ProjectFile = { path, source, language? }`；省略 `language` 时由路径扩展名推断。

### 查询

- `callers(conn, name: string, depth = 1, file?: string): Promise<CallNode[]>` — 可传递调用
  `name` 的函数（depth 夹到 `1..10`）。`file` 是某个定义存储时的文件（见 `resolveDefinitionFile`）；
  省略时，该名字的所有定义一起回答。
- `callees(conn, name: string, depth = 1, file?: string): Promise<CallNode[]>` — `name` 可传递调用的函数。
- `callChain(conn, symbol: string, direction: CallDirection = "both", depth = 1,
  file?: string): Promise<CallChainResult>`。`file` 里没有 `symbol` 的定义时抛出 `DefinitionFileError`。

`CallNode = { id, name, file }`。`CallDirection = "callers" | "callees" | "both"`。
`CallChainResult = { symbol, direction, depth, callers, callees, definitions, mergedDefinitions, file? }`
——`definitions` 是该名字的每个函数（`{ id, file, startLine }`）；`mergedDefinitions` 是答案合并了几个
（大于 1 表示不同函数的调用者在同一份清单里）；`file` 在答案已收窄时才有。共用同一个节点 id 的定义（同一个类的两个重载、重复定义）在图里是一行、在这里是多个条目：`id` 相同、各有自己的 `startLine`，来自 `Function.definition_lines`（在这个字段出现之前建的图，重新索引前只会报告一个定义）。REST 路由
`POST /graph/call-chain` 返回相同字段，目前不接受 `file`。

## knowledge-graph — spec/decision markdown → 图谱

一个 **参考** 知识 adapter：spec 文档 → `Spec`、decision / ADR 文档 → `Decision`、
关系 front-matter + `[[ref]]` 链接 → `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES`。只有 `supersedes` 字段会建立 `SUPERSEDES` 边；两个决策之间的其他引用一律是 `DECISION_RELATES`。

- `indexKnowledgeDocs(conn, docs: KnowledgeDoc[]): Promise<KnowledgeIndexResult>`
  — `KnowledgeDoc = { content, fallbackId? }`；结果计数 `{ specs, decisions, impacts, supersedes, relates, decisionRelates }`。
- `parseKnowledgeDoc(doc): ParsedKnowledgeDoc | null` — 解析单一文档（不写入）；
  若无法解析出 id（来自 front-matter `id`、`fallbackId` 或正文）则返回 `null`。
- `classifyRef(id): ClassifiedRef` — 将 id 分类为 `Spec` 或 `Decision`。
- `impactAnalysis(conn, nodeId: string, maxHops = 3): Promise<ImpactAnalysisResult>`
  — 某 spec 影响链中的决策；`maxHops`（SUPERSEDES 深度）夹到 `1..10`。
  `ImpactAnalysisResult = { nodeId, decisions: ImpactNode[] }`，
  `ImpactNode = { id, title, via: "direct" | "supersedes" }`。
- `XspecDecKnowledgeSource` — 参考 `KnowledgeSource` 实例。

### Front-matter schema

知识导入会读取开头的 `---` YAML 式 front-matter 块：

| 字段 | 含义 |
|------|------|
| `id` | 节点 id（否则用 `fallbackId`，再否则从正文推断）|
| `title` | 节点标题 |
| `status` | 节点状态（默认 `unknown`）|
| `related`、`depends_on`、`impacts`、`impacted_by`、`supersedes`、`implements` | 关系字段 → `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES` 边。只有 `supersedes`（须完全此拼写）建立 `SUPERSEDES`；两个决策之间的 `related`、`depends_on`、`impacts`、`impacted_by`、`implements` 建立 `DECISION_RELATES` |

值可以写在一行，也可以写成多行：列表（`- ADR-001`，缩不缩进都可以；条目后面的注释
不读取）、换行接续的行内列表（`[ADR-001,` / `ADR-002]`），或 `|`／`>` 区块。这不是完整的
YAML 解析器。嵌套在另一个键下面的键（例如 `evidence:` 列表里的 `status:`）属于那个键，
不会读取。

正文中的行内 `[[ref]]` 链接也会被提取为引用。

## sage — 自演化置信度

置信度落在 `[MIN_CONFIDENCE, MAX_CONFIDENCE]` = `[0.1, 1.0]`。一个信号以
`weight × STEP`（`STEP` = 0.25）移动之，并做夹值。

- `applyFeedback(conn, event: FeedbackEvent, label: ConfidenceLabel = "Function"):
  Promise<ConfidenceUpdate | null>` — 应用一个事件；节点不存在则返回 `null`。
  `ConfidenceUpdate = { nodeId, label, before, after, blocked?, blockedReason? }`。
  同一个 `source` 在一个节点上净加最多 0.25（自己扣的可以全部加回，但之后旧版 egr 写过这个节点就不一定；往下扣不设限）；被挡下的量是
  `blocked`，原因是 `blockedReason: "source-limit"`。没给、空字符串或只有空白的 `source` 是同一个来源。
  名称不验证。累计值存在 `FeedbackLedger`，任何查询与排序都不读它。
- `feedbackForEventType(type: IngestEventType): { signal, weight }` — 对应
  `test_fail` → 负向/1.0、`test_pass` → 正向/0.4、`human_fix` → 正向/0.6、
  `status_change` → 中性/0。
- `ingestFeedback(...)`、`runEvolution(...)` — 批量反馈 / 演化循环。
- `topByConfidence(conn, label: ConfidenceLabel, limit = 10): Promise<RankedNode[]>`
  — 置信度最高者优先（`limit` 夹到 `1..1000`）。`RankedNode = { id, confidence }`。
- `rankedImpact(conn, nodeId, maxHops?)` — 按置信度排名的影响决策。

`ConfidenceLabel = "Function" | "Spec" | "Decision" | "Doc"`。
`FeedbackEvent = { nodeId, signal: "positive"|"negative"|"neutral", weight, source? }`。
另导出常量 `STEP`、`MIN_CONFIDENCE`、`MAX_CONFIDENCE`。

## adapters — 可插拔接口 + 默认

- **知识来源** — `KnowledgeSource`；默认 `MarkdownKnowledgeSource`
  （通用 front-matter markdown → `Doc` 节点）。辅助函数 `parseFrontMatter`、
  `extractRefs`；类型 `MarkdownDoc`。
- **隔离模型** — `IsolationModel.dbPath(ctx?: IsolationContext): string`。
  `SingleRepoIsolation`（默认，单一 `graph.db`）| `OrgProjectIsolation`
  （`org-{orgId}/project-{projectId}/graph.db`）| `GitBranchIsolation`（
  每分支 `<git-common-dir>/engram/<branch>.db`，附 fallback 模型）。
- **信号来源** — `SignalSource → FeedbackEvent[]`；`GitHistorySignalSource`、
  `TestExitCodeSignalSource` 是不产生任何事件的占位实现（请自行提供信号来源，
  或手动输入反馈：终端的 `egr feedback`，或可写入（嵌入式）MCP 连接的
  `ingest_feedback`——普通只读的 `egr mcp` 不提供这个工具）。类型 `FeedbackEvent`、
  `FeedbackSignal`。

## api — REST（Hono）

- `createServer(options?: { connection?: GraphConnection }): Hono` — 始终挂载
  `GET /health`。提供 `connection` 时，挂载图谱路由：`/graph/impact-analysis`、
  `/graph/ingest`、`/graph/call-chain`。
  `POST /graph/ingest` 的内容是 `{ type, functionId | nodeId, nodeLabel?, weight?, source? }`。

## mcp — Model Context Protocol

- `createMcpServer(conn: GraphConnection | GraphSource): McpServer` — 注册
  [MCP.md](./MCP.md) 的工具：可写入连接上 16 个（`index_code`、`index_docs`、
  `call_chain`、`impact_analysis`、`ingest_feedback`、`implementers`、
  `implemented_specs`、`related`、`blindspots`、`signatures`、`doctor`、
  `refs_check`、`cochange`、`lint`、`explore`、`page_refs`），只读来源（如 stdio server）上 13 个（不含会写入的三个：
  `index_code`、`index_docs`、`ingest_feedback`）。

## embedded — 同进程客户端

```ts
class EmbeddedClient {
  constructor(isolation?: IsolationModel, ctx?: IsolationContext);
  init(): Promise<void>;                 // 打开 DB + 确保 schema（幂等）
  query(cypher, params?): Promise<GraphRow[]>;
  // 高级 facade——与 REST/MCP 相同的操作，免持有原始 GraphConnection：
  indexCode(files: ProjectFile[]): Promise<ProjectIndexResult>;
  indexDocs(docs: KnowledgeDoc[]): Promise<KnowledgeIndexResult>;
  callChain(symbol, direction?, depth?): Promise<CallChainResult>;
  callers(name, depth?): Promise<CallNode[]>;
  callees(name, depth?): Promise<CallNode[]>;
  impactAnalysis(nodeId, maxHops?): Promise<ImpactAnalysisResult>;
  ingestFeedback(nodeId, type, nodeLabel?, weight?): Promise<ConfidenceUpdate | null>;
  topByConfidence(label, limit?): Promise<RankedNode[]>;
  close(): Promise<void>;                // 仅 shutdown 用（销毁注意事项）
}
```

默认 `SingleRepoIsolation`。零 HTTP 开销——直接包住 `GraphConnection` 供同进程使用者使用。
除原始 `query` 外，高级 facade 暴露与 REST/MCP 相同的操作，因此嵌入式宿主应用无需持有
原始 `GraphConnection`。连接为长生命周期——`init()` 幂等；`close()` 仅供 shutdown。
