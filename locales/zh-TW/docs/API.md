---
source: docs/API.md
source_version: 0.7.0
translation_version: 0.7.0
last_synced: 2026-07-16
status: complete
---

# EngramGraph API

> **語言：** [English](../../../docs/API.md) · 繁體中文 · [简体中文](../../zh-CN/docs/API.md)

`engramgraph` 的 library 參考。以下全部都從套件根目錄匯出：

```ts
import { /* ... */ } from "engramgraph";
```

套件以 ESM 為主並附 CJS build；型別已內附。執行環境：Node ≥ 22。

## graph-db — Kuzu 抽象

### `class GraphConnection`

- `static open(dbPath: string): GraphConnection` — 在 `dbPath` 開啟（或建立）Kuzu 資料庫。
  在 Windows 上，路徑含 ASCII 以外的字元時，圖譜關閉前不要改變工作目錄。
- `query(cypher: string, params?: Record<string, KuzuValue>): Promise<GraphRow[]>`
- `close(): Promise<void>` — 拆除注意事項見 [CONTRIBUTING.md](../CONTRIBUTING.md)；
  建議使用長生命連線。

### `initSchema(conn): Promise<void>`

冪等建立 6 個節點表 + 8 個關係表。另外匯出：`NODE_TABLE_DDL`、`REL_TABLE_DDL`、
`NODE_TABLES`、`REL_TABLES`。

### `clearGraph(conn): Promise<void>`

清空所有資料但保留表（對每個節點表 `DETACH DELETE`），讓重新索引可清掉已不存在的節點
（MERGE writer 從不刪除）。

### `resolveDbPath(loc?)` / `openGraph(loc?)`

解析圖譜 DB 路徑 / 開啟它（建目錄 + schema）。`loc` 為字串路徑或
`GraphLocationOptions = { dbPath?, graph?, isolation?, cwd? }`。優先序：
`dbPath` > env `ENGRAM_DB` > `graph` 名 → `.engram/<name>.db` >
`isolation: "git-branch"`（依當前分支）> 預設 `.engram/graph.db`。
`IsolationMode = "single" | "git-branch"`。

### `writeFragment(conn, fragment: GraphFragment): Promise<void>`

持久化一個與供應商無關的 `{ nodes, edges }` 片段。資料列分批寫入（每個 label、再依值型別分組，
每 `WRITE_BATCH_SIZE` = 500 列一條 `UNWIND` 語句，而不是每個節點或邊一次查詢），片段是
**一個交易**：任何一批失敗，這個片段就一列都不會留在圖裡，錯誤訊息會指出是哪一批
（`writeFragment: batch 2 of 5: ...`）。交易以單一片段為界：一次 `egr index` 會寫多個片段
（程式碼、文件、SCIP 疊加），整次執行不是原子的，前面已提交的片段在後面失敗時會留著。
同一條連線上的兩次 `writeFragment` 會排隊，一個做完才做下一個。覆寫規則（`provider` / `confidence` / `origin`）不變。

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

型別：`GraphRow`、`GraphNode`、`GraphEdge`、`GraphFragment`、`NodeLabel`、
`RelLabel`，以及各節點 `FunctionNode` / `ClassNode` / `ModuleNode` /
`SpecNode` / `DecisionNode` / `DocNode`。

## code-graph — 原始碼 → 圖譜

tree-sitter 將 `.ts` / `.tsx` / `.js` 解析為 `Function` / `Class` / `Module`
節點並解析 `CALLS` 邊。函式 id 為 **scope 限定**且在重新索引時穩定——
`file#outer.helper`、`file#Class.method`。

- `extractCodeGraph(source: string, opts: ExtractOptions): Extraction` — 將單檔
  解析為片段（不寫入 DB）。`ExtractOptions = { filePath, language? }`。
- `extractProject(files: ProjectFile[]): ProjectExtraction` — 解析整個 repo，跨檔解析 CALLS。
- `indexFile(conn, source, opts: ExtractOptions): Promise<IndexResult>` —
  擷取 + 寫入單檔。`IndexResult = { module, functions, classes, calls }`。
- `indexProject(conn, files: ProjectFile[]): Promise<ProjectIndexResult>` —
  索引整個 repo（跨檔 CALLS）。`ProjectIndexResult = { files, functions,
  classes, calls, ambiguous, unresolved }`（ambiguous = 被呼叫名稱比對到 > 1 個函式，
  且呼叫端的 import 也挑不出其中一個；unresolved = 比對不到，或已知不是本專案的函式（在字面值上呼叫的方法、從專案外 import 的 Python 名稱、別種語言的函式、別的模組自用的函式、裸呼叫遇到別的檔案的類別方法；見 CLI.md）——兩者都略過）。

`ProjectFile = { path, source, language? }`；省略 `language` 時由路徑副檔名推斷。

### 查詢

