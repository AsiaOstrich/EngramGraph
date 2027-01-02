---
source: README.md
source_version: 0.8.0
translation_version: 0.8.0
last_synced: 2026-07-16
status: complete
---

# EngramGraph

> **語言：** [English](../../README.md) · 繁體中文 · [简体中文](../zh-CN/README.md)

[![npm](https://img.shields.io/npm/v/engramgraph)](https://www.npmjs.com/package/engramgraph)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen.svg)](https://nodejs.org)

**30 秒看懂：**EngramGraph 會替您的程式碼，以及背後的規格與決策，建一張放在本機的地圖。您或您的 AI 寫程式助理可以用這張地圖查看哪些程式碼呼叫了某個函式、哪些決策與某份規格有關，以及哪些檔案常一起改。您可以在自己的機器上建這張地圖，不需要 AI 模型。開源，MIT 授權。

> 開源的**程式碼 + 知識圖譜記憶引擎**，結合 CodeGraph 結構化程式碼理解，
> 以及參照 [SAGE](https://arxiv.org/abs/2605.12061) 自演化圖譜記憶設計的
> 信心度回饋層（在人工建構的測試圖上，有回饋時排序更準；目前沒有自動回饋來源）。

**授權：** MIT · **執行環境：** Node.js ≥ 22 · **圖譜資料庫：** [Kuzu](https://kuzudb.github.io/)（嵌入式、Cypher）· **無需 LLM**（確定性）· **可完全離線使用**——`god-nodes`／`communities` 所需的圖演算法擴充，在 Windows x64、Linux x64、Linux ARM64 與 macOS 上會隨套件一起安裝

EngramGraph 是通用引擎。預設行為（「單一 repo + 通用 markdown」）對任何專案
開箱即用；專案專屬行為則透過可插拔的 adapter 提供。SAGE 信心度回饋目前要手動輸入：
終端機的 `egr feedback`，或可寫入（嵌入式）MCP 連線的 `ingest_feedback`——一般唯讀的
`egr mcp` 不提供這個工具。尚未內建自動訊號來源。

## 為什麼要用圖譜？

向量檢索（「找出相似的記憶」）與圖譜走訪（「找出結構相關的節點」）是互補的。
EngramGraph 補上圖譜這一半：

> 「我想改 `execute()` → 引擎會走訪：呼叫者 → 相關 spec → 背後的決策。」

## 安裝

```bash
npm install -g engramgraph
```

全域安裝會把 `egr` CLI 放上 `PATH`，下方快速上手的指令才能在任何目錄執行。或不做全域安裝、直接執行 CLI：

```bash
npx engramgraph index ./src
```

`npm install` 會印出幾行關於 `tree-sitter` 的 `npm warn ERESOLVE overriding peer dependency`（有些文法套件把較舊的 `tree-sitter` 列為 peer）；這是預期中的、無害的，因為 npm 裝的是 `engramgraph` 鎖定的那一個 `tree-sitter`，而 `egr` 用到的每個文法都能用它載入（`egr doctor` 會列出）。

### 接上你的 coding assistant（MCP）

`egr` 同時附有 MCP server，讓助理可以查詢圖譜——也可以更新它——不必你手動跑任何東西。**它不會自動註冊**，而且是刻意的：一個套件若在 `npm install` 期間把自己寫進你助理的工具設定，等於未經詢問就自行取得了工具存取權。

Claude Code 只需一道指令：

```bash
claude mcp add egr -- npx -y -p engramgraph egr-mcp
```

一步完成（連同改檔 hook 與 `CLAUDE.md` 區塊）：`egr setup claude-code`（`egr setup claude-code --remove` 可全部還原；細節見 [docs/CLI.md](./docs/CLI.md)）。

確認它真的生效——安裝本身不是證據，這個才是：

```bash
claude mcp list   # egr … ✓ Connected
```

若希望整個團隊都拿得到，改用 `--scope project`：它會寫出一份可以進版控的 `.mcp.json`，每個人首次使用時被提示核准一次。**設定內容要保持可攜**——把某台機器的 Node 絕對路徑寫死，正是一份進了版控的 `.mcp.json` 在別人電腦上靜靜失效的常見原因。`ENGRAM_DB` 預設是 `./.engram/graph.db`，通常可以整個省略。

Codex／Cursor／Windsurf、13 個工具的完整清單與範例流程：**[docs/MCP.md](./docs/MCP.md)**。

> **建索引是終端機的工作，不是助理的工作。** stdio server 是唯讀的，所以不提供會寫入的工具——`index_code`、`index_docs`、`ingest_feedback`（見下方「MCP」）。請用 `egr index ./src`（加 `--docs` 索引規格與決策）建索引；它在 server 執行期間也能跑，server 下一次查詢就看得到結果。

### 原生相依與平台支援

EngramGraph 有**兩個**互相獨立的原生相依，而它們的失敗方式不同。分清楚你撞到的是哪一個，就知道是整個安裝壞了、還是只少了一種語言：

| | 套件 | 是否必要 | 該平台沒有預建二進位檔時 |
|---|---|---|---|
| **圖譜資料庫** | [`ryugraph`](https://github.com/predictable-labs/ryugraph) | **是** | 透過 `cmake-js` 從原始碼編譯。編不出來就完全沒有可用的 `egr`。 |
| **語言文法** | `tree-sitter` ＋ 15 個文法套件 | 逐語言而定 | 透過 `node-gyp` 從原始碼編譯。編不出來**只影響該語言**——`egr` 照樣安裝、照樣索引其他語言。 |

截至 `engramgraph@0.18.0` 的預建二進位檔涵蓋狀況：

| 平台 | 圖譜資料庫 | 語言文法 | 你會得到什麼 |
|------|-----------|---------|-------------|
| Linux x64，glibc ≥ 2.38（Ubuntu 24.04+、Debian 13+）| ✅ 已預建 | ✅ 16 個全部已預建 | 全部功能，完全不需要編譯器 |
| macOS ARM64（Apple Silicon）| ✅ 已預建 | ⚠️ Dart 需編譯 | 有 C/C++ 工具鏈就是全部；沒有的話是**除 Dart 以外**的所有語言 |
| macOS x64（Intel）| ✅ 已預建 | ⚠️ Dart 需編譯 | 同上 |
| Windows x64 | ✅ 已預建 | ⚠️ Dart 需編譯 | 同上——但請看 [Windows](#windows啟用-dart-文法)，那裡有兩個讓這件事比聽起來難的陷阱 |
| Windows ARM64 | ❌ **無預建** | ⚠️ Dart 需編譯 | 連圖譜資料庫都需要工具鏈；未經測試 |
| Linux ARM64，glibc ≥ 2.38（Ubuntu 24.04+、Debian 13+）| ✅ 已預建（0.17 起）| ⚠️ Dart 與另外 9 個需編譯 | **沒有編譯器也裝得起來，但少十一種語言**（TypeScript、TSX、JavaScript、Python、Go、Java、C#、C++、Ruby、Bash、Dart，來自十個文法套件，因為 TypeScript 與 TSX 共用一個；`egr doctor` 照語言算，並把 C++ 印成 `C / C++`）：`egr index` 與 `egr doctor` 會點名缺哪些（見[下方](#linux-arm64-缺少的語言)）。在 `npm install` **之前**先裝好 Python 3、`make` 與 C++ 編譯器，全部語言都能用。Rust、**C**（不是 C++：缺的是 C++）、PHP、Swift、Kotlin 有沒有編譯器都能用。已在 Debian 13 的 `linux/arm64` 容器實測：安裝、`index`、`callers`、`doctor`，以及擋掉下載站後的 `god-nodes`、`communities` |
| Linux x64 或 ARM64，glibc < 2.38（Ubuntu 22.04 LTS 為 2.35、Debian 12「bookworm」為 2.36）| ❌ **上游有問題** | x64：✅ 16 個全部已預建；ARM64：同上一列 | `ryugraph` 的二進位檔需要 glibc **2.38 或更新**（實測：其 Linux x64 與 arm64 二進位檔中最高的 `GLIBC_` 符號版本都是 `GLIBC_2.38`；Debian 12 的 `linux/arm64` 容器載入不了 arm64 那個），比這些仍常見的 LTS 發行版更新。用 `ldd --version` 檢查你的版本 |

**Linux x64 是唯一每種語言都不需要編譯器就能安裝的平台。** 其他每個平台上，`npm install` 至少會嘗試編譯 Dart 文法，因為 [`@vokturz/tree-sitter-dart`](https://www.npmjs.com/package/@vokturz/tree-sitter-dart) 只發布 `linux-x64` 的預建二進位檔；在 Linux ARM64 上還會多嘗試九個（見下方）。這些文法都是**選用相依（optional dependency）**：編譯失敗時 npm 會繼續、安裝會成功，而 `egr` 會在你索引時告訴你哪個語言不可用。npm 預設不顯示安裝腳本的輸出，所以一般的 `npm install` 過程中看不到提示（`preinstall` 腳本有印，加 `npm install --foreground-scripts`、在 CI 記錄裡或設定 `npm_config_foreground_scripts=true` 時才看得到）。看得到的地方：`egr doctor` 會把每個缺少的語言列在 `problems:` 下，`egr index` 則會替專案裡有檔案的每個缺少語言印一行 `skipped:`。

> **為什麼偏偏是 Dart。** 本專案其他每個文法都出貨六種平台/架構的二進位檔（Linux ARM64 那份常常是錯的，見下一節）。Dart 是例外，因為它是 npm 上唯一與本專案鎖定的 `tree-sitter` 核心 ABI 相容的 Dart 文法——另外兩個**確實**出貨完整預建檔的候選，載入時正常，接著在 `Parser.setLanguage` 裡拋錯。四個候選的比較紀錄在 `src/code-graph/grammars.d.ts`。這是一個已知不理想的取捨，之所以保留是因為其他選項更糟；若日後出現維護較好的套件，值得重新評估。


#### Linux ARM64 缺少的語言

有 9 個文法套件把 x86-64 的檔命名成 `linux-arm64` 出貨：`bash`、`c-sharp`、`cpp`、`go`、`java`、`javascript`、`python`、`ruby`、`typescript`（2026-12-17 讀 egr 鎖定版本的 ELF 檔頭；`rust` 在 0.23.3 之前也一樣，egr 從 0.18 起鎖 0.23.3）。這種檔載入不了，npm 會嘗試從原始碼編譯，需要 Python 3、`make` 與 C++ 編譯器。

**從 0.18 起，這九個是選用相依。** 沒有編譯工具時，npm 會把它們留在外面，`npm install` 仍然成功（實測：在沒有編譯器的 `linux/arm64` `node:22-trixie-slim` 容器裡結束碼 0），egr 用剩下的語言照常運作：Rust、C、PHP、Swift、Kotlin。對缺的語言它不會沉默：

- `egr index` 結尾會對專案裡**有檔案**的每個缺少的語言印出 `skipped: N TypeScript file(s) — … these files are NOT in the graph …`，並說要裝什麼。專案裡一個檔都沒有的語言不會被提到。結束碼（0）與 `--json` 輸出格式不變。
- `egr doctor` 把每個缺少的語言列在 `problems:` 底下並附修法。它仍然以 0 結束，請讀那份清單。
- `egr blindspots` 會說明少了什麼，而不是「全部解析乾淨」；答案落在被略過的檔案旁邊的查詢，會說 `possibly incomplete`（MCP 是 `indexHealth.possiblyIncomplete`）。

要補上這些語言：裝好 Python 3、`make` 與 C++ 編譯器，重新安裝 `engramgraph`，再執行一次 `egr index <dir>`。在 `node:22-trixie-slim` 上要先執行 `apt-get update && apt-get install -y python3 make g++`（完整的 `node:22-trixie` 映像已經有）。實測：先裝好這些套件再安裝，`egr doctor` 回報 16 種語言全部可用，安裝約一分鐘。

上表的 Linux ARM64 那一列會影響 **Apple Silicon Mac 上的 Docker Desktop**（預設用 `linux/arm64`）與
**AWS Graviton／其他 ARM64 Linux 主機**。在 ryugraph `25.9.1-asiaostrich.3`（engramgraph 自 0.17 起相依的版本）之前，
arm64 引擎其實是用 arm64 檔名發布的 x86-64 二進位檔（[predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48)），
`egr` 在那裡會失敗；`.3` 改為出貨真正的 aarch64 版本，在原生 arm64 runner 上建置。若你仍看到
`built for x86-64, but this machine runs arm64`，代表你安裝的 ryugraph 較舊：請升級 `engramgraph`。
強制 `--platform linux/amd64` 也能繞過舊的缺陷（代價是模擬執行）。不論哪種架構，映像的 glibc 都必須是 2.38 或更新：
預設的 `node:22` 映像是 Debian 12（glibc 2.36），在那裡會遇到下方的 glibc 錯誤，所以請用 `node:22-trixie`
（實測：`docker run --platform linux/arm64 node:22-trixie` 能安裝套件、載入引擎，並讓 `index`、`callers`、`doctor` 正常運作）。

另外請注意：npm ≥ 11 預設會把原生安裝腳本（含 `ryugraph` 的）擋在核准提示之後。若 `npm install`
印出 `npm warn allow-scripts`，請執行 `npm approve-scripts --all` 後重新安裝——否則原生二進位檔永遠不會被複製到位。

> **上表這些列是怎麼查證的。** `ryugraph` 的部分來自 2026-07-10 的直接調查；Windows x64 那一列來自 2026-08-04 在一台 Windows 11 上的實際安裝；文法涵蓋範圍來自實際讀取已發布套件所附的 `prebuilds/` 目錄，並由 `test/language-support.test.ts` 在每次測試執行時重新斷言。本表先前的版本引用 [`release-compat-check.yml`](../../.github/workflows/release-compat-check.yml) 作為自動化發布關卡——**那個引證是錯的**：該 workflow 與發布 job 賽跑，在套件上架 npm 之前就放棄，因此它的矩陣一次都沒有執行過，沒有任何一次發布真的通過該關卡驗證。修復該關卡另案追蹤；在它真的會跑之前，請把本表當成人工查核的結果，因為它就是。

#### Windows：啟用 Dart 文法

在 Windows 上安裝 C++ 工具鏈有兩個陷阱，而它們會產生**同一句**錯誤訊息 `gyp ERR! find VS - missing any VC++ toolset`：

1. **`node-gyp` 11.x 不認得 Visual Studio 2026（v18）**——而 11.x 正是 npm 11 內建的版本，所以這是常見情況。它的 Visual Studio 搜尋器把版本 15/16/17 硬編碼對應到 2017/2019/2022，其餘一律丟棄，因此會把一台裝了完整 VS 2026 MSVC 的機器回報成 `unknown version "undefined"`。在該版本上 `VCINSTALLDIR` 與 `msvs_version` 都繞不過去。有兩條出路：**把 C++ 工作負載裝進 Build Tools 2022**（不受 node-gyp 版本影響），或**升級 node-gyp**——12.x 認得 VS 2026（CI 實測：它會印 `checking VS2026 (18.8.x)` 並把 `2026` 列為有效的 `msvs_version`）。支援是在 11.x→12.x 的哪一版落地的尚未查證；用 `npx node-gyp --version` 確認你自己的版本。
2. **加入 `VCTools` 工作負載並不會裝到編譯器。** 在該工作負載底下，`Microsoft.VisualStudio.Component.VC.Tools.x86.x64` 是 *Recommended* 而非 *Required*——所以一台機器可以回報「有 Visual Studio C++ 核心功能」卻根本沒有編譯器。請明確勾選它（以及一個 Windows SDK）。

用 Visual Studio Installer：選 **Visual Studio Build Tools 2022** → 修改 → 勾選**使用 C++ 的桌面開發** → 確認右側的 **MSVC v143 … 建置工具**與 **Windows 11 SDK** 有被勾到。或在提升權限的 shell 執行（且不要在 installer 自己的目錄下執行）：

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

**驗收要看 `node-gyp` 印什麼，不是看安裝程式的 exit code。** 安裝程式回 0 不代表編譯器裝上了——那正是陷阱 2 會造成的狀態。重跑一次安裝，找這一行：

```
gyp verb find VS - found VC++ toolset: v143
```

它出現就是通過，它缺席就是失敗，無論成因是哪一個陷阱。

**為什麼 macOS Intel 沒有納入自動化發布關卡。**（這一段講的是該關卡的*設計*；至於該關卡根本沒在執行，見上方的查證說明。）排除 Intel Mac 不是疏漏，是刻意的決定，有兩個獨立事實指向同一個方向：

- **GitHub 自家的 Intel Mac（`macos-13`）代管 runner 目前有嚴重的排隊容量限制。** 2026-07-10 的一次實測執行在
  `queued` 狀態卡了約 50 分鐘都沒開始跑。GitHub Actions 的 `timeout-minutes` 無法限制這種情況——它只在
  job 真正開始執行後才開始計時，排隊期間不算——所以沒有可靠的方式能限制一個發布卡在等待這個 runner 上的時間。
- **Apple 自家的支援生命週期正在收尾。** macOS 26「Tahoe」是最後一個支援 Intel Mac 的主要版本；
  macOS 27「Golden Gate」（預計 2026 年 9 月）會完全移除 Intel 支援，macOS 26 大約只到 2029 年為止還有
  純安全性更新。Intel Mac 在 Apple 與 GitHub 兩邊都是正在淡出的平台。

既然如此，讓每次發布都卡在一個可能永遠排不到、而且是正在淡出的平台的 runner 上，並不合理。改為讓
[`release-compat-check.yml`](../../.github/workflows/release-compat-check.yml) 裡的 `macos-x64-intel-manual`
以**盡力而為、非阻斷**的方式跑 Intel Mac 驗證：可透過 `workflow_dispatch` 手動觸發、`continue-on-error: true`
所以永遠不會讓發布失敗，也不掛在 `release: published` 觸發條件上，確保真正的發布不會被它卡住。若你特別
需要確認 Intel Mac 支援狀況，可手動觸發該 job 查看結果——但發布流程本身不依賴它。

#### macOS：啟用 Dart 文法

Dart 編譯若在**連結**步驟失敗、訊息是
`ld: tapi error: malformed file … libSystem.B.tbd: unknown architecture arm64e…`，
文法本身沒問題，是工具鏈新舊混用：`xcode-select` 指向較舊的 Xcode，它的 `ld` 讀不懂
Command Line Tools 裝的新版 SDK。用 Command Line Tools 的工具鏈跑一次安裝即可：

```bash
DEVELOPER_DIR=/Library/Developer/CommandLineTools npm install -g engramgraph
```

這只影響這一條指令，不改系統設定。要永久生效可執行
`sudo xcode-select -s /Library/Developer/CommandLineTools`（或更新 Xcode 讓 `ld` 跟上 SDK）。
2026-11-30 於 macOS 27.2（Apple Silicon）實測：不加前綴連結失敗；加了 Dart 文法能編譯並載入。

### 疑難排解：容易誤導人的原生二進位檔錯誤

Linux 上的原生二進位檔載入失敗，會透過 Node 的 `dlopen` 呈現，其錯誤文字不見得能反映真正的原因：

| 你看到的錯誤 | 通常代表的意思 |
|------|------|
| `ryujs.node: cannot open shared object file: No such file or directory`（用 `ls` 檢查檔案*確實存在*）| CPU 架構不對——該路徑上的二進位檔是給另一個平台/架構用的。自 0.17 起 egr 會讀該二進位檔的 ELF 標頭，若它是為另一種架構建的，就印出 `egr: could not load the graph database engine …`，後接 `the engine's binary (ryujs.node) is built for x86-64, but this machine runs arm64`。在 Linux ARM64 上，這是舊的上游打包錯誤（ryugraph `25.9.1-asiaostrich.3` 之前，見上方矩陣下的說明）：請升級 `engramgraph`，或改用 x86-64 執行（見上方繞過辦法）|
| `.../libc.so.6: version 'GLIBC_2.38' not found` | 你的發行版 glibc 版本比預建二進位檔要求的舊：需要 **2.38 或更新**（見上方矩陣；`ldd --version` 可查你的版本）。自 0.17 起 egr 會把它印成 `egr: could not load the graph database engine …`，後接 `This usually means the system's glibc is too old …`；`egr --help` / `--version` 仍可使用 |
| `npm warn allow-scripts ... not yet covered by allowScripts` | npm ≥ 11 擋下了複製原生二進位檔的安裝腳本——執行 `npm approve-scripts --all` 後重新安裝/重建 |
| `gyp ERR! find VS - missing any VC++ toolset`（Windows）| 沒有可用的 MSVC 編譯器。兩種不同成因會產生這一模一樣的行——見 [Windows：啟用 Dart 文法](#windows啟用-dart-文法)。注意這**不是致命錯誤**：它只讓你失去 Dart |
| `gyp ERR! find VS unknown version "undefined" found at ...\18\BuildTools` | **node-gyp 11.x** 不認得 Visual Studio 2026。請改把 C++ 工作負載裝進 **Build Tools 2022**，或把 node-gyp 升到 12.x |
| Windows/macOS 上一整面 `node-gyp` 輸出、最後是 `npm error code 1` | Dart 文法編譯失敗。沒有 C/C++ 工具鏈時這是預期結果，而且可以承受——其他語言全部照常運作 |
| 索引時出現 `<語言> support is not enabled in this installation`（例如 `Dart`，或沒有編譯器的 Linux ARM64 上的 `TypeScript`）| 同一件事的另一端。`egr` 是正常的，只是這台機器沒有安裝那個語言的文法，那些檔案不在圖譜裡。`egr doctor` 會把它列在 `problems:` 並附修法 |
| `... the installed ryugraph has no ALGO extension at extensions/<platform>-<arch>/libalgo.ryu_extension ... fell back to downloading` | `god-nodes`、`communities` 需要 ryugraph 的 ALGO 擴充。它放在 `ryugraph` 套件裡，每個平台一個檔，在 `extensions/<platform>-<arch>/`，所以一般安裝不需連網。出現這則訊息代表裝到的 `ryugraph` 比 `25.9.1-asiaostrich.4` 舊、沒有那個檔——最常見的原因是公司內部 npm 鏡像提供的是舊版本。請讓鏡像提供 `@asiaostrich/ryugraph@25.9.1-asiaostrich.4` 或更新的版本，再重新安裝 `engramgraph`。只有你的平台沒有預編擴充時，egr 才會從 `extension.ryugraph.io` 下載，失敗時會印出離線建置步驟。若寫的是 `Could not reach extension.ryugraph.io`，代表該主機 5 秒內沒有回應，egr 因此沒有嘗試下載（那會多等約 75 秒）；同一則訊息裡有離線建置步驟，而 `~/.ryu` 裡已有的擴充會直接使用、不會先問該主機 |

若你遇到的問題不在上表範圍內，請先查
[predictable-labs/ryugraph 的 issues](https://github.com/predictable-labs/ryugraph/issues)，
再判斷是不是 EngramGraph 本身的問題——多數原生載入失敗都源自 `ryugraph` 這個相依套件，不是本套件。

### 相依套件安全性警告（`npm audit`、已棄用套件）

engramgraph 0.13.0 以前，一般的 `npm install` 會印出 `npm warn deprecated tar@6.2.1`，
並回報一個嚴重、數個高風險的公告。它們全部來自同一條鏈：內嵌圖資料庫引擎
`ryugraph@25.9.1` 宣告 `cmake-js ^7.3.0`，而所有 cmake-js 7.x 都相依 `tar ^6`。
cmake-js 8 修好了，但 ryugraph 的版本範圍搆不到它，而本套件裡的 `overrides`
也傳不到你的安裝（[predictable-labs/ryugraph#49](https://github.com/predictable-labs/ryugraph/issues/49)）。

engramgraph 現在改相依 [`@asiaostrich/ryugraph`](https://github.com/AsiaOstrich/ryugraph/tree/asiaostrich/v25.9.1)：
`ryugraph@25.9.1` 的安全重新打包版——上游自己的 tarball 與引擎二進位檔，一個位元組都沒改（Linux arm64 那個除外，見下），
只把 `cmake-js` 升到 `^8.0.0`。它以 npm 別名宣告
（`"ryugraph": "npm:@asiaostrich/ryugraph@25.9.1-asiaostrich.4"`），所以仍安裝在
`node_modules/ryugraph`。有一個引擎檔與上游不同：自 `.3` 起，Linux arm64 的二進位檔是原生建置的 aarch64 版本，
而不是上游那個用該檔名發布的 x86-64 檔（[predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48)）。使用者安裝後不再帶有 tar／cmake-js 的公告；發版閘門
（`npm run audit:ship`）會把打包好的 tarball 裝進空目錄來檢查這一點，
`security/accepted-advisories.json` 也不再接受它們。上游發布修正版本範圍的版本後，
engramgraph 就改回上游的 `ryugraph`。

如果你曾為了 engramgraph 在自己的專案加上舊的繞道（`"overrides": { "cmake-js": "^8.0.0" }`），
現在已不需要。

## 快速上手

```bash
# 1. 將 repo 索引進圖譜（程式碼 + 可選文件）
egr index ./src --docs
#    用 glob 讓某些路徑不進索引（可重複）：備份、產生的程式碼、封存
egr index . --docs --exclude ".uds-backup-*" --exclude "docs/archive/**"
#    Windows Git Bash 會把開頭的 "/" 改成 C:/Program Files/Git/——--exclude "/logs/" 請在指令前加
#    MSYS_NO_PATHCONV=1（或寫成 "//logs/"）
#    大型 repo、常要重新索引？--incremental 只重新解析自上次索引後內容有變的檔案
#    （全量索引也算，加 --scip 的除外），結束時的圖譜
#    與 --clean 全量重建相同（沒有狀態、或 egr/grammar 版本變了，會全量索引並說明原因）。
#    全量 `egr index` 會移除上次索引後已被刪除的檔案的節點，以及仍存在的檔案裡不再有的函式、類別與
#    呼叫／匯入／implements 邊。--scip 疊加寫入的節點與邊會保留，只有 --clean 清得掉
#    （見 docs/CLI.md 的 `--incremental`）
egr index ./src --incremental

# 2.「改這個函式會牽動什麼？」
egr callers myFunction --depth 2

# 3.「這個 spec 背後有哪些決策？」
egr impact SPEC-001

# 4.「以前通常還會跟這個檔案一起改哪些檔案？」（讀 git，不讀圖）
egr cochange src/model.ts --limit 5

# 5.「有沒有文件寫著 Superseded、卻沒有任何文件宣告誰取代了它，或仍引用已被取代的決策？」
#    （讀文件，不讀圖；單有發現不算失敗）
egr lint docs/

# 6.「編輯的時候讓圖譜保持最新。」先補齊一次，之後每次原始碼檔案有變動就重跑增量索引；
#    兩次之間，回答會說「index is behind」
egr watch .

# 7.「不用開口問，就讓助理看到誰呼叫誰。」依圖譜在每個函式上方寫一段註解區塊，
#    也能逐位元組拿掉（需要最新的圖譜；見 docs/CLI.md 的 `anchor`）
egr anchor src/ && egr anchor --strip src/

# 8. 「哪些頁面載入了這支 script 或樣式表？」（讀磁碟上的頁面，不讀圖譜）
egr page-refs js/x.js
```

圖譜資料庫位於 `ENGRAM_DB`（預設 `./.engram/graph.db`）。
完整命令參考：**[docs/CLI.md](./docs/CLI.md)**。

### 內嵌使用（同行程、零 HTTP）

> **函式庫用途**（下方 Embedded / REST）需要的是本地相依，而非全域 CLI——請用
> `npm install engramgraph`（不加 `-g`）安裝，`import ... from "engramgraph"` 才解析得到。

```ts
import { EmbeddedClient } from "engramgraph";

const client = new EmbeddedClient();   // 預設 SingleRepoIsolation
await client.init();                   // 開啟 graph.db 並確保 schema 存在
const rows = await client.query("MATCH (f:Function) RETURN f.name AS name");
await client.close();
```

### REST 使用

```ts
import { createServer, GraphConnection } from "engramgraph";

const conn = GraphConnection.open("./.engram/graph.db");
const app = createServer({ connection: conn });   // Hono app；路由在 /graph/* 下
// GET /health → { status: "ok" }
```

或直接 `egr serve --port 3000`。API 參考：**[docs/API.md](./docs/API.md)**。

## 三種模式

| 模式 | 進入點 | 使用情境 |
|------|--------|----------|
| **內嵌（Embedded）** | `EmbeddedClient` | 同行程、零 HTTP 開銷（如同行程整合）|
| **REST** | `createServer()`（Hono）/ `egr serve` | 獨立圖譜服務；路由在 `/graph/*` 下 |
| **MCP** | `egr-mcp`（stdio）/ `egr mcp` | 程式助理即插即用（Claude Code、Codex、Cursor……）|

## MCP — 在程式助理中使用 EngramGraph

EngramGraph 內附一個 MCP server（stdio），讓任何支援 MCP 的助理都能把它當成程式碼 + 知識圖譜使用。
無 LLM、確定性、**免 Docker**。共有 16 個工具，分兩組，而且**stdio server（`egr-mcp`、`egr mcp`）是唯讀的，
只列出會讀取的 13 個**——圖譜查詢（`call_chain`、`impact_analysis`、`implementers`、`implemented_specs`，以及 `explore`：
輸入「它怎麼轉送請求」這類白話問題，一次回傳相符的符號、呼叫路徑、原始碼，以及改了它們會影響誰（呼叫者與測試）；還沒有符號名稱時，先於 grep 呼叫它）、
診斷（`blindspots`、`signatures`、`doctor`）、一個 Markdown 引用查核員（`refs_check`，DEC-115，見下），
一個找出「一起改過的檔案」的 git 歷史查詢（`cochange`，XSPEC-514——它讀 git，不讀圖），
以及一個文件一致性檢查（`lint`，DEC-140——它讀 Markdown，不讀圖）。
另有 `related`：依節點 id 排出與它最有關的節點，只讀不寫；`page_refs` 查哪些頁面（`.aspx`、`.cshtml`、`.html`……）引用某支 script 或樣式表。其餘 3 個會寫入圖——`index_code`、`index_docs`、`ingest_feedback`——所以 stdio 的
`tools/list` 不含它們，server 的 `instructions` 會寫明各自對應的終端機指令：`egr index <dir>`、
`egr index <dir> --docs`、`egr feedback <type> <node-id>`。它們只存在於以可寫入連線建立的 server
（嵌入式使用 `createMcpServer(conn)`）。每個工具都宣告了 MCP 標註（`readOnlyHint`／`destructiveHint`／
`idempotentHint`／`openWorldHint`），讓用戶端知道它即將執行的是什麼。每個 server 的 `instructions` 也會寫明「哪種問題先用哪個工具」（「X 怎麼運作」用 `explore`、
「誰呼叫它」用 `call_chain`，依此類推）；`explore` 預設不列出測試程式碼（要的話在 MCP 傳 `includeTests`、在 CLI 用 `--include-tests`），並把過於泛用的名稱與建置設定檔排後面。
從 0.17 起，`explore` 預設會要求 Claude Code 從第一輪就載入它，而不是需要時才載入（`_meta` 的 `anthropic/alwaysLoad`）：
延後載入時，在一個專案上 8 次裡有 0 次呼叫它；從第一輪載入時，8 次全部呼叫。樣本是一個專案、兩題、一種模型與一個 Claude Code 版本，
只證明助理看得到 `explore` 時會用它，不證明答案更好。在第二個專案（gin，兩題較簡單的題目）上，不論預先載入或延後載入都是 0 次呼叫：助理讀檔就能答時，預先載入不會讓它去用 `explore`。代價是它的定義（約 3,200 字元）會出現在每次對話裡，且每次作答比延後載入多 0.10 美元（約 16%）與 0.02 美元（約 5%）；
設定 `ENGRAM_MCP_ALWAYS_LOAD=none` 可以關掉（證據、限制與關掉的代價見 **[docs/MCP.md](./docs/MCP.md)**）。

```bash
# Claude Code，使用已安裝的套件：
claude mcp add egr -- npx -y -p engramgraph egr-mcp
```

一步完成（連同改檔 hook 與 `CLAUDE.md` 區塊）：`egr setup claude-code`（`egr setup claude-code --remove` 可全部還原；細節見 [docs/CLI.md](./docs/CLI.md)）。

server 只在查詢進行的期間握著圖，不是編輯器開多久就握多久——所以 `egr index`、`egr feedback`、
`egr god-nodes` 與其他終端機指令能和它並行（Windows 也是），下一次查詢就看得到它們寫的結果。
查詢中途碰到寫入者時會稍等再說「圖正忙」，不會拿一個沒能查到的空結果回答。

完整設定（Claude Code / Codex / Cursor / Windsurf）、兩種模式各提供哪些工具及其標註、與範例流程：
**[docs/MCP.md](./docs/MCP.md)**。

### 查核記憶筆記裡的程式碼引用是否還正確（DEC-115）

AI 的記憶／筆記會用檔案路徑或符號名稱引用程式碼，而程式碼搬家時引用不會自動更新。
`egr refs check` 讀 Markdown（記憶檔、CLAUDE.md／AGENTS.md、一個筆記目錄），
每個引用回報 `present`（仍存在）｜`moved`（附新位置，透過圖與 `git` 查出）｜
`missing`（找不到）｜`unresolvable`（資訊不足——例如引用的是這個圖從未索引過的
另一個 repo；絕不會跟 `missing` 混為一談）。唯讀——不會寫入圖，也不會修改被檢查的
檔案（見下方[「EngramGraph 不儲存什麼」](#engramgraph-不儲存什麼)）。只要有任何引用是
`missing`，指令就以 `1` 結束（報告仍會完整印出），讓腳本能據此中止；`unresolvable` 不算失敗。

```bash
egr refs check MEMORY.md
```

完整抽取規則與範例：**[docs/CLI.md](./docs/CLI.md)**。

## Core 與 Adapter 邊界

| 層級 | 內容 | 對外可用性 |
|------|------|------------|
| **通用 Core** | CodeGraph（tree-sitter → 圖譜）、SAGE 演化、Kuzu 抽象、REST/MCP/Embedded 模式、node-sdk | 零專案專屬相依 |
| **可插拔 Adapter（介面）** |（1）知識來源（2）隔離模型（3）SAGE 訊號來源 | Core 提供介面；（1）（2）有預設，（3）內建的訊號來源是不產生事件的佔位實作 |

### 三個 adapter

1. **知識來源** — `KnowledgeSource → { nodes, edges }`。
   預設：`MarkdownKnowledgeSource`，將任何帶 front-matter 的 markdown
   （`id` / `title` / `status` + `[[ref]]` 連結）解析為通用 `Doc` 節點。
2. **隔離模型** — `IsolationModel.dbPath(ctx) → string`。
   預設：`SingleRepoIsolation`（單一 `graph.db`，無 org 概念）。
   可選：`OrgProjectIsolation`（`org-{orgId}/project-{projectId}/graph.db`）。
3. **SAGE 訊號來源** — `SignalSource → FeedbackEvent[]`。
   `GitHistorySignalSource` 與 `TestExitCodeSignalSource` 是佔位實作，不會產生任何事件；
   請自行提供訊號來源，或手動輸入回饋：終端機的 `egr feedback`，或可寫入（嵌入式）MCP 連線的
   `ingest_feedback`——一般唯讀的 `egr mcp` 不提供這個工具。
   同一個來源不能一直把節點往上加：它加的減掉扣的，在每個節點上最多 0.25。
   用 `--source`（MCP 與 REST 是 `source`）寫回報者名稱；沒寫名稱的回報全部算同一個來源。
   名稱不驗證，所以擋的是重複回報，不是冒名。

## 圖譜 schema

6 個節點表——`Function`、`Class`、`Module`、`Spec`、`Decision`、`Doc`。
9 個關係表——`CALLS`、`IMPORTS`、`DEFINES`、`IMPLEMENTS`、`IMPACTS`、`SUPERSEDES`、
`RELATES`、`DECISION_RELATES`、`REFERENCES`。完整 DDL 與驅動知識匯入的 front-matter schema 見 **[docs/API.md](./docs/API.md)**。

## EngramGraph 不儲存什麼

圖是**推導出來的產物**。`rm -rf .engram/graph.db && egr index` 必須能無損重建
它——這就是那條界線。任何「唯一的副本只存在於圖裡」的東西，都不屬於這裡。

因此 EngramGraph 不儲存個人經驗、環境或機器狀態，也不儲存關於人的事實。這裡
沒有 free-form 註記欄位，將來也不會有。那些東西是真實且值得保存的——它們只是
屬於你手寫的筆記，而 EngramGraph 的定位是與那些筆記**並存**，不是取代它們。

它儲存的，是解析器能從你的 repository 重新推導出來的東西：程式碼結構，以及你
的 repository 裡已經存在的 spec／decision 文件。

## 狀態

這份清單是專案的建置順序，記的是每個階段完成當天加了什麼，所以裡面有些數字是當天的數字；數字後來變了的地方，現在的數字寫在括號裡。

- [x] **Phase 1** — 骨架（MIT、Node 22、ESM+CJS、tsup、vitest）、Kuzu 抽象 +
      冪等 schema（當時是 6 NODE / 7 REL 表；現在是 6 個節點表與 9 個關係表，見[圖譜 schema](#圖譜-schema)）、三個 adapter 介面 + 通用預設、Hono
      `GET /health`、`EmbeddedClient`
- [x] **Phase 2** — CodeGraph：tree-sitter 擷取/索引、跨檔 `CALLS` 解析、
      scope 限定的函式 id
- [x] **Phase 3** — KnowledgeGraph：front-matter markdown → `Spec` / `Decision`
      + `IMPACTS` / `SUPERSEDES` 邊
- [x] **Phase 4** — SAGE 演化層：信心度回饋（`STEP` 0.25、下限 0.1）、
      `topByConfidence`、`rankedImpact`
- [ ] **Phase 4b** — 自動訊號來源，以及在真實專案上證明信心度排序勝過簡單基準：
      排序的改善已在手工建立、附人工回饋的測試圖上驗證；兩次在真實決策紀錄歷史
      （2026 年 11 月）上的回放，找到的過時事件太少，無法公平檢驗，因此暫緩
- [x] **Phase 5** — REST 路由（`/graph/call-chain`、`/graph/impact-analysis`、
      `/graph/ingest`）、MCP server（當時 5 個工具；現在 16 個，其中 13 個在 stdio server 上，見 [MCP](#mcp--在程式助理中使用-engramgraph)）、獨立 `egr` CLI

## 參與貢獻

開發環境設定、build/test/health 迴圈，以及 kuzu + tree-sitter 拆除注意事項見
**[CONTRIBUTING.md](./CONTRIBUTING.md)**。變更紀錄於 **[CHANGELOG.md](../../CHANGELOG.md)**。

## 授權

MIT — 見 [LICENSE](../../LICENSE)。

此套件另外重新散布 SCIP schema（`scip.proto`）與由它產生的程式碼，兩者採 Apache-2.0 授權；還有兩個編進建置產物、採 MIT 授權的元件：`zod` 與 tsup 的 CommonJS shim。授權全文與聲明見 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)，該檔隨套件發布。
