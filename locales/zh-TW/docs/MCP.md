---
source: docs/MCP.md
source_version: 0.15.0-beta.1
translation_version: 0.15.0-beta.1
last_synced: 2026-11-04
status: complete
---

# EngramGraph MCP server

> **語言：** [English](../../../docs/MCP.md) · 繁體中文 · [简体中文](../../zh-CN/docs/MCP.md)

EngramGraph 內附一個 [Model Context Protocol](https://modelcontextprotocol.io)
server（stdio 傳輸），讓任何支援 MCP 的程式助理都能把它當成**程式碼 + 知識圖譜記憶**。
它是既有、已測查詢函式之上的薄 adapter——**無 LLM、確定性、免 Docker**。

server 以助理透過 stdio 啟動的本機子行程運行；沒有網路服務、沒有容器、沒有 API key。

## 設定

server 執行檔為 `egr-mcp`（等同 `egr mcp`）。它從 `ENGRAM_DB`
（預設 `./.engram/graph.db`）讀取圖譜資料庫。

### Claude Code

```bash
# 使用已安裝的套件：
claude mcp add egr -- npx -y -p engramgraph egr-mcp

# 或指向本機 checkout 已 build 的 bin：
claude mcp add egr -- node /abs/path/to/EngramGraph/dist/mcp/stdio.js
```

要固定圖譜位置，傳入環境變數：

```bash
claude mcp add egr --env ENGRAM_DB=/abs/path/.engram/graph.db -- npx -y -p engramgraph egr-mcp
```

以 `claude mcp list` 驗證 → `egr … ✓ Connected`。

`-p engramgraph` 指定 `egr-mcp` 這個指令出自哪個套件。請照樣寫：沒有 `-p` 時，若沒裝 egr，npx 會去 npm registry 找名為 `egr-mcp` 的套件，而這個名字不是我們的（誰註冊了它，誰的程式就會在你的機器上執行）。有 `-p` 時，npx 不會把 `egr-mcp` 當成套件名。

一步接上 Claude Code（MCP 註冊、改檔 hook 與 `CLAUDE.md` 區塊，都可用 `--remove` 移除）：`egr setup claude-code`；見 [CLI.md](./CLI.md)。

**Windows（PowerShell，非 WSL）。** 有使用者在 Windows 11 上以全域安裝
（`npm i -g engramgraph`）、透過 `cmd /c` 啟動 bin，實測可連線：

```powershell
claude mcp add egr --scope local -e "ENGRAM_DB=C:\abs\path\.engram\graph.db" -- cmd /c egr-mcp
```

上方 `npx -y -p engramgraph egr-mcp` 的寫法**尚未**在原生 Windows 上驗證。若在那裡連不上，
請改用全域安裝與上面這道指令。

**Windows：`egr-mcp` 執行中升級。** Windows 不會刪除正被執行中行程載入的原生模組，而
`egr-mcp` 會載入 `ryugraph\ryujs.node`。所以在 Claude Code（或任何 MCP 用戶端）開著
`egr-mcp` 的時候執行 `npm i -g engramgraph@<version>`，仍會回報成功，`egr --version`
也會印出新版本，但有兩件事是錯的（macOS 與 Linux 可以刪除開啟中的檔案，所以那裡看不到
這兩個問題）：

1. npm 無法移除舊的套件目錄。它會印出 `npm warn cleanup
   Failed to remove some directories … EPERM … ryujs.node`，並留下一份改名後的副本
   `%APPDATA%\npm\node_modules\.engramgraph-<hash>`。這個名稱**每次升級都相同**
   （npm 由套件路徑算出）。
2. 已經在跑的 `egr-mcp` 會繼續提供**舊**版本，直到它的用戶端重新啟動它。沒有任何東西會告訴你。

該怎麼做：

1. **升級前先關閉 Claude Code（或 MCP 用戶端）**，這樣就不會留下任何 `egr-mcp` 行程。
   殘留的那個會在工作管理員裡顯示為一個 `node.exe`，其命令列結尾是
   `…\node_modules\engramgraph\dist\mcp\stdio.js`。
2. 升級。
3. **每次全域升級之後、下一次升級之前：重新啟動所有 MCP 用戶端，然後刪除所有殘留的
   `%APPDATA%\npm\node_modules\.engramgraph-*` 目錄。** 這不是可做可不做的清理。
   殘留的是舊套件改名後的副本，沒有東西在用它，但舊的 `egr-mcp` 開著的 `ryujs.node`
   還在裡面；而下一次升級一開始，npm 就要把已安裝的套件改名成同一個名稱。殘留還在
   的話，下一次 `npm i -g engramgraph@<version>` 會失敗，報
   `EBUSY: resource busy or locked, copyfile …`，儘管你什麼都沒改。npm 會還原，但還原後
   可能讓套件一半是舊的、一半是新的（JavaScript 檔來自一個版本、`ryujs.node` 來自另一個）；
   有一次同時開著三個 `egr-mcp` 的實測，留下了無法啟動的安裝（`ERR_MODULE_NOT_FOUND`）。
   若刪除被拒絕，表示還有 `egr-mcp` 在執行：先把它關掉。PowerShell 指令：
   `Remove-Item -Recurse -Force "$(npm root -g)\.engramgraph-*"`（`npm root -g` 在自訂 prefix 時也找得到；`doctor` 會印出絕對路徑）。
4. 確認重新啟動的用戶端啟動的是新 server：請助理執行 `doctor` 工具，並讀它的
   **`server`** 欄位。server 會把自己啟動時的版本（`runningVersion`，另有 `egrVersion` 與其
   `initialize` 回應中的 `serverInfo.version`）與「此 server 啟動所在的套件」的
   `package.json` 比對——後者是在你詢問的*當下*才從磁碟讀取的（`installedVersion`），
   由 `status` 說明屬於哪一種情況。全域安裝時，那就是 `npm i -g` 會取代的套件。
   若在自己有 `node_modules/engramgraph` 的專案裡用 `npx -y -p engramgraph egr-mcp`，或用 `npm link`，
   讀的則是那一份，不是全域那份：升級全域套件不會改變這個 server 讀到的任何東西。

   - `"current"`：版本相同。
   - `"stale"`：兩者不同。`message` 會說明，例如 *this MCP server is
     still running version 0.14.0, but version 0.14.1 is installed … restart the
     MCP client (for example Claude Code)*。這是在套件變更（升級或降級）之前就啟動的
     server：重新啟動用戶端。若重啟後仍是 `"stale"`，表示該路徑下的套件沒有重新建置或
     重新安裝（`npm link` 時很常見）。
   - `"unknown"`：讀不到已安裝的版本（`message` 以 `cannot determine` 開頭並說明原因，
     `installedVersion` 為 `null`）。這**不是**通過：請自己拿 `egr --version` 與
     `runningVersion` 比對，前提是用戶端啟動的就是你 `PATH` 上的那個 `egr-mcp`。

   `server.upgradeLeftovers` 列出已安裝套件旁所有的 `.engramgraph-*` 目錄（沒有時為空陣列；找不到已安裝套件或目錄讀不到時也是空陣列，所以空陣列不保證沒有殘留）。
   不是空的時候，不論 `status` 是什麼，`message` 都會多一句：先關閉用戶端、刪除這些目錄、
   然後才再升級——「`"current"` 但有殘留」正是下一次升級會失敗的狀態。在殘留旁邊全新執行
   `npm i -g` 時，`preinstall` 可能印出同樣的建議（只限已沒有 `package.json` 的殘留，且 npm 有顯示腳本輸出時），但 npm 預設隱藏生命週期腳本的輸出，所以
   該看的是 `doctor`。`preinstall` 本身擋不住那次會失敗的升級：npm 在把套件改名到殘留
   目錄上時就已經失敗，新版本的 `preinstall` 根本還沒有機會執行。

   server 絕不會因為沒能去查看就回報 `"current"`。終端機裡的 `egr doctor` 沒有 `server`
   欄位：它每次都是全新的行程，所以永遠就是已安裝的版本。

### Codex / Cursor / Windsurf（及其他 MCP 用戶端）

在用戶端的 MCP 設定中加入一個 stdio server。各用戶端格式略有不同，但
command/args/env 都一樣：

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

## 工具

下表列出全部十六個。**stdio server（`egr-mcp`、`egr mcp`）是唯讀的，只提供其中十三個**：除了 `index_code`、
`index_docs`、`ingest_feedback` 之外的所有工具；這三個會寫入圖，下表標為*僅可寫入模式*。
stdio 的 `tools/list` 不含這三個（0.13.0-beta.4 會列出它們、再在每次呼叫時拒絕）；它們只存在於以可寫入連線建立的
server，例如嵌入式使用的 `createMcpServer(conn)`。原因與各自對應的終端機指令見下方「透過 stdio 不提供的工具」。

| 工具 | 輸入 | 回傳 |
|------|------|------|
| `index_code` *(僅可寫入模式)* | `files: { path, source }[]` | 將原始碼索引進程式碼圖譜（跨檔 `CALLS`）。回傳 files/functions/classes/calls（+ ambiguous/unresolved）計數。 |
| `index_docs` *(僅可寫入模式)* | `docs: { content, fallbackId? }[]` | 將帶 front-matter 的 markdown 索引進知識圖譜。回傳 specs/decisions/impacts/supersedes/relates/decisionRelates 計數，另有 `conflicts`：每個被不只一份文件宣稱的 id，連同保留的那份文件與被擱置的那些文件。 |
| `call_chain` | `symbol`、`direction?`（`callers`\|`callees`\|`both`）、`depth?`、`file?`、`maxTokens?` | 誰呼叫某函式符號 / 被它呼叫。「改 X 會壞掉什麼？」多個函式共用同一個名字時會回答而不是拒答：`definitions` 列出每一個定義（`{ id, file, startLine }`），`mergedDefinitions` 說明答案合併了幾個，所以 `mergedDefinitions > 1` 代表不同函式的呼叫者（與被呼叫者）在同一份清單裡。同一個類別的多載共用一個節點 id，所以會是數個 `id` 相同、`startLine` 不同的項目。`file`（路徑，或剛好對到一個定義所在檔案的尾段）只問該檔案裡的定義，呼叫者與被呼叫者都適用；結果會帶 `file`（儲存時的寫法）與該檔案的 `mergedDefinitions`。`file` 裡沒有這個符號的定義、或尾段對到多個檔案，是錯誤結果（`isError: true`），並列出真正定義它的檔案：**絕不是 `callers: []`**。欄位只增不減：只有一個定義的名字，回傳和以前相同，另加 `definitions`（一筆）與 `mergedDefinitions: 1`。`symbol` 可以寫 `類別.方法`（`::`、`#` 亦可）：只回答那個類別的方法，`requestedSymbol` 是你問的、`symbol` 是方法名稱，答案可能缺定義或缺呼叫時會有 `note`；分不清時（Go、在類別外定義的方法）是錯誤結果。沒有函式叫這個名字、且剛好只有一個名稱字面很接近時，回答那個名稱：`note` 排在最前面，另有 `requestedSymbol`、`symbol` 與 `substituted: true`。這是字面比對，不是拼字檢查：可能是另一個函式（`…_record` → `…_records`），請看 `symbol`。圖裡有的名稱不會出現 `note`、`requestedSymbol`、`substituted`。`maxTokens` 很小時，`requestedSymbol`、`symbol`、`substituted` 保留完整，相近名稱的那句話省略，「可能缺呼叫」的提醒改短。規則見 [CLI.md](./CLI.md)。 |
| `impact_analysis` | `nodeId`、`maxHops?`、`maxTokens?` | 某 spec 影響鏈中的決策（`IMPACTS` + 多跳 `SUPERSEDES`）。只接受 spec 的 id：圖裡沒有的 id 是錯誤，別種節點的 id 也是（錯誤訊息會說是哪一類）。 |
| `ingest_feedback` *(僅可寫入模式)* | `nodeId`、`type`、`nodeLabel?`（`Function`\|`Spec`\|`Decision`\|`Doc`）、`weight?`、`source?` | 依回饋事件（`test_fail`/`test_pass`/`human_fix`）演化節點的 SAGE 信心度。同一個來源在一個節點上淨加最多 0.25；有加分被擋下時結果帶 `blocked` 與 `blockedReason`。沒寫 `source` 的回報算同一個來源，與命令列、REST 共用。名稱不驗證。 |
| `implementers` | `specId`、`maxTokens?` | 宣告 `// implements <specId>` 的檔案及其定義的函式。「哪些程式碼實作了這個 spec？」讀取 `IMPLEMENTS(Module→Spec)` + `DEFINES`。沒有任何節點用的 id 回 `origin: null`；別種節點的 id（例如決策）是錯誤，訊息會說是哪一類。 |
| `implemented_specs` | `moduleId`、`maxTokens?` | 一個檔案宣告自己實作了哪些 spec。「這段程式碼受哪個 spec 規範？」`moduleId` 是該檔案被索引時的路徑。讀取 `IMPLEMENTS(Module→Spec)`。 |
| `related` | `seedId`、`depth?`、`limit?`、`maxTokens?` | 跨所有邊型（橫跨 `Function`/`Spec`/`Module`/`Decision`）列出與種子 id 最有關的節點：在 `depth` 層連結內（預設 2）從種子出發跑 seeded PageRank，再把每個節點的分數除以它在整張圖上連到的節點數，所以種子直接連到的東西排在到處被用到的東西前面。`rank` 只能在同一個答案內比較。「有什麼跟 X 相關？」耗時隨種子在 `depth` 層內的連結數增加。 |
| `explore` | `topic`、`path?`、`limit?`、`maxChars?`、`includeTests?` | **還沒有符號名稱時（X 怎麼運作／Y 在哪裡處理），先於 grep 呼叫它**（XSPEC-531）：輸入白話主題（幾個字詞，不是精確名稱），一次回傳名稱或檔案路徑相符的符號、它們呼叫與被呼叫的函式（以相符處為起點的 seeded PageRank 排序）、這些符號之間的呼叫路徑（`callPaths`，`A → B → C`），每個符號的原始碼（`snippet`），以及最相關的幾個符號「改了它會影響誰」（`impact`）。不使用模型。`path` 把搜尋限制在某個目錄或檔案之下，路徑相對於 `egr index` 所給的目錄（與回答中顯示的檔案路徑同一種形式）；`limit`（預設 12、最大 50：更大的值會被降到 50，不是錯誤）是列出的符號數。**`maxChars`（預設 6000、下限 400、上限 200000：超出範圍的值會被夾住，不是錯誤，回傳的 `maxChars` 寫明實際用了多少）限制整份回答的長度**；放不下時，先縮短 `impact` 清單、並從最不相關的符號開始拿掉原始碼，再拿掉符號，並由 `notExpanded` 列出被拿掉的內容（`symbols`、`snippets`、`impact`，以及經 `IMPORTS` 相鄰的 `files`，各附 `…Total`），同時 `truncated` 為 `true`：絕不靜默截斷。沒有 `snippet` 的符號會有 `snippetNote`（檔案位置未知、已移動，或索引之後已被修改）。`status: "no-match"` 表示沒有任何符號或檔案路徑含這些字詞，這不等於程式碼不存在；主題含中文、日文或韓文字元時，`message` 還會說程式碼裡的名稱多半是英文，請改用英文關鍵字再查（連續的這類字元仍算一個字詞，只在與拉丁字母或數字相接處切開，所以 `解析parseInvoice流程` 會以 `解析`、`parse`、`invoice`、`流程` 搜尋）。**`impact`：改了一個符號會影響誰**（dev-platform #266）。列出的符號裡，前五個既不是測試程式碼、也不帶 `noise` 的會有 `impact`，查法與 `call_chain` 相同：`{ "callers": ["ServeHTTP (gin.go:21)"], "callersTotal": 1, "tests": ["TestEngineServeRunsMiddleware (gin_test.go:9)", ...], "testsTotal": 3, "fullList": "call_chain {...}" }`。`callers` 是直接呼叫該符號、且不是測試程式碼的函式；`tests` 是測試檔裡走得到它的函式，最多往外 3 層呼叫，自己直接呼叫它的排前面（測試會經過的輔助函式也會列出）。每一筆寫成 `name (file:line)`，`line` 是定義開始的行號。清單最多 5 筆，版面不夠時更少；`callersTotal` 與 `testsTotal` 是完整數量，`fullList`（只有清單被截短時才有）是能拿到完整清單的 `call_chain` 呼叫，帶 `direction: "callers"` 與 `depth: 3`。`impact` 最多佔用 `maxChars` 在不含原始碼的回答之後剩下版面的 40%，其餘留給原始碼；放不下的符號不會有 `impact`，並由 `notExpanded.impact`（附 `impactTotal`；名稱有列出時另附 `impactFullList`，即以該符號名稱呼叫 `call_chain` 的寫法）列出，同時 `truncated` 為 `true`。**不論有沒有設 `includeTests`，`impact` 裡的測試都會列出**：那個參數只決定測試程式碼要不要當成符號列出。`callers: []` 是呼叫關係邊的說法，不是「沒有人呼叫」的證明：經由介面、當參數傳入的回呼函式或反射的呼叫沒有邊。JavaScript 與 TypeScript 的測試檔（`test/`、`tests/`、`__tests__/`、`*.test.*`、`*.spec.*` 等，只有測試檔）裡，`it`、`test`、`describe` 與它們的 hook 的回呼是圖裡的函式（名稱 `it: <標題>`、`describe: <標題>`），所以 `it("...", () => { ... })` 裡的呼叫有呼叫者；舊版 egr 建的圖，重新索引檔案後才有。**預設不列出測試程式碼**（`*_test.go`、`*.test.*`、`*.spec.*`、`test/`、`tests/`、`__tests__/`、`__test__/`、`testdata/`）：測試會重複它所測功能的字詞，因此分數高過程式碼、佔掉版面（在 gin 的重放裡，列出的 12 個符號有 7 個是測試函式）。它們既不當起點、也不納入呼叫鄰域，`testsLeftOut` 會算出被略過的數量；`includeTests: true` 則把它們當一般程式碼列出。名稱過於泛用的函式（`has`、`get`、`set`、`save`、`error`、`config`、`init`、`new` ⋯⋯）與建置／工具設定檔中的函式（`vite.config.*`、`*.config.*`、`scripts/`）會被排在後面並帶 `noise`（`generic-name` 或 `build-tooling`）：它們被到處呼叫，隨機漫步的權重會堆到它們身上（在 excalidraw 的重放裡，`has`、`save`、`error`、`config` 都被列了出來）。minified（壓縮過的程式碼）檔 `*.min.*`（`noise` 是 `minified-file`）裡的函式或類別，以及名稱只有一個字元的（`single-char-name`）也照樣降，除非主題本身就是那個檔或那個名稱（見 [CLI.md](./CLI.md)）。它們的排名降為原本的十分之一，版面還有空間時仍會列出；泛用名稱的檔案路徑若含主題的字詞、或主題本身就是關於建置，這條規則就不套用。測試路徑的完整規則與泛用名稱的完整清單在程式碼裡（`src/code-graph/explore.ts` 的 `isTestPath` 與 `GENERIC_NAMES`），它們可能比你預期的抓得更多：`start`、`run`、`open` 在泛用名稱清單上，`testdata/` 目錄算測試程式碼，所以預期的符號沒出現時，先看 `testsLeftOut` 與 `noise`。`note` 是一句讀法說明：每個 `snippet` 是該檔案從那一行開始的原文（最多 40 行、到下一個定義為止），不是整個檔案，其餘要開檔案看；沒有顯示的內容由 `notExpanded` 列名。`next` 列出可接著用的點查詢（`call_chain`），絕不從測試程式碼或 `noise` 起算。主題沒有可搜尋的字詞、或圖中沒有任何程式碼，會回傳錯誤結果。唯讀：只做 `MATCH` 查詢與讀原始碼，所以 stdio server 提供它。原始碼是依 parse-health manifest 記錄的檔案讀取，所以只經 `index_code` 填入的圖沒有原始碼可顯示。見 [CLI.md](./CLI.md)。 |
| `blindspots` | `maxTokens?` | 解析不完全或失敗的檔案（來自 parse-health manifest）——圖可能缺少節點／邊的地方。當查詢回報 `indexHealth.possiblyIncomplete` 時用它查出**缺的是什麼**。`manifestPresent` 用來區分「沒有問題」與「從未量測過」。`skippedLanguages` 列出整個語言的檔案都不在圖譜裡的語言，原因是建立索引的那台機器沒有該語言的文法（`label`、`files`、`package`、`reason`、`fix`）；這些檔案既不算 `partial` 也不算 `failed`。`maxTokens` 小到放不下這些細節時，它們只會被點名，放在 `missingLanguages`（見下方 `maxTokens` 與 `budget`）。`notIndexed` 按類型列出索引看到、但沒有支援語言涵蓋而沒讀的非二進位檔：`files`、`extensions`，以及 `unknownRoots`，即由沒記這份資料的 egr 建索引的資料夾（不知道，不是 0）。`indexVersions` 列出各建索引資料夾在建索引時的提交、分支與有沒有未提交的修改，或沒有的原因。`maxTokens` 放不下這些細節時，`notIndexed` 只剩 `files` 與 `rootsUnknown`（這種資料夾的個數），`indexVersions` 不附；最小的回應兩者都沒有。 |
| `signatures` | — | 同一批檔案改以**根本原因**分組而非逐一列出——把「584 個檔案」變成「1 個問題」。當 `blindspots` 回傳很長的清單時使用。分組是空的，只代表讀過的檔案沒有可分組的東西：有 `skippedLanguages` 時，它點名檔案不在圖譜裡的語言（與 `blindspots` 相同）。 |
| `doctor` | — | 哪些語言可用、不可用的原因、`problems`（要處理的事：這裡載入不了的語言與它的 `fix`，以及它讓圖譜漏掉的檔案；沒事時為空）、這台機器上有哪些是自行編譯的、哪些指令需要網路。另有 `notIndexed`（同 `blindspots`；有 egr 沒讀的檔案、或有資料夾不知道數量時才附）與 `indexVersions`（同 `blindspots`；圖譜有索引紀錄時才附）。另有 `server: { runningVersion, installedVersion, status: "current" \| "stale" \| "unknown", message, upgradeLeftovers }`：這個執行中的 server 是否就是現在磁碟上已安裝的版本（升級之前就啟動的 server 是 `"stale"`；見*Windows：`egr-mcp` 執行中升級*）。**不開啟圖**，所以在「索引本身壞掉」時仍然回答得出來。 |
| `cochange` | `file`、`repo?`、`commits?`、`maxFilesPerCommit?`、`limit?` | 從**本機 git 歷史**找出與 `file` 出現在同一批提交裡的檔案，次數多的在前（XSPEC-514 R2）：「這個檔案以前通常還會一起改哪些檔案？」讀的是 `git`，不是圖。`commits`（預設 200）是看該檔最近幾個非合併提交；改動超過 `maxFilesPerCommit`（預設 30）個檔案的提交會被略過，答案會寫明用了幾個、略過幾個。不算合併提交，**不追重新命名**。`file` 相對於 `repo`（git 工作樹內的一個目錄；預設為 server 的工作目錄）或用絕對路徑；結果是相對於 repo 根目錄的路徑。`existsAtHead` 表示每個路徑是否還在 `HEAD` 的樹裡（被刪掉的檔案與重新命名前的舊路徑為 `false`；`null` = git 讀不出樹，無法判定；絕不因此過濾檔案）。結果為 `{ status: "ok", file, commitsExamined, commitsUsed, commitsSkippedLarge, commitsSkippedShallowBoundary, shallow, totalFiles, cochanged: [{ file, count, existsAtHead }], … }`。無法回答時（不在 git 工作樹內、沒有提交碰過該檔、git 失敗或逾時、每個提交都被略過）結果是錯誤（`isError: true`），文字帶有 `status: "undetermined"`、原因與「無法判定 (cannot determine)」：**絕不回空清單**。見 [CLI.md](./CLI.md)。 |
| `page_refs` | `file`、`maxTokens?` | 哪些頁面（`.aspx`、`.ascx`、`.master`、`.cshtml`、`.html`、`.htm`）用 `<script src>` 或 `<link href>` 引用這支 script 或樣式表，查詢時才從磁碟讀。兩個分開的清單：`resolved`（網址對得到這個檔）與 `nameOnly`（網址有一部分執行時才知道，只有檔名相同）。頁面上層多個資料夾都有同一個 `/` 路徑，或這樣的 `~/` 路徑而沒有標示應用程式根目錄時，也列在 `nameOnly` 並附 `reason`。`note` 寫明查不到什麼（打包設定、程式加上的 script）：清單是空的不代表沒有人用。頁面讀不到時 `status: "incomplete"` 並列在 `unreadable`。內容與 `egr page-refs` 相同（見 [CLI.md](./CLI.md)）。 |
| `lint` | `dir`、`exclude?: string[]` | 檢查 `dir` 底下規格／決策 Markdown 文件的取代關係有沒有自相矛盾（DEC-140）：`superseded-without-declaration`（狀態寫 Superseded 或 Replaced，卻沒有任何文件在 front matter 宣告 `supersedes: <它的 id>`）與 `live-cites-superseded`（狀態有效的文件仍透過 `IMPACTS` 或 `DECISION_RELATES` 引用已被取代的決策）。讀的是 `egr index <dir> --docs` 會讀的那批文件，**絕不開圖**；不用模型、不寫入。狀態是 front matter 的 `status`，沒有時讀第一個 `## ` 之前的第一行狀態行（例如 `> **狀態**: Draft`，或表格列 `| 狀態 | Draft |`／`| **狀態** | Draft |`）；每筆發現寫明是哪一個（`statusSource`）。每份文件都判得出時，即使有發現也是一般結果。沒有狀態的文件**不判、也不算通過**：計入 `undeterminable`（無法判定）；只要有任何一份判不出、或根本沒有規格／決策文件，結果就是**錯誤結果**（`isError: true`，文字是報告加上「無法判定」那句），不論有沒有發現，與 `cochange` 相同；絕不是乾淨的答案。結果為 `{ status: "findings" \| "undetermined" \| "clean", scanned, supersededStatuses, findings: [{ rule, file, id, status, statusSource, reason, cites?, edge?, supersededBecause? }], counts, undeterminable: { count, files } }`。`exclude` 與 `egr index --exclude` 用同樣的 glob。`dir` 讀不到或不是目錄時結果是沒有報告的錯誤。見 [CLI.md](./CLI.md)。 |
| `refs_check` | `paths: string[]` | 檢查 Markdown 檔案／目錄中（反引號包住的）檔案路徑與符號引用，對照圖與 `git` 是否仍然正確。每個引用回報 `present`（仍存在）｜`moved`（附新位置）｜`missing`（找不到）｜`unresolvable`（資訊不足，例如引用的是這個圖沒有索引的另一個 repo——絕不回報成 `missing`）。唯讀，不會修改圖或被檢查的檔案。抽取規則見 [CLI.md](./CLI.md)。 |

每個工具都回傳一個 JSON 文字內容區塊；失敗時回傳 `error: <message>` 並帶 `isError: true`。

**`maxTokens` 與 `budget`：回傳清單的答案有大小上限**（DEC-146，預計 0.18）。`call_chain`、`impact_analysis`、`related`、`implementers`、`implemented_specs`、`blindspots` 與 `page_refs` 可帶選填的 `maxTokens`。沒帶時答案多長由圖決定：在一張多 repo 的圖上，被呼叫最多的函式中有五個，深度 3 的 `call_chain` 回了 63,000 到 600,000 個 token；用戶端嫌太長會自己截斷或存成檔案，EGR 並不知道，被截斷的答案讀起來就像完整的答案。帶了 `maxTokens`，**整份答案的文字**（外框與 `budget` 都算在內）不會超過上限，token 以字元數 ÷ 4 估算（只是估計，沒有用 tokenizer：和你自己算的數字可能差幾個百分點）；小於 100 的值會被提高到 100，不會被拒絕。順序是固定的。同一份清單裡，只有 id 相同且行號相同的項目才算一筆（同一行開頭的兩個函式是兩筆）。項目依工具原本的排序消耗（`call_chain`：檔案、名稱、行號、id，呼叫者在被呼叫者之前），**但 `call_chain` 帶 `maxTokens` 時改為近的先**：距離 1 次呼叫的項目在距離 2 次的之前，依此類推，呼叫者與被呼叫者合併比較，同一距離內才用上述順序；沒帶 `maxTokens` 時順序和以前完全一樣。全部都放得下時什麼都不裁。放不下時，放不下完整項目的那些以一個短字串給在 `<清單>Locators`（`callersLocators`、`calleesLocators`、`decisionsLocators`、`nodesLocators`、`modulesLocators`、`specsLocators`、`blindspotsLocators`、`resolvedLocators`、`nameOnlyLocators`）：圖裡有檔案與行號時是 `"<檔案>:<行號>"`，只有檔案時（模組、盲區）是 `"<檔案>"`，兩者都沒有時（決策、規格、related 節點）是 id。位置字串只有完整項目的一小部分，所以上限這樣用：先取「其餘所有項目的位置字串仍能放進同一個上限」之下最多的完整項目；只有連所有的位置字串都放不下時，完整項目最多用上限的 75%，其餘給位置字串，再多的只計數。**這七個工具的每一個答案都帶 `budget: { truncated, kept, locatorsOnly, dropped }`，有沒有 `maxTokens` 都一樣**：`truncated: false` 是完整的清單，`true` 表示不完整（`kept` 筆完整、`locatorsOnly` 筆只有位置、`dropped` 筆沒有顯示；三者相加等於「同 id 同行號只算一次」之後的項目數）。需要刪減時，清單周圍的欄位最多用掉上限的四分之一。很多函式同名時，`call_chain` 的 `definitions` 本身就會吃掉整個上限，所以改成 `definitionsLocators`（最多 20 個位置，`"<檔案>:<行號>"`，用來挑 `file`）與 `definitionsNotShown`（還有幾個沒列）；這樣還是太大，就只留下辨識這次查詢的欄位與索引健康旗標（`possiblyIncomplete`、`unavailable`、`staleFiles`）。名稱只有一個定義時，只要上限很緊也會發生，所以有限額的答案裡，即使只有一個定義，`definitions` 也可能不見。這樣還是太大，留下的是辨識這次查詢的欄位與索引健康旗標（`possiblyIncomplete`、`unavailable`、`staleFiles`）；連這個也放不下時（上限最小是 100 個 token），`call_chain`、`implementers`、`implemented_specs` 留下更小的框架：`indexHealth` 只剩 `possiblyIncomplete` 與 `missingLanguagesNear` 的前幾個名稱（`missingLanguagesNearNotShown` 計其餘），查詢則縮成被問的符號、spec 或檔案，並截短。一個例外：`call_chain` 回答的名稱和你問的不同時（`類別.方法` 或相近名稱），`requestedSymbol` 與 `symbol` 保留完整，另有 `substituted`，或一句簡短的 `note` 提醒可能缺呼叫；放不下時先省略語言名稱，只有兩個名稱本身太長才截短（`maxTokens: 100` 時，兩個名稱合計的上限約在 75 到 175 個字元之間，看還要附哪些說明）。第一個框架放得下的上限，仍然得到那個框架。以上每一種情況下，即使每一筆都完整，`truncated` 也是 `true`，而且**`truncated: true` 同時 `locatorsOnly: 0`、`dropped: 0`，不代表「沒有缺東西」**：項目都在，但它們周圍的欄位（`title`、`indexHealth` 的細節、`definitions`）被拿掉了。`budget.frameCut: true` 就是在說這件事；只有清單周圍的欄位被拿掉時它才會出現在 `budget`（較小、但欄位和完整框架一樣的框架不算被刪減），所以沒有它的答案，框架是完整的。上限小到連最小的框架都放不下，就只回 `{ budget }`，並帶 `frameCut: true`：`kept: 0`、數量在 `dropped`，那是答案，不是錯誤；那裡的 `dropped: 0` 只表示清單本來就是空的。`blindspots` 是框架最要緊的工具：它的 `skippedLanguages`（套件、原因、修法）是不帶上限的答案才有的細節，所以連帶著它的框架也放不下時，改成 `missingLanguages`，列出不在圖譜裡的語言名稱（最多 4 個，每個截成 16 個字元；`missingLanguagesNotShown` 說有幾個沒列），並帶 `frameCut: true`。要看細節就不帶 `maxTokens` 呼叫。**`related` 回的是 `{ seedId, nodes, budget }`**，以前回的是單純的節點陣列（要在節點旁放欄位就需要物件）；排名相同的節點現在依 id 排序，所以「前 N 個」每次呼叫都是同樣的 N 個。

**程式碼查詢上的 `indexHealth`。** `call_chain`、`implementers`、`implemented_specs` 與 `explore` 在答案背後的圖譜有話要說時，
會加上 `indexHealth` 欄位，沒有就不加（解析乾淨、是最新的、沒有沒讀的頁面／樣板／樣式／SQL 檔、而且位在建索引時那個提交的圖譜不會多出這個欄位）：答案靠近解析不完全或失敗的檔案時，是
`possiblyIncomplete`（加 `blindspots`）；已索引的檔案**比索引新**或已從磁碟消失、使答案可能描述的是它們的舊內容時，是
`staleFiles`（加 `staleSample`，最多 20 個名稱）。`staleFiles` 算的是整張圖譜，不只這個答案；它看不到索引之後才建立的檔案。`indexHealth` 現在也可能出現在解析乾淨的圖譜上，所以判斷完整性要看 `possiblyIncomplete`，不要看 `indexHealth` 在不在。`lastIndexAttempts` 列出上一次 `egr index` 執行失敗、或只寫了開始而沒有結束的根目錄（每筆有 `root`、`outcome`（`"failed"` 或 `"interrupted"`）、`startedAt` 與 `fix`；`failed` 另有 `finishedAt` 與 `error`，`interrupted` 兩者都沒有）；它只陳述這個事實與該跑的指令，不說圖譜過舊。上一次成功的圖譜不會多出任何東西，所以沒有它不能證明那次執行成功。`skippedLanguages` 列出檔案不在圖譜裡的語言，原因是建立索引的那台機器沒有該語言的文法（每個語言一筆：`language`、`label`、`files`），算的是整張圖譜，`skippedLanguagesFix` 說明該怎麼做；套件與原因在 `blindspots` 與 `doctor` 裡。答案落在有這類檔案的目錄裡或其底下時，`possiblyIncomplete` 是 `true`，且 `missingLanguagesNear` 點名這些語言（`blindspots` 與 `blindspotsTotal` 仍只講解析失敗）。
請跑 `egr index <dir> --incremental`，或在終端機讓 `egr watch <dir>` 一直執行（它在每次變動後重跑那個索引，並且與這個 server 並存：
圖譜只在索引執行進行中才被持有）。見 [CLI.md](./CLI.md) 的 `watch`。

索引沒讀到頁面、樣板、樣式或 SQL 檔（沒有支援語言涵蓋）時，會有 `indexHealth.notIndexed`：整張圖譜按副檔名計的數量。答案沒有看過那些檔案，而程式可能從那裡被使用；它不代表這個答案一定受影響，所以不會設 `possiblyIncomplete`。文件、資料檔、圖片不會讓它出現；`blindspots` 列出全部類型。

只有當某個建索引的資料夾現在位在和索引時不同的提交時，才會有 `indexHealth.indexedElsewhere`（`indexed` 與 `current`，各有 `commit`、`branch`，多個資料夾時另有 `root`）：答案說的是索引時的那個提交，先跑 `egr index <dir> --incremental`。`maxTokens` 太小放不下細節時會是 `indexedAtAnotherCommit: true`。`doctor` 與 `blindspots` 一律顯示索引的版本（`indexVersions`）。

有兩種失敗是「答案」而不是當機，而且都不會被當成空結果回傳：

- **圖裡沒有這個名字。** 對圖裡沒有的函式呼叫 `call_chain`、對沒見過的 spec id 呼叫 `impact_analysis`，
  回傳錯誤（`no function named "X" is in the graph — this is not the same as "nothing calls it"`），
  有相近名稱時一併列出。在圖裡但沒有呼叫者的函式，回傳 `callers: []` 並帶 `symbolFound: true`。
  兩種寫法例外，沒有函式剛好叫這個名字也會回答：`類別.方法`，以及長的相近名稱（見上方 `call_chain`）。
  `substituted: true` 時，`symbolFound` 與空的 `callers` 說的是 `symbol`，不是 `requestedSymbol`。
- **`file` 指到的檔案沒有這個符號的定義。** 帶 `file` 的 `call_chain`，若該檔案沒有定義這個符號，回傳錯誤
  （`"X" has no definition in "path" — this is not the same as "nothing calls it"; it is defined in: …`），
  不是 `callers: []`。
- **另一個行程正在寫圖。** 查詢會重試約 5 秒（可用 `ENGRAM_LOCK_WAIT_MS` 調整），然後回傳
  `the graph … is being written by another process … This is not an empty result`。

### 透過 stdio 不提供的工具，以及原因

stdio server 只在**一次查詢的期間**把圖**唯讀**開啟，查完就關。這個引擎是單一寫入者，而 server 是
長生命的——它跟你的編輯器開多久就活多久。如果它握有寫入控制代碼，你在終端機同時執行的任何 `egr`
指令都會跟它搶，而這個引擎上兩個寫入者不是單純拒絕輸的那個，是**把資料庫毀掉**。如果它在查詢之間握著
唯讀控制代碼，一樣會擋住那些指令：引擎在開檔時就上鎖，任何平台都一樣。（0.12.0 就是這樣；在
Windows 11 上，編輯器開著的整段時間裡 `egr index`、`egr feedback`、`egr god-nodes`、`egr related`
都會失敗。）

所以 server 在查詢之間什麼都不握——每次工具呼叫付出一次開與關（小圖約 20 ms），終端機指令只會碰到
「此刻正在跑」的那一次查詢；同時重疊的工具呼叫共用同一次開啟。所以有三個工具在這裡無法運作，因此**不提供**：
`tools/list` 不含它們（用名稱硬呼叫會得到「not found」），而 server 在用戶端連線時送出的 `instructions`
會指名各自該改跑哪個指令——那個指令在 server 執行時就能用：

| 工具 | 改跑 |
|------|------|
| `index_code` | `egr index <dir>` |
| `index_docs` | `egr index <dir> --docs` |
| `ingest_feedback` | `egr feedback <type> <node-id>` |

server 會在下一次查詢時看到結果——不需要重新啟動。在第一次 `egr index` 之前就啟動的 server，每次查詢都會回答
「No graph at …」，圖一出現就開始正常運作。

### 先用哪個工具，以及預先載入 `explore`

每個 server（唯讀或可寫入）在用戶端連線時都會送出一段 `instructions`。除了唯讀 server 不提供的那幾個工具所對應的終端機指令（見上），它還帶有一張簡短的對照表，從問題類型指向該先用的工具：X 怎麼運作／Y 在哪裡處理 → `explore`；誰呼叫它／改了它會壞什麼 → `call_chain`；這段程式碼受哪份規格約束 → `implemented_specs`；文件與程式碼是否還同步 → `refs_check`。因為索引是某個時間點的快照，它也指名兩個「這個答案可不可信」的自查工具：`doctor`（索引在不在、是不是最新）與 `blindspots`（哪些檔案沒有完整解析）。工具自己的描述只有在用戶端考慮該工具時才會被讀；這段文字則在一開始就讀一次。

Claude Code 另外會延後載入 MCP 工具定義：助理搜尋某個工具時才取回它的定義，不搜尋的助理永遠看不到它。工具可以用 `_meta` 鍵 `anthropic/alwaysLoad` 要求從第一輪就載入（不認得這個鍵的用戶端會直接忽略它）。**從 0.17 起，`explore` 預設就提出這個要求**（0.17 之前不會），可用 `ENGRAM_MCP_ALWAYS_LOAD=none` 關閉（見下方「怎麼關掉」）。

**為什麼預設開啟。** 量測條件：Claude Code 2.1.330、claude-opus-5-5，在 excalidraw 上問兩題「X 怎麼運作」，每題 4 次（每種設定共 8 次）：`explore` 被延後載入（舊預設）時，**8 次裡有 0 次呼叫 `explore`**，助理照樣讀檔、用 grep，好像沒有 EGR；`explore` 從第一輪就載入時，**8 次全部呼叫，各呼叫一次**。每次作答的花費和完全不接 EGR 差不多（一題 0.71 對 0.72 美元，另一題 0.42 對 0.43）；和延後載入的設定（0.61 與 0.40 美元）相比，每次作答多 0.10 美元（約 16%）與 0.02 美元（約 5%），那是定義每次都在上下文裡的代價。**這份證據的限制：** 一個專案、兩題、一種作答模型、一個 Claude Code 版本；不論有沒有接 EGR，每種設定都把兩題答全了（9 分滿分拿 9、8 分滿分拿 8），所以它只證明「助理看得到 `explore` 時會用它」，**沒有**證明答案因此更好。更早、中止的那批在 Claude Code 2.1.329 上，有一次載入設定下沒有呼叫 `explore`，所以 8 次全中不保證每個問題、每個用戶端版本都會用。之後在 gin 上補測（Claude Code 2.1.332、claude-opus-5-5，兩題較簡單的題目，每種設定每題 4 次），**兩種設定都是 0 次呼叫 `explore`**：助理直接讀檔作答，兩種設定的分數相同或只差 1 分。所以助理不查圖也答得出來的問題，預先載入不會讓它去用 `explore`。這項量測記在維護者的規劃筆記裡，不是本 repo 的測試。

**代價。** `explore` 的定義（描述與參數，約 3,200 字元）會被載入**每一次**連著這個 server 的對話，不論這個問題需不需要它，包括完全不碰程式碼的對話。其他工具仍然延後載入，只有 `explore` 提出要求。

**怎麼關掉。** 在用戶端啟動 `egr-mcp` 的環境中設定 `ENGRAM_MCP_ALWAYS_LOAD=none`：

```bash
claude mcp add egr --env ENGRAM_MCP_ALWAYS_LOAD=none -- npx -y -p engramgraph egr-mcp
```

關掉的代價：助理要自己想到去搜尋，才看得到 `explore`；在上面的量測裡，它沒有想到。這個變數是以逗號分隔的工具名稱清單（不分大小寫）；**沒設定時清單是 `explore`，一旦設定就取代這份清單**。所以 `none`、空值、或任何不含 `explore` 的清單，都讓 `explore` 維持延後載入；清單裡有 `explore`（`ENGRAM_MCP_ALWAYS_LOAD=explore`，也就是 0.17 之前開啟它的寫法，仍然有效）則維持載入。目前只認得 `explore`，寫其他工具名稱沒有作用。它在 server 啟動時讀取，所以改了之後要重啟用戶端。

### 工具標註（DEC-115 L2）

每個工具都宣告了 MCP 規格的 `readOnlyHint`／`destructiveHint`／`idempotentHint`／
`openWorldHint`——這些是提示，不是保證，但完全不宣告就等於什麼線索都沒給用戶端。
每一格的值都是**讀過該工具的實作**才定的，不是照名字猜的：`related` 讀起來像查詢，
但到 0.19.0 為止會寫入圖（它透過 ALGO 擴充排名）；現在只讀。

| 工具 | readOnly | destructive | idempotent | openWorld |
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

全部都不連網（`openWorldHint: false`）——圖、檔案系統與 `git` 都是本機的。`cochange` 是唯讀的，因為它只執行 `git rev-parse` 與 `git log`（帶 `GIT_OPTIONAL_LOCKS=0`），什麼都不寫；`lint` 是唯讀的，因為它只走訪一個目錄並在記憶體內解析其中的 Markdown；兩者都是讀實作確認的，不是從名字推的。
只有 `ingest_feedback` 不是冪等的：它套用的是信心度的**增量**，同一組參數呼叫兩次
會改變分數兩次，不是一次。

## 助理流程範例

1. **索引** repo：在終端機執行 `egr index ./src --docs`（以可寫入模式嵌入的 server 也可改由 `index_code`、
   `index_docs` 餵入；stdio server 不提供它們）。
2. **問「誰呼叫 `execute`？」** → 以 `{ symbol: "execute", direction: "callers", depth: 2 }`
   呼叫 `call_chain`，回傳呼叫者。
3. **問「SPEC-001 背後有哪些決策？」** → 以 `{ nodeId: "SPEC-001" }` 呼叫
   `impact_analysis`，回傳如 `[ADR-001, ADR-002]`。
4. **記錄結果**：某函式測試失敗後，在終端機執行
   `egr feedback test_fail <node-id>`（或在可寫入的 server 上以 `{ nodeId, type: "test_fail" }` 呼叫
   `ingest_feedback`）降低該節點信心度，使下次的排名查詢優先浮現被更多次強化的節點。

## 備註

- 連線是**長生命**；EngramGraph 不會每次呼叫就關閉它（kuzu + tree-sitter 拆除注意事項——見
  [CONTRIBUTING.md](../CONTRIBUTING.md)）。
- 圖譜與 `egr` CLI 及 REST server 共用：用任一模式索引一次，從另一個查詢。
- 信心度語意（`STEP` 0.25、下限 0.1）與完整 DDL 見 [API.md](./API.md)。