- `callers(conn, name: string, depth = 1, file?: string): Promise<CallNode[]>` — 可遞移呼叫
  `name` 的函式（depth 夾到 `1..10`）。`file` 是某個定義儲存時的檔案（見 `resolveDefinitionFile`）；
  省略時，該名字的所有定義一起回答。
- `callees(conn, name: string, depth = 1, file?: string): Promise<CallNode[]>` — `name` 可遞移呼叫的函式。
- `callChain(conn, symbol: string, direction: CallDirection = "both", depth = 1,
  file?: string): Promise<CallChainResult>`。`file` 裡沒有 `symbol` 的定義時丟出 `DefinitionFileError`。

`CallNode = { id, name, file }`。`CallDirection = "callers" | "callees" | "both"`。
`CallChainResult = { symbol, direction, depth, callers, callees, definitions, mergedDefinitions, file? }`
——`definitions` 是該名字的每個函式（`{ id, file, startLine }`）；`mergedDefinitions` 是答案合併了幾個
（大於 1 代表不同函式的呼叫者在同一份清單裡）；`file` 在答案已收窄時才有。共用同一個節點 id 的定義（同一個類別的兩個多載、重複定義）在圖裡是一列、在這裡是數個項目：`id` 相同、各有自己的 `startLine`，來自 `Function.definition_lines`（在這個欄位出現之前建的圖，重新索引前只會回報一個定義）。REST 路由
`POST /graph/call-chain` 回傳相同欄位，目前不接受 `file`。

## knowledge-graph — spec/decision markdown → 圖譜

一個 **參考** 知識 adapter：spec 文件 → `Spec`、decision / ADR 文件 → `Decision`、
關係 front-matter + `[[ref]]` 連結 → `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES`。只有 `supersedes` 欄位會建立 `SUPERSEDES` 邊；兩個決策之間的其他引用一律是 `DECISION_RELATES`。

- `indexKnowledgeDocs(conn, docs: KnowledgeDoc[]): Promise<KnowledgeIndexResult>`
  — `KnowledgeDoc = { content, fallbackId? }`；結果計數 `{ specs, decisions, impacts, supersedes, relates, decisionRelates }`。
- `parseKnowledgeDoc(doc): ParsedKnowledgeDoc | null` — 解析單一文件（不寫入）；
  若無法解析出 id（來自 front-matter `id`、`fallbackId` 或內文）則回傳 `null`。
- `classifyRef(id): ClassifiedRef` — 將 id 分類為 `Spec` 或 `Decision`。
- `impactAnalysis(conn, nodeId: string, maxHops = 3): Promise<ImpactAnalysisResult>`
  — 某 spec 影響鏈中的決策；`maxHops`（SUPERSEDES 深度）夾到 `1..10`。
  `ImpactAnalysisResult = { nodeId, decisions: ImpactNode[] }`，
  `ImpactNode = { id, title, via: "direct" | "supersedes" }`。
- `XspecDecKnowledgeSource` — 參考 `KnowledgeSource` 實例。

### Front-matter schema

知識匯入會讀取開頭的 `---` YAML 式 front-matter 區塊：

| 欄位 | 意義 |
|------|------|
| `id` | 節點 id（否則用 `fallbackId`，再否則從內文推斷）|
| `title` | 節點標題 |
| `status` | 節點狀態（預設 `unknown`）|
| `related`、`depends_on`、`impacts`、`impacted_by`、`supersedes`、`implements` | 關係欄位 → `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES` 邊。只有 `supersedes`（須完全此拼法）建立 `SUPERSEDES`；兩個決策之間的 `related`、`depends_on`、`impacts`、`impacted_by`、`implements` 建立 `DECISION_RELATES` |

值可以寫在一行，也可以寫成多行：清單（`- ADR-001`，縮不縮排都可以；項目後面的註解
不讀）、換行接續的行內清單（`[ADR-001,` / `ADR-002]`），或 `|`／`>` 區塊。這不是完整的
YAML 解析器。巢狀在另一個鍵底下的鍵（例如 `evidence:` 清單裡的 `status:`）屬於那個鍵，
不會讀取。

內文中的行內 `[[ref]]` 連結也會被擷取為參考。

## sage — 自演化信心度

信心度落在 `[MIN_CONFIDENCE, MAX_CONFIDENCE]` = `[0.1, 1.0]`。一個訊號以
`weight × STEP`（`STEP` = 0.25）移動之，並做夾值。

- `applyFeedback(conn, event: FeedbackEvent, label: ConfidenceLabel = "Function"):
  Promise<ConfidenceUpdate | null>` — 套用一個事件；節點不存在則回傳 `null`。
  `ConfidenceUpdate = { nodeId, label, before, after, blocked?, blockedReason? }`。
  同一個 `source` 在一個節點上淨加最多 0.25（自己扣的可以全部加回，但之後舊版 egr 寫過這個節點就不一定；往下扣不設限）；被擋下的量是
  `blocked`，原因是 `blockedReason: "source-limit"`。沒給、空字串或只有空白的 `source` 是同一個來源。
  名稱不驗證。累計值存在 `FeedbackLedger`，任何查詢與排序都不讀它。
