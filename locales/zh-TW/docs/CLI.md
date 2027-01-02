---
source: docs/CLI.md
source_version: 0.3.0
translation_version: 0.3.0
last_synced: 2026-07-15
status: complete
---

# EngramGraph CLI

> **語言：** [English](../../../docs/CLI.md) · 繁體中文 · [简体中文](../../zh-CN/docs/CLI.md)

`egr` CLI 會把一個 repo 索引進圖譜，並可從 shell 或 CI 查詢它。它是 library 與
MCP server 共用的同一批已測函式之上的薄層——無 LLM、確定性。

```
egr <command> [args] [options]
```

## 圖譜資料庫位置

每個命令都讀寫同一個 Kuzu 資料庫，路徑依以下優先序解析：

1. 環境變數 `ENGRAM_DB`（完整路徑，最高），否則
2. `--graph <name>` → `./.engram/<name>.db`，否則
3. `--isolation git-branch`（或環境變數 `ENGRAM_ISOLATION=git-branch`）→ 每分支一個
   `<git-common-dir>/engram/<branch>.db`，否則
4. 預設單一 `./.engram/graph.db`。

目錄會在需要時建立，且每次開啟都會確保 schema 存在（冪等），因此首次 `index` 也能在空 repo 上運作。
見下方[分支 / 專案隔離](#分支--專案隔離)。

**Windows：路徑含非英文字元。** 在專案自己的資料夾裡執行 egr，預設的資料庫就開得起
來，條件是專案資料夾和上層資料夾的名稱，都用 Windows「非 Unicode 程式的語言」（系統
地區設定）裡有的字：例如繁體中文 Windows 上的繁體中文資料夾。MCP server 看的是啟動它
的資料夾。有兩種情況，這個版本可能開不了：名稱裡有那個語言沒有的字（例如英文 Windows
上的中文資料夾）；或是從外面的資料夾開圖譜（例如 `ENGRAM_DB` 指向中文資料夾裡的檔案，
你卻在別處執行 egr），從那裡算起的路徑仍含 ASCII 以外的字元。
這時用 `ENGRAM_DB` 把資料庫放到只含英文字元的路徑：

```powershell
$env:ENGRAM_DB = "C:\egr\my-project\graph.db"
egr index .
```

每個專案用一個路徑。上面這個變數只在那個 PowerShell 視窗裡有效，開新視窗要再設
一次。MCP server 讀的是它自己的環境變數，要在 AI 助理的設定裡給。這種資料庫開不
起來時，egr 會在引擎自己的訊息後面印出這段建議。第二種情況，不論資料庫開不開得起來，
`egr doctor` 都會列出（`graph-path-non-ascii`）；第一種它不檢查。

## 全域選項

| 選項 | 說明 |
|------|------|
| `--json` | 輸出原始 JSON，而非人類可讀摘要 |
| `--graph <name>` | 使用 `./.engram/<name>.db`——顯式命名的專案圖譜 |
| `--isolation <mode>` | `single`（預設）或 `git-branch`（每分支一張圖）|
| `-h`、`--help` | 顯示用法 |
| `-v`、`--version` | 顯示套件版本 |

## 命令

### `index <dir> [--docs] [--clean [--allow-downgrade]] [--scip <path>] [--incremental [--changed-from <git-ref>]]`

遞迴將 `<dir>` 下的原始碼索引進**程式碼圖譜**（tree-sitter → `Function` / `Class` /
`Module` 節點 + 跨檔 `CALLS`）。加上 `--docs` 時，也會把 `*.md` 索引進**知識圖譜**
（front-matter → `Spec` / `Decision` + `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES`；只有 `supersedes` 欄位會建立 `SUPERSEDES` 邊）。

- 程式碼副檔名：`.ts .tsx .js .jsx .mts .cts .mjs .cjs .cs .py .go .java
  .kt .kts .rs .cpp .cc .cxx .hpp .h .hh .rb .php .dart`（排除 `.d.ts`）。
- 略過的目錄：`node_modules`、`dist`、`.engram`、`.git`、`coverage`、`bin`、
  `obj`、`__pycache__`、`.venv`、`venv`、`vendor`、`target`、`build`、
  `htmlcov`、`.mypy_cache`、`.pytest_cache`、`.ruff_cache`。
  這份清單是固定的：**不會**讀 `.gitignore`。以其他名稱存放的產生物或第三方目錄
  （例如 `packages/`）會和其他目錄一樣被索引。
- GitHub Spec Kit 資料夾（`--docs`）：`specs/001-name/spec.md` 裡沒有 egr 讀得到的 id（標題是
  `# Feature Specification: …`），所以用 Spec Kit 的專案會得到 `knowledge: 0 specs`。這時 `egr index` 會在 `hint:` 裡點名
  專案裡的一個檔案，以及讓它成為 spec 的 front-matter：把下面這三行放在那個檔案的最前面（數字是該資料夾的編號）：

  ```
  ---
  id: SPEC-001
  ---
  ```

  不加這三行就辨認這種目錄結構，不在這個版本。
- `--clean`：索引前先清空圖譜資料。索引本是 upsert（MERGE）：它會移除自上次索引此目錄以來被刪除、
  改名離開或新被 `--exclude` 涵蓋的**檔案**的節點（加 `--docs` 時，也包括已不存在的**文件**；見下方「已不存在的檔案與文件」），
  以及仍存在的檔案裡，tree-sitter 先前為它寫入、而它已不再有的函式、類別與呼叫／匯入／`// implements` 邊（見下方「仍存在的檔案內部」）。它不會移除、需要 `--clean` 從頭重建的有：`--scip` 疊加寫入的節點與邊（用 `--clean --scip <file>` 重建），以及在舊版 egr 的全量索引之前就已被刪除的檔案（那次執行把 manifest 重寫成不含它，沒有任何紀錄點名它）。
- **較新版 egr 寫過的圖。** 圖旁邊的解析健康 manifest（`<graph>.parse-manifest.json`）會記錄寫過這張圖的
  最新 egr 版本（`graphEgrVersion`；版本依 semver 比較，所以 `0.16.0-beta.2` 比 `0.16.0` 舊）。
  當它比你正在執行的 egr 新，每個開啟這張圖的 `egr` 指令都會在 stderr 印出警告（MCP server 不會；stdout 與 `--json` 仍只有答案）。
  警告開頭是 `[egr] warning: this graph was last written by egr <版本>, which is newer than this egr <版本>`，
  結尾是 `Upgrade egr (npm install -g engramgraph@latest) to work with this graph.`
  而 `--clean` 會在**動任何東西之前被拒絕**
  （`--clean refused: this graph was last written by egr <版本>, newer than this egr <版本>` ... `The graph was not emptied.`）：
  它會清空圖並用目前執行的 egr 重建，較新版 egr 保留的 SAGE
  `confidence` 會被重設，重新索引也找不回來。請升級 egr（`npm install -g engramgraph@latest`）；若仍要重建，加上 `--allow-downgrade`
  （confidence 會重設，記錄改為目前的 egr）。不加 `--clean` 時 `--allow-downgrade` 沒有作用。較舊版 egr 的一般寫入或 `--incremental` 寫入會照常進行並印出警告，
  不會把記錄調低。沒有記錄的圖（舊版 egr 建的，或 manifest 不見了）視為「未知、較舊」：不警告、也不拒絕。
- **這次執行有沒有結束？** `egr index` 會在同一個 manifest 裡記下每次執行怎麼結束；某個根目錄的上一次執行失敗或沒有結束時，
  查詢會說出來。這不只給 `egr watch` 的使用者：見下方 `watch` 的「上一次索引有沒有結束？」。
- `--incremental`：只重新解析自上次索引此目錄後**內容**有變的檔案，只寫入差異。
  「有變」指原始碼的 sha256 不同，不看 mtime（升級 grammar 或保留時間戳的 checkout 不會動 mtime）。
  結果與對同一份原始碼執行 `egr index <dir> --clean` 的圖相同（節點與邊都相同）；被刪除、改名離開、
  或新被 `--exclude` 的檔案會從圖裡消失。CALLS 是跨檔解析的，所以**沒改的**檔案的邊也可能變：
  `b.ts` 呼叫 `foo`，而 `a.ts`（有改）現在又定義了一個 `foo`，名稱變成歧義、`b.ts` 的邊就消失；
  或 `a.ts` 現在定義了 `b.ts` 呼叫的 `newFn`，邊就出現。做法是在圖旁邊的
  `<graph>.incremental-state.json` 為每個檔案存下解析所需的少量資訊（函式名稱、呼叫紀錄、import 目標），
  對舊的與新的資訊各跑一次同一個解析，只寫入兩者的差。沒改的檔案不重新解析；仍存在於已改檔案中的函式
  就地更新，所以 SAGE 的 `confidence` 會保留。摘要會說做了什麼：`incremental: 4 file(s) parsed
  (3 changed, 1 new), 5 reused unchanged, 1 removed; …`（`--json` 為 `incremental.reparsed` 等欄位）。
  在 egr 自己的 repo（210 個檔）上，全量重建約 26 秒，改 3 個檔後的增量索引約 0.4 秒。

  **現行行為。**
  - 每一次全量 `egr index <dir>`，不論有沒有加 `--incremental`，都會留下這個狀態（自 0.17 起）。代價是每個檔案一個 sha256 加上狀態檔；解析器仍只跑一次，寫出的圖與以前相同。唯一的例外是 `--scip`：SCIP 的邊不在狀態記得的內容裡，所以這種執行不寫狀態，並移除該目錄原有的狀態。`--incremental` 本身不能與 `--scip` 併用（會拒絕）；`--docs` 仍會索引全部文件。
  - **下列情況會改為全量索引，並印出原因**：這個目錄從未索引進這張圖；沒有可用的狀態（此目錄上一次索引用了 `--scip`，或狀態檔不見了，訊息為 `no incremental state yet (…)`）；之後又有一次不留狀態的索引（`--scip`；狀態以 token 綁在 manifest 上）寫過這張圖；圖裡的檔案比狀態記得的少（圖被清空或換掉）；egr 比寫入狀態的版本**新**，或 tree-sitter grammar 版本不同（所以升級 grammar 會全部重新解析；egr 比寫入狀態的版本**舊**時，會接著用該狀態，印出上面的警告，`--json` 有 `stateWrittenByNewerEgr`，不會全部重新解析）。
  - **全量索引會移除什麼，以及哪些還需要 `--clean`。** 全量 `egr index <dir>` 會移除「此目錄上次索引時有、現在沒有」的檔案（被刪除、改名離開、新被 `--exclude` 涵蓋）的節點，見下方「已不存在的檔案與文件」；也會移除每個仍存在的檔案裡 tree-sitter 先前寫入、而這次執行沒有再寫的東西（被刪掉的函式或類別、不再發生的呼叫、匯入或 `// implements`），見下方「仍存在的檔案內部」（自 0.17 起）。所以不論執行順序，全量索引、修改或刪除、全量索引、`--incremental` 的結果都與 `egr index <dir> --clean` 的圖相同（對已刪函式執行 `egr callers` 會以 `no function named` 結束、結束碼 1；改回相近名稱的結果時除外，第一行會寫明），全量索引寫出的狀態也不會記得被移除的東西。仍有兩種情況需要 `--clean`：
    - 檔案被刪之後，又跑了舊版 egr 的全量索引：那次執行重寫了 manifest 且不再列出該檔，沒有任何紀錄點名它。請執行一次 `egr index <dir> --incremental --clean`（它會清空圖、重建並建立狀態）。
    - `--scip` 疊加寫入的東西（`provider` 為 `scip` 的 `Function` 或 `Class` 節點、`CALLS` 邊）：一般索引不判斷它們，所以它們描述的程式碼已不在時仍會留著。請用 `egr index <dir> --clean --scip <file>` 重建（`--incremental` 會拒絕 `--scip`）。

    另有兩種全量索引不判斷，其中被刪掉的東西會留著，直到某次全量索引解析到該檔案，或執行 `--clean`：這次執行無法解析的檔案（例如這台機器沒裝該語言的文法），以及舊版 egr 混合圖裡兩個 root 共用的節點（見下方「仍存在的檔案內部」）。

  **從舊版 egr 升級。** 0.17 之前只有帶 `--incremental` 的執行會留下狀態，所以早先版本用一般 `egr index` 建的圖沒有狀態：第一次 `--incremental` 會全量索引（`no incremental state yet`）並從那裡開始建狀態，自 0.17 起，那次全量執行也會移除仍存在的檔案裡不再有的東西（見下方「仍存在的檔案內部」），所以早先版本的一般索引留下的函式也會被清掉。它無法移除的，是在早先版本最後一次全量索引之前就被刪掉的檔案（那次執行把 manifest 重寫成不含它：圖裡還有它，也沒有任何紀錄再提到它），那種情況請加一次 `--clean`。舊版 egr 寫的狀態檔若格式不同，會如實說明（`incremental state was written by an older egr (state version 1, now 3)`；較新版 egr 的檔案會寫 `newer`，檔案損毀則說無法讀取），並全量索引。舊版 egr 用「相對路徑相同的多個 root」建的圖也會全量索引（見下方「同一張圖的多個 root」）。
- **已不存在的檔案與文件**（自 0.17 起）。全量 `egr index <dir>`（以及退回全量的 `--incremental`）會對「此目錄上次索引時有、現在沒有」的每個檔案（被刪除、改名離開、或新被 `--exclude` 涵蓋）移除它的 Module、函式與類別、它們所有的邊，以及不再有人 `// implements` 的規格 stub。執行會說明：`pruned: 1 file(s) this root held at its last index are gone (deleted, renamed or now excluded); 2 node(s) of them removed from the graph`（`--json` 為 `pruned.files`、`pruned.nodes`；沒有移除任何東西時不會出現）。以前這種檔案會留下：`egr callers` 仍會回答一個已不存在的檔案裡的函式。「此目錄有過哪些檔案」來自 parse-health manifest 中此目錄的區段，而不是圖本身，所以一個目錄的索引不會動到另一個目錄的檔案；另一個目錄的區段也列出的 id（舊版 egr 混在一起的節點）會被保留。只有 CLI 的 `egr index <dir>`（加不加 `--docs` 都一樣）會移除東西：MCP 的 `index_code` 與 `index_docs` 拿到的是檔案而不是目錄，從不移除。若圖的 manifest 區段已經在刪檔之後被重寫（早先版本的全量索引），就無法點名該檔：請用一次 `--clean`。
  加 `--docs` 時，文件同樣處理：從 `<dir>` 底下某份文件讀進來的 Spec 或 Decision 節點（看它的 `path`，即該文件當時的絕對位置），若本次執行沒有任何文件再宣告它，就會連同文件宣告的邊一起移除。若還有別的東西指向它，則留下為 stub：程式碼用 `// implements` 宣告它（`annotated` stub），或仍存在的文件（本目錄或另一個目錄的）連結它（`referenced` stub），這與 `--clean` 的結果相同。摘要會寫 `knowledge: 1 spec(s) and 0 decision(s) whose document is gone were removed`，`--json` 有 `knowledge.pruned`（`specs`、`decisions`、`demoted`）。不加 `--docs` 就沒有讀過任何文件，所以不會判斷它們；早先版本的 egr 寫入、沒有 `path` 的節點不屬於任何目錄，會保留。
- **仍存在的檔案內部**（自 0.17 起）。全量 `egr index <dir>`（以及退回全量的 `--incremental`）會解析此目錄的每個檔案，所以它剛寫入的就是 tree-sitter 在那裡找得到的全部。tree-sitter 先前為這些檔案寫入、而這次執行沒有再寫的東西會被移除：檔案不再定義的函式或類別、不再發生的 `CALLS` 邊（也包括**沒被改動**的檔案裡的邊，只要它呼叫的名稱因為別的檔案現在也定義了同名而不再能解析）、`IMPORTS` 邊、`IMPLEMENTS` 邊，以及不再有人實作的規格 stub。圖因此與 `egr index <dir> --clean` 的結果逐節點、逐邊相同，這次執行寫出的狀態也是精確的。執行會說明：`pruned in files that remain: 1 node(s) and 1 edge(s) tree-sitter wrote and those files no longer hold (…)`（`--json` 為 `prunedInFiles.nodes`、`prunedInFiles.edges`；沒有移除任何東西時不會出現）。邊的數量包含隨被移除的函式一併消失的邊。以前，從仍存在的檔案裡刪掉的函式，`egr callers` 仍會回答，只有 `--clean` 清得掉。**`--scip` 寫入的東西不會被動到：**`provider` 為 `scip` 的 `Function` 或 `Class` 節點、`CALLS` 邊，即使 tree-sitter 沒有再寫，也會保留（它們隨 `--clean` 一起清掉）；沒有記錄 provider 的列（早先版本的 egr 寫的）視為 tree-sitter 的，因為 SCIP 一律記錄自己的 provider。舊版 egr 混在一起的圖裡、兩個 root 都宣稱擁有的節點（見下方「同一張圖的多個 root」）不會被判斷。這次執行沒能解析的檔案（該語言的 grammar 沒裝在這台機器上，或解析失敗）也不會被判斷：圖裡原有的列都留著，所以缺 grammar 的機器不會抹掉那個語言的函式。用了狀態的 `--incremental` 執行則改在 `incremental` 下報告它移除了什麼。只有 CLI 的 `egr index <dir>` 會這樣做，MCP 的 `index_code` 拿到的是檔案，不會。
- **同一張圖的多個 root**（`egr index a/src` 再 `egr index b/src`，寫進同一個資料庫；dev-platform 索引七個）：
  檔案的 id 是它相對於 root 的路徑（`src/index.ts`）。若**同一張圖的另一個 root 已經有這個 id**，
  這個檔案改以 `<root 最後兩段>/<路徑>` 為 id（`b/src/index.ts`；摘要會印 `ids: …`，`--json` 有 `rootQualifiedIds`），
  所以兩個 root 各有 `index.ts` 時是兩個 Module 節點，各自有自己的函式與呼叫邊，不再是一個。
  只有一個 root、或各 root 的相對路徑從不相同的圖，所有 id 與以前完全相同——不需要重建。
  檔案留在索引裡時 id 就不變（記錄在 parse-health manifest），所以**先**索引的 root 保有一般路徑，
  換個順序重建同一張圖可能得到不同的 id。`egr callers` 等查詢把 id 當路徑印出，所以加了前綴的檔案會顯示它的 root。
  有加前綴檔案的 root 不能用 `--scip`（會拒絕；覆蓋層產生的是一般路徑的 id）。
  舊版 egr 用相對路徑相同的 root 建出的圖，那個路徑只有**一個混在一起的節點**：egr 會印 `WARNING`，
  `--incremental` 會改為全量索引——請用 `--clean`（或 `index-all.sh --clean`）重建一次，它們就會分開。
- `--changed-from <git-ref>`（與 `--incremental` 併用）：改用 `git diff <ref>` 列出的檔案（工作樹與 ref 不同的追蹤檔）
  加上未追蹤且未被忽略的檔案作為「有變」清單，而不是對每個檔案算雜湊。它等於宣告「這張圖描述的是 `<ref>`」；
  git 列出的檔案會用雜湊比對，沒列出的視為沒變。ref 與實際索引的內容不符，圖就會是錯的——不加此旗標則每個檔案都算雜湊，
  永遠正確。不認得的 ref 會是錯誤（exit 1）並點名該 ref。
- `--exclude <glob>`（可重複）：讓符合的路徑不進索引，程式碼與 `--docs` 都適用。上面的略過清單是固定的、
  而且**不讀** `.gitignore`——專案根目錄若放著 `.uds-backup-*` 備份目錄，每一份備份文件都會被算進去，
  所以才有這個旗標。摘要一定會說它擋掉了什麼（`excluded: N file(s) in M path(s) matched --exclude …`），
  樣式打錯、什麼都沒比對到時會寫 `nothing matched`。樣式比對的是相對於 `<dir>` 的路徑，任何作業系統
  都用 `/` 分隔：`*` 為除 `/` 外的任意字元、`**` 為含 `/` 的任意字元、`?` 一個字元、`{a,b}` 二選一、
  `[abc]` 其中之一。沒有 `/` 的樣式比對任何深度的項目**名稱**（`.uds-backup-*`）；含 `/` 的樣式從 `<dir>`
  起算（`docs/archive/**`）；結尾 `/` 表示只比對目錄。排除一個目錄就排除它底下的全部。
  **Windows Git Bash** 會改寫以 `/` 開頭的參數：`--exclude "/logs/"` 到達 `egr` 時變成
  `C:/Program Files/Git/logs/`，什麼都比對不到。請在指令前加 `MSYS_NO_PATHCONV=1`
  （`MSYS_NO_PATHCONV=1 egr index . --exclude "/logs/"`），或寫成 `//logs/`（Git Bash 會當成 `/logs/` 傳入），
  或 `logs/`（不加開頭斜線，任何深度）。以 Git 安裝路徑開頭又什麼都沒比對到的樣式，會在它的 `nothing matched`
  那一行附上這個原因（`--json` 則是 `excluded.byPattern` 的 `hint`）。*此說明的作者未在 Windows 上實跑：*
  egr 這一側有測試（以被改寫後的形式傳入的樣式什麼都比對不到並附上提示；`//logs/` 與 `/logs/` 排除同一個目錄）；
  `MSYS_NO_PATHCONV=1` 與 `//` 能阻止 Git Bash 改寫，則是使用者的回報與 Git for Windows 的文件行為。

```bash
egr index ./src
egr index . --docs
egr index ./src --clean   # 從頭重建
egr index ./src --incremental   # 只重新解析自上次索引後有變的檔案（全量索引也算，加 --scip 的除外）
egr index ./src --incremental --changed-from origin/main   # CI：由 git 告知哪些檔有變
egr index . --docs --exclude ".uds-backup-*" --exclude "docs/archive/**"
```

輸出計數：`files`、`functions`、`classes`、`calls`，以及 `ambiguous`（被呼叫名稱比對到
> 1 個函式，且呼叫端的 import 也挑不出其中一個——略過）與 `unresolved`（比對不到，或已知不是本專案的函式——略過）；加上 `--docs` 時還有
`specs` / `decisions` / `impacts` / `supersedes` / `relates` / `decisionRelates`。

名稱比對到多個函式時，由呼叫端自己的 import 決定（0.17 起；Python、TypeScript、JavaScript）：
`from a.util import render`、`import b.util as bu` 後的 `bu.render()`、`import { render } from "./a"`
都會把這次呼叫連到那個模組裡的 `render`，並沿著 `__init__.py` 與 barrel `index.ts` 的再匯出找下去。
這種邊的 `confidence` 是 0.7（同檔 0.8、全專案唯一名稱 0.5）。import 挑不出唯一定義時——
變數上的 `obj.render()`、兩個互相衝突的 import、`tsconfig` 路徑別名、TypeScript 套件——
這次呼叫仍然是 `ambiguous`，不猜。Go 與其他語言不在範圍內。

全專案只有一個函式叫這個名稱時，只要語言規則排除了它，也不會連過去；這些呼叫計入 `unresolved`：

- **別種語言。** TypeScript 與 JavaScript 會依名稱互相呼叫，Java 與 Kotlin 也是，C、C++、Swift、Rust、Go
  也是（C ABI）。其他都不會：Python 的 `build()` 不是 TypeScript 的 `build`。呼叫 C、C++、Rust、Go 的函式時，
  若是對某物件呼叫（`lib.add(1)`），或呼叫端檔案匯入了該名稱（`from mylib import add` 後 `add(1)`），則保留：
  ctypes、原生擴充、wasm。Python 裡，存放 `ctypes.CDLL`（或 `PyDLL`、`WinDLL`、`OleDLL`、`cdll.LoadLibrary`）結果的變數，只會連到 C、C++、Rust、Go 的函式。
- **呼叫端檔案叫不到的函式**（TypeScript、JavaScript）：宣告在另一個函式裡面，或在 ES 模組最外層但沒有匯出。
  別的檔案的裸呼叫（前面沒有物件的呼叫）連不到它，除非該模組把它當值交出來（`export const api = { f }`）而且呼叫端匯入了該模組。
  對某物件的呼叫（`x.f()`）只有在檔案載入該模組時才連（`import`、barrel、`require`、`import()`、路徑別名），
  下面的 script 與 CommonJS 是例外。以任何形式匯出的函式（`export { f as g }`、`export default f`、
  `module.exports`、`exports.f =`、`globalThis.f = f`），以及 script 或 CommonJS 檔案最外層的函式，照舊依名稱連結。
  對某物件呼叫 script 或 CommonJS 檔案當值傳遞的函式也一樣（`window.widget = { paint }` 後 `widget.paint()`）。
  沒有完整解析成功的檔案也照舊。這樣會漏掉一種真的呼叫：函式放在物件或欄位裡傳給另一個模組、在那裡被呼叫
  （`deps.now()`），而該模組沒有匯入函式所在的檔案。
- **別的檔案的方法，遇到裸呼叫時**（TypeScript、JavaScript、Python）：`join(a, b)` 是檔案自己宣告或匯入的名稱，
  絕不是某個類別的 `join` 方法。當成引數傳出去的變數（`f(path)`）也一樣。下列情形保留：檔案以同一個名稱把方法從物件取出來
  （`const { join } = paths`、`const join = paths.join`、`join = getattr(paths, "join")`）、從專案的模組匯入該名稱，
  或（Python）對定義該類別的模組寫了 `from module import *`。其他取法（`join, split = p.join, p.split`、
  `operator.attrgetter`）讀不出來，那次呼叫會漏掉。不涵蓋：對 egr 一無所知的物件呼叫（陣列的 `parts.join("\n")`），
  這種仍會連結，`confidence` 是 0.4。

同一個檔案有兩個以上同名而且有本體的函式時（C#、Java、PHP、Ruby；0.20 起），對這個名稱的呼叫會連到檔案寫明的那一個；
寫不出是哪一個就不連，計入 `ambiguous`：

- 對自己的物件或類別呼叫（`this.save()`、`$this->save()`、`self::save()`、`static::save()`、`self.save`，以及 C#、Java、
  Ruby 單寫的 `save()`）：呼叫者所在類別的方法；沒有就找父類別，再沒有就找它實作的介面（Java），都只看本檔。
  C# 與 Java 單寫 `save()` 時，也會找外層的類別。
- 對父類別（C# `base.`、Java `super.`、PHP `parent::`）或寫出本檔類別的名稱（`A.save()`、`A::save()`）：那個類別的方法。
- PHP 單寫 `save()`，以及 Ruby 的類別裡沒有這個方法時：本檔不屬於任何類別的函式。

對變數呼叫的 `a.save()` 不連，不論 `a` 標了什麼型別。檔案以外的東西可能先有這個方法時也不連：父類別在別的檔案或帶著命名空間、
用了 trait 或混入模組，或呼叫寫在 `new X() { ... }` 裡面。別的檔案的介面不列入考慮；C# 的父類別名稱若以 `I` 加大寫字母開頭，
就當成介面。多載不分辨。別的檔案呼叫這個名稱時，全部同名函式都是候選，所以通常不連；PHP 與 Ruby 單寫名稱的呼叫，
會連到不屬於任何類別的那一個。

另有兩種呼叫不論名稱多唯一，都不會依名稱連到本專案的函式（0.17 起），計入 `unresolved`：

- **在字面值上呼叫的方法**（`"".join(parts)`、`b"..".decode()`、`[1, 2].index(x)`；Python、TypeScript、
  JavaScript）：那是語言內建的方法。
- **從專案外 import 的 Python 名稱**：`from urllib.parse import urlencode` 後的 `urlencode(...)`，或
  `import json` 後的 `json.dumps(...)`。「專案外」指的是：絕對 import、解析不到索引裡任何檔案，而且第一段
  不是專案任何 Python 檔用到的目錄名或檔名（所以 namespace package 或 `sys.path` 配置不會被當成專案外）。
  對檔案自己定義的函式做的裸呼叫，仍然連到那個定義。從專案外模組取出一個名稱再在它上面呼叫
  （`from flask import current_app` 後的 `current_app.f()`）不在範圍內：它可能是專案類別的物件。
  被索引的目錄本身就是套件（裡面有 `__init__.py`）時，以它自己的名稱開頭的模組算專案內：
  `egr index site-packages/pip` 會把 `pip._internal.x` 讀成 `_internal/x.py`。

原始碼看得出接收者是哪個類別時，對接收者的呼叫依類別解析（Python、TypeScript、JavaScript）：

- `self.x()` / `cls.x()` / `this.x()` 連到呼叫端所在類別的方法 `x`，該類別沒有時找它繼承的類別；
  `super.x()` / `super().x()` 從父類別找起。父類別在同一檔內找，也會沿專案內的 import 找；
  Python 多重繼承依 Python 的順序找。
- `new C().x()`、`C().x()`、`C.x()`，類別有寫明的區域變數或參數（`const o = new C()`、`o = C()`、
  `o: C`、`C | null`、`Optional[C]`、`Union[C, None]`、`Type[C]`、`Readonly<C>`、`Partial<C>`、
  `Pick<C, K>`、`Omit<C, K>`、`Awaited<C>`、`InstanceType<typeof C>`、`Mocked<C>`），以及欄位類別有寫明的 `this.f.x()` / `self.f.x()`
  （Python 也包括類別本體裡的註記 `f: C`），連到 `C`（或 `C` 所繼承類別）的方法。
  變數或欄位有型別標註、又被寫入不只一次時，用標註的類別。`Any` 與 `object` 等於沒有標註。
  只是把方法重新 bind 的寫法（`this.x = this.x.bind(this)`）不算欄位。
- 名稱 `C` 指哪個類別，依呼叫處外圍的範圍來讀，與語言本身的規則相同。函式內的類別只在那個函式裡有效；
  名叫 `C` 的參數、變數、函式內 import 或型別參數，會遮住外層的類別 `C`。
  `let`、`const` 屬於它所在的區塊，`var` 屬於整個函式。

只有在有根據說「指的不是專案的函式 `x`」時，呼叫才不連；專案裡有同名函式時記為 `ambiguous`。根據有這些：

- 接收者的類別（或接收者本身）來自專案外的 Python 模組（`typing` 除外：專案的物件也可以是 `Callable`），
  或來自 Node.js 自己的模組（`node:fs`、`events`、`fs/promises`）。沒有寫 `node:` 時，
  專案裡 import 可能指到的檔案（`events.ts`）優先；
- 它是語言內建的類別（`Map`、`Promise`、`str`、`ValueError`）；
- 它是用名稱從套件匯入的，而專案沒有匯出這個名稱（TypeScript、JavaScript，見下文）；
- 它的型別是 `ReturnType<typeof f>`：egr 不讀 `f` 回傳什麼；
- 類別繼承了上述的類別，而它的父類別當中沒有任何專案的類別有 `x`。Python 的 `object`、`ABC`、`Generic`、
  `Protocol` 與 `unittest.TestCase` 沒有該方法時，會越過它們繼續找；
- 同一個範圍裡定義了兩次的類別（`if` / `else`），而只有其中一個有這個方法；
- `super.x()`，而讀不出要從哪個類別往上找。

`instanceof` 或 `isinstance` 指明是專案的類別時，上面的根據就不算數：`err: Error` 而寫成
`if (err instanceof ApiError) err.toProblem()` 時，只要 `ApiError` 可能有這個方法，就依名稱比對，
`confidence` 是 0.4。指明的是語言內建、Node.js 或套件的類別時，照舊不連。判斷必須在呼叫的位置成立：

- 在它通往的分支裡（`if`、`else if`／`elif`、否定條件的 `else`、`while`、`? :`、`... if ... else ...`），
  以及 `&&`／`and` 的右邊，或否定條件之後 `||`／`or` 的右邊；
- `if (!(err instanceof ApiError)) return` 之後的同一個區塊，`throw`／`raise`、`continue`、`break` 相同，
  以及 Python 的 `assert isinstance(...)` 之後；
- 變數或欄位（`this.err`、`self.err`）再被寫入之後就不算；呼叫在分支內的另一個函式裡時，
  只有最多寫入一次的變數才算。

一次列出好幾個類別時（`isinstance(err, (A, B))`、`A | B`、`a instanceof A || a instanceof B`），其中一個是專案的
就算。下列寫法不會被當成判斷，呼叫仍然不連：本身就是判斷的函式（`err is ApiError`、`assert(...)`、
`assertIsInstance`）、先把條件存進變數、`switch (true)`、`match`，以及標註為 `Error` 的變數被指派
`new ApiError()`。

類別判斷不出來，或類別已知而沒有方法 `x` 時，依名稱比對，`confidence` 是 0.4：`C` 被不是類別的東西遮住，
或在同一個範圍裡既是類別又是別的東西（`C = wrap(C)`，或 `try: from fast import C` 而 `except` 裡另有類別）；
父類別找不到；方法是從別處加到類別上的（`Object.assign(C.prototype, m)`）；`x` 是欄位，或 `this` 是物件字面值
（`this.save = repo.save.bind(repo)`。egr 不讀欄位裡裝了什麼，所以專案只有一個函式叫 `x` 時，
由外部傳入的欄位可能連到不相干的函式）。
排在專案外父類別後面的類別所定義的方法（`class T(Ext, Mixin)` 的 `super().x()`）也以 `confidence` 0.4 連上，
因為 `Ext` 自己可能就有 `x`；確定排在 `Ext` 前面的照常連上。

原始碼沒有寫出名稱的父類別（`extends mk()`、`extends Mix(Base)`、`with_metaclass(Meta, Base)`，或綁到
呼叫結果的名稱 `Base = declarative_base()`）可能有任何方法。先在呼叫引數裡的類別找這個方法；找不到時，
專案的類別裡恰好只有一個方法叫 `x`（呼叫端自己的類別不算）才連，`confidence` 是 0.4；
那個類別定義在某個函式裡、而呼叫端的類別不在該函式內時不連。

父類別或 mixin 呼叫只有子類別才有的方法時，所有子類別指向同一個方法才連，`confidence` 是 0.4。

同一個變數被寫入兩個類別，或被寫入讀不出類別的值而且沒有型別標註時，不猜。類別判斷不出來、而呼叫端
自己的檔案裡有兩個以上名叫 `x` 的類別方法時，一個都不挑：記為 `ambiguous`（`affected-tests` 會說出來），
除非有 import 指明是哪一個（`util.x()`）。從別的檔案呼叫、而某一個檔案有兩個以上名叫 `x` 的類別方法時也一樣。
只有一個同名方法時照舊連上。介面不是類別：接收者以介面標註、或以 egr 找不到的類別標註時，依名稱比對，
`confidence` 是 0.4。

egr 不讀 `tsconfig` 與 `package.json`，所以在 TypeScript、JavaScript 裡，用路徑別名或套件名稱匯入的類別
（`import { Base } from "@/lib/base"`）依類別名稱判斷，`confidence` 是 0.4：

- 專案裡只有一個同名類別：就是它；
- 有好幾個：取路徑結尾與匯入相同（`lib/base`）的那個檔案裡的類別，這樣的檔案要剛好一個，否則一個都不挑；
- 一個都沒有，專案也沒有匯出其他同名的東西（函式、變數、命名空間、型別、介面、列舉）：那是別人的類別。
  繼承 React `Component` 的類別呼叫 `this.setState()`，不會連到專案裡的 `setState`，不論那個名稱多唯一。
  專案有匯出這個名稱，或匯入的是 default 或整個模組時，依名稱比對，`confidence` 是 0.4。

已知限制，先列可能連錯的：

- 外部套件與工作區裡的套件在 egr 看來相同，所以專案剛好有一個類別 `Client` 時，
  `import { Client } from "pg"` 會被當成專案的 `Client`；
- 專案裡並存一個模組的兩個版本（`v3/`、`v4/`），而且類別同名時，其中一版的呼叫可能連到另一版的類別。

再來是呼叫的真的是專案的函式、卻不會連上的：

- 接收者的型別是 `ReturnType<typeof f>`、`Function`，或在 Python 是專案外的 mock（`MagicMock`）；
- 接收者以語言內建、Node.js 或套件定義的介面、protocol 或父類別標註，而實作它的是專案的類別
  （TypeScript：來自套件的 `logger: LoggerService`、`s: Storage`；Python：`h: logging.Handler`）；
- 呼叫端的檔案有兩個同名方法，而指明是哪一個的內容不在呼叫的類別或函式本身：欄位的型別寫在父類別，
  或變數裝的是某個函式的回傳值、而該函式標了回傳型別（`function open(): Db`）；
- Python 專案安裝後的名稱與目錄名稱不同，並用該名稱匯入自己
  （`lib/cart.py` 寫成 `from shop.cart import Cart`）：看起來像專案外的模組。

單一繼承鏈很長時會變慢：800 個類別逐一繼承前一個，需要數秒。

類別經由 `require` 匯入時，和經由 `import` 一樣會追進去：`const B = require("./b")`、
`const { B } = require("./lib")`、`require("./lib").B` 與 `lib.B`，依模組給出的內容判斷（`module.exports = X`、
`module.exports = { X }`、`module.exports = class {}`、`exports.X = X`、`module.exports = require("./y")`、
`__exportStar`）。模組用某個名稱匯出的類別（`export { Impl as B }`、`export const B = Impl`、
`exports.B = Impl`），那個名稱指的就是它，即使模組自己另有一個類別 `B`。`require` 套件名稱時和 import
一樣依類別名稱判斷。由另一個檔案轉出的 default export 會追進去。不追的寫法：路徑不是字串字面值的 `require`、
`await import()`，以及 TypeScript 的 `import X = require()`。
以前這類呼叫一律連到該檔最後一個名叫 `x` 的函式。Go、PHP、C#、Java、Ruby
與其他語言沒有這些規則：呼叫仍依名稱比對，所以同一檔有兩個類別的方法同名時，可能連錯。

在型別無從判斷的接收者上呼叫（`value.decode()`、`transport.handle_request()`、`f().decode()`），
全專案只有一個函式叫這個名字時仍然會連上，因為它可能是真的呼叫者；但 `confidence` 是 0.4，
是這個解析器寫出的最低值。`callers` 會列出它；SCIP 覆蓋層在知道型別的地方會取代它。

#### `--scip <path>` —— 疊加 SCIP 索引以提升 CALLS 精確度

tree-sitter 自身以名稱比對的 CALLS 解析刻意保守：當被呼叫的名稱在整個 repo
中比對到超過一個函式時，它會略過該呼叫而非用猜的（即上面輸出裡的
`ambiguous`）。[SCIP] 索引——由該語言真正基於編譯器/型別檢查器的索引工具產生
——帶有無歧義的符號參照，因此 `--scip` 會把它疊加在 tree-sitter pass 之上，
解析出 tree-sitter 單獨無法解析的呼叫，並提升它已解析呼叫的信心值。

0.17 起，覆蓋層也會**取代**它不同意的 tree-sitter 名稱比對。某個呼叫端對某個名稱的每一處呼叫，
SCIP 索引都在被呼叫名稱的位置上有函式參照時，tree-sitter 從這個呼叫端連到同名函式的邊會被移除，
以 SCIP 的邊為準：索引解析成 `bytes.decode` 的 `b64encode(s).decode()`，不再算是專案 `decode`
的呼叫者。索引沒有函式參照的呼叫處（型別不明的接收者、存放函式的參數）保留 tree-sitter 的邊。
索引摘要那一行結尾會多出 `, N name-matched call(s) replaced by what the SCIP index resolved`。
有一個例外保留 tree-sitter 的邊：索引解析成函式庫方法的 `self.m()`（`cls.m()`、`this.m()`），
而它所在的類別有一個專案子類別（依索引記錄的繼承關係）定義了 `m`——執行時 `self` 可能就是那個子類別。
透過其他接收者的呼叫，索引解析成函式庫方法、而專案類別覆寫了那個方法時，連到覆寫版本的邊仍會被移除，
那個呼叫者因此會漏掉：SCIP 索引有答案的地方，就採用它的答案。之後不加 `--scip` 再跑 `egr index`
（包括 `--incremental` 與 `egr watch`）會把 tree-sitter 的名稱比對寫回去；要再加 `--scip` 索引一次才會移除。
舊版 egr 索引出來的圖也會留著舊規則畫過的邊。這個版本第一次全量 `egr index <dir>` 會移除 tree-sitter 寫的、而目前規則已不再畫的那些（見上方「仍存在的檔案內部」）；`--scip` 疊加寫入的邊會留著，所以若你使用 SCIP，請用 `egr index <dir> --clean --scip <file>` 重建一次。

[SCIP]: https://github.com/sourcegraph/scip

```bash
# 1. 自行用該語言的索引工具產生 .scip 檔。
#    egr 本身不會呼叫 dotnet/java/maven 或任何其他建置工具鏈——
#    這一步完全是你自己建置環境的責任。
dotnet tool install --global scip-dotnet   # 只需一次
scip-dotnet index MyProject.csproj --output index.scip

# 2. 讓 egr 讀它。--scip 一律先跑完整的 tree-sitter pass，再疊加 SCIP 資料
#    ——單一指令就是完整、從頭開始的索引；不需要先跑過一次普通的
#    `egr index`。
egr index . --scip index.scip
```

**舊式 ASP.NET 專案（Windows）。** 方案裡有舊式 ASP.NET Web 應用程式時，
`scip-dotnet` 可能略過網站主專案，結束碼卻仍是 0，所以從結束碼看不出來，要看
索引工具自己的輸出。把 `VSToolsPath` 設成 Visual Studio 裡放 Web 應用程式建置
targets 的資料夾，它就能載入該專案：

```powershell
# 這是範例：資料夾依你安裝的 Visual Studio 版本與版別而定。
$env:VSToolsPath = "C:\Program Files\Microsoft Visual Studio\2022\Community\MSBuild\Microsoft\VisualStudio\v17.0"
scip-dotnet index MySolution.sln --output index.scip
```

這是 `scip-dotnet` 與 MSBuild 的行為，不是 egr 的；egr 的測試不會跑到它。

需求與失敗模式：

- **`<dir>` 必須是外部索引工具當初執行的同一個專案根目錄。** SCIP 索引裡
  occurrence 的路徑是相對於那個根目錄的；若跟 `<dir>` 自身的檔案路徑對不上，
  `egr` 會丟出「none of the N document path(s) ... matched any source file
  under `<dir>`」這類明確錯誤，而不是悄悄地什麼都沒 ingest 到。SCIP 路徑依
  規範一律用 `/` 分隔；`egr` 自身的路徑現在也一律正規化成 `/`，不受主機
  作業系統影響——設計上這個比對在 Windows 上也能對上、不只 POSIX，但只用
  模擬 Windows 風格路徑字串的單元測試驗證過（此專案自己的 CI 沒有真正的
  Windows 主機可測）。若 `--scip` 回報檔案有匹配到、但解析出的
  definitions/calls 數是零，此情況下會印出警告；可能成因之一是 `.scip`
  檔已過期——是在原始碼樹之後又被編輯過之前產生的，所以路徑對得上但內容
  已經對不上。
- `<path>` 指到不存在或非 SCIP 的檔案時，會丟出明確的「file not found」或
  「could not be parsed as a SCIP protobuf index」錯誤。
- 若圖譜資料庫的 `CALLS`（或 `Function`/`Class`）表是在像這次
  `provider`/`confidence` 欄位這樣的 schema 變動之前建立的，任何**以寫入模式**
  開啟這個資料庫的 `egr` 指令（例如 `index`、`feedback`、`god-nodes`；
  唯讀查詢與 MCP server 不會遷移）一開啟它，就會**自動、非破壞性地**遷移：透過 `ALTER TABLE ... ADD`
  就地補上缺的欄位（既有資料列的其他屬性都保留），動手改之前會先 checkpoint
  再把資料庫檔案備份到 `.pre-migration-backup` 附屬檔（不會覆蓋既有的備份）；
  旁邊另有一個小檔 `.pre-migration-backup.pending-columns`，記錄這份備份涵蓋哪些
  欄位，遷移重試時直接沿用備份、不重複複製資料庫。不再需要備份時兩個一起刪。
  不需要 `--clean`、不需要刪資料庫檔案就能不再撞 schema 錯誤——`--clean`
  依然只透過 `DETACH DELETE` 清資料列、從不動資料表 schema，但這已經不是補
  這個缺口的機制了。真的發生遷移時，`egr` 會在 stderr 印一行訊息，說明加了
  哪些欄位、備份存在哪裡。`Function.provider`/`Class.provider`/
  `CALLS.provider` 在遷移的資料列上會回填成 `"tree-sitter"`（這是可確認的
  歷史事實、不是用猜的——這些欄位存在之前，tree-sitter 是唯一的擷取來源），
  所以遷移後馬上跑一次普通的 `egr index` 就能讓它們完全解凍；`CALLS` 邊的
  `confidence` 則刻意留 `NULL`（我們不知道某條歷史邊當初是哪個解析層級），
  所以 SCIP 疊加要*升級*那條特定邊，仍需要先跑過一次那樣的普通重新索引。
  這不會改變另一件既有、與此無關的事實：普通重新索引本來就會把
  `Function.confidence`（SAGE 回饋調整過的分數）重置回預設值 `1.0`，不論
  有沒有經過遷移——這個功能只防止遷移這個動作本身把該值毀掉，不防止遷移
  之後的一般重新索引。機制細節與其已知限制見
  `src/graph-db/schema-migration.ts`。
- 目前已對 `scip-dotnet`（C#）與 `scip-java`（Java）的輸出驗證過；理論上任何
  符合 SCIP 規範、對應到 tree-sitter 已支援語言的索引工具原理上都應該同樣可用
  （合併邏輯本身與語言無關），但實際上尚未對第三種索引工具實測過。

輸出會多一個 `scip` 區塊：`documentsInIndex`（`.scip` 檔裡的文件數）、
`filesMatched`（其中有多少與 `<dir>` 自身的檔案重疊——小於
`documentsInIndex` 是正常現象，例如索引工具看得到、但 `egr` 刻意略過的
編譯器產生檔）、`definitionsResolved` / `definitionsUnresolved`、
`callsEmitted`，以及兩個略過計數 `callsSkippedNoEnclosingCaller` /
`callsSkippedUnresolvedTarget`。若檔案有匹配到、但解析結果是零，人類可讀輸出
會多印一行 `WARNING`，而不是把全零結果悄悄當成成功回報。

### `watch <dir> [--debounce <ms>] [--docs] [--exclude <glob>]...`

讓圖譜跟著檔案走，不必手動跑 `egr index`。它先用 `egr index <dir> --incremental` 補齊一次、印出 `[watch] ready`，
然後監看 `<dir>`：原始碼檔案最後一次變動後 `--debounce` 毫秒（預設 500），**再跑一次同樣的增量索引**。
這裡沒有第二套索引邏輯：新增的只有觸發，索引就是上面 `--incremental` 說明的那一個（對每個檔案做雜湊、只解析內容有變的檔案、只寫入差異）。
它會一直執行，直到你停止（Ctrl-C，或在有 SIGTERM 的平台上用 SIGTERM；Windows 沒有 SIGTERM）。在 macOS、91 個檔案的目錄、`--debounce 300` 的實測：
存檔後 0.75 到 1.0 秒，查詢就回傳得到改動（三次；含 0.3 秒的去抖動與啟動查詢的時間）。

```bash
egr watch .                        # 放在終端機或行程管理員底下一直跑
egr watch ./src --debounce 1000 --exclude "generated/**"
# [watch] watching /work/proj (debounce 500 ms); catching up first with: egr index . --incremental
# [watch] index done (initial): incremental: indexed in full — no parse-health manifest yet (first index of this graph); 210 file(s) parsed, state saved for the next run
# [watch] ready
# [watch] index done (src/model.ts): incremental: 1 file(s) parsed (1 changed, 0 new), 209 reused unchanged, 0 removed; graph updated: 0 node(s) and 0 edge(s) removed, 0 node(s) added, 3 edge(s) written [2026-12-17 16:20:31, took 0.9 s, 1.4 s after the change]
```

- **一行紀錄說了什麼。** 改了什麼、`egr index` 印出的摘要，方括號裡是這次執行的結束時間、花了多久（等待被鎖住的圖譜也算），
  以及距離第一個變動多久。要留紀錄：`egr watch . >> watch.log 2>&1`。
- **什麼會觸發一次執行。** 變動的檔案是 `egr index` 會讀的：有原始碼副檔名的檔案、**沒有**副檔名的檔案
  （有 shebang 的 shell 腳本是依內容索引的），以及 `.md`（只在加 `--docs` 時）。不會觸發的：index 從不走訪的目錄底下的一切
  （`node_modules`、`.git`、`.engram`、`dist` 等；見 `egr --help`），所以圖譜自己的檔案不會觸發自己；
  `--exclude` 排除的路徑（與 `egr index` 相同的 glob）；其他所有副檔名；
  圖譜自己的檔案（`<graph>.db`、它的 `.wal`、parse-health manifest 與增量狀態檔），不論圖譜放在哪裡，
  即使放在 `<dir>` 裡面、檔名沒有副檔名也一樣。找不到事可做的一次執行，只花雜湊的成本。
  `--docs`、`--exclude`、`--graph`、`--isolation` 會原樣傳給索引執行。持續不斷的存檔不會把一次執行無限期往後推：
  最晚 5 秒（或四倍去抖動時間，取較長者）後就會開始。
- **只在執行進行中才持有圖譜。** 每次執行都是一個子行程（`egr index <dir> --incremental`，用同一個 `node`、同一個 `egr` 啟動），
  所以寫入鎖只存在於那一次執行的長度，行程結束就釋放。`egr mcp` 與終端機查詢在兩次執行之間照常運作，
  `egr watch` 閒置時也能手動跑 `egr index`。**正在執行當中**到達的查詢，會像其他查詢一樣等它結束（MCP server 會重試約 5 秒）。
  監看行程本身從不開啟圖譜。
- **圖譜被別人鎖住時**（另一個 `egr index`、`egr serve`、一個很長的查詢）：這次執行被拒絕，監看器印出
  `[watch] graph is locked by another writer; retry 1 in 500 ms (…)`，之後等 0.5 秒、1 秒、2 秒……
  （每次最多間隔 15 秒）再試，試到成功為止。不會有東西遺失：下一次成功的執行會索引自上次成功以來的所有變動。
  執行因其他原因失敗時，會印在 stderr（`[watch] index failed (…); watching on: …`），監看繼續；下一次變動再試。
  如果**第一次**補齊就失敗，`egr watch` 以 `1` 結束（寫不進去的圖譜不值得監看）。
- **印出來的補齊指令就是它實際執行的指令。** `catching up first with: egr index . --incremental --docs --exclude 'gen/**'` 帶有每一個會傳下去的選項（`--docs`、`--exclude`、`--graph`、`--isolation`），shell 會拆開或展開的參數都加了引號，所以那一行可以直接貼上執行。失敗訊息叫你手動索引時指的也是同一條指令。
- **依要求停止不算失敗。** 第一次索引在等另一個行程持有的鎖時，按 Ctrl-C（或送 `SIGTERM`），會印 `[watch] stopping: not waiting for the lock any more` 並以 `0` 結束，不會有 `failed` 那一行；有執行進行中時，則先讓它跑完。真的失敗的執行仍以 `1` 結束。
- **檔案無法再被監看時，它會停下並說明**（以 `1` 結束），不會什麼都看不到還繼續執行：
  `[watch] stopped: the file watcher failed (…), so changes are no longer seen. …`，接著說明要調高或關掉什麼，
  以及手動索引的指令（`egr index <dir> --incremental`）。一開始就無法監看時，訊息是 `egr: cannot watch <dir>: …`，不會索引任何東西。
  - **Linux** 是逐個目錄監看，需要的監看數等於 `egr index` 會走訪的目錄數（`node_modules`、`.git` 與 `--exclude` 排除的目錄不占用）。
    上限是 `fs.inotify.max_user_watches`，由同一個使用者的所有程式共用；用完時錯誤訊息寫的是 `ENOSPC`，在這裡不是指磁碟滿了。
    執行中新建立的目錄也算：無法監看它時，`egr watch` 就在那時停下。
  - **macOS 與 Windows** 用一個系統監看涵蓋整棵目錄樹。
  - 0.17 以前，監看錯誤只記一行就繼續執行；在 Linux 上，一開始就不夠用的上限完全不會被發現
    （30 個目錄、上限 20 個監看的實測：有 21 個目錄的修改從未被看到）。
- **切換分支。** 所有分支共用一張圖譜時（預設），checkout 就是一批檔案變動：一次去抖動，然後一次執行處理全部
  （超過 5 秒的 checkout 可能需要第二次）。使用 `--isolation git-branch` 時，新分支是另一張圖譜；版本庫的 `HEAD` 也在監看之列，
  所以沒有改到任何檔案的切換（`git switch -c new`）也會更新那張圖譜。
- **工作樹（worktree）。** 修改 `<dir>` 裡的 git 連結工作樹不會觸發執行：`egr index` 不走進去，因為那是已經索引過的程式碼的副本。
  要跟隨某個工作樹，就在它裡面執行 `egr watch`；圖譜位置用預設值時，每個工作樹各有一張圖譜（啟動時所在目錄的 `.engram/graph.db`）。
- **它只跟隨目前的工作目錄**，不處理更早的提交。要讀歷史的是 `egr cochange`（哪些檔案常一起改）與 `egr refs check`（哪個提交移除了某個名稱）。
- **停止**（Ctrl-C，或在有 SIGTERM 的平台上用 SIGTERM）時會讓進行中的執行先完成（並說明這件事），然後以 `0` 結束；
  再送一次訊號則殺掉該次執行並以 `1` 結束。終端機的 Ctrl-C 會送給前景行程群組裡的每個行程，所以每次執行都在自己的行程群組裡啟動：
  只有監看器聽得到它，它等著的那次執行不會被打斷。（在 macOS 上實測：第一次補齊索引進行中，對整個行程群組送 SIGINT。
  Windows 沒有 SIGTERM，而 Ctrl-C 在那裡是否不打斷執行，未測試。）如果監看器被強制殺掉（SIGKILL、關閉終端機），
  已經開始的那次執行不會跟著被殺：它自己跑完並釋放圖譜。這次執行的 stdout 與 stderr 是接到監看器的管線，
  此時管線已經關閉；`egr index` 會忽略因此產生的寫入錯誤（管線已關，與 `egr index … | head` 相同），
  照常把寫入前日誌（WAL）併回圖譜並以 `0` 結束。
  **重新啟動監看器時若看到 `[watch] graph is locked by another writer; retry …`，表示舊監看器留下的那次執行還在跑。**
  等它結束即可：新的監看器會自己重試，那次執行結束後就繼續。等待的時間約等於那一次索引的耗時，再加上至多 15 秒的重試間隔。
  管線被關閉的行為，以及 `detached` 與 Ctrl-C 的行為，在 Windows 上未測試。
- **有語言不在圖譜裡嗎？** 建立索引的那台機器沒有某個語言的文法時，`egr index` 結尾會印 `skipped: N <Language> file(s) — … these files are NOT in the graph …` 與要安裝什麼，專案裡沒有該語言的檔案就完全不提。同一件事也記在 parse manifest 裡，所以之後的回答都帶得到：`egr blindspots`（MCP 工具則是 `skippedLanguages`）會說「none among the N files that were read — but the graph is not the whole project」，而不是「all parsed cleanly」（`egr signatures` 與它的 MCP 工具說的一樣，同樣有 `not in the graph:` 那幾行，答案裡也有 `skippedLanguages`）；答案落在含有這類檔案的目錄裡或其底下的查詢，則會說 `⚠ possibly incomplete: TypeScript files near this result are not in the graph …`（`indexHealth.possiblyIncomplete` 加上 `missingLanguagesNear`，整張圖的則是 `indexHealth.skippedLanguages`）。`egr index --json` 帶有 `code.skippedLanguages`（`language`、`label`、`package`、`reason`、`files`）；結束碼與沒有這項時相同，是 `0`。裝好工具鏈後再跑 `egr index <dir>`（`--incremental`、`--changed-from` 也可以）就會把這些檔案納入並移除這筆紀錄。
- **egr 不讀的檔案類型。** 沒有任何支援語言涵蓋的檔案（`.aspx`、`.cshtml`、`.sql`……）不在圖譜裡；`--docs` 讀進的文件不算在內。`egr index` 結尾會說有幾個，數量也按各個建索引的資料夾記在 parse manifest：`egr blindspots` 與 `egr doctor` 逐類列出非二進位檔的數量（`--json` 與 MCP 工具裡是 `notIndexed`）。其中有頁面、樣板、樣式或 SQL 時（程式可能從那裡被使用），`callers`、`callees`、`implementers`、`implemented-by`、`explore`、`diff-impact`、`affected-tests`、`diagram` 也會說：`⚠ not indexed: 2 file(s) of types egr does not read (.aspx 2) — this answer did not look in them …`。文件、資料檔、圖片不會讓查詢多這一行，它也不會設 `possiblyIncomplete`。加 `--json` 時，只有 `explore`、`diff-impact`、`affected-tests` 以資料帶出（`indexHealth.notIndexed`：`files`、`extensions`）；其餘指令把這行印在 stderr，stdout 的格式不變。`diagram` 不論有沒有 `--json` 都印在 stderr；`affected-tests --list` 不印。舊版 egr 建的索引沒有這份數量：`blindspots` 與 `doctor` 會說不知道（`unknownRoots`），不會寫 0，重跑一次 `egr index <dir>` 後才有。
- **索引的是哪一版程式？** `egr index` 按各個建索引的資料夾記下開始時簽出的提交與分支、當時有沒有未提交的修改（圖譜自己的檔案不算）；不是 git 專案、沒裝 git 或 git 失敗時記下原因，不會讓索引失敗。`egr blindspots` 與 `egr doctor` 一律顯示（`--json` 裡是 `indexVersions`）。上面列的指令只在資料夾現在的**提交和索引時不同**時才說：`⚠ the index is of branch main at 1a2b3c4d5e6f, the working folder is now at branch next at 7f8e9d0c1b2a — run …`，同一提交的另一個分支不會多任何東西。加 `--json` 時，只有 `explore`、`diff-impact`、`affected-tests` 以資料帶出（`indexHealth.indexedElsewhere`：`indexed` 與 `current`，各有 `commit` 和 `branch`）；其餘指令把這行印在 stderr，stdout 的格式不變。`diagram` 不論有沒有 `--json` 都印在 stderr；`affected-tests --list` 不印。每次這類查詢都問本機的 `git`（不連網）。`egr watch` 在提交後也會更新紀錄，即使資料夾裡沒有檔案變動。舊版 egr 建的索引會顯示版本不知道（`version unknown`），重建後才有。
- **索引現在落後了嗎？** 凡是讀取 parse-health manifest 的回答——`callers`、`callees`、`implementers`、`implemented-by`、
  `explore` 的文字輸出，以及 `explore --json` 與 MCP 工具 `call_chain`、`implementers`、`implemented_specs`、`explore` 裡的
  `indexHealth`——在有已索引的檔案比索引新時都會說出來：`indexHealth.staleFiles` 是數量，`indexHealth.staleSample`
  列出最多 20 個，文字輸出則是 `⚠ index is behind: 1 file(s) changed since this graph was indexed (a.ts) — …`。
  `egr watch` 執行中，它只在存檔到隨後那次執行結束之間不是零。這個數字是整張圖譜的，不是這個答案的；
  沒有任何落後時就沒有這個數字（圖譜沒有其他要回報的事時，回傳裡完全沒有 `indexHealth`）。**它比較什麼：** manifest 列出的每個檔案，
  以修改時間對照索引執行開始的時刻；已不存在的檔案也算。**它看不到的：** 索引之後才建立的檔案（它不在 manifest 裡；
  監看器會索引它，但沒有東西先把它算進來），以及被修改的 Markdown 文件（文件不在 manifest 裡）。
  只被 touch 而內容沒變的檔案會一直算到下一次執行，因為那次執行比對的是雜湊。檢查的成本是每個已索引檔案一次 `stat`
  （MCP server 會把答案重用 1 秒）。
- **上一次索引有沒有結束？** `egr index` 在同一個 manifest 裡寫紀錄（`indexAttempts`，每個索引根目錄一筆）：
  執行開始時寫一筆，結束時再寫一筆，是 `succeeded`，或 `failed` 加原因。查詢讀取 manifest 時，若某個根目錄的上一次執行
  **沒有**好好結束，就會說出來：
  `` ⚠ the last index run of /work/proj (started 2026-11-24T06:30:00.000Z) failed: <原因> — … run `egr index /work/proj` again ``；
  若那次執行只寫了開始、沒有結束（行程被殺、機器斷電、終端機被關），則是
  `… wrote no ending: it was stopped before it finished — …`。JSON 裡是 `indexHealth.lastIndexAttempts`，
  每個這樣的根目錄一筆：`root`、`outcome`（`"failed"` 或 `"interrupted"`）、`startedAt`、`fix`；
  只有 `failed` 另有 `finishedAt` 與 `error`（`interrupted` 沒有結束時間，也沒有原因）。它只陳述發生了什麼，不判斷圖譜是否過舊。
  行程還活著的執行視為進行中，不會被報告。上一次成功的圖譜，以及舊版 egr 寫的 manifest（沒有紀錄），都不會多出任何東西：
  **沒有這一行，不等於上一次一定成功**，只表示沒有任何紀錄說它沒成功。紀錄由 `egr index` 自己寫，所以 post-commit hook、
  開 shell、`egr watch` 與手動執行都涵蓋。圖譜被別的寫入者鎖住時不會寫（那次執行根本沒開始）；manifest 寫不進去時只會在
  stderr 出現警告，索引不會因此失敗。
- **限制。** 它使用 Node 的 `fs.watch`：macOS 與 Windows 用 `recursive: true`，Linux 一次只能監看一個目錄（見上）。每次執行都會雜湊每個檔案，所以在非常大的目錄樹上，
  一次執行的成本是讀完整棵樹的成本，而不是改動本身的成本。**未在 Windows 上測試**；檔案被其他程式占用時的行為未驗證。

### `diagram [--depth N] [--path <dir>] [--include-tests] [--json]`

把索引過的專案「目錄之間的呼叫」印成 Mermaid `flowchart`（stdout）。只讀圖與 parse manifest，不寫入、不連網、不用模型。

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

- **節點是目錄。** `--depth N`（預設 2）決定幾層目錄併成一個節點：`src/a/deep/x.ts` 在深度 2 屬於 `src/a`，深度 1 屬於 `src`。最上層的檔案屬於 `.`。`--path <dir>`（相對於 `egr index` 的目錄）只畫該目錄之下，層數也從它之下起算；只有一端在裡面的呼叫不畫，數量寫在圖下方。一個圖裡有多個索引目錄時，節點前面會加上各自的名稱。
- **箭頭是跨目錄的呼叫**，標籤是（呼叫端函式, 目標函式）的對數。
- **線型說明依據。** 只要其中一個呼叫的呼叫端檔案匯入了目標檔（含再匯出），就畫**實線**；否則畫**虛線**，標籤寫原因：

  | 標籤 | 意思 |
  |------|------|
  | `no import` | Python、TypeScript、JavaScript：找不到匯入，這條線只靠名字。 |
  | `import possible` | 有東西可能指到該檔，但原始碼說不準：路徑別名或套件名稱的尾段像該檔路徑、匯入的模組會再匯出該檔的東西，但 egr 看不出這個名稱是不是從那裡來的；或 Python 的 `import a.b` 解析不到，而尾段像該檔路徑。 |
  | `import n/a` | egr 不讀該語言的匯入（Java、Kotlin、C#、Go、PHP、Ruby、Rust、Swift、Dart；其中有些在同一套件內本來就不必匯入），或呼叫跨語言。C、C++ 與 shell：`#include`／`source` 指到目標檔就是實線，其餘是 `n/a`。 |
  | `import unknown` | 圖裡沒有紀錄（舊版 egr 建的）。stderr 會說要跑哪個指令。 |

  實線但只有部分呼叫對有匯入時會寫明：`50, 40 with import`。
- **實線不代表每個呼叫都正確。** 紀錄是以「檔案對」為單位。egr 依名字連錯函式的呼叫仍算在數字裡；若呼叫端檔案為了別的東西匯入了那個檔案，它還會算進「with import」。最常見的是對某物件的呼叫（`args.join()` 連到專案裡叫 `join` 的方法）。要依賴某條箭頭前，先看 `--json` 的 `basis`。
- **預設不畫測試碼**（依路徑判斷，與 `explore` 相同），數量寫在圖下方；`--include-tests` 才畫。
- **最多畫 40 個目錄**，取呼叫最多的；其餘在圖下方列名，並說明怎麼辦（調小 `--depth`、用 `--path` 縮小）。Mermaid 本身超過 500 條箭頭要調高 `maxEdges`，egr 會在 stderr 說明。
- **圖下方**以 `%%` 註解印出（渲染成圖後看不到）：各類節點與箭頭數、沒有箭頭的呼叫處、沒解析成功的檔案、略過的測試碼。索引之後改過的檔案寫在 stderr；沒解析成功的檔案若在 `basis` 列出的呼叫對裡，也會寫在 stderr，全部的數量看圖下方。
- **只畫呼叫。** 只匯入、從不呼叫的依賴（型別、常數）沒有箭頭。不在任何函式裡的呼叫沒有呼叫端，只計數。
- **`--json`** 給 `depth`、`path`、`includeTests`、`nodes`（`directory`、`functionPairs`）、`edges`（`from`、`to`、`functionPairs`、`importEvidence`：`yes`｜`possible`｜`no`｜`not-applicable`｜`unknown`、`evidenceCounts`、`basisTotal`、`basis`：最多 3 組，含 `callerFunction`、`callerFile`、`callerDefinitionLine`、`calleeFunction`、`calleeFile`、`calleeDefinitionLine` 與各自的 `importEvidence`）、`omitted`、`incomplete`、`needsReindex`。圖裡沒有呼叫的行號，兩個行號都是函式**定義**的位置。
- 升級後跑一次 `egr index <dir>`（加不加 `--incremental` 都可以）就會寫入匯入紀錄。`--depth` 必須是正整數；`--path` 之下沒有任何索引檔案是錯誤（exit 1）。沒有任何跨目錄呼叫時印出說明圖，exit 0。

### `page-refs <static-file> [--json]`

查哪些頁面引用這支 script 或樣式表。頁面是已建索引資料夾下的 `.aspx`、`.ascx`、`.master`、`.cshtml`、`.html`、`.htm`（不分大小寫），沿用上次建索引的 `--exclude` 與索引一律略過的資料夾；讀的是 `<script src>` 與 `<link href>`。查詢時才從磁碟讀：不往圖譜加東西、不增加建索引的時間、也不取鎖。檔案可以給相對於目前位置的路徑，或相對於已建索引資料夾的路徑。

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

- **`resolved`**：相對路徑、`/` 或 `~/` 開頭、`<%= %>` 裡的 `ResolveUrl("~/…")`、`@Url.Content("~/…")`，而且能對到這個檔。`~/` 從應用程式根目錄算起，`/` 從網站根目錄算起；兩者都在頁面與已建索引資料夾之間找（也看 `wwwroot` 底下）。只有一層有這個路徑時就是它。多層都有時，`~/` 路徑歸應用程式根目錄，由專案檔（`.csproj`、`.vbproj`）、`Global.asax` 或 `wwwroot` 資料夾標示；`/` 路徑不用這個方式決定，因為這些標記看不出網站根目錄在哪。決定不了的列在 `name-only` 並附原因。磁碟上沒有大小寫完全相同的檔名時才忽略大小寫。網址照原文印出（含查詢字串），可以看版本參數有沒有換。
- **`name-only`**：網址有一部分要執行時才知道（`<%= %>`、`@Model…`、`{{ }}`、`${ }`），其餘部分以這個檔名結尾；或 `~/`、`/` 路徑可能是這個檔也可能是另一個（`reason` 會寫明）。只是待確認的候選；分開列，不併入 `resolved`。
- 註解裡（`<!-- -->`、`<%-- --%>`、`@* *@`）和 script 內文裡的引用不算。指向其他伺服器的網址不列。
- **查不到的**：打包設定（例如 `BundleConfig`）、`ScriptReference` 控制項、頁面執行時由程式加上的 script 或樣式、CSS 或 JavaScript 裡的 import。每個答案都會寫這一點：**清單是空的，不代表沒有人用這個檔**。
- 讀不到、或超過 2,000,000 位元組的頁面會列出，答案標為不完整（`status: "incomplete"`、`unreadable`）。
- 有沒有引用，結束碼都是 `0`；答案不完整時仍是 `0`，並在 stderr 說明。檔案不存在、不在已建索引資料夾內、給的相對路徑在多個已建索引資料夾都有同名檔（而目前位置沒有這個檔）、或還沒建過索引時是 `1`。
- `--json` 有 `file`、`root`、`status`、`resolved`、`nameOnly`（`page`、`line`、`url`、`match`，圖譜有多個資料夾時另有 `root`；無法決定的 `~/`、`/` 路徑在 `nameOnly` 裡另有 `reason`）、`pagesRead`、`unreadable`、`note`。MCP 工具 `page_refs` 回傳同樣內容。

### `explore <topic> [--path <dir-or-file>] [--limit N] [--max-chars N] [--include-tests] [--json]`

還沒有符號名稱時（X 怎麼運作／Y 在哪裡處理），先跑這個指令，再考慮 grep（XSPEC-531）。其他查詢都需要你已經有的名稱（函式、規格編號）；
這個指令直接接受一句話。`<topic>` 是一個句子或幾個字詞（取 `explore` 之後的全部文字，所以引號可省略）。不使用模型。
它一次印出：

1. **名稱或檔案路徑**與字詞相符的符號（camelCase、snake_case 與複數會被折疊，「how」「does」這類疑問詞會被丟掉）；
2. 它們呼叫與被呼叫的函式，往外兩層，以相符處為起點用 seeded PageRank 排序；
3. 所列符號之間的呼叫路徑（`ServeHTTP → handleHTTPRequest → Next`）；
4. 每個符號的原始碼，從記錄的行號讀到該檔下一個定義之前（最多 40 行）；
5. 最相關的幾個符號，**改了它會影響誰**（`Impact` 區塊）：直接呼叫它的函式，以及走得到它的測試。

```bash
egr explore "how does it route requests through its middleware chain"
egr explore "where is the session token validated" --path src/auth --max-chars 3000
```

`--path` 把搜尋限制在某個目錄或檔案之下，路徑相對於 `egr index` 所給的目錄（與輸出中顯示的檔案路徑同一種形式）。
`--limit`（預設 12、最大 50）是列出的符號數。**`--max-chars`（預設 6000、下限 400、上限 200000）限制整份輸出的長度**，
文字與 `--json` 都一樣。超出範圍的值會被夾住，不是錯誤：`--limit 100` 列出 50 個符號，`--max-chars 100` 被調高到 400，
`--max-chars 500000` 被降到 200000（`--json` 的 `maxChars` 寫明實際用了多少）。放不下時，先從最不相關的符號開始拿掉原始碼，
再拿掉符號，並用「Not expanded」一節列出被拿掉的內容（`--json`：`notExpanded`，並有 `truncated: true`）。
不會靜默截斷。最後一節 `Next:` 給出可接著用的點查詢（`egr callers <name>`），絕不從測試程式碼或被當成雜訊排後面的符號起算。

**Impact：改了一個符號會影響誰**（dev-platform #266）。前五個既不是測試程式碼、也沒有被當成雜訊排後面的符號，回答裡會有一個 `Impact` 區塊，分兩份清單，查法與 `egr callers` 和 MCP 工具 `call_chain` 相同：`callers` 是直接呼叫該符號的函式（不含測試程式碼），`tests` 是測試檔裡走得到它的函式，最多往外 3 層呼叫，自己直接呼叫它的排前面。測試檔裡不只有測試函式：測試會經過的輔助函式也會列出。每一筆寫成 `name (file:line)`，`line` 是定義開始的行號。`--json` 把它放在符號的 `impact`：`{ "callers": ["ServeHTTP (gin.go:21)"], "callersTotal": 1, "tests": ["TestEngineServeRunsMiddleware (gin_test.go:9)", ...], "testsTotal": 3 }`，清單被截短時才有 `fullList`，內容是能拿到完整清單的 `call_chain` 呼叫；文字輸出則是一行 `full list: egr callers <name> --depth 3 --file <file>`。清單最多 5 筆，版面不夠時更少；`callersTotal` 與 `testsTotal` 永遠是完整數量，文字輸出以 `(+N more)` 表示。這一節最多佔用 `--max-chars` 在不含原始碼的回答之後剩下版面的 40%，其餘留給原始碼；放不下的符號會在「Not expanded」寫成 `impact left out for: ...`（`--json`：`notExpanded.impact`，並有 `impactTotal`），完整內容用 `egr callers <name> --depth 3` 取得（`--json`：名稱有列出時，`notExpanded.impactFullList` 是同一個查詢的 `call_chain` 呼叫）。**不論有沒有 `--include-tests`，測試都會列出**：那個開關只決定測試程式碼要不要當成符號列出。`callers: none found in the graph` 是呼叫關係邊的說法，不是「沒有人呼叫」的證明：經由介面、當參數傳入的回呼函式或反射的呼叫沒有邊。JavaScript 與 TypeScript 的測試檔（`test/`、`tests/`、`__tests__/`、`*.test.*`、`*.spec.*` 等，只有測試檔）裡，`it`、`test`、`describe` 與它們的 hook 的回呼是圖裡的函式（名稱 `it: <標題>`、`describe: <標題>`），所以 `it("...", () => { ... })` 裡的呼叫有呼叫者；舊版 egr 建的圖，重新索引檔案後才有。

**minified（壓縮過的程式碼）檔與單一字元的名稱**也照同樣方式降排名（`explore` 與 `god-nodes` 都是）：檔名是 `*.min.*` 的函式或類別（`--json` 的 `noise` 是 `minified-file`），以及名稱只有一個字元的，例如 `$`、`t`（`single-char-name`）。主題本身就是那個檔或那個名稱時不降：主題裡寫了檔名（`bootstrap.bundle.min.js` 或 `bootstrap.bundle.min`）；單一字元的名稱在主題裡單獨成詞（`a` 與 `I` 只認寫成程式的 `` `a` `` 或 `a()`）；兩個字元以上的名稱，要整個主題就是它，或在主題裡寫成程式碼（用反引號括住或後面加 `()`）。只打一個字元的主題仍然沒有可搜尋的字，照舊是錯誤。`god-nodes` 沒有主題，所以一律降。

**預設不列出測試程式碼**（`*_test.go`、`*.test.*`、`*.spec.*`，以及 `test/`、`tests/`、`__tests__/`、`__test__/`、`testdata/` 下的檔案）：測試會重複它所測功能的字詞，分數因此高過程式碼、佔掉版面。它們既不列出、也不用來沿呼叫關係往外走，回答會說明略過了幾個（`--json`：`testsLeftOut`）。`--include-tests` 則把它們當一般程式碼列出。名稱過於泛用的函式（`has`、`get`、`save`、`error`、`config`、`init`、`new` ⋯⋯）與建置／工具設定檔中的函式（`vite.config.*`、`*.config.*`、`scripts/`）排名會降為原本的十分之一（`--json`：`noise`），版面有空間時仍會列出。**這兩條規則可能抓得比你預期的多：** `start`、`run`、`open` 在泛用名稱清單裡，`testdata/` 目錄算測試程式碼，所以預期中的符號不見時，先看 `testsLeftOut` 與 `noise`。完整規則是 `src/code-graph/explore.ts` 的 `isTestPath` 與 `GENERIC_NAMES`，也寫在 [MCP.md](./MCP.md) 的 `explore` 那一列。輸出的列表之後有一句話（`--json`：`note`）：每個 snippet 是該檔案從那一行開始的原文（最多 40 行、到下一個定義為止），不是整個檔案；沒有顯示的內容由 `Not expanded` 列名。

`NO MATCH`（`--json`：`status: "no-match"`，結束碼 `0`）表示沒有任何符號或檔案路徑含這些字詞。這不等於「程式碼沒有做這件事」：
名稱可能用了別的字，或程式碼根本沒有被索引。問句含中文、日文或韓文字元時，訊息還會說程式碼裡的名稱多半是英文，請改用英文關鍵字再查；
這些文字沒有斷詞，連續的一段仍算一個字詞，只在它與拉丁字母或數字相接處切開（`解析parseInvoice流程` 會以 `解析`、`parse`、`invoice`、`流程` 搜尋）。顯示時沒有原始碼的符號會說明原因：檔案位置未知（經 MCP `index_code`
填入的圖沒有索引根目錄）、已被移動，或索引之後已被修改（請重新執行 `egr index`）。主題沒有可搜尋的字詞、圖中沒有程式碼，
或 `--limit`／`--max-chars` 不合法，結束碼為 `1`。

唯讀：只做 `MATCH` 查詢與讀原始碼，排名在行程內計算（不用 ALGO 擴充），所以另一個行程正在讀圖時也能執行，且不需要網路。

### `callers <symbol> [--depth N] [--file <path>] [--text-check]`

（可遞移，最多到 `--depth`，預設 1）呼叫 `<symbol>` 的函式。「改這個會牽動什麼？」

```bash
egr callers callChain --depth 2
```

圖裡沒有的符號是**錯誤**——結束碼 `1`，訊息 `no function named "X" is in the graph`（有相近名稱時一併列出），
不是 `(none)`。結束碼 `0` 的 `(none)` 代表：回答的那個函式在圖裡，只是沒有人呼叫它。自 0.20 起，下面說的兩種寫法
即使沒有函式叫那個名字也會回答：`類別.方法`，以及只有一個相近名稱的長名稱。
（到 0.12.0 為止，兩者都印 `(none)` 並以 `0` 結束。）

**多個函式共用同一個名字時，會回答，而且答案會說明這件事。** 符號以名稱比對，所以定義在兩個檔案的 `render`，
兩邊的呼叫者會在同一份清單裡。這份清單過去看起來像單一函式的呼叫者。現在輸出會說明合併了幾個定義，
並把每個定義列成 `file:line`：

```text
callers(render):
  ⚠ merged: "render" is defined 2 times (a/render.ts:2, b/render.ts:2); this answer combines all 2. Narrow it to one with --file <path>.
  pageA (a/render.ts)
  pageB (b/render.ts)
```

`--file <path>` 只問該檔案裡的定義（`--depth` 往上追到的呼叫者，也只屬於該定義）。路徑用 `egr` 印出的那種寫法；
`./` 開頭、絕對路徑、或只寫尾段都可以，但尾段必須剛好對到一個定義所在的檔案（若兩個檔案都以 `render.ts` 結尾，
就要寫 `a/render.ts`）。回答時會註明這只是多個定義中的一個
（`narrowed to the definition at a/render.ts:2 (1 of 2 definitions of "render")`）。
**指定的檔案裡沒有這個符號的定義，是錯誤**——結束碼 `1`，並列出真正定義它的檔案；尾段對到多個檔案同樣是錯誤；
兩者都不會印成 `(none)`。若同一個檔案把名字定義了不只一次（兩個類別各有 `paint` 方法，或**同一個類別的兩個多載**：同一個 C# 檔裡的 `validate(A)` 與
`validate(B)` 節點 id 相同，在圖裡是同一個節點），`--file` 分不開它們，答案會明說，而不是假裝選了其中一個。多載的行號在索引該檔時記錄（`Function.definition_lines`；較舊的圖在下一次有寫入的指令開啟它時會補上這個欄位，重新索引該檔後才會回報多載）。
凡是兩個定義會得到同一個 id 的語言都一樣：C#、Java、Kotlin、C++、Swift、Go（兩個型別各有同名方法），以及 Python、Ruby 的重複定義。讓每個多載各自成為一個節點，目前還沒做。

`--json` 仍是以前的純陣列，兩種情況例外：以相近名稱回答（見下）與 `--text-check` 會輸出物件。
腳本在解析陣列，而陣列沒辦法說明自己。答案合併了多個定義時，
同一句 `⚠ merged: …` 會寫到 **stderr**（stdout 不變，`JSON.parse` 照舊可用；丟掉 stderr 的腳本看不到這句警告）。
要把定義當資料取得，請用 MCP 工具 `call_chain`（`definitions`、`mergedDefinitions`）。只有一個定義的名字，除了下面這一行，兩個輸出串流都與以前完全相同。

**有同名呼叫不在清單裡時，答案會說。** 索引會略過無法連到單一函式的呼叫（`ambiguous`，見 `index`），
以及不在任何函式裡的呼叫。這個名稱若有這樣的呼叫位置，最後會多一行寫出數量；
算的是整個圖裡這個名稱的呼叫，用 `--file` 時也一樣：

```text
callers(setState):
  update (use.ts)
  ⚠ 2 more call site(s) of the name "setState" were not linked to a function, so their callers are not listed; search the source for the name to find them.
```

用 `--json` 時，這一行同樣寫到 **stderr**，陣列不變。同名呼叫全部連上時沒有這一行；
圖的索引沒有記錄這項資訊時（較舊的 egr，或 MCP 的 `index_code` 工具）也沒有。
MCP 工具 `call_chain` 目前還不提供這個數量。

**`類別.方法` 只問那個類別的方法**（自 0.20 起）。`egr callers DecoratorInfos.build`（`DecoratorInfos::build`、
`DecoratorInfos#build` 也可以；前面可以寫外層類別，`Outer.Inner.method`）只回答 `DecoratorInfos` 的 `build`。
同一類別在多個檔案都有這個方法時，照「多個函式同名」的方式回答，`--file` 可以縮小範圍。圖裡有一字不差的名稱時，照原樣使用。
`callees` 與 MCP 工具 `call_chain` 讀法相同。答不出來時，錯誤訊息會說明原因，不會改答別的東西：

- 類別在、方法不在：列出該類別最多五個方法（不含繼承來的：圖裡沒有繼承關係），以及哪些類別有這個方法；
- 找不到這個類別：列出有這個方法的類別（或一般函式），如果有的話；
- **Go**：方法寫在型別外面，圖裡的方法沒有記型別，同一檔案裡兩個型別的 `Close` 是同一個節點。`Server.Close`
  會被拒絕並說明分不清；請改問 `Close`。C++ 在類別外定義的方法（`void A::save()`）與 Kotlin 擴充函式也一樣。
  類別內部也有這個方法時，回答那一個，並用一行說明哪些定義沒有算進來。

方法前面只能是類別，不認模組、套件或檔名（`模組.函式` 不支援）。這只是縮小查詢範圍，呼叫連線本身沒有變準。

Rust、C++、Kotlin、Swift 等只靠名稱連結呼叫的語言，同一檔案有兩個同名方法時，檔案內的呼叫會全部連到其中一個。
這種方法的答案會註明這件事。

**字面很接近、且只有一個相近名稱時，直接回那個名稱的結果**（自 0.20 起）。這是字面比對，不是拼字檢查：
名稱相近的另一個函式（`fetch_user_account_record` → `fetch_user_account_records`）也可能被拿來回答，請看第一行。
下列條件全部成立才會：沒有函式叫這個名字；寫法不是 `類別.方法`；「Did you mean」規則剛好找到一個名稱；
兩個名稱都至少 12 個字元，單字數也相同（只差分隔符號或大小寫的除外）；至少 85% 沒有變（編輯距離除以較長名稱的長度）；開頭底線相同，名稱裡所有數字也相同；
每個不同的單字，兩邊相同的開頭至少占較長那個單字的 70%（`decorative` 對 `decorator` 可以，`transfer` 對
`transform` 不行）。有給 `--file` 時，相近名稱必須定義在該檔案。第一行會寫明回答的是誰：

```text
no function named "_decorative_infos_for_class" is in the graph — these are the results for "_decorator_infos_for_class".
callers(_decorator_infos_for_class):
  uses_it (deco.py)
```

結束碼是 `0`。這時 `--json` 輸出 `{"requestedSymbol": "...", "symbol": "...", "graph": [...]}`，不是純陣列，
腳本才不會把另一個名稱的呼叫者當成原本問的；同一句話也寫到 stderr。會寫入圖的指令（`feedback`）只認一字不差的 id。

**`--text-check` 用文字搜尋核對圖上沒連到的位置**（自 0.20 起）。它讀索引裡的檔案（磁碟上現在的內容），在原本的回答後面列出寫著 `<symbol>(`、而圖上沒有連線的行。不加旗標時輸出一個位元組都不變。

```text
$ egr callers alpha --text-check
callers(alpha):
  beta (a.ts)
  ⚠ 1 more call site(s) of the name "alpha" were not linked to a function, so their callers are not listed; search the source for the name to find them.
text check: lines that say "alpha(" and have no link in the graph. Text matches, NOT verified callers (each can be another thing of the same name):
  top.ts:3
  searched 2 indexed file(s), 0 of them changed since the index. Not found: files added since, not indexed or excluded; calls under another name or without parentheses.
```

**這些是文字比對，不是呼叫者。** 那一行可能呼叫的是別的函式、同類別的方法，或剛好同名的參數。採信前先讀。清單是空的，也不代表沒有別處呼叫它。

- 最多列 20 行，並給總數。索引後改過的檔標 `[changed since index]`；索引裡但已刪除的檔只計數。
- 不列：註解與字串（`${...}` 與 f-string 裡的程式碼照樣搜尋）、定義與宣告、圖上已連到這個名稱的函式裡的呼叫。
- 只計數：寫在某個對象上的呼叫（`x.alpha(`、`A::alpha(`）；呼叫端檔案從專案外匯入這個名稱時的呼叫（用 `import` 匯入 Node.js 內建模組；Python 為索引裡沒有任何檔案對得上的模組，含第三方套件；來自 npm 套件的名稱照列）；加了 `--file` 時，圖上連到另一個同名定義的函式裡的呼叫。
- 找不到：改了名字的呼叫（`import { alpha as b }`）、不寫括號的呼叫（Ruby、shell）、透過變數等值間接呼叫；Go 的 `alpha[int](1)`、`alpha!()`、含括號的型別參數、`(` 寫在下一行；以及索引後新增、被排除或 egr 不索引的語言的檔案。
- 在這裡無法解析的檔案會計數，它的行原樣列出，註解與字串也在內。
- 加 `--json` 時輸出是物件而不是裸陣列：`{"graph": [...], "textCheck": {"name", "matches": [{"file", "line", "changedSinceIndex"}], "total", "notListed", "searched"}}`。`graph` 就是不加旗標時的陣列內容。`notListed` 計 `onSomething`、`importedFromOutside`、`linkedToAnotherDefinition`；`searched` 有 `files`、`changedSinceIndex`、`missing`、`unreadable`、`unparsed`、`rootsNotHere`。

在 5,625 個已索引的 JavaScript 與 TypeScript 檔上，八個名稱加旗標花 0.75～1.31 秒，不加約 0.40 秒（macOS，各跑一次；那批檔案每個都在 20 KB 以下）。檔案大就會更久：在一個只有 694 檔、但其中有大得多的檔案的專案上，一個很常見的名稱花了 1.2～1.6 秒。

### `callees <symbol> [--depth N] [--file <path>]`

`<symbol>`（可遞移，最多到 `--depth`，預設 1）所呼叫的函式。

```bash
egr callees createMcpServer
```

> `--depth` 會被夾到 `1..10`。符號以**名稱**比對；若名稱在多個檔案重複使用，所有相符者都會被納入。
> `callees` 對共用名字的規則和 `callers` 相同：輸出會說明合併了幾個定義，`--file` 可收窄，沒有該定義的檔案是錯誤，
> `--json` 同樣是純陣列，警告寫在 stderr，與 `callers` 相同（以相近名稱回答時同樣是物件）。

### `impact <spec-id> [--max-hops N]`

某個 spec 的影響鏈中的決策——哪些 `Decision` 節點透過直接的 `IMPACTS` 邊，加上多跳
`SUPERSEDES` 鏈（`--max-hops`，預設 3，夾到 `1..10`），影響此 `Spec`。

```bash
egr impact SPEC-001
egr impact SPEC-001 --max-hops 5 --json
```

每筆結果顯示決策 `id`、抵達方式（`direct` | `supersedes`）與其 `title`。

`impact` 與 `implementers` 只接受 **spec** 的 id。圖裡有這個 id、但它是別種節點時
（例如決策 `ADR-001`、文件、函式），會以 `1` 結束、說明它是哪一類節點，並指向
`egr related <id>`（列出與它相連的節點）。沒有任何節點用這個 id 時，才回報它不在圖裡。

### `feedback <type> <node-id> [--label L] [--source NAME]`

依一個回饋事件演化某節點的 SAGE 信心度。

- `<type>`：`test_fail`（負向、權重 1.0）、`test_pass`（正向、0.4）、
  `human_fix`（正向、0.6）、`status_change`（中性）。
- `--label`：`Function`（預設）| `Spec` | `Decision` | `Doc`。
- 節點以 **id** 比對（`Decision` / `Spec` 的 id 例如 `ADR-1` / `SPEC-1`；
  `Function` 則是 scope 限定的 id，如 `src/a.ts#a`）。
- `--source`：回報者的名稱。不寫，或寫空字串、只有空白，都算同一個「沒寫名稱」的來源。

```bash
egr feedback test_fail "src/api/server.ts#createServer"
egr feedback human_fix ADR-002 --label Decision
egr feedback test_pass "src/api/server.ts#createServer" --source ci
```

**同一個來源不能一直把節點往上加。** 一個來源在一個節點上加的減掉扣的（只算真的生效的量），
最多 0.25。自己扣掉的都加得回來（例外見下方舊版那一段）；另一個名稱有自己的額度；往下扣不設限。
沒寫名稱的回報不論從命令列、MCP 工具或 `POST /graph/ingest` 進來，都是同一個來源。
**來源名稱不驗證：** 換一個名稱就有新的額度，所以這擋的是重複回報，不是冒名。

有加分被擋下時，輸出會說明擋了多少與原因，`--json` 另有 `blocked` 與
`blockedReason: "source-limit"`：

```text
src/api/server.ts#createServer: 0.5 → 0.5 (0.1 not added: source "ci" has reached its limit of +0.25 on this node)
```

舊版建立的圖，節點比 1.0 少的部分算在沒寫名稱的來源頭上，所以不寫名稱的回報可以加回 1.0；
新版扣過分、之後又被舊版寫過的節點也一樣：只有不寫名稱的回報能全部加回，有名稱的來源重新從 +0.25 的額度算起。
這項功能本身不新增任何遷移，不會因此補欄位或備份。從來沒有信心度的節點由 0.5 起算，一個來源只能加到 0.75。

印出 `before → after`。圖裡沒有的 id/label 是錯誤（結束碼 `1`，`no Function node with id "X" is in the graph`）。

### `top <label> [--limit N]`

某標籤下信心度最高的節點，依信心度遞減。

- `<label>`：`Function` | `Spec` | `Decision` | `Doc`。
- `--limit`：預設 10，夾到 `1..1000`。

```bash
egr top Function --limit 20
egr top Decision --json
```

### `communities [--limit N] [--include-unclustered] [--json]`

函式呼叫叢集（對 `CALLS` 邊做 Louvain），每個成員一列，附其 `communityId`。在真實專案上，那就是圖譜裡的每個函式——`--json` 會有好幾 MB。`--limit N` 保留**最大的 N 個社群**，每個都帶著全部成員（大小相同時，社群 id 較小的在前）；它數的是社群，不是列數，因為半個叢集不是叢集。文字輸出在有截掉東西時會寫 `showing the N largest of M communities`。`N` 必須是正整數。

沒有任何 `CALLS` 邊的函式（沒人呼叫它、它也不呼叫任何人）不屬於任何社群；引擎把它們全部標成 `-1`。在真實專案上那有 1,813 個函式，成了最大的「社群」，把每個 `--limit` 都占滿。所以它們**不算社群**：不計入 `--limit` 與 `M`，也**不列出**，除非加上 `--include-unclustered`（這時它們標為 `unclustered`，`communityId` 為 `-1`）。它們的數量一律會回報：文字輸出的最後一行是 `unclustered: N function(s) have no CALLS edge and belong to no community`。

`--json` 印的是一份報告，不是單純的陣列（0.13.0-beta.5 起改變）：

```json
{
  "communities": [{ "id": "…", "label": "Function", "name": "ringOne", "communityId": 0 }],
  "communityCount": 2,
  "shownCommunities": 1,
  "unclustered": { "count": 3, "listed": false }
}
```

`communities` 和以前一樣放著各列（加了 `--include-unclustered` 時，也包含 `-1` 的那些列）；`communityCount` 是圖譜裡真正的社群數，`shownCommunities` 是 `communities` 裡放了其中幾個。需要 ALGO 擴充（見下文）。

```bash
egr communities --limit 5 --json
egr communities --limit 5 --include-unclustered
```

### `refs check <path...> [--json]`

檢查 Markdown 檔案或目錄中（反引號包住的）檔案路徑與符號／函式引用，對照圖與
`git` 是否仍然正確 —— 記憶筆記、CLAUDE.md／AGENTS.md、任何 `.md` 檔皆可。
唯讀：不會修改圖，也不會修改被檢查的檔案（見 EGR README
[「What EngramGraph does not store」](../../../README.md#what-engramgraph-does-not-store)
—— 這是查核員，不是第二個記憶庫）。每個引用只會得到以下四種答案之一，絕不用猜的：

- `present` —— 仍然解析得到。
- `moved` —— 檔案／符號在圖裡或磁碟上，但位置不同了。改名偵測使用
  `git log --diff-filter=R -M`；完全不在圖裡的純檔案（設定檔、文件）也一樣會查。
- `missing` —— 圖裡找不到，也查不到改名紀錄。
- `unresolvable` —— 資訊不足以判斷是存在還是消失（例如引用的是這個圖從未
  索引過的另一個 repo —— 絕不會回報成 `missing`，那會是一個假的確定性宣稱）。

抽取規則刻意保守：只處理反引號包住的字串，沒有路徑形狀或 `(...)`
呼叫形狀的裸字不會被抽取，同名函式若出現在多個檔案會列出候選而不猜測。

符號只有在「索引看得到的地方」的 git 歷史裡找到定義，才會是 `missing`。固定略過清單
（`dist`、`build`、`vendor`、`node_modules`……）底下、壓縮檔（`*.min.*`）、以及該根目錄上次索引所用的
`--exclude`（記在 parse-health manifest 裡）底下的歷史不算數：前端 bundle 裡的
`date:function(t){…}` 不能證明 PHP 的 `date()` 曾經是這個 repo 的函式。屬於語言或其標準函式庫
（PHP 的 `date`、`count`、`trim`；JavaScript 的 `parseInt`、`map`；C# 的 `ToString`；Python 的 `len`；
清單在 `src/cli/builtin-functions.ts`）而圖裡沒有定義的名稱，一律回報 `unresolvable` 並附原因，
不去搜歷史；專案自己定義了 `count` 的話，仍由圖回答。代價明說：repo 裡真的被刪掉、又剛好同名的函式，
會被報成 `unresolvable` 而不是 `missing`。`missing` 的符號，原因最後會附 `(defined in <路徑>)`
——那個 commit 的 diff 中含該定義的檔案（相對於索引根目錄），讓讀者自行判斷。

```bash
egr refs check MEMORY.md
egr refs check ./notes --json
```

### `cochange <file> [--limit N] [--commits N] [--max-files N] [--repo <dir>] [--json]`

從**本機 git 歷史**找出與 `<file>` 出現在同一批提交裡的檔案，次數多的在前（XSPEC-514 R2）。呼叫圖看不到「因為某個不是呼叫的理由而必須跟著改」的檔案（測試、文件、schema、同層模組）；歷史看得到。它只讀 `git`：不用模型、不連網，**也不開圖**，所以沒有 `.engram/graph.db` 時能用，別的行程占著圖時也能用。

```bash
egr cochange src/model.py --limit 5
#  cochange(src/model.py): 41 commit(s) used of the last 44 non-merge commit(s) that touched it (limit 200); 3 skipped for changing more than 30 files
#    17  src/schema.py
#    12  tests/test_model.py
#    ...
egr cochange --json -- -odd-name.py      # 檔名以 "-" 開頭：選項在前，再接 "--"，最後才是檔名
```

- **怎麼算。** 在碰過該檔的最近 `--commits`（預設 200）個**非合併**提交裡，凡是改動**超過 `--max-files`（預設 30）個檔案**的提交一律略過：大掃除看不出哪些檔案屬於一組。剛好 30 個檔案的提交會被採用；計數包含 `<file>` 本身。每個留下來的提交，替它改到的每一個*其他*檔案加一次。`--limit`（預設 10）保留排名前段，次數相同時依路徑排序。三個數字都必須是正整數，其他值是錯誤。
- **分母是答案的一部分。** 第一行寫明用了幾個提交、因過大略過幾個；`--json` 帶有 `commitsExamined`、`commitsUsed`、`commitsSkippedLarge`、`commitsSkippedShallowBoundary`、`maxCommits`、`maxFilesPerCommit`、`totalFiles`（套用 `--limit` 之前）與 `cochanged: [{ file, count, existsAtHead }]`。
- **不追重新命名**，也不算合併提交（`--json` 中 `renamesFollowed: false`、`mergesIncluded: false`）。重新命名在歷史裡是「刪掉舊路徑、新增新路徑」，所以改名之前的歷史記在舊名字底下，不會算到新名字。要追改名得靠相似度猜測，而猜測不是歷史。問新名字時，它的歷史從改名那一刻開始。
- **還在嗎？** 每一列都有 `existsAtHead`（`--json`；文字輸出標 `(not at HEAD)`）：該路徑是否還在 `HEAD` 的樹裡，整份答案只用一次 `git ls-tree` 查。被刪掉的檔案，以及**重新命名之前的舊路徑**都是 `false`，這是預期行為（因為不追重新命名）。這些檔案照樣**列出、計數、排序，不過濾**。若 git 讀不出 `HEAD` 的樹，該欄是 `null`（文字輸出 `(HEAD unreadable)`），代表無法判定；絕不預設成 `true` 或 `false`。它看的是已提交的樹，不是工作目錄。
- **路徑。** `<file>` 相對於目前目錄（或 `--repo <dir>`，工作樹內的一個目錄），也可用絕對路徑；結果是相對於 repo 根目錄的路徑。以 `-` 開頭的檔名要放在 `--` 之後（選項在前），git 不會把它當選項；含 `*` 或 `[` 的名字就是那個檔案，不是萬用字元。
- **淺層 clone**（`git clone --depth N`，多數 CI checkout 的預設）會標 `shallow: true` 並印出說明：深度之前的歷史不存在，次數是下限。它的邊界提交在 git 看來像「新增了每一個檔案」，會被排除並計入 `commitsSkippedShallowBoundary`。
- **無法判定（cannot determine）是結束碼 1，不是空清單。** 情況包括：目錄不在 git 工作樹內；`HEAD` 可達的提交沒有任何一個碰過該檔（從未提交，或路徑不存在）；路徑是目錄或在 repo 之外；`git` 不存在、失敗，或 60 秒內沒結束（會被終止）；或碰過該檔的每個提交都被略過（因過大，或是淺層邊界）。訊息寫到 stderr：`egr: cochange: 無法判定 (cannot determine) — <原因>`；加 `--json` 時 stdout 也會有 `{ "status": "undetermined", "file", "reason" }`。結束碼 `0` 的 `(none)` 代表：該檔有可用的歷史，而且從來沒有別的檔案跟它一起改過。
- 量過，不是承諾：在同一個 repo 之後的 40 個提交上，把這個排名前兩名的檔案加進呼叫圖的答案，F1 從 0.20 升到 0.23（實驗 3，facts F27；只有一個 repo，還不是 XSPEC-514 R4 的結果）。它是與呼叫圖並讀的訊號，不是取代呼叫圖。

### `diff-impact <git-ref> [--json]`

工作樹相對於 `<git-ref>` 改到哪些函式，從**已建立的索引圖**讀出來（DEC-152 L1；「一次回答這個 PR 弄壞誰」的做法借自 CodeGraph 的 `pr_context`）。審查者與代理過去得一個符號一個符號問 `callers`；這個指令改成先問 git 哪幾行不同，找出這些行所在的函式，再對每個函式回答：改動碰到的是**簽名那一行**還是只有**本體**、誰**直接呼叫**它、有沒有**測試**呼叫它。唯讀：只跑 `git diff` 與單純的圖查詢，兩邊都不寫。

```bash
egr index . --incremental          # 先讓圖跟上你改過的檔案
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
#  …（節錄：實際輸出還會列出不是原始碼的檔案，結尾另有兩行說明「簽名」的定義與測試判斷方式）
egr diff-impact HEAD~3 --json      # 同樣的內容，輸出成資料
```

- **什麼算改到。** 對工作樹（已暫存與未暫存的修改）跑 `git diff -U0 <git-ref>`，再加上未被忽略的未追蹤檔案（新檔案整份都是新的）。改動的某一行落在函式的 `start_line` 到 `end_line` 之間，該函式就算改到；巢狀在另一個函式裡的函式會與外層一併列出。**不屬於任何函式**的改動行（頂層程式碼、import）列在「changed lines in no function」（`outsideFunctions`），在那裡刪掉的行也一樣。
- **簽名或本體。** `signature`：有改動行蓋到定義的**第一行**（`signatureChanged`；新函式標 `added`）。`body`：只有後面的行被改。只看第一行：多行參數列的第二行被改算 `body`；寫在同一行的函式，簽名與本體都在那一行，所以任何改動都算 `signature`。
- **直接呼叫者**是圖裡對它有呼叫邊的函式，附上每個呼叫者的檔案、行號與該邊的信心值。「這個檔案定義了這個函式」那條邊不是呼叫，不計入；函式呼叫自己也不列。測試判斷**只看直接呼叫者**：測試若是經由另一個函式才走到它，這裡就不算有測試呼叫者。
- **哪些呼叫者是測試，是從檔案路徑猜的**（例如 `test/`、`tests/`、`__tests__/`、`*_test.*`、`*.test.*`、`*.spec.*`、`test_*.py`，另加 `examples/` 與 `benches/`，那裡的呼叫者同樣會執行到該函式），因為圖裡沒有測試標記；輸出會明說這一點。下面說的區塊只在測試檔（`test/`、`tests/`、`__tests__/`、`*.test.*`、`*.spec.*` 等）裡產生，`examples/` 與 `benches/` 不會。JavaScript 與 TypeScript 的測試檔裡，`it`、`test`、`describe` 與它們的 hook 的回呼是圖裡的函式（名稱 `it: <標題>`、`describe: <標題>`、`beforeEach: <anonymous>@<行號>`），所以 `it("...", () => add(1, 2))` 是 `add` 的測試呼叫者；其他語言的匿名區塊（RSpec 的 `it "..." do`）看不到。測試檔裡的函式不列入「no test caller」（`--json` 的 `untestedFunctions` 放的是它們的 id）。
- **圖必須和檔案對得上。** 圖裡的行號是檔案**建索引當下**的行號。建索引之後又被改過的原始碼檔（與「index is behind」提示相同的檔案時間規則）**不分析**：列在「NOT analysed」，並附上要跑的 `egr index <dir> --incremental`，答案標為 `incomplete`。同樣列在那裡的還有：沒有任何索引執行包含的原始碼檔、已刪除的檔案（目前的圖已不含它的函式）、解析失敗的檔案，以及沒有記錄結束行的函式。不是原始碼的改動檔（`README.md`）以 `ignoredFiles` 連同原因列出，不會悄悄略過。
- **結束碼。** 每個改動的原始碼檔都分析得了時為 `0`，不論有沒有發現。有檔案分析不了時為 `1`，**完整報告印在 stdout**，stderr 每個檔案一行 `egr: diff-impact: INCOMPLETE — <file> [<reason>]: <要跑的指令>`（`<reason>` 為 `stale`、`not-in-graph`、`deleted`、`parse-failed`、`unknown-range` 之一）（`--json` 也一樣，其 `status` 為 `"incomplete"`，`notAnalysed` 列出這些檔案）。指令根本跑不起來時為 `1` 且沒有報告：git 不認得的 ref、目錄不在 git 工作樹內、圖被另一個行程鎖住，或圖是在 `Function.end_line` 出現之前寫的（查詢不會改圖：跑一次 `egr index <dir>`，它會加上這個欄位並替讀到的檔案填值，不需要 `--clean`）。
- `--json` 帶有 `ref`、`status`、`filesChanged`、`functions`（`id`、`name`、`file`、`startLine`、`endLine`、`change`、`signatureChanged`、`bodyChanged`、`added`、`isTest`、`callers` [`id`、`name`、`file`、`line`、`isTest`、`confidence`]、`hasTestCaller`）、`untestedFunctions`、`outsideFunctions`、`ignoredFiles`、`notAnalysed`、`testJudgment`、`typeMemberUsers`（見下），以及圖的索引健康度在答案附近有話要說時的 `indexHealth`。
- 這個指令不做的事（決定不做，不是漏掉）：建議審查者（git blame 統計）與改動檔名對得上的文件（那是 `egr refs check` 的工作）。

#### 改到的型別成員（`typeMemberUsers`）

改動的行不屬於任何函式、但位在某個型別裡（屬性、欄位、常數、列舉值、類別的宣告行）時，報告另外列出提到它的檔案（XSPEC-551）：

```bash
# 改了類別 `Order` 的屬性 `total` 之後
egr index . --incremental     # 索引之後才改的檔案不會被分析
egr diff-impact HEAD
#  changed type members, and the files that mention them (matched BY NAME, not by the graph):
#    Order.total (src/order.ts:2)
#      mentioned in 2 other file(s) (Order and total):
#        src/invoice.ts:14
#        test/order.test.ts:8 [test]
```

- **這是名稱比對，不是解析過的參照。** 圖裡沒有「誰用到這個型別」的關係，所以這些檔案與呼叫者分開放：`functions` 與 `outsideFunctions` 和沒有這項功能時完全相同，`affected-tests` 也不使用它。提到**另一個同名**型別或成員的檔案**也會列出來**。用到該成員、但**沒有寫出型別名**的檔案（型別是推斷出來的），或經由別名、反射、字串使用的，**會漏掉**。列出的檔案有很多其實不需要改。
- **查什麼。** 改到成員那一行：同時提到型別名**與**成員名的檔案。改到型別自己的宣告行，或認不出是哪個成員的行（索引子、運算子、沒有名字的 tuple 欄位、PHP 的 `use Trait;`）：提到型別名的檔案。空行、註解、docstring、只有括號或只有標註（attribute）／裝飾器的行：不查。一行宣告了好幾層時算最外層那個（`nested: { deep: number }` 算 `nested`）；並列的名字（`int a, b;`）每個都查。宣告該型別的檔案本身不會列出來。只認語法樹裡的識別字，所以註解與字串裡的同名字不算提到，字串插值運算式裡的算。
- **刪除或改名的成員**會從檔案在 `<git-ref>` 的版本讀出來，用**原本的名字**查（標 `removed`；新名字標 `added`）。整個新增或整個刪除的型別只有它自己一筆，不再逐個成員列。刪除或改名的方法不會用舊名字查，並會明說（`deleted-function`）；TypeScript 與 Go 介面裡的方法簽章則會查。整個**檔案**被刪除時，仍和以前一樣列在「NOT analysed」。
- **支援的語言：** TypeScript / JavaScript、Python、Go、Java、C#、Rust、PHP。只在同一個語言家族裡找（改 C# 不會列出 Java 檔；TypeScript 與 JavaScript 算同一家）。其他語言標為 `unsupported-language`，這不代表沒有人用到。所有語言都不含：頂層常數（`export const X`）、在 Python 方法裡指派的屬性（`self.x = ...`）、PHP 建構子提升的屬性與 TypeScript 建構子的參數屬性（這幾種都是函式裡的行）、Rust `impl` 區塊的標頭（`impl-block`），以及介面與實作之間的關係。
- **詢問時才找。** 當下從磁碟讀索引清單裡的檔案，不在圖裡或 `egr index` 加任何東西；沒有改到型別的改動，除了改動的檔案之外不讀其他檔。找不了的會說出來：索引清單裡讀不到的檔（`search.unreadable`）、repo 裡不在索引清單的原始碼檔（`search.notIndexed`）、因語法有錯而判斷不了的檔（`undetermined`），沒有查的改動行（`notTraced`），以及整個沒有分析的改動檔（`notAnalysed`，例如索引之後才改的檔），它裡面的型別都沒有查。有任何一種時 `complete` 為 `false`；結束碼照上面說明的規則。`.d.ts` 檔不進索引，所以不會去找，也不算缺漏。圖裡有好幾個索引過的目錄時，每一個都會找。
- **長度。** 文字輸出每個成員最多列 20 個檔，並寫明還有幾個；`--json` 全部列出（`search.notIndexed` 兩種輸出都只給總數與最多 20 個檔名）。
- `--json` 的 `typeMemberUsers`：`match`（固定是 `"name"`）、`note`、`complete`、`entries`（`type`、`typePath`、`member`（型別自己為 `null`）、`change`（`changed`、`added`、`removed`）、`file`、`lines`、只由刪除的行查到時的 `oldLines`、`users` [`file`、`line`、`isTest`]、`undetermined`）、`notTraced`（`file`、`reason`、`lines`、`oldLines`、`detail`；`reason` 是 `unsupported-language`、`syntax-errors`、`unreadable`、`deleted-function`、`impl-block`、`unnamed-type` 其中之一）與 `search`（`filesSearched`、`unreadable` [`file`、`reason`]、`notIndexed` {`count`、`sample`}）。`users[].file` 是圖裡用的名稱，和 `callers[].file` 相同；`entries[].file` 是相對於 repo 的路徑。

### `affected-tests <git-ref> [--depth N] [--list] [--json]`

工作樹自 `<git-ref>` 以來的改動，**應該先跑**哪些測試檔（XSPEC-541；TypeScript 有 `vitest related` 依 import 關係做這件事，這裡則依呼叫圖、以函式為單位，egr 能建立索引的語言都適用）。它找改到的函式的方式與 `diff-impact` 完全相同（同樣的規則、同樣會拒絕的情況），從每個函式沿圖的呼叫邊往上走，最多 `--depth N` 層呼叫（預設 10，也是上限；超過 10 層的呼叫鏈會以 `walk-truncated` 退回 `narrowed: false`；`explore` 的 `impact` 仍用自己的預設 3），留下位在測試檔裡的函式。唯讀。升級後第一次若出現 `narrowed: false` 與 `call-sites-not-recorded`，跑一次 `egr index <dir>` 再問即可恢復。

```bash
egr index . --incremental          # 讓圖跟上你改過的檔案
egr affected-tests origin/main
#  affected-tests vs origin/main (working tree), tests within 10 call(s) of a changed function: 1 test file(s)
#    a.test.ts
#      reaches g (src/b.ts) in 2 call(s) via testF
#
#  narrowed: true — every change the call graph can see is reached by a listed test
#  …（節錄：輸出結尾會說明這份清單的準確度尚未量過）
egr affected-tests origin/main --list    # a.test.ts（或恰為 ALL）
```

- **準確度還沒量過。** 請把清單當成先跑、取得快速回饋的測試，**不要據此略過其他測試**。經由 HTTP 路由、動態 import、mock 或反射才走到程式碼的測試不在呼叫圖裡；寫成匿名區塊、又不在 JavaScript／TypeScript 檔裡的測試（RSpec 的 `it "..." do`）沒有呼叫者節點，找不到。（JavaScript 與 TypeScript 的測試檔裡，`it`、`test`、`describe` 與它們的 hook 的回呼是圖裡的函式，找得到；回呼若以參照傳入、或被清單以外的包裝函式包住則找不到，見 CHANGELOG 的 XSPEC-544 條目。）漏選一個測試就是放過一個 bug。測試檔是從路徑判斷的（`test/`、`tests/`、`__tests__/`、`*_test.*`、`*.test.*`、`*.spec.*`、`test_*.py` ……）。
- **每個測試檔**會寫出它走到哪個被改的函式、要幾層呼叫（最少的那條），以及經由它的哪些測試函式。本身就是改動檔的測試檔會直接列入（`changed: true`），不論它有沒有走到被改的函式。
- **`narrowed: true|false`** 並附上全部理由。下列任一成立就是 `false`（應該全跑）：改到的非測試函式在深度內沒有任何測試走到（`untested-function`）；改到 egr 不建立索引的非原始碼檔，例如設定、相依、文件、提示詞（`non-source-file`，下一段說明的文件例外除外）；有改動行不屬於任何函式，例如頂層程式碼、import、常數（`outside-function`）；有改動的原始碼檔 `diff-impact` 分析不了（`not-analysed`）；走法上呼叫圖沒有邊的呼叫點、或走到一半被截斷（`ambiguous-call-sites`、`top-level-call-sites`、`walk-truncated`、`call-sites-not-recorded`：見下一段）。改到的函式若與同一檔案裡另一個函式同名（例如兩個類別各有一個 `run` 方法），一律算成沒有測試走到：走法是用名稱加檔案去問，找到的測試可能走到的是另一個；這些測試照樣列出。
- **呼叫圖看不到的測試也是理由**（`ambiguous-call-sites`、`top-level-call-sites`、`walk-truncated`、`call-sites-not-recorded`）。從改到的函式往上走，只走得到索引畫得出來的邊；`narrowed: true` 的意思是「走得到的都找齊了」，所以索引畫不出來的東西必須能擋下它。`egr index` 會把它連不起來的呼叫點依名稱記在解析清單（parse manifest）裡，`affected-tests` 對走法碰到的每個函式（改到的與找到的每個呼叫者）逐一檢查：**`ambiguous-call-sites`**：專案裡有好幾個函式叫這個名字，所以定義都不在該檔的呼叫被略過了（專案裡有兩個 `ServeHTTP` 時的 `r.ServeHTTP(w, req)`；理由會寫出有幾個呼叫點）；對某個接收者呼叫、卻連到呼叫端自己檔案裡的同名函式、而專案裡其他函式也叫這個名字時，也算（測試檔有自己的假 `Run`、又呼叫真的 `a.Run()`：接收者的型別不知道）。**`top-level-call-sites`**：有呼叫點在任何函式之外（套件層級的 `var x = sync.OnceValue(func() T { return New() })`、模組頂層程式碼、類別本體裡方法之外），沒有呼叫者節點可以連邊。比對的是名稱而不是函式，因為索引沒有記下被略過的呼叫指的是哪一個：同名的每個函式都會擋下，只會多退回全套、不會漏測試。**`walk-truncated`**：`--depth` 讓走法停下時，最後一層的函式仍有呼叫者（調大 `--depth` 會走得更遠；已在預設也是上限的 `--depth 10` 時，更長的鏈只有跑全套才涵蓋得到）。**`call-sites-not-recorded`**：某個索引根目錄沒有這份紀錄（較舊的 egr 寫的，或只透過 MCP 的 `index_code` 工具建的；用 CLI 重跑一次 `egr index <dir>`，加不加 `--incremental` 皆可）。仍然看不到的，輸出的備註已經寫明：經由介面、存在別處的函式值、回呼或反射才走到函式的測試。
- **改到的 import 或常數會被追蹤，不一定是理由**（XSPEC-545 R1；只支援 JavaScript、TypeScript、TSX，其他語言仍列 `outside-function`）。改動行不在任何函式內、而且定義了一個名稱（`import` 綁定，或頂層的 `const` / `let` / `var`）時，同一檔案裡用到這個名稱的函式會被當成改到的函式，用同樣的走法與深度去找測試。這些函式全部有測試走到（或本身就是測試程式碼）時，這一行不再有 `outside-function` 理由，那些測試檔會列出來。下列情況理由照舊：這一行是會執行的頂層程式碼（`init()`，或初始值含呼叫、`new`、`await`、函式）；名稱有被匯出（`export const`、`export { X }`、`export default X`、`module.exports` / `exports.`），因為別的檔案可能用到而這裡不追；沒有函式用到這個名稱，或有一處用在所有函式之外（另一個頂層初始值、頂層回呼、類別欄位）；改動中有刪除行；改的是註解、空白行、類別或型別。名稱用文字比對，所以有同名參數的函式也算使用者（只會多列測試，不會少列）。拿不準就擋。
- **沒有任何測試與原始碼檔提到的文件改動不是理由**（XSPEC-545 R2）。只有看得出是文件的檔才可能放行：`.md`、`.mdx`、`.markdown`、`.rst`、`.adoc`、`.txt`、圖片（`.png`、`.jpg`、`.jpeg`、`.gif`、`.svg`、`.webp`、`.ico`），以及沒有副檔名、檔名像 `LICENSE`、`NOTICE`、`AUTHORS`、`CODEOWNERS`、`README`、`CHANGELOG` 的檔。**其餘 egr 不建立索引的檔一律照舊列 `non-source-file`**：`.sh`、`.sql`、`.css`、`.html`、`.json`、`.yml`，或 egr 不支援的語言的原始碼（`.swift`、`.lua`），因為程式或測試可以不寫出名稱就讀到它。文件在**沒有任何測試檔、也沒有任何程式原始碼檔提到它的檔名或它所在資料夾的路徑**（或上層資料夾的路徑）時，不再列理由。掃描的範圍讀工作樹現在的內容，檔案清單取自 git（已追蹤，或未追蹤且未被忽略；略過 `node_modules`）：所有原始碼檔，也就是副檔名是 egr 會建立索引的檔（程式若寫出檔名，例如 `readFileSync("src/prompts/x.txt")`，就是在執行時讀它，所以程式的文字與測試的文字一樣算數），以及不論副檔名的測試設定：`vitest.*`、`jest.*`、`playwright.*`、`cypress.*`、`karma.*`、`ava.*`、`.mocharc*`、`mocha.opts`、`pytest.ini`、`tox.ini`、`setup.cfg`、`pyproject.toml`、`conftest.py`、`phpunit.xml*`，還有 `package.json`（只看 `scripts`、`jest`、`vitest`、`mocha`、`ava`、`c8`、`nyc`、`lint-staged`、`husky` 這幾個鍵，因為 `"files": ["CHANGELOG.md"]` 跟測試無關）。`test/` 底下的其他檔（資料、大型 fixture）不掃，所以不會讓這個功能整個失效。比對是不分大小寫的純子字串，所以 `a.md` 會在 `data.md` 裡找到；這只會多擋，不會少擋。單一層的資料夾比對 `docs/`（只寫 `docs` 這個詞每個測試都有），兩層以上的資料夾照寫比對（`docs/guide`）；放在 repo 根目錄的檔只比檔名。**下列檔案不論有沒有被提到，理由照舊**：fixture（路徑含 `fixture` 或 `testdata`、`__snapshots__`、`__mocks__`）、翻譯（`locale`、`i18n`、`l10n` 資料夾）、各語言的設定與相依、建置清單（`package.json`、lock 檔、`requirements*.txt`、`constraints*.txt`、`go.mod`、`Cargo.toml`、`pom.xml`、`*.csproj`、`tsconfig*`、`*.config.*`、`.env*`、`Dockerfile*`、`docker-compose*`、`Makefile`、`CMakeLists.txt`、任何點開頭的檔，或點開頭資料夾如 `.github/` 底下的檔），以及在測試目錄下、或檔名像測試的檔。**任何一個要掃的檔讀不到或大於 4 MiB，這一次所有檔的理由都照舊**；git 列出但工作樹已刪除的檔略過；git 列不出檔案時理由也照舊。**看不到的情況：**測試或程式用片段拼出路徑、讀整個資料夾而不寫出名稱，以及只在 egr 不建立索引的語言裡被提到的檔。拿不準就擋。`--list` 在還有任何理由時仍只印 `ALL`。
- **圖自己的檔案不算改動。** 圖放在預設位置（`./.engram/graph.db`）時，資料庫與它旁邊的檔案就在工作樹裡、未被追蹤。這些檔案、圖旁邊以它命名的檔案，以及任何 `.engram` 目錄底下的檔案，都不算改動的檔案；它們列在 `graphFilesIgnored`。
- **`--list`** 只印測試檔路徑，一行一個，給 CI 腳本用。`narrowed` 為 false 時 stdout 恰為 `ALL`，理由印到 stderr，所以 `if [ "$(egr affected-tests origin/main --list)" = ALL ]` 就會全跑。不是 `ALL` 時，這份清單是先跑的，其餘測試仍要跑；準確度量準之前不要把它當成可略過的依據。與 `--json` 同用時以 `--list` 為準。**`--list` 下發生任何失敗時，stdout 也恰為 `ALL`**（git 不認得的 ref、沒給 `<git-ref>`、`--depth` 或選項錯誤、圖被鎖住、建索引後又被改過的檔案，以及其他任何失敗）：錯誤訊息印到 stderr，結束碼不是 0，所以只看 stdout 的腳本會全跑，而不是什麼都不跑。**沒有任何改動時 stdout 是空的，結束碼為 0**：沒有東西要測。
- **結束碼。** 兩種答案都是 `0`（`narrowed` 為 true 或 false 都不是錯誤）。有改動的原始碼檔在建索引之後又被改過時為 `1`：報告照樣印出（`narrowed: false`，`--list` 下為 `ALL`），stderr 寫 `egr: affected-tests: INCOMPLETE — <file> [stale]: ... run "egr index <dir> --incremental"`。指令根本跑不起來時為 `1` 且沒有報告：沒給 `<git-ref>`、`--depth` 不是 1 到 10 的整數、git 不認得的 ref、目錄不在 git 工作樹內，或圖被另一個行程鎖住。在 `--list` 下，以上每一種情況 stdout 仍恰為 `ALL`。
- `--json` 帶有 `ref`、`depth`、`narrowed`、`reasons`（`kind`、`file`、`untested-function` 與呼叫點理由才有的 `function`、`detail`）、`tests`（`file`、`changed`、`reaches` [`function`、`functionId`、`functionFile`、`hops`、`via`]）、`stale`、`graphFilesIgnored`、`note`、`testJudgment`，以及圖的索引健康度在答案附近有話要說時的 `indexHealth`。
- 只有 CLI；目前還沒有對應的 MCP 工具。

### `anchor <path> [--direction both|called-by] [--dry-run] [--json]` 與 `anchor --strip <path>`

把圖譜已經知道的每個函式資訊，以註解區塊的形式直接寫在該函式上方，讓只會 grep 或讀檔的助理不必開口問，就看得到誰呼叫誰（這個想法借自 CodeAnchor 論文，arXiv:2606.26979）。它讀圖譜，並且**會寫入你的原始碼檔案**；`--strip` 會把所有區塊拿掉，逐位元組還原。

```bash
egr index . --incremental                 # 圖譜必須是最新的：anchor 會拒絕落後的圖譜
egr anchor proj/                          # 寫入區塊；寫完圖譜就落後了（行號變了）
#  anchor: 3 block(s) for 3 definition(s) in 2 changed file(s) of 2 under proj/ (direction: both)
#    bytes: source 268, blocks add 379 (141.4%); both directions would add 379, called-by only 184
#    note: 2 file(s) changed, so the graph is now behind them (and its line numbers moved): run `egr index <dir> --incremental` before the next ...
egr anchor --strip proj/                  # 每個檔案都回到原本的位元組
#  strip: 3 block(s) removed from 2 file(s) of 2 scanned under proj/ (379 bytes)
```

區塊的樣子（這是兩個檔案的 TypeScript 專案的真實輸出；Python、Ruby 與 shell 改用 `#`）：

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

- **有哪幾行。** `calls:` 與 `called-by:` 是這個函式往外、往內的 CALLS 邊（另一個檔案以括號標出；不寫行號，所以行號移動時文字不會變）。函式的 id 是 `<Class>.<name>`、且檔案裡有同名的 Class 節點時，會寫 `in-class:`。`file-defines:`、`file-imports:`、`file-imported-by:`（檔案的 DEFINES 與 IMPORTS 邊）每個檔案只寫一次，放在第一個定義的區塊裡。每一行最多列 8 個名稱，之後寫 `+N more`，並排序，所以再跑一次會得到相同的文字。
- **沒寫的東西，因為圖譜裡沒有。** *繼承*：schema 裡沒有繼承邊，`egr index` 也不讀 `extends`，所以不會寫繼承那一行，也不會從原始碼文字去猜。*類別上方的區塊*：Class 表沒有行號，所以只放在函式上方。*C/C++ 與 shell 以外的 imports*：IMPORTS 邊只為 `#include` 與 `source` 畫出，所以其他語言不會出現兩條 `file-imports` 行。測試區塊（`it`、`describe` 的回呼）沒有自己的區塊，但從測試發出的呼叫會出現在被測函式的 `called-by` 裡。
- **寫在哪裡。** 在定義第一行（圖譜給的那一行）正上方，獨立成行，縮排與定義相同，行尾字元沿用該檔案自己的。Go 裡面，若函式已有文件註解群組，區塊會落在該群組之內。只對下一行有效的註解（`eslint-disable-next-line`、`@ts-ignore`、`@ts-expect-error`、`prettier-ignore` 等）會留在原行旁邊：區塊放在那則註解的上面。定義所在的行若是 JSX 標籤之間的文字，就不放區塊並列出來（`unsafe-position`），因為畫面會把它顯示出來。
- **語言。** TypeScript、TSX、JavaScript、C#、Go、Java、Kotlin、Rust、C、C++、Dart 與 Swift 用 `//`；Python、Ruby 與 shell 用 `#`。含有測試回呼（`it`、`describe`、hook）的檔案維持原樣並列出（`test-blocks`）：圖譜用行與列為這種回呼命名（`file#test@12:3`），所以在該檔案任何函式上方加區塊，下次索引時它們就會有別的 id，圖譜就不只是行號不同。PHP 檔案維持原樣並列出（`unsupported-language`）：`.php` 檔是夾著程式碼島的 HTML，無法證明依行號放下去的那一行落在程式碼島之內。定義的第一行落在字串、樣板字串、heredoc、註解或巨集之內時，不動它並列出（`unsafe-position`）；該行不含它的名稱時同樣處理（`not-placed`）。沒有任何東西是默默跳過的：每個跳過的項目都在輸出裡，`--json` 則放在 `skipped`。
- **拒絕的情況（結束碼 1，什麼都不寫）。** 圖譜落後於檔案（與 `callers`、`explore`、`diff-impact` 用的 `index is behind` 規則相同）、最後一次建索引失敗或沒有結束、讀不到索引健康狀態，或是沒有解析健康 manifest。這條規則的盲點也相同：最後一次建索引之後才建立的檔案不在圖譜裡，不會得到區塊。寫入會讓圖譜再度落後（檔案較新、行號移動了），所以第二次 `egr anchor` 之前要先跑 `egr index <dir> --incremental`；之後它會先拿掉舊區塊，把圖譜給的行號當成已加區塊的檔案的行號，並在相同位置寫下相同的區塊。
- **全寫或全不寫。** 先算出每個檔案的新內容並逐一檢查：再剝除一次，必須等於沒有區塊的檔案。接著才就地寫入各檔案（保留權限模式），逐一讀回；若有一次寫入失敗、有檔案在 egr 工作期間被改過、或有檔案讀回來和寫入的不同，已寫入的每個檔案都會放回去（位元組與時間），指令以結束碼 1 結束，並指名檔案與還原了什麼。
- **精確移除。** 區塊由 `begin`、1 到 6 行 key 行、`end <hash>`（key 行的 SHA-256 前 8 個十六進位字元）組成，各自獨立成行。`--strip` 只移除在這個意義上完整的區塊，不論縮排；只是長得像標記的行，或被人改過的區塊，會**保留並列出行號**（以剝除之後的檔案為準），因為交付檢查要知道的就是「我們的東西是否一點不剩」。無論有沒有這種行，都以 0 結束。一整個完整區塊的逐字複本與我們寫的無從區分，會被移除。位元組就當位元組處理：BOM、CRLF、沒有結尾換行、tab，以及不是 UTF-8 的檔案，都原封不動回來。`--strip` 不需要圖譜。
- **來自專案的文字。** 名稱與路徑會先跳脫再放進註解：控制字元、行分隔字元（U+2028/U+2029，在 JavaScript 裡會結束註解）、雙向覆寫字元與反斜線，寫成 `\x1b`、`\u2028`、`\u202e`、`\x5c`；同時含有 `implements` 與規格 id 的路徑會被拆開，讓區塊無法使索引器畫出 IMPLEMENTS 邊。
- **重新索引會改變圖譜嗎？** 除了行號之外不會。已在 fixture 專案上測過，也在 EngramGraph 自己的原始碼與測試的複本（322 個檔案）上手動測過：圖譜的完整傾印（函式、類別、模組、規格、CALLS、IMPORTS、DEFINES、IMPLEMENTS，連同信心度與 provider）在 `anchor` 之前、在 `anchor` 加 `egr index --incremental` 之後、在第二次 `anchor` 加索引之後完全相同，而且第二次 `anchor` 寫下的位元組與第一次相同。在 fixture 專案中：專案的節點與邊（函式、類別、模組、規格、CALLS、IMPORTS、DEFINES、IMPLEMENTS，連同信心度與 provider）在 `anchor` 與 `egr index --incremental` 之後和之前相同，只有 `start_line`、`end_line`、`definition_lines`、`definition_end_lines` 例外，它們算的是已加區塊的檔案的行。`--strip` 之後它們需要再跑同樣的索引。
- **`--direction called-by`** 只寫 `called-by:` 那一行（沒有 `calls:`、`in-class:` 或檔案層級的行）。**`--dry-run`** 什麼都不寫，並回報兩種方向各會增加的位元組（`--json` 裡是 `bytesAddedBoth`、`bytesAddedCalledByOnly`）。
- **大型 repo。** 預設是兩個方向。借鑑來源的論文發現，大型 repo 裡只有「誰呼叫我」站得住，但這裡沒有照抄它的上限（3.5 萬／12 萬行），也沒有自動切換。這裡的量測（`--dry-run`，每行最多 8 個名稱，範圍是能放區塊的檔案，不含有回呼的測試檔）：EngramGraph 自己的原始碼與測試，圖譜中 323 個檔案、其中 157 個能放區塊、882 個區塊，兩個方向加了這些檔案位元組的 **13.1%**，只用 `called-by` 是 **9.5%**；universal-dev-standards（commit 628063c3，圖譜中 913 個檔案、其中 472 個能放區塊、3,047 個區塊、5,065,222 位元組）是 **15.9%** 與 **10.4%**。拿掉 `calls:` 可省下新增位元組的 27% 與 35%。兩個 repo 只是兩個點，不是一條線，而且兩種模式的增幅都隨規模上升，所以沒有指名哪個大小是上限；位元組也不是論文怪罪的對象（它怪的是樞紐函式把搜尋結果推到最前面），這一點這裡沒有量。大型 repo 請用 `--direction called-by`，並用 `--dry-run` 看它的成本。
- **區塊可能錯在哪。** 它只陳述圖譜有的東西。索引解不開的呼叫（`egr index` 會說有幾個）不在其中，只靠名稱解開的呼叫，顯示起來和經由 import 解開的一樣：CALLS 的 `confidence` 不寫。
- **結束碼。** 成功為 `0`（有些檔案被維持原樣並列出時也是）。上述每一種拒絕、寫入失敗（放回檔案之後）、路徑不存在或沒有任何已索引的檔案、錯誤的 `--direction`、以及沒給 `<path>`，都是 `1`。
- 只有 CLI；沒有對應的 MCP 工具。

### `setup <agent> [--scope project|user] [--remove] [--dir <dir>] [--hook-command <cmd>]`

一步把 egr 接進 AI 程式助理（XSPEC-542）。`<agent>` 目前只有 `claude-code`；`codex` **尚未提供**（`egr setup codex` 會印出 `尚未提供`、結束碼 1，且什麼都不改）。它只讀寫下面三個檔案，加上它改動的檔案的備份原檔（位置見下面第二條），不開啟圖。

```bash
egr setup claude-code                 # 這個專案：.mcp.json、.claude/settings.local.json、CLAUDE.md
egr setup claude-code --scope user    # 這位使用者的所有專案
egr setup claude-code --remove        # 只拿掉第一行加的東西
```

| 內容 | `--scope project`（預設；在 `--dir`，沒給就是目前目錄） | `--scope user` |
|------|------|------|
| MCP 伺服器 `egr`（`npx -y -p engramgraph egr-mcp`） | `.mcp.json` | `~/.claude.json`；有設 `CLAUDE_CONFIG_DIR` 時是 `$CLAUDE_CONFIG_DIR/.claude.json` |
| PostToolUse hook，matcher `Edit\|Write\|MultiEdit`，指令 `egr hook post-edit`（逾時 15 秒） | `.claude/settings.local.json` | `~/.claude/settings.json`，或 `$CLAUDE_CONFIG_DIR/settings.json` |
| `<!-- egr:begin -->` 與 `<!-- egr:end -->` 之間的一段 | `CLAUDE.md` | `~/.claude/CLAUDE.md`，或 `$CLAUDE_CONFIG_DIR/CLAUDE.md` |

- **既有設定一律保留，egr 只追加。** 別人註冊的 hook 留在原位，egr 的那一組加在它後面；`mcpServers` 下已經有名為 `egr` 的項目時不會被覆寫。專案層的 hook 寫進 `settings.local.json`（Claude Code 的個人、不進版控設定檔），所以沒裝 egr 的同事不會多出一個跑不動的 hook；`--scope user` 則寫進你自己的設定。
- **改檔之前先備份**（專案層放 `.engram/setup-backups/`，使用者層放 Claude 設定目錄下的 `egr-setup-backups/`，權限 0600），而且**寫完會讀回驗證**：JSON 檔寫完不合法、或 `CLAUDE.md` 裡不是剛好一個 egr 區塊，這一次動過的檔案全部還原（這次新建的就刪掉），結束碼 1，原因印在 stderr。本來就不合法的 JSON 檔會在寫任何東西之前被拒絕。JSON 檔保留原本的縮排、換行字元與結尾換行。
- **重複執行不會改變任何東西**（輸出對每個檔案寫 `unchanged`）。舊版 egr 寫的 `CLAUDE.md` 區塊會就地換成新的。
- **`--remove` 只拿掉 egr 加的。** 檔案若恰好就是 `setup` 用備份原檔做出來的樣子（之後沒人動過），會**逐位元組還原**。之後被改過的檔案，每一處改動都保留，只拿掉 egr 的 hook、MCP 項目與區塊（和別人的 hook 同一組時，別人的 hook 留下；名為 `egr` 但不是 egr 寫的項目也留下）。egr 自己建立、而且沒有別的內容的檔案會刪掉；原本就存在、拿掉後沒有別的內容的檔案，JSON 檔留成 `{}`，`CLAUDE.md` 留成空檔。備份原檔會隨移除一起消失；備份目錄與其上的 `.engram/` 在空了的時候也會刪掉（裡面有任何別的東西就絕不刪）。
- **`--hook-command <cmd>`** 改 hook 執行的指令（預設 `egr hook post-edit`，要求 `egr` 在 `PATH` 上；不在時輸出會警告）。
- Claude Code 官方文件列出的檔案編輯工具是 `Edit` 與 `Write`；`MultiEdit` 留在 matcher 裡是給有這個工具的版本。
- `--scope user` 之前請先關掉 Claude Code：它自己也會改寫 `~/.claude.json`。

### `hook post-edit`

`setup claude-code` 安裝的 Claude Code PostToolUse hook（XSPEC-542）。Claude Code 每次編輯後執行它，並把該次呼叫以 JSON 從 stdin 送進來；不是給人手打的。編輯的是原始碼檔時，它以 `additionalContext` 印給助理：被改到的函式的**直接呼叫者**（`name (file:line)`），以及緊接著的、這個檔案在 git 歷史中**最常一起改的前 3 個檔案**（至少一起改過兩次、而且還在 `HEAD` 裡）。

```bash
echo '{"tool_name":"Edit","cwd":"/work/proj","tool_input":{"file_path":"/work/proj/src/b.ts","old_string":"x + 1","new_string":"x + 2"}}' | egr hook post-edit
# {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"EngramGraph: direct callers of the function(s) you just edited, found by file and position (not by name):\n- g (src/b.ts:1) has 1 direct caller(s): f (src/a.ts:2)\nFiles that most often changed together with src/b.ts in git history: src/c.ts (4x). ..."}}
```

- **函式依檔案與位置找，不依名稱。** 現在這份檔案會以它在圖裡的 id 重新解析，所以即使圖是在這次編輯之前建的，也知道函式與它目前的行號；編輯寫下的行（`Write` 是整個檔案）決定包住它們的最內層函式。呼叫者來自指向該函式 id 的 CALLS 邊，因此不同檔案或不同範圍裡的同名函式不會被合併。呼叫者自己的行號是圖裡的（上次建索引時的），文字裡會寫出索引的時間。
- **沒有東西可說就不輸出**：不是原始碼檔、編輯不在任何函式內、檔案不在索引裡，或被改的函式沒有直接呼叫者。常一起改的檔案只會跟著呼叫者一起出現。
- **絕不擋住編輯，也絕不失敗：任何錯誤都以結束碼 0 結束，stdout 與 stderr 都沒有輸出**（沒有圖、圖被另一個行程鎖住、JSON 壞掉、檔案不見了、不認得的選項），**前提是 `egr` 在 `PATH` 上**：shell 找不到指令是 shell 的錯誤，egr 裡沒有任何程式碼接得住。它以唯讀方式開圖，也不會建立圖，而且**沒有圖時什麼都不寫**（連 `.engram/` 目錄也不建）。
- **使用紀錄**：有圖時，每次處理原始碼檔的編輯，就在圖旁邊的 `hook-usage.tsv`（`.engram/`）追加一行：時間、session、檔案、函式、附上幾行，以及沒附東西的原因（或 `error: <種類>`）。
- 只看直接呼叫者；匿名回呼內的呼叫在圖裡沒有呼叫者，只有 JavaScript 與 TypeScript 測試檔例外：`it`、`test`、`describe` 與它們的 hook 的回呼是圖裡的函式。上次建索引之後新加的函式不在圖裡，所以沒有呼叫者可顯示。

### `lint <dir> [--exclude <glob>]... [--json]`

檢查 `<dir>` 底下規格／決策文件的「取代關係」有沒有自相矛盾（DEC-140）。它用與 `egr index <dir> --docs` 相同的走訪、相同的 `--exclude` 規則、相同的 id 規則與同一個解析器讀同一批 Markdown，全程在記憶體內：**不用模型、不連網、不開啟也不寫入圖**（沒有 `.engram/graph.db` 也能跑，別的行程握著圖時也能跑），而且**發現本身不擋**（每份文件都判得出時結束碼 0）。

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

- **狀態從哪裡讀。** front matter 的 `status` 欄位優先。front matter 沒有時，讀**開頭區段的第一行狀態行**：在第一個 `## ` 標題之前，第一個符合 `> **狀態**: X`、`**狀態**: X`、`- **狀態**: X` 的行（`Status`、`状态` 同樣可以；半形 `:` 與全形 `：` 都可以），或表格列 `| **狀態** | X |`，或不加粗的 `| 狀態 | X |`／`| Status | X |`／`| 状态 | X |`（標籤必須是整個第一格；句子裡的 `狀態: X` 仍不算狀態，只是包含這個字的格子如 `| 狀態說明 | X |` 也不算；表格的表頭列、也就是底下緊接 `|---|---|` 那一行的，寫的是欄名，會被略過）。程式碼區塊裡的行、以及第一個 `## ` 之後的任何行都不算狀態（內文常常引述別的狀態）。開頭的符號（`✅`、`⚠️`、`**`、反引號）會被去掉，限定詞會保留：`Superseded（被 DEC-9 取代）` 讀成已取代，`Draft（下一版）` 讀成有效。每筆發現都寫明讀的是哪一個（`statusSource`：`front-matter` 或 `body`）。這只有 `lint` 會讀：`egr index` 與圖仍然只存 front matter 的 `status`，所以狀態只寫在內文的 Spec，在圖裡仍是 `unknown`。
- **`superseded-without-declaration`。** 文件的狀態以 `Superseded` 或 `Replaced`（或 `已取代`／`被取代`；不分大小寫，且須在字詞邊界，所以 `Superseded（DevAP 已退場）` 算、`supersededness` 不算；`Deprecated` **不在**清單內，因為廢棄的文件不一定有後繼者）開頭，但**沒有任何文件在 front matter 宣告 `supersedes: <它的 id>`**。比對的是「宣告」而不是圖上的邊：規格與規格之間沒有 `SUPERSEDES` 邊（Spec → Spec 一律是 `RELATES`），若比對邊，每一份作廢的規格都會被報。任何文件的宣告都算，決策與規格相同。寫在 `related`、`depends_on` 或內文裡的提及不是宣告。
- **`live-cites-superseded`。** 狀態讀得到、且不是已取代的文件，把某個決策當作依據引用（Spec 指向 Decision 的 `IMPACTS` 邊，或 Decision 的 `DECISION_RELATES` 邊；邊就是 `egr index --docs` 會為該引用建的那條），而該決策已被取代：被掃描的文件中有人為它宣告了 `supersedes`（`SUPERSEDES` 邊），或它自己的狀態就寫已取代。決策自己用 `supersedes:` 取代另一個決策是「取代」，不算「引用」。沒有任何被掃描文件定義的決策（只被引用）讀不到狀態，只在有人宣告取代它時才算已取代。
- **讀不到的狀態不算通過。** front matter 與開頭區段都沒有狀態、或寫 `unknown` 的文件，兩邊都不判，計入 `無法判定 (cannot determine)`（`--json` 的 `undeterminable`，附檔案清單），**只要有任何一份，結果就絕不是 `clean`**。資料夾裡沒有任何文件能解析出規格／決策 id（空資料夾，或只有 README）也是 `undetermined`，並印出分母：零份文件零個發現不是結論。
- **`--json`。** `{ status: "findings" | "undetermined" | "clean", undeterminedReason?（只要答案不完整就會有，不論有沒有發現）, scanned: { documents, named, unnamed, setAside }, supersededStatuses, findings: [{ rule, file, id, status, statusSource, reason, cites?, edge?, supersededBecause? }], counts, undeterminable: { count, files } }`。`file` 相對於 `<dir>`。
- **結束碼**，與 `cochange` 對齊：每份文件都判得出時為 `0`，不論有沒有發現（只報告、不擋）；有文件判不出狀態、或根本沒有規格／決策文件時為 `1`，**stdout 印完整報告、stderr 印 `egr: lint: 無法判定 (cannot determine) — <原因>`**，不論有沒有發現（有發現又有判不出的文件，也是 `1`，兩者都印）；跑不起來（沒給 `<dir>`、`<dir>` 不是目錄、檔案讀不了）為 `1` 且**沒有報告**。單單「找到東西」永遠不是失敗的結束碼。想讓發現讓建置失敗的 repo，自己檢查 `--json` 的 `.status`。

### `gc [--dry-run]`

回收已不存在分支的 per-branch 圖譜。檢查 `<git-common-dir>/engram/`；當沒有任何現存
本地分支對應到 `<name>` 時，`<name>.db` 即為孤兒。`--dry-run` 只列不刪。非 git repo 時為 no-op。

```bash
egr gc --dry-run
egr gc
```

### `doctor`

這份安裝在這台機器上實際能做什麼——當某個語言沒有出現在你的圖裡時，第一個該跑的指令。

```bash
egr doctor
egr doctor --json
```

回報 egr／Node 版本與平台、圖譜 DB 路徑、每個語言的原生模組是否載入成功（失敗則附原因）、
這個平台有哪些原生相依必須從原始碼編譯、**這台機器上**是否有指令需要連外，以及 MCP 的註冊指令。

**`problems`。** 語言表之後，`egr doctor` 會列出需要處理的事，每個語言一筆：一種是這台機器沒裝該語言的文法（`language-unavailable`：索引時會略過它的檔案，圖譜裡沒有這些檔案），另一種是文法現在裝好了、但圖譜是在沒有它的情況下建立的，所以圖譜仍缺那些檔案（`graph-needs-reindex`：再跑一次 `egr index <dir>`）。每一筆都說明是什麼狀況與該執行什麼（`fix`：安裝 Python 3、make 與 C++ 編譯器，然後重新安裝 engramgraph）；圖譜的 parse manifest 知道有多少檔案被漏掉時，也會一併說出來（`filesNotInGraph`）。同一份清單是 `doctor --json` 與 MCP `doctor` 工具裡的 `problems`，沒有事要處理時是空的。**有 problems 時 `doctor` 仍以 0 結束**：它回報的是安裝狀況，腳本與 MCP 工具都依賴這一點，所以要看 `problems`，不要看結束碼。在沒有編譯器的 Linux ARM64 上，九個文法套件（`bash`、`c-sharp`、`cpp`、`go`、`java`、`javascript`、`python`、`ruby`、`typescript`）沒有裝，會出現在這裡；Dart 在除了 `linux-x64` 以外的每個平台、沒有 C/C++ 編譯器時也一樣：有 Python 3、`make` 與 C++ 編譯器時，npm 會建出 Dart 文法，它就可用。用舊規則連結呼叫的圖也會列出來（`graph-older-call-rules`，目錄寫在 `roots`，沒有語言欄位）：0.19 或更早的 egr 建的、含有 TypeScript、JavaScript、Python 或一種以上語言的圖。在你重跑 `egr index <dir>` 之前，它的呼叫可能連到同名但不可能是它的函式（別的類別的方法、別的檔案自用的函式、別種語言的函式）。每個會開啟這張圖的指令也會在 stderr 說同一件事（`[egr] warning: this graph was indexed by an older egr`），並附上要跑的指令。 在 Windows 上，資料庫從目前資料夾算起的路徑仍含 ASCII 以外的字元時，也會列出（`graph-path-non-ascii`，沒有語言欄位；見[圖譜資料庫位置](#圖譜資料庫位置)）。

連外那一行是看磁碟上實際有什麼算出來的，不是一份固定清單。`god-nodes`、`communities`
需要 ryugraph 的 ALGO 擴充；它通常放在 `npm install` 隨 `engramgraph` 一起裝進來的 `ryugraph` 套件裡
（`extensions/<platform>-<arch>/libalgo.ryu_extension`），以路徑載入，不下載。`doctor --json` 帶有
`algo.source`（`bundled-package`｜`user-cache`｜`download`｜`undetermined`）、
`networkStatus`（`none`｜`needed`｜`undetermined`）與 `networkCommands`（除非需要下載，否則為空）。
判不出來的平台它會明說，不會猜。

它不會開啟圖譜，所以在圖譜遺失或無法讀取時仍然答得出來——而那正是人們會跑它的時候。

> **為什麼這是一道指令而不是安裝期訊息。** 它本來是，而且到不了任何人：npm 預設隱藏
> lifecycle script 的輸出，npm ≥ 11 更直接把這些腳本擋在核准提示之後，因此那則提示在
> 真實的 `npm install -g` 上出現了 0 次。**你親手輸入的指令，套件管理器壓不掉。**

### `serve [--port 3000]`

在圖譜資料庫上執行 REST server（Hono）。路由掛載於 `/graph/*` 加上 `GET /health`。
長時間執行——自行管理生命週期。路由介面見 [API.md](./API.md)。`serve` 以寫入模式持有圖譜（`POST /graph/ingest` 會改信心值），執行期間其他寫入者會被拒絕；收到 Ctrl-C 或 SIGTERM 時，會先把寫前日誌（WAL）併入 `graph.db`，再以 0 結束。

```bash
egr serve --port 3000
```

### `mcp`

以 stdio 執行 MCP server 供程式助理使用，與 `egr-mcp` bin 相同。長時間執行。
助理設定見 [MCP.md](./MCP.md)。

```bash
egr mcp
```

## 分支 / 專案隔離

預設所有命令共用同一個 `./.engram/graph.db`。由於 `.engram/` 被 gitignore 且待在工作樹，
**`git checkout` 不會換掉它**——不同分支共用同一張圖。三種隔離方式：

1. **`--isolation git-branch`**（或在 shell 設一次 `ENGRAM_ISOLATION=git-branch`）：每個分支
   各自 `<git-common-dir>/engram/<branch>.db`，切分支後仍在、不污染工作樹。分支名會加 hash
   後綴消毒，故 `feature/x` 與 `feature-x` 永不碰撞。用 `egr gc` 回收已刪分支的圖。
2. **`--graph <name>`**：顯式、與 git 無關的專案圖——適合 detached HEAD 或分支命名隨意時。
3. **`git worktree`**：每個分支各自 checkout 到獨立目錄，天然各有 `./.engram/graph.db`——
   零旗標、最乾淨,當分支對應長期獨立專案時最合適。

> **MCP 注意**：MCP server 在啟動時綁定一張圖的路徑（記到 stderr），**不會**跟著之後的
> `git checkout`——要切換需重連/重啟 server（或啟動時帶 `--graph` / `ENGRAM_ISOLATION`）。
> 它在查詢之間不握著圖，所以 server 執行時 `egr index` 與其他終端機指令都能用（見 [MCP.md](./MCP.md)）。

## CI 範例

```bash
export ENGRAM_DB="$PWD/.engram/graph.db"
egr index ./src --docs
# 例如：當高風險符號出現新的呼叫者時讓 job 失敗，用 --json 查詢等。
egr callers paymentGateway --depth 3 --json > callers.json
```

## 結束碼

成功為 `0`；錯誤為 `1`（訊息以 `egr: <message>` 寫到 stderr）。錯誤包括：圖被另一個行程鎖住，以及
圖裡沒有的輸入——符號（`callers`、`callees`）、spec id（`impact`、`implementers`）、節點 id
（`feedback`、`related`）或模組路徑（`implemented-by`）。到 0.12.0 為止，其中好幾個會印一行訊息然後以 `0`
結束；依賴那個行為的腳本現在必須處理結束碼 `1`。結束碼 `0` 的 `(none)` 永遠代表「它在圖裡，只是沒有結果」。例外（0.20 起）：`類別.方法`，以及唯一的相近名稱符合 `callers` 一節所列條件的長名稱，會回結果並以 `0` 結束；用相近名稱回答時，第一行寫明是誰。`cochange` 讀的是 git 不是圖：目錄不在 git 工作樹內、沒有任何提交碰過該檔、或碰過它的提交全被略過時，以結束碼 `1` 與「無法判定 (cannot determine)」結束；它的 `(none)` 代表該檔有可用的歷史，而且從來沒有別的檔案跟它一起改過。`diff-impact` 讀的是圖與 git：有改動的原始碼檔分析不了（建索引後又被改過、不在圖裡、已刪除、解析失敗）時結束碼 `1` 並印出完整報告；git 不認得的 ref、目錄不在 git 工作樹內、圖被鎖住、或圖是在 `Function.end_line` 出現之前寫的，則結束碼 `1` 且沒有報告。`lint` 讀的是文件不是圖：每份文件都判得出時結束碼 `0`，不論有沒有發現（只報告、不擋）；有文件沒有狀態、或找不到任何規格／決策文件（無法判定）時結束碼 `1` 並印出完整報告，不論有沒有發現；`1` 且沒有報告代表它跑不起來。`setup` 在要改的檔案不是合法 JSON、或寫出的檔案讀回不合法時結束碼 `1`（此時所有檔案都會還原），對 `codex`（尚未提供）一律是 `1`；`hook post-edit` 遇到任何錯誤都是 `0`，且不輸出任何東西。