- `feedbackForEventType(type: IngestEventType): { signal, weight }` — 對應
  `test_fail` → 負向/1.0、`test_pass` → 正向/0.4、`human_fix` → 正向/0.6、
  `status_change` → 中性/0。
- `ingestFeedback(...)`、`runEvolution(...)` — 批次回饋 / 演化迴圈。
- `topByConfidence(conn, label: ConfidenceLabel, limit = 10): Promise<RankedNode[]>`
  — 信心度最高者優先（`limit` 夾到 `1..1000`）。`RankedNode = { id, confidence }`。
- `rankedImpact(conn, nodeId, maxHops?)` — 依信心度排名的影響決策。

`ConfidenceLabel = "Function" | "Spec" | "Decision" | "Doc"`。
`FeedbackEvent = { nodeId, signal: "positive"|"negative"|"neutral", weight, source? }`。
另匯出常數 `STEP`、`MIN_CONFIDENCE`、`MAX_CONFIDENCE`。

## adapters — 可插拔介面 + 預設

- **知識來源** — `KnowledgeSource`；預設 `MarkdownKnowledgeSource`
  （通用 front-matter markdown → `Doc` 節點）。輔助函式 `parseFrontMatter`、
  `extractRefs`；型別 `MarkdownDoc`。
- **隔離模型** — `IsolationModel.dbPath(ctx?: IsolationContext): string`。
  `SingleRepoIsolation`（預設，單一 `graph.db`）| `OrgProjectIsolation`
  （`org-{orgId}/project-{projectId}/graph.db`）| `GitBranchIsolation`（
  每分支 `<git-common-dir>/engram/<branch>.db`，附 fallback 模型）。
- **訊號來源** — `SignalSource → FeedbackEvent[]`；`GitHistorySignalSource`、
  `TestExitCodeSignalSource` 是不產生任何事件的佔位實作（請自行提供訊號來源，
  或手動輸入回饋：終端機的 `egr feedback`，或可寫入（嵌入式）MCP 連線的
  `ingest_feedback`——一般唯讀的 `egr mcp` 不提供這個工具）。型別 `FeedbackEvent`、
  `FeedbackSignal`。

## api — REST（Hono）

- `createServer(options?: { connection?: GraphConnection }): Hono` — 一律掛載
  `GET /health`。提供 `connection` 時，掛載圖譜路由：`/graph/impact-analysis`、
  `/graph/ingest`、`/graph/call-chain`。
  `POST /graph/ingest` 的內容是 `{ type, functionId | nodeId, nodeLabel?, weight?, source? }`。

## mcp — Model Context Protocol

- `createMcpServer(conn: GraphConnection | GraphSource): McpServer` — 註冊
  [MCP.md](./MCP.md) 的工具：可寫入連線上 16 個（`index_code`、`index_docs`、
  `call_chain`、`impact_analysis`、`ingest_feedback`、`implementers`、
  `implemented_specs`、`related`、`blindspots`、`signatures`、`doctor`、
  `refs_check`、`cochange`、`lint`、`explore`、`page_refs`），唯讀來源（如 stdio server）上 13 個（不含會寫入的三個：
  `index_code`、`index_docs`、`ingest_feedback`）。

## embedded — 同行程用戶端

```ts
class EmbeddedClient {
  constructor(isolation?: IsolationModel, ctx?: IsolationContext);
  init(): Promise<void>;                 // 開啟 DB + 確保 schema（冪等）
  query(cypher, params?): Promise<GraphRow[]>;
  // 高階 facade——與 REST/MCP 同樣的操作，免持有原始 GraphConnection：
  indexCode(files: ProjectFile[]): Promise<ProjectIndexResult>;
  indexDocs(docs: KnowledgeDoc[]): Promise<KnowledgeIndexResult>;
  callChain(symbol, direction?, depth?): Promise<CallChainResult>;
  callers(name, depth?): Promise<CallNode[]>;
  callees(name, depth?): Promise<CallNode[]>;
  impactAnalysis(nodeId, maxHops?): Promise<ImpactAnalysisResult>;
  ingestFeedback(nodeId, type, nodeLabel?, weight?): Promise<ConfidenceUpdate | null>;
  topByConfidence(label, limit?): Promise<RankedNode[]>;
  close(): Promise<void>;                // 僅 shutdown 用（拆除注意事項）
}
```

預設 `SingleRepoIsolation`。零 HTTP 開銷——直接包住 `GraphConnection` 供同行程消費者使用。
除原始 `query` 外，高階 facade 暴露與 REST/MCP 相同的操作，因此嵌入式宿主應用無需持有
原始 `GraphConnection`。連線為長生命——`init()` 冪等；`close()` 僅供 shutdown。
