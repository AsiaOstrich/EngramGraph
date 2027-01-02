---
source: docs/CLI.md
source_version: 0.3.0
translation_version: 0.3.0
last_synced: 2026-07-15
status: complete
---

# EngramGraph CLI

> **语言：** [English](../../../docs/CLI.md) · [繁體中文](../../zh-TW/docs/CLI.md) · 简体中文

`egr` CLI 会把一个 repo 索引进图谱，并可从 shell 或 CI 查询它。它是 library 与
MCP server 共用的同一批已测函数之上的薄层——无 LLM、确定性。

```
egr <command> [args] [options]
```

## 图数据库位置

每个命令都读写同一个 Kuzu 数据库，路径按以下优先级解析：

1. 环境变量 `ENGRAM_DB`（完整路径，最高），否则
2. `--graph <name>` → `./.engram/<name>.db`，否则
3. `--isolation git-branch`（或环境变量 `ENGRAM_ISOLATION=git-branch`）→ 每分支一个
   `<git-common-dir>/engram/<branch>.db`，否则
4. 默认单一 `./.engram/graph.db`。

目录会按需创建，且每次打开都会确保 schema 存在（幂等），因此首次 `index` 也能在空 repo 上运行。
见下方[分支 / 项目隔离](#分支--项目隔离)。

**Windows：路径含非英文字符。** 在项目自己的文件夹里运行 egr，默认的数据库就能打
开，条件是项目文件夹及上层文件夹的名称，都用 Windows“非 Unicode 程序的语言”（系统区域
设置）里有的字：例如繁体中文 Windows 上的繁体中文文件夹。MCP server 看的是启动它的
文件夹。有两种情况，这个版本可能打不开：名称里有那个语言没有的字（例如英文 Windows
上的中文文件夹）；或者从外面的文件夹打开图谱（例如 `ENGRAM_DB` 指向中文文件夹里的文件，
你却在别处运行 egr），从那里算起的路径仍含 ASCII 以外的字符。
这时用 `ENGRAM_DB` 把数据库放到只含英文字符的路径：

```powershell
$env:ENGRAM_DB = "C:\egr\my-project\graph.db"
egr index .
```

每个项目用一个路径。上面这个变量只在那个 PowerShell 窗口里有效，开新窗口要再设
一次。MCP server 读的是它自己的环境变量，要在 AI 助手的配置里给。这种数据库打不
开时，egr 会在引擎自己的消息后面打印这段建议。第二种情况，不论数据库能不能打开，
`egr doctor` 都会列出（`graph-path-non-ascii`）；第一种它不检查。

## 全局选项

| 选项 | 说明 |
|------|------|
| `--json` | 输出原始 JSON，而非人类可读摘要 |
| `--graph <name>` | 使用 `./.engram/<name>.db`——显式命名的项目图谱 |
| `--isolation <mode>` | `single`（默认）或 `git-branch`（每分支一张图）|
| `-h`、`--help` | 显示用法 |
| `-v`、`--version` | 显示包版本 |

## 命令

### `index <dir> [--docs] [--clean [--allow-downgrade]] [--scip <path>] [--incremental [--changed-from <git-ref>]]`

递归将 `<dir>` 下的源代码索引进**代码图谱**（tree-sitter → `Function` / `Class` /
`Module` 节点 + 跨文件 `CALLS`）。加上 `--docs` 时，也会把 `*.md` 索引进**知识图谱**
（front-matter → `Spec` / `Decision` + `IMPACTS` / `SUPERSEDES` / `DECISION_RELATES`；只有 `supersedes` 字段会建立 `SUPERSEDES` 边）。

- 代码扩展名：`.ts .tsx .js .jsx .mts .cts .mjs .cjs .cs .py .go .java
  .kt .kts .rs .cpp .cc .cxx .hpp .h .hh .rb .php .dart`（排除 `.d.ts`）。
- 跳过的目录：`node_modules`、`dist`、`.engram`、`.git`、`coverage`、`bin`、
  `obj`、`__pycache__`、`.venv`、`venv`、`vendor`、`target`、`build`、
  `htmlcov`、`.mypy_cache`、`.pytest_cache`、`.ruff_cache`。
  这份清单是固定的：**不会**读 `.gitignore`。以其他名称存放的生成物或第三方目录
  （例如 `packages/`）会和其他目录一样被索引。
- GitHub Spec Kit 文件夹（`--docs`）：`specs/001-name/spec.md` 里没有 egr 读得到的 id（标题是
  `# Feature Specification: …`），所以用 Spec Kit 的项目会得到 `knowledge: 0 specs`。这时 `egr index` 会在 `hint:` 里点名
  项目里的一个文件，以及让它成为 spec 的 front-matter：把下面这三行放在那个文件的最前面（数字是该文件夹的编号）：

  ```
  ---
  id: SPEC-001
  ---
  ```

  不加这三行就识别这种目录结构，不在这个版本。
- `--clean`：索引前先清空图谱数据。索引本是 upsert（MERGE）：它会移除自上次索引此目录以来被删除、
  改名离开或新被 `--exclude` 覆盖的**文件**的节点（加 `--docs` 时，也包括已不存在的**文档**；见下方“已不存在的文件与文档”），
  以及仍存在的文件里，tree-sitter 先前为它写入、而它已不再有的函数、类与调用／导入／`// implements` 边（见下方“仍存在的文件内部”）。它不会移除、需要 `--clean` 从头重建的有：`--scip` 叠加写入的节点与边（用 `--clean --scip <file>` 重建），以及在旧版 egr 的全量索引之前就已被删除的文件（那次执行把 manifest 重写成不含它，没有任何记录点名它）。
- **较新版 egr 写过的图。** 图旁边的解析健康 manifest（`<graph>.parse-manifest.json`）会记录写过这张图的
  最新 egr 版本（`graphEgrVersion`；版本按 semver 比较，所以 `0.16.0-beta.2` 比 `0.16.0` 旧）。
  当它比你正在运行的 egr 新，每个打开这张图的 `egr` 命令都会在 stderr 打印警告（MCP server 不会；stdout 与 `--json` 仍只有答案）。
  警告开头是 `[egr] warning: this graph was last written by egr <版本>, which is newer than this egr <版本>`，
  结尾是 `Upgrade egr (npm install -g engramgraph@latest) to work with this graph.`
  而 `--clean` 会在**改动任何东西之前被拒绝**
  （`--clean refused: this graph was last written by egr <版本>, newer than this egr <版本>` ... `The graph was not emptied.`）：
  它会清空图并用当前运行的 egr 重建，较新版 egr 保留的 SAGE
  `confidence` 会被重置，重新索引也找不回来。请升级 egr（`npm install -g engramgraph@latest`）；若仍要重建，加上 `--allow-downgrade`
  （confidence 会重置，记录改为当前的 egr）。不加 `--clean` 时 `--allow-downgrade` 没有作用。较旧版 egr 的普通写入或 `--incremental` 写入会照常进行并打印警告，
  不会把记录调低。没有记录的图（旧版 egr 建的，或 manifest 不见了）视为“未知、较旧”：不警告，也不拒绝。
- **这次运行有没有结束？** `egr index` 会在同一个 manifest 里记下每次运行怎么结束；某个根目录的上一次运行失败或没有结束时，
  查询会说出来。这不只给 `egr watch` 的用户：见下方 `watch` 的“上一次索引有没有结束？”。
- `--incremental`：只重新解析自上次索引此目录后**内容**有变的文件，只写入差异。
  “有变”指源码的 sha256 不同，不看 mtime（升级 grammar 或保留时间戳的 checkout 不会动 mtime）。
  结果与对同一份源码执行 `egr index <dir> --clean` 的图相同（节点与边都相同）；被删除、改名离开、
  或新被 `--exclude` 的文件会从图里消失。CALLS 是跨文件解析的，所以**没改的**文件的边也可能变：
  `b.ts` 调用 `foo`，而 `a.ts`（有改）现在又定义了一个 `foo`，名称变成歧义、`b.ts` 的边就消失；
  或 `a.ts` 现在定义了 `b.ts` 调用的 `newFn`，边就出现。做法是在图旁边的
  `<graph>.incremental-state.json` 为每个文件存下解析所需的少量信息（函数名称、调用记录、import 目标），
  对旧的与新的信息各跑一次同一个解析，只写入两者的差。没改的文件不重新解析；仍存在于已改文件中的函数
  就地更新，所以 SAGE 的 `confidence` 会保留。摘要会说明做了什么：`incremental: 4 file(s) parsed
  (3 changed, 1 new), 5 reused unchanged, 1 removed; …`（`--json` 为 `incremental.reparsed` 等字段）。
  在 egr 自己的 repo（210 个文件）上，全量重建约 26 秒，改 3 个文件后的增量索引约 0.4 秒。

  **现行行为。**
  - 每一次全量 `egr index <dir>`，无论有没有加 `--incremental`，都会留下这个状态（自 0.17 起）。代价是每个文件一个 sha256 加上状态文件；解析器仍只跑一次，写出的图与以前相同。唯一的例外是 `--scip`：SCIP 的边不在状态记得的内容里，所以这种执行不写状态，并移除该目录原有的状态。`--incremental` 本身不能与 `--scip` 并用（会拒绝）；`--docs` 仍会索引全部文档。
  - **下列情况会改为全量索引，并打印原因**：这个目录从未索引进这张图；没有可用的状态（此目录上一次索引用了 `--scip`，或状态文件不见了，消息为 `no incremental state yet (…)`）；之后又有一次不留状态的索引（`--scip`；状态以 token 绑在 manifest 上）写过这张图；图里的文件比状态记得的少（图被清空或换掉）；egr 比写入状态的版本**新**，或 tree-sitter grammar 版本不同（所以升级 grammar 会全部重新解析；egr 比写入状态的版本**旧**时，会接着用该状态，打印上面的警告，`--json` 有 `stateWrittenByNewerEgr`，不会全部重新解析）。
  - **全量索引会移除什么，以及哪些还需要 `--clean`。** 全量 `egr index <dir>` 会移除“此目录上次索引时有、现在没有”的文件（被删除、改名离开、新被 `--exclude` 覆盖）的节点，见下方“已不存在的文件与文档”；也会移除每个仍存在的文件里 tree-sitter 先前写入、而这次执行没有再写的东西（被删掉的函数或类、不再发生的调用、导入或 `// implements`），见下方“仍存在的文件内部”（自 0.17 起）。所以不论执行顺序，全量索引、修改或删除、全量索引、`--incremental` 的结果都与 `egr index <dir> --clean` 的图相同（对已删函数执行 `egr callers` 会以 `no function named` 结束、退出码 1；改回相近名称的结果时除外，第一行会写明），全量索引写出的状态也不会记得被移除的东西。仍有两种情况需要 `--clean`：
    - 文件被删之后，又跑了旧版 egr 的全量索引：那次执行重写了 manifest 且不再列出该文件，没有任何记录点名它。请执行一次 `egr index <dir> --incremental --clean`（它会清空图、重建并建立状态）。
    - `--scip` 叠加写入的东西（`provider` 为 `scip` 的 `Function` 或 `Class` 节点、`CALLS` 边）：普通索引不判断它们，所以它们描述的代码已不在时仍会留着。请用 `egr index <dir> --clean --scip <file>` 重建（`--incremental` 会拒绝 `--scip`）。

    另有两种情况全量索引不判断，其中被删掉的东西会留着，直到某次全量索引解析到该文件，或执行 `--clean`：这次执行无法解析的文件（例如这台机器没有安装该语言的语法），以及旧版 egr 混合图里两个 root 共享的节点（见下方“仍存在的文件内部”）。

  **从旧版 egr 升级。** 0.17 之前只有带 `--incremental` 的执行会留下状态，所以早先版本用普通 `egr index` 建的图没有状态：第一次 `--incremental` 会全量索引（`no incremental state yet`）并从那里开始建状态，自 0.17 起，那次全量执行也会移除仍存在的文件里不再有的东西（见下方“仍存在的文件内部”），所以早先版本的普通索引留下的函数也会被清掉。它无法移除的，是在早先版本最后一次全量索引之前就被删掉的文件（那次执行把 manifest 重写成不含它：图里还有它，也没有任何记录再提到它），那种情况请加一次 `--clean`。旧版 egr 写的状态文件若格式不同，会如实说明（`incremental state was written by an older egr (state version 1, now 3)`；较新版 egr 的文件会写 `newer`，文件损坏则说无法读取），并全量索引。旧版 egr 用“相对路径相同的多个 root”建的图也会全量索引（见下方“同一张图的多个 root”）。
- **已不存在的文件与文档**（自 0.17 起）。全量 `egr index <dir>`（以及退回全量的 `--incremental`）会对“此目录上次索引时有、现在没有”的每个文件（被删除、改名离开、或新被 `--exclude` 覆盖）移除它的 Module、函数与类、它们所有的边，以及不再有人 `// implements` 的规格 stub。执行会说明：`pruned: 1 file(s) this root held at its last index are gone (deleted, renamed or now excluded); 2 node(s) of them removed from the graph`（`--json` 为 `pruned.files`、`pruned.nodes`；没有移除任何东西时不会出现）。以前这种文件会留下：`egr callers` 仍会回答一个已不存在的文件里的函数。“此目录有过哪些文件”来自 parse-health manifest 中此目录的分区，而不是图本身，所以一个目录的索引不会动到另一个目录的文件；另一个目录的分区也列出的 id（旧版 egr 混在一起的节点）会被保留。只有 CLI 的 `egr index <dir>`（加不加 `--docs` 都一样）会移除东西：MCP 的 `index_code` 与 `index_docs` 拿到的是文件而不是目录，从不移除。若图的 manifest 分区已经在删文件之后被重写（早先版本的全量索引），就无法点名该文件：请用一次 `--clean`。
  加 `--docs` 时，文档同样处理：从 `<dir>` 下某份文档读进来的 Spec 或 Decision 节点（看它的 `path`，即该文档当时的绝对位置），若本次执行没有任何文档再声明它，就会连同文档声明的边一起移除。若还有别的东西指向它，则留下为 stub：代码用 `// implements` 声明它（`annotated` stub），或仍存在的文档（本目录或另一个目录的）链接它（`referenced` stub），这与 `--clean` 的结果相同。摘要会写 `knowledge: 1 spec(s) and 0 decision(s) whose document is gone were removed`，`--json` 有 `knowledge.pruned`（`specs`、`decisions`、`demoted`）。不加 `--docs` 就没有读过任何文档，所以不会判断它们；早先版本的 egr 写入、没有 `path` 的节点不属于任何目录，会保留。
- **仍存在的文件内部**（自 0.17 起）。全量 `egr index <dir>`（以及退回全量的 `--incremental`）会解析此目录的每个文件，所以它刚写入的就是 tree-sitter 在那里找得到的全部。tree-sitter 先前为这些文件写入、而这次执行没有再写的东西会被移除：文件不再定义的函数或类、不再发生的 `CALLS` 边（也包括**没被改动**的文件里的边，只要它调用的名称因为别的文件现在也定义了同名而不再能解析）、`IMPORTS` 边、`IMPLEMENTS` 边，以及不再有人实现的规格 stub。图因此与 `egr index <dir> --clean` 的结果逐节点、逐边相同，这次执行写出的状态也是精确的。执行会说明：`pruned in files that remain: 1 node(s) and 1 edge(s) tree-sitter wrote and those files no longer hold (…)`（`--json` 为 `prunedInFiles.nodes`、`prunedInFiles.edges`；没有移除任何东西时不会出现）。边的数量包含随被移除的函数一并消失的边。以前，从仍存在的文件里删掉的函数，`egr callers` 仍会回答，只有 `--clean` 清得掉。**`--scip` 写入的东西不会被动到：**`provider` 为 `scip` 的 `Function` 或 `Class` 节点、`CALLS` 边，即使 tree-sitter 没有再写，也会保留（它们随 `--clean` 一起清掉）；没有记录 provider 的行（早先版本的 egr 写的）视为 tree-sitter 的，因为 SCIP 一律记录自己的 provider。旧版 egr 混在一起的图里、两个 root 都声称拥有的节点（见下方“同一张图的多个 root”）不会被判断。这次执行没能解析的文件（该语言的 grammar 没装在这台机器上，或解析失败）也不会被判断：图里原有的行都留着，所以缺 grammar 的机器不会抹掉那个语言的函数。用了状态的 `--incremental` 执行则改在 `incremental` 下报告它移除了什么。只有 CLI 的 `egr index <dir>` 会这样做，MCP 的 `index_code` 拿到的是文件，不会。
- **同一张图的多个 root**（`egr index a/src` 再 `egr index b/src`，写进同一个数据库；dev-platform 索引七个）：
  文件的 id 是它相对于 root 的路径（`src/index.ts`）。若**同一张图的另一个 root 已经有这个 id**，
  这个文件改以 `<root 最后两段>/<路径>` 为 id（`b/src/index.ts`；摘要会打印 `ids: …`，`--json` 有 `rootQualifiedIds`），
  所以两个 root 各有 `index.ts` 时是两个 Module 节点，各自有自己的函数与调用边，不再是一个。
  只有一个 root、或各 root 的相对路径从不相同的图，所有 id 与以前完全相同——不需要重建。
  文件留在索引里时 id 就不变（记录在 parse-health manifest），所以**先**索引的 root 保有普通路径，
  换个顺序重建同一张图可能得到不同的 id。`egr callers` 等查询把 id 当路径打印，所以加了前缀的文件会显示它的 root。
  有加前缀文件的 root 不能用 `--scip`（会拒绝；覆盖层生成的是普通路径的 id）。
  旧版 egr 用相对路径相同的 root 建出的图，那个路径只有**一个混在一起的节点**：egr 会打印 `WARNING`，
  `--incremental` 会改为全量索引——请用 `--clean`（或 `index-all.sh --clean`）重建一次，它们就会分开。
- `--changed-from <git-ref>`（与 `--incremental` 并用）：改用 `git diff <ref>` 列出的文件（工作树与 ref 不同的已跟踪文件）
  加上未跟踪且未被忽略的文件作为“有变”清单，而不是对每个文件算哈希。它等于声明“这张图描述的是 `<ref>`”；
  git 列出的文件会用哈希比对，没列出的视为没变。ref 与实际索引的内容不符，图就会是错的——不加此开关则每个文件都算哈希，
  永远正确。不认识的 ref 会是错误（exit 1）并点名该 ref。
- `--exclude <glob>`（可重复）：让匹配的路径不进索引，代码与 `--docs` 都适用。上面的跳过列表是固定的、
  而且**不读** `.gitignore`——项目根目录若放着 `.uds-backup-*` 备份目录，每一份备份文档都会被算进去，
  所以才有这个开关。摘要一定会说它挡掉了什么（`excluded: N file(s) in M path(s) matched --exclude …`），
  模式写错、什么都没匹配到时会写 `nothing matched`。模式匹配的是相对于 `<dir>` 的路径，任何操作系统
  都用 `/` 分隔：`*` 为除 `/` 外的任意字符、`**` 为含 `/` 的任意字符、`?` 一个字符、`{a,b}` 二选一、
  `[abc]` 其中之一。没有 `/` 的模式匹配任何深度的条目**名称**（`.uds-backup-*`）；含 `/` 的模式从 `<dir>`
  起算（`docs/archive/**`）；结尾 `/` 表示只匹配目录。排除一个目录就排除它底下的全部。
  **Windows Git Bash** 会改写以 `/` 开头的参数：`--exclude "/logs/"` 到达 `egr` 时变成
  `C:/Program Files/Git/logs/`，什么都匹配不到。请在命令前加 `MSYS_NO_PATHCONV=1`
  （`MSYS_NO_PATHCONV=1 egr index . --exclude "/logs/"`），或写成 `//logs/`（Git Bash 会当成 `/logs/` 传入），
  或 `logs/`（不加开头斜线，任何深度）。以 Git 安装路径开头又什么都没匹配到的模式，会在它的 `nothing matched`
  那一行附上这个原因（`--json` 则是 `excluded.byPattern` 的 `hint`）。*此说明的作者未在 Windows 上实跑：*
  egr 这一侧有测试（以被改写后的形式传入的模式什么都匹配不到并附上提示；`//logs/` 与 `/logs/` 排除同一个目录）；
  `MSYS_NO_PATHCONV=1` 与 `//` 能阻止 Git Bash 改写，则是用户的反馈与 Git for Windows 的文档行为。

```bash
egr index ./src
egr index . --docs
egr index ./src --clean   # 从头重建
egr index ./src --incremental   # 只重新解析自上次索引后有变的文件（全量索引也算，加 --scip 的除外）
egr index ./src --incremental --changed-from origin/main   # CI：由 git 告知哪些文件有变
egr index . --docs --exclude ".uds-backup-*" --exclude "docs/archive/**"
```

输出计数：`files`、`functions`、`classes`、`calls`，以及 `ambiguous`（被调用名称匹配到
> 1 个函数，且调用方的 import 也挑不出其中一个——跳过）与 `unresolved`（匹配不到，或已知不是本项目的函数——跳过）；加上 `--docs` 时还有
`specs` / `decisions` / `impacts` / `supersedes` / `relates` / `decisionRelates`。

名称匹配到多个函数时，由调用方自己的 import 决定（0.17 起；Python、TypeScript、JavaScript）：
`from a.util import render`、`import b.util as bu` 之后的 `bu.render()`、`import { render } from "./a"`
都会把这次调用连到那个模块里的 `render`，并沿着 `__init__.py` 与 barrel `index.ts` 的再导出找下去。
这种边的 `confidence` 是 0.7（同文件 0.8、全项目唯一名称 0.5）。import 挑不出唯一定义时——
变量上的 `obj.render()`、两个互相冲突的 import、`tsconfig` 路径别名、TypeScript 包——
这次调用仍然是 `ambiguous`，不猜。Go 与其他语言不在范围内。

全项目只有一个函数叫这个名称时，只要语言规则排除了它，也不会连过去；这些调用计入 `unresolved`：

- **另一种语言。** TypeScript 与 JavaScript 会按名称互相调用，Java 与 Kotlin 也是，C、C++、Swift、Rust、Go
  也是（C ABI）。其他都不会：Python 的 `build()` 不是 TypeScript 的 `build`。调用 C、C++、Rust、Go 的函数时，
  如果是对某个对象调用（`lib.add(1)`），或调用方文件导入了该名称（`from mylib import add` 之后 `add(1)`），则保留：
  ctypes、原生扩展、wasm。Python 里，存放 `ctypes.CDLL`（或 `PyDLL`、`WinDLL`、`OleDLL`、`cdll.LoadLibrary`）结果的变量，只会连到 C、C++、Rust、Go 的函数。
- **调用方文件叫不到的函数**（TypeScript、JavaScript）：声明在另一个函数里面，或在 ES 模块最外层但没有导出。
  别的文件的裸调用（前面没有对象的调用）连不到它，除非该模块把它当值交出来（`export const api = { f }`）而且调用方导入了该模块。
  对某个对象的调用（`x.f()`）只有在文件加载该模块时才连（`import`、barrel、`require`、`import()`、路径别名），
  下面的 script 与 CommonJS 是例外。以任何形式导出的函数（`export { f as g }`、`export default f`、
  `module.exports`、`exports.f =`、`globalThis.f = f`），以及 script 或 CommonJS 文件最外层的函数，照旧按名称连接。
  对某个对象调用 script 或 CommonJS 文件当值传递的函数也一样（`window.widget = { paint }` 之后 `widget.paint()`）。
  没有完整解析成功的文件也照旧。这样会漏掉一种真的调用：函数放在对象或字段里传给另一个模块、在那里被调用
  （`deps.now()`），而该模块没有导入函数所在的文件。
- **别的文件的方法，遇到裸调用时**（TypeScript、JavaScript、Python）：`join(a, b)` 是文件自己声明或导入的名称，
  绝不是某个类的 `join` 方法。当成参数传出去的变量（`f(path)`）也一样。下列情形保留：文件以同一个名称把方法从对象取出来
  （`const { join } = paths`、`const join = paths.join`、`join = getattr(paths, "join")`）、从项目的模块导入该名称，
  或（Python）对定义该类的模块写了 `from module import *`。其他取法（`join, split = p.join, p.split`、
  `operator.attrgetter`）读不出来，那次调用会漏掉。不涵盖：对 egr 一无所知的对象调用（数组的 `parts.join("\n")`），
  这种仍会连接，`confidence` 是 0.4。

同一个文件有两个以上同名而且有函数体的函数时（C#、Java、PHP、Ruby；0.20 起），对这个名称的调用会连到文件写明的那一个；
写不出是哪一个就不连，计入 `ambiguous`：

- 对自己的对象或类调用（`this.save()`、`$this->save()`、`self::save()`、`static::save()`、`self.save`，以及 C#、Java、
  Ruby 单写的 `save()`）：调用者所在类的方法；没有就找父类，再没有就找它实现的接口（Java），都只看本文件。
  C# 与 Java 单写 `save()` 时，也会找外层的类。
- 对父类（C# `base.`、Java `super.`、PHP `parent::`）或写出本文件类的名称（`A.save()`、`A::save()`）：那个类的方法。
- PHP 单写 `save()`，以及 Ruby 的类里没有这个方法时：本文件不属于任何类的函数。

对变量调用的 `a.save()` 不连，不论 `a` 标了什么类型。文件以外的东西可能先有这个方法时也不连：父类在别的文件或带着命名空间、
用了 trait 或混入模块，或调用写在 `new X() { ... }` 里面。别的文件的接口不列入考虑；C# 的父类名称若以 `I` 加大写字母开头，
就当成接口。重载不分辨。别的文件调用这个名称时，全部同名函数都是候选，所以通常不连；PHP 与 Ruby 单写名称的调用，
会连到不属于任何类的那一个。

另有两种调用不论名称多唯一，都不会按名称连到本项目的函数（0.17 起），计入 `unresolved`：

- **在字面量上调用的方法**（`"".join(parts)`、`b"..".decode()`、`[1, 2].index(x)`；Python、TypeScript、
  JavaScript）：那是语言内置的方法。
- **从项目外 import 的 Python 名称**：`from urllib.parse import urlencode` 之后的 `urlencode(...)`，或
  `import json` 之后的 `json.dumps(...)`。“项目外”指的是：绝对 import、解析不到索引里任何文件，而且第一段
  不是项目任何 Python 文件用到的目录名或文件名（所以 namespace package 或 `sys.path` 配置不会被当成项目外）。
  对文件自己定义的函数做的裸调用，仍然连到那个定义。从项目外模块取出一个名称再在它上面调用
  （`from flask import current_app` 之后的 `current_app.f()`）不在范围内：它可能是项目类的对象。
  被索引的目录本身就是包（里面有 `__init__.py`）时，以它自己的名称开头的模块算项目内：
  `egr index site-packages/pip` 会把 `pip._internal.x` 读成 `_internal/x.py`。

源代码看得出接收者是哪个类时，对接收者的调用按类解析（Python、TypeScript、JavaScript）：

- `self.x()` / `cls.x()` / `this.x()` 连到调用方所在类的方法 `x`，该类没有时查找它继承的类；
  `super.x()` / `super().x()` 从父类查起。父类在同一文件内查找，也会沿项目内的 import 查找；
  Python 多重继承按 Python 的顺序查找。
- `new C().x()`、`C().x()`、`C.x()`，类有写明的局部变量或参数（`const o = new C()`、`o = C()`、
  `o: C`、`C | null`、`Optional[C]`、`Union[C, None]`、`Type[C]`、`Readonly<C>`、`Partial<C>`、
  `Pick<C, K>`、`Omit<C, K>`、`Awaited<C>`、`InstanceType<typeof C>`、`Mocked<C>`），以及字段类有写明的 `this.f.x()` / `self.f.x()`
  （Python 也包括类体里的标注 `f: C`），连到 `C`（或 `C` 所继承类）的方法。
  变量或字段有类型标注、又被写入不止一次时，用标注的类。`Any` 与 `object` 等于没有标注。
  只是把方法重新 bind 的写法（`this.x = this.x.bind(this)`）不算字段。
- 名称 `C` 指哪个类，按调用处外围的作用域来读，与语言本身的规则相同。函数内的类只在那个函数里有效；
  名叫 `C` 的参数、变量、函数内 import 或类型参数，会遮住外层的类 `C`。
  `let`、`const` 属于它所在的块，`var` 属于整个函数。

只有在有根据说“指的不是项目的函数 `x`”时，调用才不连；项目里有同名函数时记为 `ambiguous`。根据有这些：

- 接收者的类（或接收者本身）来自项目外的 Python 模块（`typing` 除外：项目的对象也可以是 `Callable`），
  或来自 Node.js 自己的模块（`node:fs`、`events`、`fs/promises`）。没有写 `node:` 时，
  项目里 import 可能指到的文件（`events.ts`）优先；
- 它是语言内置的类（`Map`、`Promise`、`str`、`ValueError`）；
- 它是用名称从包导入的，而项目没有导出这个名称（TypeScript、JavaScript，见下文）；
- 它的类型是 `ReturnType<typeof f>`：egr 不读 `f` 返回什么；
- 类继承了上述的类，而它的父类当中没有任何项目的类有 `x`。Python 的 `object`、`ABC`、`Generic`、
  `Protocol` 与 `unittest.TestCase` 没有该方法时，会越过它们继续找；
- 同一个作用域里定义了两次的类（`if` / `else`），而只有其中一个有这个方法；
- `super.x()`，而读不出要从哪个类往上找。

`instanceof` 或 `isinstance` 指明是项目的类时，上面的依据就不算数：`err: Error` 而写成
`if (err instanceof ApiError) err.toProblem()` 时，只要 `ApiError` 可能有这个方法，就按名称匹配，
`confidence` 是 0.4。指明的是语言内置、Node.js 或包的类时，照旧不连。判断必须在调用的位置成立：

- 在它通往的分支里（`if`、`else if`／`elif`、否定条件的 `else`、`while`、`? :`、`... if ... else ...`），
  以及 `&&`／`and` 的右边，或否定条件之后 `||`／`or` 的右边；
- `if (!(err instanceof ApiError)) return` 之后的同一个块，`throw`／`raise`、`continue`、`break` 相同，
  以及 Python 的 `assert isinstance(...)` 之后；
- 变量或字段（`this.err`、`self.err`）再被写入之后就不算；调用在分支内的另一个函数里时，
  只有最多写入一次的变量才算。

一次列出好几个类时（`isinstance(err, (A, B))`、`A | B`、`a instanceof A || a instanceof B`），其中一个是项目的
就算。下列写法不会被当成判断，调用仍然不连：本身就是判断的函数（`err is ApiError`、`assert(...)`、
`assertIsInstance`）、先把条件存进变量、`switch (true)`、`match`，以及标注为 `Error` 的变量被赋值为
`new ApiError()`。

类判断不出来，或类已知而没有方法 `x` 时，按名称匹配，`confidence` 是 0.4：`C` 被不是类的东西遮住，
或在同一个作用域里既是类又是别的东西（`C = wrap(C)`，或 `try: from fast import C` 而 `except` 里另有类）；
父类找不到；方法是从别处加到类上的（`Object.assign(C.prototype, m)`）；`x` 是字段，或 `this` 是对象字面量
（`this.save = repo.save.bind(repo)`。egr 不读字段里装了什么，所以项目只有一个函数叫 `x` 时，
由外部传入的字段可能连到不相干的函数）。
排在项目外父类后面的类所定义的方法（`class T(Ext, Mixin)` 的 `super().x()`）也以 `confidence` 0.4 连上，
因为 `Ext` 自己可能就有 `x`；确定排在 `Ext` 前面的照常连上。

源代码没有写出名称的父类（`extends mk()`、`extends Mix(Base)`、`with_metaclass(Meta, Base)`，或绑定到
调用结果的名称 `Base = declarative_base()`）可能有任何方法。先在调用实参里的类中查找这个方法；找不到时，
项目的类里恰好只有一个方法叫 `x`（调用方自己的类不算）才连，`confidence` 是 0.4；
那个类定义在某个函数里、而调用方的类不在该函数内时不连。

父类或 mixin 调用只有子类才有的方法时，所有子类指向同一个方法才连，`confidence` 是 0.4。

同一个变量被写入两个类，或被写入读不出类的值而且没有类型标注时，不猜。类判断不出来、而调用方自己的
文件里有两个以上名叫 `x` 的类方法时，一个都不挑：记为 `ambiguous`（`affected-tests` 会说出来），
除非有 import 指明是哪一个（`util.x()`）。从别的文件调用、而某一个文件有两个以上名叫 `x` 的类方法时也一样。
只有一个同名方法时照旧连上。接口不是类：接收者以接口标注、或以 egr 找不到的类标注时，按名称匹配，
`confidence` 是 0.4。

egr 不读 `tsconfig` 与 `package.json`，所以在 TypeScript、JavaScript 里，用路径别名或包名导入的类
（`import { Base } from "@/lib/base"`）按类名判断，`confidence` 是 0.4：

- 项目里只有一个同名类：就是它；
- 有好几个：取路径结尾与导入相同（`lib/base`）的那个文件里的类，这样的文件要刚好一个，否则一个都不挑；
- 一个都没有，项目也没有导出其他同名的东西（函数、变量、命名空间、类型、接口、枚举）：那是别人的类。
  继承 React `Component` 的类调用 `this.setState()`，不会连到项目里的 `setState`，不论那个名称多唯一。
  项目有导出这个名称，或导入的是 default 或整个模块时，按名称匹配，`confidence` 是 0.4。

已知限制，先列可能连错的：

- 外部包与工作区里的包在 egr 看来相同，所以项目刚好有一个类 `Client` 时，
  `import { Client } from "pg"` 会被当成项目的 `Client`；
- 项目里并存一个模块的两个版本（`v3/`、`v4/`），而且类同名时，其中一版的调用可能连到另一版的类。

再来是调用的真的是项目的函数、却不会连上的：

- 接收者的类型是 `ReturnType<typeof f>`、`Function`，或在 Python 是项目外的 mock（`MagicMock`）；
- 接收者以语言内置、Node.js 或包定义的接口、protocol 或父类标注，而实现它的是项目的类
  （TypeScript：来自包的 `logger: LoggerService`、`s: Storage`；Python：`h: logging.Handler`）；
- 调用方的文件有两个同名方法，而指明是哪一个的内容不在调用的类或函数本身：字段的类型写在父类，
  或变量装的是某个函数的返回值、而该函数标了返回类型（`function open(): Db`）；
- Python 项目安装后的名称与目录名称不同，并用该名称导入自己
  （`lib/cart.py` 写成 `from shop.cart import Cart`）：看起来像项目外的模块。

单一继承链很长时会变慢：800 个类逐一继承前一个，需要数秒。

类经由 `require` 导入时，和经由 `import` 一样会追踪：`const B = require("./b")`、
`const { B } = require("./lib")`、`require("./lib").B` 与 `lib.B`，按模块给出的内容判断（`module.exports = X`、
`module.exports = { X }`、`module.exports = class {}`、`exports.X = X`、`module.exports = require("./y")`、
`__exportStar`）。模块用某个名称导出的类（`export { Impl as B }`、`export const B = Impl`、
`exports.B = Impl`），那个名称指的就是它，即使模块自己另有一个类 `B`。`require` 包名时和 import
一样按类名判断。由另一个文件转出的 default export 会追踪。不追踪的写法：路径不是字符串字面量的 `require`、
`await import()`，以及 TypeScript 的 `import X = require()`。
以前这类调用一律连到该文件最后一个名叫 `x` 的函数。Go、PHP、C#、Java、Ruby
与其他语言没有这些规则：调用仍按名称匹配，所以同一文件有两个类的方法同名时，可能连错。

在类型无从判断的接收者上调用（`value.decode()`、`transport.handle_request()`、`f().decode()`），
全项目只有一个函数叫这个名字时仍然会连上，因为它可能是真的调用者；但 `confidence` 是 0.4，
是这个解析器写出的最低值。`callers` 会列出它；SCIP 覆盖层在知道类型的地方会取代它。

#### `--scip <path>` —— 叠加 SCIP 索引以提升 CALLS 精确度

tree-sitter 自身按名称匹配的 CALLS 解析是刻意保守的：当被调用的名称在整个
repo 中匹配到不止一个函数时，它会跳过该调用而不是去猜（即上面输出里的
`ambiguous`）。[SCIP] 索引——由该语言真正基于编译器/类型检查器的索引工具
产生——带有无歧义的符号引用，因此 `--scip` 会把它叠加在 tree-sitter pass
之上，解析出 tree-sitter 单独无法解析的调用，并提升它已解析调用的置信度。

0.17 起，覆盖层也会**取代**它不同意的 tree-sitter 名称匹配。某个调用方对某个名称的每一处调用，
SCIP 索引都在被调用名称的位置上有函数引用时，tree-sitter 从这个调用方连到同名函数的边会被移除，
以 SCIP 的边为准：索引解析成 `bytes.decode` 的 `b64encode(s).decode()`，不再算是项目 `decode`
的调用者。索引没有函数引用的调用处（类型不明的接收者、存放函数的参数）保留 tree-sitter 的边。
索引摘要那一行结尾会多出 `, N name-matched call(s) replaced by what the SCIP index resolved`。
有一个例外保留 tree-sitter 的边：索引解析成库方法的 `self.m()`（`cls.m()`、`this.m()`），
而它所在的类有一个项目子类（依索引记录的继承关系）定义了 `m`——运行时 `self` 可能就是那个子类。
通过其他接收者的调用，索引解析成库方法、而项目类覆写了那个方法时，连到覆写版本的边仍会被移除，
那个调用者因此会漏掉：SCIP 索引有答案的地方，就采用它的答案。之后不加 `--scip` 再跑 `egr index`
（包括 `--incremental` 与 `egr watch`）会把 tree-sitter 的名称匹配写回去；要再加 `--scip` 索引一次才会移除。
旧版 egr 索引出来的图也会留着旧规则画过的边。这个版本第一次全量 `egr index <dir>` 会移除 tree-sitter 写的、而当前规则已不再画的那些（见上方“仍存在的文件内部”）；`--scip` 叠加写入的边会留着，所以若你使用 SCIP，请用 `egr index <dir> --clean --scip <file>` 重建一次。

[SCIP]: https://github.com/sourcegraph/scip

```bash
# 1. 自己用该语言的索引工具生成 .scip 文件。
#    egr 本身不会调用 dotnet/java/maven 或任何其他构建工具链——
#    这一步完全是你自己构建环境的责任。
dotnet tool install --global scip-dotnet   # 只需一次
scip-dotnet index MyProject.csproj --output index.scip

# 2. 让 egr 读它。--scip 总是先跑完整的 tree-sitter pass，再叠加 SCIP 数据
#    ——单条命令就是完整的、从零开始的索引；不需要先跑过一次普通的
#    `egr index`。
egr index . --scip index.scip
```

**旧式 ASP.NET 项目（Windows）。** 解决方案里有旧式 ASP.NET Web 应用程序时，
`scip-dotnet` 可能略过网站主项目，退出码却仍是 0，所以从退出码看不出来，要看
索引工具自己的输出。把 `VSToolsPath` 设成 Visual Studio 里放 Web 应用程序构建
targets 的文件夹，它就能加载该项目：

```powershell
# 这是示例：文件夹取决于你安装的 Visual Studio 版本与版别。
$env:VSToolsPath = "C:\Program Files\Microsoft Visual Studio\2022\Community\MSBuild\Microsoft\VisualStudio\v17.0"
scip-dotnet index MySolution.sln --output index.scip
```

这是 `scip-dotnet` 与 MSBuild 的行为，不是 egr 的；egr 的测试不会跑到它。

要求与失败模式：

- **`<dir>` 必须是外部索引工具当初运行时的同一个项目根目录。** SCIP 索引里
  occurrence 的路径是相对于那个根目录的；如果和 `<dir>` 自身的文件路径对不上，
  `egr` 会抛出「none of the N document path(s) ... matched any source file
  under `<dir>`」这类明确错误，而不是悄悄地什么都没 ingest 到。SCIP 路径按
  规范一律用 `/` 分隔；`egr` 自身的路径现在也一律规范化为 `/`，不受宿主
  操作系统影响——设计上这个比对在 Windows 上也能对上、不只 POSIX，但只用
  模拟 Windows 风格路径字符串的单元测试验证过（这个项目自己的 CI 没有真正
  的 Windows 主机可测）。若 `--scip` 报告文件有匹配到、但解析出的
  definitions/calls 数是零，此情况下会打印警告；可能成因之一是 `.scip`
  文件已过期——是在源码树之后又被编辑过之前生成的，所以路径对得上但内容
  已经对不上。
- `<path>` 指向不存在或非 SCIP 的文件时，会抛出明确的「file not found」或
  「could not be parsed as a SCIP protobuf index」错误。
- 若图数据库的 `CALLS`（或 `Function`/`Class`）表是在像这次
  `provider`/`confidence` 列这样的 schema 变动之前创建的，任何**以写入模式**
  打开这个数据库的 `egr` 命令（例如 `index`、`feedback`、`god-nodes`；
  只读查询与 MCP server 不会迁移）一打开它，就会**自动、非破坏性地**迁移：通过 `ALTER TABLE ... ADD`
  就地补上缺的列（已有行的其他属性都保留），动手改之前会先 checkpoint 再把
  数据库文件备份到 `.pre-migration-backup` 附属文件（不会覆盖已有的备份）；
  旁边另有一个小文件 `.pre-migration-backup.pending-columns`，记录这份备份涵盖哪些
  列，迁移重试时直接沿用备份、不重复复制数据库。不再需要备份时两个一起删。
  不需要 `--clean`、不需要删数据库文件就能不再撞 schema 错误——`--clean`
  依然只通过 `DETACH DELETE` 清行数据、从不动表 schema，但这已经不是补这个
  缺口的机制了。真的发生迁移时，`egr` 会在 stderr 打印一行消息，说明加了
  哪些列、备份存在哪里。`Function.provider`/`Class.provider`/
  `CALLS.provider` 在迁移的行上会回填成 `"tree-sitter"`（这是可确认的历史
  事实、不是猜的——这些列存在之前，tree-sitter 是唯一的抽取来源），所以迁移
  后马上跑一次普通的 `egr index` 就能让它们完全解冻；`CALLS` 边的
  `confidence` 则刻意留 `NULL`（我们不知道某条历史边当初是哪个解析层级），
  所以 SCIP 叠加要*升级*那条特定边，仍需要先跑过一次那样的普通重新索引。
  这不会改变另一件既有、与此无关的事实：普通重新索引本来就会把
  `Function.confidence`（SAGE 反馈调整过的分数）重置回默认值 `1.0`，不论
  有没有经过迁移——这个功能只防止迁移这个动作本身把该值毁掉，不防止迁移
  之后的一般重新索引。机制细节与其已知限制见
  `src/graph-db/schema-migration.ts`。
- 目前已对 `scip-dotnet`（C#）与 `scip-java`（Java）的输出验证过；理论上任何
  符合 SCIP 规范、对应到 tree-sitter 已支持语言的索引工具原理上都应该同样可用
  （合并逻辑本身与语言无关），但实际上尚未对第三种索引工具实测过。

输出会多一个 `scip` 区块：`documentsInIndex`（`.scip` 文件里的文档数）、
`filesMatched`（其中有多少与 `<dir>` 自身的文件重叠——小于
`documentsInIndex` 是正常现象，例如索引工具能看到、但 `egr` 刻意跳过的
编译器生成文件）、`definitionsResolved` / `definitionsUnresolved`、
`callsEmitted`，以及两个跳过计数 `callsSkippedNoEnclosingCaller` /
`callsSkippedUnresolvedTarget`。若文件有匹配到、但解析结果是零，人类可读输出
会多打印一行 `WARNING`，而不是把全零结果悄悄当成成功报告。

### `watch <dir> [--debounce <ms>] [--docs] [--exclude <glob>]...`

让图谱跟着文件走，不必手动跑 `egr index`。它先用 `egr index <dir> --incremental` 补齐一次、打印 `[watch] ready`，
然后监看 `<dir>`：源代码文件最后一次变动后 `--debounce` 毫秒（默认 500），**再跑一次同样的增量索引**。
这里没有第二套索引逻辑：新增的只有触发，索引就是上面 `--incremental` 说明的那一个（对每个文件做哈希、只解析内容有变的文件、只写入差异）。
它会一直运行，直到你停止（Ctrl-C，或在有 SIGTERM 的平台上用 SIGTERM；Windows 没有 SIGTERM）。在 macOS、91 个文件的目录、`--debounce 300` 的实测：
保存后 0.75 到 1.0 秒，查询就能返回改动（三次；含 0.3 秒的去抖动与启动查询的时间）。

```bash
egr watch .                        # 放在终端或进程管理器下一直跑
egr watch ./src --debounce 1000 --exclude "generated/**"
# [watch] watching /work/proj (debounce 500 ms); catching up first with: egr index . --incremental
# [watch] index done (initial): incremental: indexed in full — no parse-health manifest yet (first index of this graph); 210 file(s) parsed, state saved for the next run
# [watch] ready
# [watch] index done (src/model.ts): incremental: 1 file(s) parsed (1 changed, 0 new), 209 reused unchanged, 0 removed; graph updated: 0 node(s) and 0 edge(s) removed, 0 node(s) added, 3 edge(s) written [2026-12-17 16:20:31, took 0.9 s, 1.4 s after the change]
```

- **一行记录说了什么。** 改了什么、`egr index` 打印的摘要，方括号里是这次运行的结束时间、花了多久（等待被锁住的图谱也算），
  以及距离第一个变动多久。要留记录：`egr watch . >> watch.log 2>&1`。
- **什么会触发一次运行。** 变动的文件是 `egr index` 会读的：有源代码扩展名的文件、**没有**扩展名的文件
  （有 shebang 的 shell 脚本是按内容索引的），以及 `.md`（只在加 `--docs` 时）。不会触发的：index 从不遍历的目录下的一切
  （`node_modules`、`.git`、`.engram`、`dist` 等；见 `egr --help`），所以图谱自己的文件不会触发自己；
  `--exclude` 排除的路径（与 `egr index` 相同的 glob）；其他所有扩展名；
  图谱自己的文件（`<graph>.db`、它的 `.wal`、parse-health manifest 与增量状态文件），不论图谱放在哪里，
  即使放在 `<dir>` 里面、文件名没有扩展名也一样。找不到事可做的一次运行，只花哈希的成本。
  `--docs`、`--exclude`、`--graph`、`--isolation` 会原样传给索引运行。持续不断的保存不会把一次运行无限期往后推：
  最晚 5 秒（或四倍去抖动时间，取较长者）后就会开始。
- **只在运行进行中才持有图谱。** 每次运行都是一个子进程（`egr index <dir> --incremental`，用同一个 `node`、同一个 `egr` 启动），
  所以写入锁只存在于那一次运行的时长，进程结束就释放。`egr mcp` 与终端查询在两次运行之间照常工作，
  `egr watch` 空闲时也能手动跑 `egr index`。**正在运行当中**到达的查询，会像其他查询一样等它结束（MCP server 会重试约 5 秒）。
  监看进程本身从不打开图谱。
- **图谱被别人锁住时**（另一个 `egr index`、`egr serve`、一个很长的查询）：这次运行被拒绝，监看器打印
  `[watch] graph is locked by another writer; retry 1 in 500 ms (…)`，之后等 0.5 秒、1 秒、2 秒……
  （每次最多间隔 15 秒）再试，试到成功为止。不会有东西丢失：下一次成功的运行会索引自上次成功以来的所有变动。
  运行因其他原因失败时，会打印在 stderr（`[watch] index failed (…); watching on: …`），监看继续；下一次变动再试。
  如果**第一次**补齐就失败，`egr watch` 以 `1` 退出（写不进去的图谱不值得监看）。
- **打印出来的补齐命令就是它实际运行的命令。** `catching up first with: egr index . --incremental --docs --exclude 'gen/**'` 带有每一个会传下去的选项（`--docs`、`--exclude`、`--graph`、`--isolation`），shell 会拆开或展开的参数都加了引号，所以那一行可以直接粘贴运行。失败信息让你手动索引时指的也是同一条命令。
- **按要求停止不算失败。** 第一次索引在等另一个进程持有的锁时，按 Ctrl-C（或发送 `SIGTERM`），会打印 `[watch] stopping: not waiting for the lock any more` 并以 `0` 退出，不会有 `failed` 那一行；有运行进行中时，则先让它跑完。真的失败的运行仍以 `1` 退出。
- **文件无法再被监看时，它会停下并说明**（以 `1` 退出），不会什么都看不到还继续运行：
  `[watch] stopped: the file watcher failed (…), so changes are no longer seen. …`，接着说明要调高或关掉什么，
  以及手动索引的命令（`egr index <dir> --incremental`）。一开始就无法监看时，消息是 `egr: cannot watch <dir>: …`，不会索引任何东西。
  - **Linux** 是逐个目录监看，需要的监看数等于 `egr index` 会遍历的目录数（`node_modules`、`.git` 与 `--exclude` 排除的目录不占用）。
    上限是 `fs.inotify.max_user_watches`，由同一个用户的所有程序共用；用完时错误消息写的是 `ENOSPC`，在这里不是指磁盘满了。
    运行中新建的目录也算：无法监看它时，`egr watch` 就在那时停下。
  - **macOS 与 Windows** 用一个系统监看覆盖整棵目录树。
  - 0.17 以前，监看错误只记一行就继续运行；在 Linux 上，一开始就不够用的上限完全不会被发现
    （30 个目录、上限 20 个监看的实测：有 21 个目录的修改从未被看到）。
- **切换分支。** 所有分支共用一张图谱时（默认），checkout 就是一批文件变动：一次去抖动，然后一次运行处理全部
  （超过 5 秒的 checkout 可能需要第二次）。使用 `--isolation git-branch` 时，新分支是另一张图谱；仓库的 `HEAD` 也在监看之列，
  所以没有改到任何文件的切换（`git switch -c new`）也会更新那张图谱。
- **工作树（worktree）。** 修改 `<dir>` 里的 git 链接工作树不会触发运行：`egr index` 不走进去，因为那是已经索引过的代码的副本。
  要跟随某个工作树，就在它里面运行 `egr watch`；图谱位置用默认值时，每个工作树各有一张图谱（启动时所在目录的 `.engram/graph.db`）。
- **它只跟随当前的工作目录**，不处理更早的提交。要读历史的是 `egr cochange`（哪些文件常一起改）与 `egr refs check`（哪个提交移除了某个名称）。
- **停止**（Ctrl-C，或在有 SIGTERM 的平台上用 SIGTERM）时会让进行中的运行先完成（并说明这件事），然后以 `0` 退出；
  再发一次信号则杀掉该次运行并以 `1` 退出。终端的 Ctrl-C 会发给前台进程组里的每个进程，所以每次运行都在自己的进程组里启动：
  只有监看器听得到它，它等着的那次运行不会被打断。（在 macOS 上实测：第一次补齐索引进行中，对整个进程组发 SIGINT。
  Windows 没有 SIGTERM，而 Ctrl-C 在那里是否不打断运行，未测试。）如果监看器被强制杀掉（SIGKILL、关闭终端），
  已经开始的那次运行不会跟着被杀：它自己跑完并释放图谱。这次运行的 stdout 与 stderr 是接到监看器的管道，
  此时管道已经关闭；`egr index` 会忽略由此产生的写入错误（管道已关，与 `egr index … | head` 相同），
  照常把预写日志（WAL）并回图谱并以 `0` 退出。
  **重新启动监看器时若看到 `[watch] graph is locked by another writer; retry …`，说明旧监看器留下的那次运行还在跑。**
  等它结束即可：新的监看器会自己重试，那次运行结束后就继续。等待的时间约等于那一次索引的耗时，再加上至多 15 秒的重试间隔。
  管道被关闭的行为，以及 `detached` 与 Ctrl-C 的行为，在 Windows 上未测试。
- **有语言不在图谱里吗？** 建立索引的那台机器没有某个语言的语法时，`egr index` 结尾会打印 `skipped: N <Language> file(s) — … these files are NOT in the graph …` 与要安装什么，项目里没有该语言的文件就完全不提。同一件事也记在 parse manifest 里，所以之后的回答都带得到：`egr blindspots`（MCP 工具则是 `skippedLanguages`）会说“none among the N files that were read — but the graph is not the whole project”，而不是“all parsed cleanly”（`egr signatures` 与它的 MCP 工具说的一样，同样有 `not in the graph:` 那几行，答案里也有 `skippedLanguages`）；答案落在含有这类文件的目录里或其下面的查询，则会说 `⚠ possibly incomplete: TypeScript files near this result are not in the graph …`（`indexHealth.possiblyIncomplete` 加上 `missingLanguagesNear`，整张图的则是 `indexHealth.skippedLanguages`）。`egr index --json` 带有 `code.skippedLanguages`（`language`、`label`、`package`、`reason`、`files`）；退出码与没有这项时相同，是 `0`。装好工具链后再运行 `egr index <dir>`（`--incremental`、`--changed-from` 也可以）就会把这些文件纳入并移除这条记录。
- **egr 不读的文件类型。** 没有任何支持语言覆盖的文件（`.aspx`、`.cshtml`、`.sql`……）不在图谱里；`--docs` 读进的文档不算在内。`egr index` 结尾会说有几个，数量也按各个建索引的文件夹记在 parse manifest：`egr blindspots` 与 `egr doctor` 逐类列出非二进制文件的数量（`--json` 与 MCP 工具里是 `notIndexed`）。其中有页面、模板、样式或 SQL 时（代码可能从那里被使用），`callers`、`callees`、`implementers`、`implemented-by`、`explore`、`diff-impact`、`affected-tests`、`diagram` 也会说：`⚠ not indexed: 2 file(s) of types egr does not read (.aspx 2) — this answer did not look in them …`。文档、数据文件、图片不会让查询多这一行，它也不会设 `possiblyIncomplete`。加 `--json` 时，只有 `explore`、`diff-impact`、`affected-tests` 以数据带出（`indexHealth.notIndexed`：`files`、`extensions`）；其余命令把这行印在 stderr，stdout 的格式不变。`diagram` 不论有没有 `--json` 都印在 stderr；`affected-tests --list` 不印。旧版 egr 建的索引没有这份数量：`blindspots` 与 `doctor` 会说不知道（`unknownRoots`），不会写 0，重跑一次 `egr index <dir>` 后才有。
- **索引的是哪一版代码？** `egr index` 按各个建索引的文件夹记下开始时检出的提交与分支、当时有没有未提交的修改（图谱自己的文件不算）；不是 git 项目、没装 git 或 git 失败时记下原因，不会让索引失败。`egr blindspots` 与 `egr doctor` 一律显示（`--json` 里是 `indexVersions`）。上面列的命令只在文件夹现在的**提交和索引时不同**时才说：`⚠ the index is of branch main at 1a2b3c4d5e6f, the working folder is now at branch next at 7f8e9d0c1b2a — run …`，同一提交的另一个分支不会多任何东西。加 `--json` 时，只有 `explore`、`diff-impact`、`affected-tests` 以数据带出（`indexHealth.indexedElsewhere`：`indexed` 与 `current`，各有 `commit` 和 `branch`）；其余命令把这行印在 stderr，stdout 的格式不变。`diagram` 不论有没有 `--json` 都印在 stderr；`affected-tests --list` 不印。每次这类查询都问本机的 `git`（不联网）。`egr watch` 在提交后也会更新记录，即使文件夹里没有文件变动。旧版 egr 建的索引会显示版本不知道（`version unknown`），重建后才有。
- **索引现在落后了吗？** 凡是读取 parse-health manifest 的回答——`callers`、`callees`、`implementers`、`implemented-by`、
  `explore` 的文本输出，以及 `explore --json` 与 MCP 工具 `call_chain`、`implementers`、`implemented_specs`、`explore` 里的
  `indexHealth`——在有已索引的文件比索引新时都会说出来：`indexHealth.staleFiles` 是数量，`indexHealth.staleSample`
  列出最多 20 个，文本输出则是 `⚠ index is behind: 1 file(s) changed since this graph was indexed (a.ts) — …`。
  `egr watch` 运行中，它只在保存到随后那次运行结束之间不是零。这个数字是整张图谱的，不是这个答案的；
  没有任何落后时就没有这个数字（图谱没有其他要回报的事时，返回里完全没有 `indexHealth`）。**它比较什么：** manifest 列出的每个文件，
  以修改时间对照索引运行开始的时刻；已不存在的文件也算。**它看不到的：** 索引之后才创建的文件（它不在 manifest 里；
  监看器会索引它，但没有东西先把它算进来），以及被修改的 Markdown 文档（文档不在 manifest 里）。
  只被 touch 而内容没变的文件会一直算到下一次运行，因为那次运行比对的是哈希。检查的成本是每个已索引文件一次 `stat`
  （MCP server 会把答案复用 1 秒）。
- **上一次索引有没有结束？** `egr index` 在同一个 manifest 里写记录（`indexAttempts`，每个索引根目录一条）：
  运行开始时写一条，结束时再写一条，是 `succeeded`，或 `failed` 加原因。查询读取 manifest 时，若某个根目录的上一次运行
  **没有**好好结束，就会说出来：
  `` ⚠ the last index run of /work/proj (started 2026-11-24T06:30:00.000Z) failed: <原因> — … run `egr index /work/proj` again ``；
  若那次运行只写了开始、没有结束（进程被杀、机器断电、终端被关），则是
  `… wrote no ending: it was stopped before it finished — …`。JSON 里是 `indexHealth.lastIndexAttempts`，
  每个这样的根目录一条：`root`、`outcome`（`"failed"` 或 `"interrupted"`）、`startedAt`、`fix`；
  只有 `failed` 另有 `finishedAt` 与 `error`（`interrupted` 没有结束时间，也没有原因）。它只陈述发生了什么，不判断图谱是否过旧。
  进程还活着的运行视为进行中，不会被报告。上一次成功的图谱，以及旧版 egr 写的 manifest（没有记录），都不会多出任何东西：
  **没有这一行，不等于上一次一定成功**，只表示没有任何记录说它没成功。记录由 `egr index` 自己写，所以 post-commit hook、
  开 shell、`egr watch` 与手动运行都覆盖。图谱被别的写入者锁住时不会写（那次运行根本没开始）；manifest 写不进去时只会在
  stderr 出现警告，索引不会因此失败。
- **限制。** 它使用 Node 的 `fs.watch`：macOS 与 Windows 用 `recursive: true`，Linux 一次只能监视一个目录（见上）。每次运行都会哈希每个文件，所以在非常大的目录树上，
  一次运行的成本是读完整棵树的成本，而不是改动本身的成本。**未在 Windows 上测试**；文件被其他程序占用时的行为未验证。

### `diagram [--depth N] [--path <dir>] [--include-tests] [--json]`

把索引过的项目“目录之间的调用”输出成 Mermaid `flowchart`（stdout）。只读图和 parse manifest，不写入、不联网、不用模型。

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

- **节点是目录。** `--depth N`（默认 2）决定几层目录合成一个节点：`src/a/deep/x.ts` 在深度 2 属于 `src/a`，深度 1 属于 `src`。最上层的文件属于 `.`。`--path <dir>`（相对于 `egr index` 的目录）只画该目录之下，层数也从它之下算起；只有一端在里面的调用不画，数量写在图下方。一个图里有多个索引目录时，节点前面会加上各自的名称。
- **箭头是跨目录的调用**，标签是（调用方函数, 目标函数）的对数。
- **线型说明依据。** 只要其中一个调用的调用方文件导入了目标文件（含再导出），就画**实线**；否则画**虚线**，标签写原因：

  | 标签 | 含义 |
  |------|------|
  | `no import` | Python、TypeScript、JavaScript：找不到导入，这条线只靠名字。 |
  | `import possible` | 有东西可能指到该文件，但源代码说不准：路径别名或包名的尾段像该文件路径、导入的模块会再导出该文件的东西，但 egr 看不出这个名称是不是从那里来的；或 Python 的 `import a.b` 解析不到，而尾段像该文件路径。 |
  | `import n/a` | egr 不读该语言的导入（Java、Kotlin、C#、Go、PHP、Ruby、Rust、Swift、Dart；其中有些在同一个包内本来就不必导入），或调用跨语言。C、C++ 和 shell：`#include`／`source` 指到目标文件就是实线，其余是 `n/a`。 |
  | `import unknown` | 图里没有记录（旧版 egr 建的）。stderr 会说要运行哪条命令。 |

  实线但只有部分调用对有导入时会写明：`50, 40 with import`。
- **实线不代表每个调用都正确。** 记录以“文件对”为单位。egr 按名字连错函数的调用仍算在数字里；如果调用方文件为别的东西导入了那个文件，它还会算进“with import”。最常见的是对某对象的调用（`args.join()` 连到项目里叫 `join` 的方法）。要依赖某条箭头前，先看 `--json` 的 `basis`。
- **默认不画测试代码**（按路径判断，与 `explore` 相同），数量写在图下方；`--include-tests` 才画。
- **最多画 40 个目录**，取调用最多的；其余在图下方列名，并说明怎么办（调小 `--depth`、用 `--path` 缩小）。Mermaid 本身超过 500 条箭头要调高 `maxEdges`，egr 会在 stderr 说明。
- **图下方**以 `%%` 注释输出（渲染成图后看不到）：各类节点与箭头数、没有箭头的调用处、没解析成功的文件、略过的测试代码。索引之后改过的文件写在 stderr；没解析成功的文件如果在 `basis` 列出的调用对里，也会写在 stderr，全部的数量看图下方。
- **只画调用。** 只导入、从不调用的依赖（类型、常量）没有箭头。不在任何函数里的调用没有调用方，只计数。
- **`--json`** 给出 `depth`、`path`、`includeTests`、`nodes`（`directory`、`functionPairs`）、`edges`（`from`、`to`、`functionPairs`、`importEvidence`：`yes`｜`possible`｜`no`｜`not-applicable`｜`unknown`、`evidenceCounts`、`basisTotal`、`basis`：最多 3 组，含 `callerFunction`、`callerFile`、`callerDefinitionLine`、`calleeFunction`、`calleeFile`、`calleeDefinitionLine` 和各自的 `importEvidence`）、`omitted`、`incomplete`、`needsReindex`。图里没有调用的行号，两个行号都是函数**定义**的位置。
- 升级后运行一次 `egr index <dir>`（加不加 `--incremental` 都可以）就会写入导入记录。`--depth` 必须是正整数；`--path` 之下没有任何索引文件是错误（exit 1）。没有任何跨目录调用时输出说明图，exit 0。

### `page-refs <static-file> [--json]`

查哪些页面引用这个脚本或样式表。页面是已建索引文件夹下的 `.aspx`、`.ascx`、`.master`、`.cshtml`、`.html`、`.htm`（不分大小写），沿用上次建索引的 `--exclude` 与索引一律跳过的文件夹；读的是 `<script src>` 与 `<link href>`。查询时才从磁盘读：不往图谱加东西、不增加建索引的时间、也不取锁。文件可以给相对于当前位置的路径，或相对于已建索引文件夹的路径。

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

- **`resolved`**：相对路径、`/` 或 `~/` 开头、`<%= %>` 里的 `ResolveUrl("~/…")`、`@Url.Content("~/…")`，而且能对到这个文件。`~/` 从应用程序根目录算起，`/` 从网站根目录算起；两者都在页面与已建索引文件夹之间找（也看 `wwwroot` 下面）。只有一层有这个路径时就是它。多层都有时，`~/` 路径归应用程序根目录，由项目文件（`.csproj`、`.vbproj`）、`Global.asax` 或 `wwwroot` 文件夹标示；`/` 路径不用这个方式决定，因为这些标记看不出网站根目录在哪。决定不了的列在 `name-only` 并附原因。磁盘上没有大小写完全相同的文件名时才忽略大小写。网址照原文打印（含查询字符串），可以看版本参数有没有换。
- **`name-only`**：网址有一部分要运行时才知道（`<%= %>`、`@Model…`、`{{ }}`、`${ }`），其余部分以这个文件名结尾；或 `~/`、`/` 路径可能是这个文件也可能是另一个（`reason` 会写明）。只是待确认的候选；分开列，不并入 `resolved`。
- 注释里（`<!-- -->`、`<%-- --%>`、`@* *@`）和 script 内文里的引用不算。指向其他服务器的网址不列。
- **查不到的**：打包配置（例如 `BundleConfig`）、`ScriptReference` 控件、页面运行时由代码加上的 script 或样式、CSS 或 JavaScript 里的 import。每个答案都会写这一点：**列表是空的，不代表没有人用这个文件**。
- 读不到、或超过 2,000,000 字节的页面会列出，答案标为不完整（`status: "incomplete"`、`unreadable`）。
- 有没有引用，退出码都是 `0`；答案不完整时仍是 `0`，并在 stderr 说明。文件不存在、不在已建索引文件夹内、给的相对路径在多个已建索引文件夹都有同名文件（而当前位置没有这个文件）、或还没建过索引时是 `1`。
- `--json` 有 `file`、`root`、`status`、`resolved`、`nameOnly`（`page`、`line`、`url`、`match`，图谱有多个文件夹时另有 `root`；无法决定的 `~/`、`/` 路径在 `nameOnly` 里另有 `reason`）、`pagesRead`、`unreadable`、`note`。MCP 工具 `page_refs` 返回同样内容。

### `explore <topic> [--path <dir-or-file>] [--limit N] [--max-chars N] [--include-tests] [--json]`

还没有符号名称时（X 怎么运作／Y 在哪里处理），先跑这个命令，再考虑 grep（XSPEC-531）。其他查询都需要你已经有的名称（函数、规格编号）；
这个命令直接接受一句话。`<topic>` 是一个句子或几个字词（取 `explore` 之后的全部文字，所以引号可省略）。不使用模型。
它一次打印出：

1. **名称或文件路径**与字词匹配的符号（camelCase、snake_case 与复数会被折叠，「how」「does」这类疑问词会被丢掉）；
2. 它们调用与被调用的函数，向外两层，以匹配处为起点用 seeded PageRank 排序；
3. 所列符号之间的调用路径（`ServeHTTP → handleHTTPRequest → Next`）；
4. 每个符号的源代码，从记录的行号读到该文件下一个定义之前（最多 40 行）；
5. 最相关的几个符号，**改了它会影响谁**（`Impact` 区块）：直接调用它的函数，以及能走到它的测试。

```bash
egr explore "how does it route requests through its middleware chain"
egr explore "where is the session token validated" --path src/auth --max-chars 3000
```

`--path` 把搜索限制在某个目录或文件之下，路径相对于 `egr index` 所给的目录（与输出中显示的文件路径同一种形式）。
`--limit`（默认 12、最大 50）是列出的符号数。**`--max-chars`（默认 6000、下限 400、上限 200000）限制整份输出的长度**，
文本与 `--json` 都一样。超出范围的值会被夹住，不是错误：`--limit 100` 列出 50 个符号，`--max-chars 100` 被调高到 400，
`--max-chars 500000` 被降到 200000（`--json` 的 `maxChars` 写明实际用了多少）。放不下时，先从最不相关的符号开始去掉源代码，
再去掉符号，并用「Not expanded」一节列出被去掉的内容（`--json`：`notExpanded`，并有 `truncated: true`）。
不会静默截断。最后一节 `Next:` 给出可接着用的点查询（`egr callers <name>`），绝不从测试代码或被当成噪声排后面的符号起算。

**Impact：改了一个符号会影响谁**（dev-platform #266）。前五个既不是测试代码、也没有被当成噪声排后面的符号，回答里会有一个 `Impact` 区块，分两份清单，查法与 `egr callers` 和 MCP 工具 `call_chain` 相同：`callers` 是直接调用该符号的函数（不含测试代码），`tests` 是测试文件里能走到它的函数，最多向外 3 层调用，自己直接调用它的排前面。测试文件里不只有测试函数：测试会经过的辅助函数也会列出。每一条写成 `name (file:line)`，`line` 是定义开始的行号。`--json` 把它放在符号的 `impact`：`{ "callers": ["ServeHTTP (gin.go:21)"], "callersTotal": 1, "tests": ["TestEngineServeRunsMiddleware (gin_test.go:9)", ...], "testsTotal": 3 }`，清单被截短时才有 `fullList`，内容是能拿到完整清单的 `call_chain` 调用；文本输出则是一行 `full list: egr callers <name> --depth 3 --file <file>`。清单最多 5 条，版面不够时更少；`callersTotal` 与 `testsTotal` 永远是完整数量，文本输出以 `(+N more)` 表示。这一节最多占用 `--max-chars` 在不含源代码的回答之后剩下版面的 40%，其余留给源代码；放不下的符号会在「Not expanded」写成 `impact left out for: ...`（`--json`：`notExpanded.impact`，并有 `impactTotal`），完整内容用 `egr callers <name> --depth 3` 取得（`--json`：名称有列出时，`notExpanded.impactFullList` 是同一个查询的 `call_chain` 调用）。**不论有没有 `--include-tests`，测试都会列出**：那个开关只决定测试代码要不要当成符号列出。`callers: none found in the graph` 是调用关系边的说法，不是「没有人调用」的证明：经由接口、作为参数传入的回调函数或反射的调用没有边。JavaScript 与 TypeScript 的测试文件（`test/`、`tests/`、`__tests__/`、`*.test.*`、`*.spec.*` 等，只有测试文件）里，`it`、`test`、`describe` 与它们的 hook 的回调是图里的函数（名称 `it: <标题>`、`describe: <标题>`），所以 `it("...", () => { ... })` 里的调用有调用者；旧版 egr 建的图，重新索引文件后才有。

**minified（压缩过的代码）文件与单一字符的名称**也按同样方式降排名（`explore` 与 `god-nodes` 都是）：文件名是 `*.min.*` 的函数或类（`--json` 的 `noise` 是 `minified-file`），以及名称只有一个字符的，例如 `$`、`t`（`single-char-name`）。主题本身就是那个文件或那个名称时不降：主题里写了文件名（`bootstrap.bundle.min.js` 或 `bootstrap.bundle.min`）；单一字符的名称在主题里单独成词（`a` 与 `I` 只认写成代码的 `` `a` `` 或 `a()`）；两个字符以上的名称，要整个主题就是它，或在主题里写成代码（用反引号括住或后面加 `()`）。只打一个字符的主题仍然没有可搜索的字，照旧是错误。`god-nodes` 没有主题，所以一律降。

**默认不列出测试代码**（`*_test.go`、`*.test.*`、`*.spec.*`，以及 `test/`、`tests/`、`__tests__/`、`__test__/`、`testdata/` 下的文件）：测试会重复它所测功能的字词，得分因此高过代码、占掉版面。它们既不列出、也不用来沿调用关系往外走，回答会说明略过了几个（`--json`：`testsLeftOut`）。`--include-tests` 则把它们当一般代码列出。名称过于泛用的函数（`has`、`get`、`save`、`error`、`config`、`init`、`new` ……）与构建／工具配置文件中的函数（`vite.config.*`、`*.config.*`、`scripts/`）排名会降为原来的十分之一（`--json`：`noise`），版面有空间时仍会列出。**这两条规则可能抓得比你预期的多：** `start`、`run`、`open` 在泛用名称清单里，`testdata/` 目录算测试代码，所以预期中的符号不见时，先看 `testsLeftOut` 与 `noise`。完整规则是 `src/code-graph/explore.ts` 的 `isTestPath` 与 `GENERIC_NAMES`，也写在 [MCP.md](./MCP.md) 的 `explore` 那一行。输出的列表之后有一句话（`--json`：`note`）：每个 snippet 是该文件从那一行开始的原文（最多 40 行、到下一个定义为止），不是整个文件；没有显示的内容由 `Not expanded` 列名。

`NO MATCH`（`--json`：`status: "no-match"`，退出码 `0`）表示没有任何符号或文件路径含这些字词。这不等于「代码没有做这件事」：
名称可能用了别的词，或代码根本没有被索引。问句含中文、日文或韩文字符时，消息还会说代码里的名称多半是英文，请改用英文关键字再查；
这些文字没有分词，连续的一段仍算一个字词，只在它与拉丁字母或数字相接处切开（`解析parseInvoice流程` 会以 `解析`、`parse`、`invoice`、`流程` 搜索）。显示时没有源代码的符号会说明原因：文件位置未知（经 MCP `index_code`
填入的图没有索引根目录）、已被移动，或索引之后已被修改（请重新执行 `egr index`）。主题没有可搜索的字词、图中没有代码，
或 `--limit`／`--max-chars` 不合法，退出码为 `1`。

只读：只做 `MATCH` 查询与读源代码，排名在进程内计算（不用 ALGO 扩展），所以另一个进程正在读图时也能运行，且不需要网络。

### `callers <symbol> [--depth N] [--file <path>] [--text-check]`

（可传递，最多到 `--depth`，默认 1）调用 `<symbol>` 的函数。“改这个会牵动什么？”

```bash
egr callers callChain --depth 2
```

图里没有的符号是**错误**——退出码 `1`，消息 `no function named "X" is in the graph`（有相近名称时一并列出），
不是 `(none)`。退出码 `0` 的 `(none)` 表示：回答的那个函数在图里，只是没有人调用它。自 0.20 起，下面说的两种写法
即使没有函数叫那个名字也会回答：`类.方法`，以及只有一个相近名称的长名称。
（到 0.12.0 为止，两者都打印 `(none)` 并以 `0` 退出。）

**多个函数共用同一个名字时，会回答，而且答案会说明这件事。** 符号按名称匹配，所以定义在两个文件里的 `render`，
两边的调用者会在同一份清单里。这份清单过去看起来像单个函数的调用者。现在输出会说明合并了几个定义，
并把每个定义列成 `file:line`：

```text
callers(render):
  ⚠ merged: "render" is defined 2 times (a/render.ts:2, b/render.ts:2); this answer combines all 2. Narrow it to one with --file <path>.
  pageA (a/render.ts)
  pageB (b/render.ts)
```

`--file <path>` 只问该文件里的定义（`--depth` 往上追到的调用者，也只属于该定义）。路径用 `egr` 打印出的那种写法；
以 `./` 开头、绝对路径、或只写尾段都可以，但尾段必须恰好对上一个定义所在的文件（若两个文件都以 `render.ts` 结尾，
就要写 `a/render.ts`）。回答时会注明这只是多个定义中的一个
（`narrowed to the definition at a/render.ts:2 (1 of 2 definitions of "render")`）。
**指定的文件里没有这个符号的定义，是错误**——退出码 `1`，并列出真正定义它的文件；尾段对上多个文件同样是错误；
两者都不会打印成 `(none)`。若同一个文件把名字定义了不止一次（两个类各有 `paint` 方法，或**同一个类的两个重载**：同一个 C# 文件里的 `validate(A)` 与 `validate(B)` 节点 id 相同，在图里是同一个节点），`--file` 分不开它们，
答案会明说，而不是假装选了其中一个。多个重载的行号在索引该文件时记录（`Function.definition_lines`；较旧的图在下一次有写入的命令打开它时会补上这个字段，重新索引该文件后才会报告重载）。
凡是两个定义会得到同一个 id 的语言都一样：C#、Java、Kotlin、C++、Swift、Go（两个类型各有同名方法），以及 Python、Ruby 的重复定义。让每个重载各自成为一个节点，目前还没做。

`--json` 仍是以前的纯数组，两种情况例外：以相近名称回答（见下）与 `--text-check` 会输出对象。
脚本在解析数组，而数组没办法说明自己。答案合并了多个定义时，
同一句 `⚠ merged: …` 会写到 **stderr**（stdout 不变，`JSON.parse` 照旧可用；丢掉 stderr 的脚本看不到这句警告）。
要把定义当数据获取，请用 MCP 工具 `call_chain`（`definitions`、`mergedDefinitions`）。只有一个定义的名字，除了下面这一行，两个输出流都与以前完全相同。

**有同名调用不在清单里时，答案会说。** 索引会略过无法连到单个函数的调用（`ambiguous`，见 `index`），
以及不在任何函数里的调用。这个名称若有这样的调用位置，最后会多一行写出数量；
算的是整个图里这个名称的调用，用 `--file` 时也一样：

```text
callers(setState):
  update (use.ts)
  ⚠ 2 more call site(s) of the name "setState" were not linked to a function, so their callers are not listed; search the source for the name to find them.
```

用 `--json` 时，这一行同样写到 **stderr**，数组不变。同名调用全部连上时没有这一行；
图的索引没有记录这项信息时（较旧的 egr，或 MCP 的 `index_code` 工具）也没有。
MCP 工具 `call_chain` 目前还不提供这个数量。

**`类.方法` 只问那个类的方法**（自 0.20 起）。`egr callers DecoratorInfos.build`（`DecoratorInfos::build`、
`DecoratorInfos#build` 也可以；前面可以写外层类，`Outer.Inner.method`）只回答 `DecoratorInfos` 的 `build`。
同一个类在多个文件都有这个方法时，按“多个函数同名”的方式回答，`--file` 可以缩小范围。图里有一字不差的名称时，按原样使用。
`callees` 与 MCP 工具 `call_chain` 读法相同。答不出来时，错误信息会说明原因，不会改答别的东西：

- 类在、方法不在：列出该类最多五个方法（不含继承来的：图里没有继承关系），以及哪些类有这个方法；
- 找不到这个类：列出有这个方法的类（或普通函数），如果有的话；
- **Go**：方法写在类型外面，图里的方法没有记类型，同一文件里两个类型的 `Close` 是同一个节点。`Server.Close`
  会被拒绝并说明分不清；请改问 `Close`。C++ 在类外定义的方法（`void A::save()`）与 Kotlin 扩展函数也一样。
  类内部也有这个方法时，回答那一个，并用一行说明哪些定义没有算进来。

方法前面只能是类，不认模块、包或文件名（`模块.函数` 不支持）。这只是缩小查询范围，调用连线本身没有变准。

Rust、C++、Kotlin、Swift 等只靠名称连接调用的语言，同一文件有两个同名方法时，文件内的调用会全部连到其中一个。
这种方法的答案会注明这件事。

**字面很接近、且只有一个相近名称时，直接回那个名称的结果**（自 0.20 起）。这是字面比对，不是拼写检查：
名称相近的另一个函数（`fetch_user_account_record` → `fetch_user_account_records`）也可能被拿来回答，请看第一行。
下列条件全部成立才会：没有函数叫这个名字；写法不是 `类.方法`；“Did you mean”规则刚好找到一个名称；
两个名称都至少 12 个字符，单词数也相同（只差分隔符号或大小写的除外）；至少 85% 没有变（编辑距离除以较长名称的长度）；开头下划线相同，名称里所有数字也相同；
每个不同的单词，两边相同的开头至少占较长那个单词的 70%（`decorative` 对 `decorator` 可以，`transfer` 对
`transform` 不行）。有给 `--file` 时，相近名称必须定义在该文件。第一行会写明回答的是谁：

```text
no function named "_decorative_infos_for_class" is in the graph — these are the results for "_decorator_infos_for_class".
callers(_decorator_infos_for_class):
  uses_it (deco.py)
```

退出码是 `0`。这时 `--json` 输出 `{"requestedSymbol": "...", "symbol": "...", "graph": [...]}`，不是纯数组，
脚本才不会把另一个名称的调用者当成原本问的；同一句话也写到 stderr。会写入图的命令（`feedback`）只认一字不差的 id。

**`--text-check` 用文字搜索核对图上没有连到的位置**（自 0.20 起）。它读取索引里的文件（磁盘上现在的内容），在原本的回答后面列出写着 `<symbol>(`、而图上没有连线的行。不加该选项时输出一个字节都不变。

```text
$ egr callers alpha --text-check
callers(alpha):
  beta (a.ts)
  ⚠ 1 more call site(s) of the name "alpha" were not linked to a function, so their callers are not listed; search the source for the name to find them.
text check: lines that say "alpha(" and have no link in the graph. Text matches, NOT verified callers (each can be another thing of the same name):
  top.ts:3
  searched 2 indexed file(s), 0 of them changed since the index. Not found: files added since, not indexed or excluded; calls under another name or without parentheses.
```

**这些是文字匹配，不是调用者。** 那一行可能调用的是别的函数、同一个类的方法，或者恰好同名的参数。采信前先读。列表为空，也不代表没有别处调用它。

- 最多列出 20 行，并给出总数。索引之后改过的文件标记 `[changed since index]`；索引里但已删除的文件只计数。
- 不列出：注释和字符串（`${...}` 与 f-string 里的代码照常搜索）、定义和声明、图上已经连到这个名称的函数里的调用。
- 只计数：写在某个对象上的调用（`x.alpha(`、`A::alpha(`）；调用方文件从项目外导入这个名称时的调用（用 `import` 导入 Node.js 内置模块；Python 是索引里没有任何文件对得上的模块，含第三方包；来自 npm 包的名称照常列出）；加了 `--file` 时，图上连到另一个同名定义的函数里的调用。
- 找不到：改了名字的调用（`import { alpha as b }`）、不写括号的调用（Ruby、shell）、通过变量等值间接调用；Go 的 `alpha[int](1)`、`alpha!()`、含括号的类型参数、`(` 写在下一行；以及索引之后新增、被排除或 egr 不索引的语言的文件。
- 在这里无法解析的文件会计数，它的行原样列出，注释和字符串也在内。
- 加 `--json` 时输出是对象而不是裸数组：`{"graph": [...], "textCheck": {"name", "matches": [{"file", "line", "changedSinceIndex"}], "total", "notListed", "searched"}}`。`graph` 就是不加该选项时数组的内容。`notListed` 计 `onSomething`、`importedFromOutside`、`linkedToAnotherDefinition`；`searched` 有 `files`、`changedSinceIndex`、`missing`、`unreadable`、`unparsed`、`rootsNotHere`。

在 5,625 个已索引的 JavaScript 和 TypeScript 文件上，八个名称加该选项耗时 0.75～1.31 秒，不加约 0.40 秒（macOS，各运行一次；那批文件每个都在 20 KB 以下）。文件大就会更久：在一个只有 694 个文件、但其中有大得多的文件的项目上，一个很常见的名称耗时 1.2～1.6 秒。

### `callees <symbol> [--depth N] [--file <path>]`

`<symbol>`（可传递，最多到 `--depth`，默认 1）所调用的函数。

```bash
egr callees createMcpServer
```

> `--depth` 会被夹到 `1..10`。符号以**名称**匹配；若名称在多个文件中重复使用，所有匹配项都会被纳入。
> `callees` 对共用名字的规则和 `callers` 相同：输出会说明合并了几个定义，`--file` 可收窄，没有该定义的文件是错误，
> `--json` 同样是纯数组，警告写在 stderr，与 `callers` 相同（以相近名称回答时同样是对象）。

### `impact <spec-id> [--max-hops N]`

某个 spec 的影响链中的决策——哪些 `Decision` 节点通过直接的 `IMPACTS` 边，加上多跳
`SUPERSEDES` 链（`--max-hops`，默认 3，夹到 `1..10`），影响此 `Spec`。

```bash
egr impact SPEC-001
egr impact SPEC-001 --max-hops 5 --json
```

每条结果显示决策 `id`、抵达方式（`direct` | `supersedes`）与其 `title`。

`impact` 与 `implementers` 只接受 **spec** 的 id。图里有这个 id、但它是别种节点时
（例如决策 `ADR-001`、文档、函数），会以 `1` 结束、说明它是哪一类节点，并指向
`egr related <id>`（列出与它相连的节点）。没有任何节点用这个 id 时，才报告它不在图里。

### `feedback <type> <node-id> [--label L] [--source NAME]`

按一个反馈事件演化某节点的 SAGE 置信度。

- `<type>`：`test_fail`（负向、权重 1.0）、`test_pass`（正向、0.4）、
  `human_fix`（正向、0.6）、`status_change`（中性）。
- `--label`：`Function`（默认）| `Spec` | `Decision` | `Doc`。
- 节点以 **id** 匹配（`Decision` / `Spec` 的 id 例如 `ADR-1` / `SPEC-1`；
  `Function` 则是作用域限定的 id，如 `src/a.ts#a`）。
- `--source`：回报者的名称。不写，或写空字符串、只有空白，都算同一个“没写名称”的来源。

```bash
egr feedback test_fail "src/api/server.ts#createServer"
egr feedback human_fix ADR-002 --label Decision
egr feedback test_pass "src/api/server.ts#createServer" --source ci
```

**同一个来源不能一直把节点往上加。** 一个来源在一个节点上加的减掉扣的（只算真的生效的量），
最多 0.25。自己扣掉的都加得回来（例外见下方旧版那一段）；另一个名称有自己的额度；往下扣不设限。
没写名称的回报不论从命令行、MCP 工具还是 `POST /graph/ingest` 进来，都是同一个来源。
**来源名称不验证：** 换一个名称就有新的额度，所以这挡的是重复回报，不是冒名。

有加分被挡下时，输出会说明挡了多少与原因，`--json` 另有 `blocked` 与
`blockedReason: "source-limit"`：

```text
src/api/server.ts#createServer: 0.5 → 0.5 (0.1 not added: source "ci" has reached its limit of +0.25 on this node)
```

旧版建立的图，节点比 1.0 少的部分算在没写名称的来源头上，所以不写名称的回报可以加回 1.0；
新版扣过分、之后又被旧版写过的节点也一样：只有不写名称的回报能全部加回，有名称的来源重新从 +0.25 的额度算起。
这项功能本身不新增任何迁移，不会因此补字段或备份。从来没有置信度的节点由 0.5 起算，一个来源只能加到 0.75。

打印 `before → after`。图里没有的 id/label 是错误（退出码 `1`，`no Function node with id "X" is in the graph`）。

### `top <label> [--limit N]`

某标签下置信度最高的节点，按置信度递减。

- `<label>`：`Function` | `Spec` | `Decision` | `Doc`。
- `--limit`：默认 10，夹到 `1..1000`。

```bash
egr top Function --limit 20
egr top Decision --json
```

### `communities [--limit N] [--include-unclustered] [--json]`

函数调用簇（对 `CALLS` 边做 Louvain），每个成员一行，附其 `communityId`。在真实项目上，那就是图谱里的每个函数——`--json` 会有好几 MB。`--limit N` 保留**最大的 N 个社区**，每个都带着全部成员（大小相同时，社区 id 较小的在前）；它数的是社区，不是行数，因为半个簇不是簇。文本输出在有截掉内容时会写 `showing the N largest of M communities`。`N` 必须是正整数。

没有任何 `CALLS` 边的函数（没人调用它、它也不调用任何人）不属于任何社区；引擎把它们全部标成 `-1`。在真实项目上那有 1,813 个函数，成了最大的“社区”，把每个 `--limit` 都占满。所以它们**不算社区**：不计入 `--limit` 和 `M`，也**不列出**，除非加上 `--include-unclustered`（这时它们标为 `unclustered`，`communityId` 为 `-1`）。它们的数量一律会报告：文本输出的最后一行是 `unclustered: N function(s) have no CALLS edge and belong to no community`。

`--json` 输出的是一份报告，不是单纯的数组（0.13.0-beta.5 起改变）：

```json
{
  "communities": [{ "id": "…", "label": "Function", "name": "ringOne", "communityId": 0 }],
  "communityCount": 2,
  "shownCommunities": 1,
  "unclustered": { "count": 3, "listed": false }
}
```

`communities` 和以前一样放着各行（加了 `--include-unclustered` 时，也包含 `-1` 的那些行）；`communityCount` 是图谱里真正的社区数，`shownCommunities` 是 `communities` 里放了其中几个。需要 ALGO 扩展（见下文）。

```bash
egr communities --limit 5 --json
egr communities --limit 5 --include-unclustered
```

### `refs check <path...> [--json]`

检查 Markdown 文件或目录中（反引号包住的）文件路径与符号／函数引用，对照图与
`git` 是否仍然正确 —— 记忆笔记、CLAUDE.md／AGENTS.md、任何 `.md` 文件皆可。
只读：不会修改图，也不会修改被检查的文件（见 EGR README
[「What EngramGraph does not store」](../../../README.md#what-engramgraph-does-not-store)
—— 这是查核员，不是第二个记忆库）。每个引用只会得到以下四种答案之一，绝不用猜的：

- `present` —— 仍然解析得到。
- `moved` —— 文件／符号在图里或磁盘上，但位置不同了。改名侦测使用
  `git log --diff-filter=R -M`；完全不在图里的纯文件（配置文件、文档）也一样会查。
- `missing` —— 图里找不到，也查不到改名记录。
- `unresolvable` —— 信息不足以判断是存在还是消失（例如引用的是这个图从未
  索引过的另一个 repo —— 绝不会回报成 `missing`，那会是一个假的确定性宣称）。

抽取规则刻意保守：只处理反引号包住的字符串，没有路径形状或 `(...)`
调用形状的裸字不会被抽取，同名函数若出现在多个文件会列出候选而不猜测。

符号只有在「索引看得到的地方」的 git 历史里找到定义，才会是 `missing`。固定跳过清单
（`dist`、`build`、`vendor`、`node_modules`……）下面、压缩文件（`*.min.*`）、以及该根目录上次索引所用的
`--exclude`（记在 parse-health manifest 里）下面的历史不算数：前端 bundle 里的
`date:function(t){…}` 不能证明 PHP 的 `date()` 曾经是这个 repo 的函数。属于语言或其标准库
（PHP 的 `date`、`count`、`trim`；JavaScript 的 `parseInt`、`map`；C# 的 `ToString`；Python 的 `len`；
清单在 `src/cli/builtin-functions.ts`）而图里没有定义的名称，一律回报 `unresolvable` 并附原因，
不去搜历史；项目自己定义了 `count` 的话，仍由图回答。代价明说：repo 里真的被删掉、又刚好同名的函数，
会被报成 `unresolvable` 而不是 `missing`。`missing` 的符号，原因最后会附 `(defined in <路径>)`
——那个 commit 的 diff 中含该定义的文件（相对于索引根目录），让读者自行判断。

```bash
egr refs check MEMORY.md
egr refs check ./notes --json
```

### `cochange <file> [--limit N] [--commits N] [--max-files N] [--repo <dir>] [--json]`

从**本机 git 历史**找出与 `<file>` 出现在同一批提交里的文件，次数多的在前（XSPEC-514 R2）。调用图看不到“因为某个不是调用的理由而必须跟着改”的文件（测试、文档、schema、同级模块）；历史看得到。它只读 `git`：不用模型、不联网，**也不打开图**，所以没有 `.engram/graph.db` 时能用，别的进程占着图时也能用。

```bash
egr cochange src/model.py --limit 5
#  cochange(src/model.py): 41 commit(s) used of the last 44 non-merge commit(s) that touched it (limit 200); 3 skipped for changing more than 30 files
#    17  src/schema.py
#    12  tests/test_model.py
#    ...
egr cochange --json -- -odd-name.py      # 文件名以 "-" 开头：选项在前，再接 "--"，最后才是文件名
```

- **怎么算。** 在碰过该文件的最近 `--commits`（默认 200）个**非合并**提交里，凡是改动**超过 `--max-files`（默认 30）个文件**的提交一律跳过：大范围的批量改动看不出哪些文件属于一组。刚好 30 个文件的提交会被采用；计数包含 `<file>` 本身。每个留下来的提交，给它改到的每一个*其他*文件加一次。`--limit`（默认 10）保留排名靠前的部分，次数相同时按路径排序。三个数字都必须是正整数，其他值是错误。
- **分母是答案的一部分。** 第一行写明用了几个提交、因过大跳过几个；`--json` 带有 `commitsExamined`、`commitsUsed`、`commitsSkippedLarge`、`commitsSkippedShallowBoundary`、`maxCommits`、`maxFilesPerCommit`、`totalFiles`（应用 `--limit` 之前）与 `cochanged: [{ file, count, existsAtHead }]`。
- **不追踪重命名**，也不算合并提交（`--json` 中 `renamesFollowed: false`、`mergesIncluded: false`）。重命名在历史里是“删掉旧路径、新增新路径”，所以改名之前的历史记在旧名字下面，不会算到新名字上。要追踪改名得靠相似度猜测，而猜测不是历史。问新名字时，它的历史从改名那一刻开始。
- **还在吗？** 每一行都有 `existsAtHead`（`--json`；文本输出标 `(not at HEAD)`）：该路径是否还在 `HEAD` 的树里，整份答案只用一次 `git ls-tree` 查询。被删除的文件，以及**重命名之前的旧路径**都是 `false`，这是预期行为（因为不追踪重命名）。这些文件照样**列出、计数、排序，不过滤**。如果 git 读不出 `HEAD` 的树，该字段是 `null`（文本输出 `(HEAD unreadable)`），表示无法判定；绝不默认成 `true` 或 `false`。它看的是已提交的树，不是工作目录。
- **路径。** `<file>` 相对于当前目录（或 `--repo <dir>`，工作树内的一个目录），也可以用绝对路径；结果是相对于仓库根目录的路径。以 `-` 开头的文件名要放在 `--` 之后（选项在前），git 不会把它当成选项；含 `*` 或 `[` 的名字就是那个文件，不是通配符。
- **浅克隆**（`git clone --depth N`，多数 CI checkout 的默认值）会标出 `shallow: true` 并打印说明：深度之前的历史不存在，次数是下限。它的边界提交在 git 看来像“新增了每一个文件”，会被排除并计入 `commitsSkippedShallowBoundary`。
- **无法判定（cannot determine）是退出码 1，不是空列表。** 情况包括：目录不在 git 工作树内；`HEAD` 可达的提交里没有任何一个碰过该文件（从未提交，或路径不存在）；路径是目录或在仓库之外；`git` 不存在、失败，或 60 秒内没有结束（会被终止）；或碰过该文件的每个提交都被跳过（因过大，或是浅克隆边界）。消息写到 stderr：`egr: cochange: 无法判定 (cannot determine) — <原因>`；加 `--json` 时 stdout 也会有 `{ "status": "undetermined", "file", "reason" }`。退出码 `0` 的 `(none)` 表示：该文件有可用的历史，而且从来没有别的文件跟它一起改过。
- 量过，不是承诺：在同一个仓库之后的 40 个提交上，把这个排名前两名的文件加进调用图的答案，F1 从 0.20 升到 0.23（实验 3，facts F27；只有一个仓库，还不是 XSPEC-514 R4 的结果）。它是与调用图并读的信号，不是取代调用图。

### `diff-impact <git-ref> [--json]`

工作树相对于 `<git-ref>` 改到了哪些函数，从**已建立的索引图**读出来（DEC-152 L1；“一次回答这个 PR 弄坏谁”的做法借自 CodeGraph 的 `pr_context`）。审查者与代理过去得一个符号一个符号地问 `callers`；这个命令改成先问 git 哪几行不同，找出这些行所在的函数，再对每个函数回答：改动碰到的是**签名那一行**还是只有**函数体**、谁**直接调用**它、有没有**测试**调用它。只读：只跑 `git diff` 与单纯的图查询，两边都不写。

```bash
egr index . --incremental          # 先让图跟上你改过的文件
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
#  …（节选：实际输出还会列出不是源代码的文件，结尾另有两行说明「签名」的定义与测试判断方式）
egr diff-impact HEAD~3 --json      # 同样的内容，输出成数据
```

- **什么算改到。** 对工作树（已暂存与未暂存的修改）跑 `git diff -U0 <git-ref>`，再加上未被忽略的未跟踪文件（新文件整份都是新的）。改动的某一行落在函数的 `start_line` 到 `end_line` 之间，该函数就算改到；嵌套在另一个函数里的函数会与外层一并列出。**不属于任何函数**的改动行（顶层代码、import）列在“changed lines in no function”（`outsideFunctions`），在那里删掉的行也一样。
- **签名还是函数体。** `signature`：有改动行盖到定义的**第一行**（`signatureChanged`；新函数标 `added`）。`body`：只有后面的行被改。只看第一行：多行参数列表的第二行被改算 `body`；写在同一行的函数，签名与函数体都在那一行，所以任何改动都算 `signature`。
- **直接调用者**是图里对它有调用边的函数，附上每个调用者的文件、行号与该边的置信度。“这个文件定义了这个函数”那条边不是调用，不计入；函数调用自己也不列。测试判断**只看直接调用者**：测试若是经由另一个函数才走到它，这里就不算有测试调用者。
- **哪些调用者是测试，是从文件路径猜的**（例如 `test/`、`tests/`、`__tests__/`、`*_test.*`、`*.test.*`、`*.spec.*`、`test_*.py`，另加 `examples/` 与 `benches/`，那里的调用者同样会执行到该函数），因为图里没有测试标记；输出会明说这一点。下面说的区块只在测试文件（`test/`、`tests/`、`__tests__/`、`*.test.*`、`*.spec.*` 等）里产生，`examples/` 与 `benches/` 不会。JavaScript 与 TypeScript 的测试文件里，`it`、`test`、`describe` 与它们的 hook 的回调是图里的函数（名称 `it: <标题>`、`describe: <标题>`、`beforeEach: <anonymous>@<行号>`），所以 `it("...", () => add(1, 2))` 是 `add` 的测试调用者；其他语言的匿名块（RSpec 的 `it "..." do`）看不到。测试文件里的函数不列入“no test caller”（`--json` 的 `untestedFunctions` 放的是它们的 id）。
- **图必须和文件对得上。** 图里的行号是文件**建立索引当下**的行号。建立索引之后又被改过的源代码文件（与“index is behind”提示相同的文件时间规则）**不分析**：列在“NOT analysed”，并附上要跑的 `egr index <dir> --incremental`，答案标为 `incomplete`。同样列在那里的还有：没有任何索引运行包含的源代码文件、已删除的文件（当前的图已不含它的函数）、解析失败的文件，以及没有记录结束行的函数。不是源代码的改动文件（`README.md`）以 `ignoredFiles` 连同原因列出，不会悄悄略过。
- **退出码。** 每个改动的源代码文件都分析得了时为 `0`，不论有没有发现。有文件分析不了时为 `1`，**完整报告印在 stdout**，stderr 每个文件一行 `egr: diff-impact: INCOMPLETE — <file> [<reason>]: <要跑的命令>`（`<reason>` 为 `stale`、`not-in-graph`、`deleted`、`parse-failed`、`unknown-range` 之一）（`--json` 也一样，其 `status` 为 `"incomplete"`，`notAnalysed` 列出这些文件）。命令根本跑不起来时为 `1` 且没有报告：git 不认得的 ref、目录不在 git 工作树内、图被另一个进程锁住，或图是在 `Function.end_line` 出现之前写的（查询不会改图：跑一次 `egr index <dir>`，它会加上这个字段并为读到的文件填值，不需要 `--clean`）。
- `--json` 带有 `ref`、`status`、`filesChanged`、`functions`（`id`、`name`、`file`、`startLine`、`endLine`、`change`、`signatureChanged`、`bodyChanged`、`added`、`isTest`、`callers` [`id`、`name`、`file`、`line`、`isTest`、`confidence`]、`hasTestCaller`）、`untestedFunctions`、`outsideFunctions`、`ignoredFiles`、`notAnalysed`、`testJudgment`、`typeMemberUsers`（见下），以及图的索引健康度在答案附近有话要说时的 `indexHealth`。
- 这个命令不做的事（决定不做，不是漏掉）：建议审查者（git blame 统计）与改动文件名对得上的文档（那是 `egr refs check` 的工作）。

#### 改到的类型成员（`typeMemberUsers`）

改动的行不属于任何函数、但位于某个类型里（属性、字段、常量、枚举值、类的声明行）时，报告会另外列出提到它的文件（XSPEC-551）：

```bash
# 改了类 `Order` 的属性 `total` 之后
egr index . --incremental     # 索引之后才改的文件不会被分析
egr diff-impact HEAD
#  changed type members, and the files that mention them (matched BY NAME, not by the graph):
#    Order.total (src/order.ts:2)
#      mentioned in 2 other file(s) (Order and total):
#        src/invoice.ts:14
#        test/order.test.ts:8 [test]
```

- **这是名称匹配，不是解析过的引用。** 图里没有“谁用到这个类型”的关系，所以这些文件与调用者分开放：`functions` 与 `outsideFunctions` 和没有这项功能时完全相同，`affected-tests` 也不使用它。提到**另一个同名**类型或成员的文件**也会列出来**。用到该成员、但**没有写出类型名**的文件（类型是推断出来的），或经由别名、反射、字符串使用的，**会漏掉**。列出的文件有很多其实不需要改。
- **查什么。** 改到成员那一行：同时提到类型名**与**成员名的文件。改到类型自己的声明行，或认不出是哪个成员的行（索引器、运算符、没有名字的 tuple 字段、PHP 的 `use Trait;`）：提到类型名的文件。空行、注释、docstring、只有括号或只有特性标注／装饰器的行：不查。一行声明了好几层时算最外层那个（`nested: { deep: number }` 算 `nested`）；并列的名字（`int a, b;`）每个都查。声明该类型的文件本身不会列出来。只认语法树里的标识符，所以注释与字符串里的同名字不算提到，字符串插值表达式里的算。
- **删除或改名的成员**会从文件在 `<git-ref>` 的版本读出来，用**原来的名字**查（标 `removed`；新名字标 `added`）。整个新增或整个删除的类型只有它自己一条，不再逐个成员列。删除或改名的方法不会用旧名字查，并会明说（`deleted-function`）；TypeScript 与 Go 接口里的方法签名则会查。整个**文件**被删除时，仍和以前一样列在“NOT analysed”。
- **支持的语言：** TypeScript / JavaScript、Python、Go、Java、C#、Rust、PHP。只在同一个语言家族里找（改 C# 不会列出 Java 文件；TypeScript 与 JavaScript 算同一家）。其他语言标为 `unsupported-language`，这不代表没有人用到。所有语言都不含：顶层常量（`export const X`）、在 Python 方法里赋值的属性（`self.x = ...`）、PHP 构造函数提升的属性与 TypeScript 构造函数的参数属性（这几种都是函数里的行）、Rust `impl` 块的头部（`impl-block`），以及接口与实现之间的关系。
- **询问时才找。** 当下从磁盘读索引清单里的文件，不在图里或 `egr index` 加任何东西；没有改到类型的改动，除了改动的文件之外不读其他文件。找不了的会说出来：索引清单里读不到的文件（`search.unreadable`）、仓库里不在索引清单的源代码文件（`search.notIndexed`）、因语法有错而判断不了的文件（`undetermined`），没有查的改动行（`notTraced`），以及整个没有分析的改动文件（`notAnalysed`，例如索引之后才改的文件），它里面的类型都没有查。有任何一种时 `complete` 为 `false`；退出码照上面说明的规则。`.d.ts` 文件不进索引，所以不会去找，也不算缺漏。图里有好几个索引过的目录时，每一个都会找。
- **长度。** 文本输出每个成员最多列 20 个文件，并写明还有几个；`--json` 全部列出（`search.notIndexed` 两种输出都只给总数与最多 20 个文件名）。
- `--json` 的 `typeMemberUsers`：`match`（固定是 `"name"`）、`note`、`complete`、`entries`（`type`、`typePath`、`member`（类型自己为 `null`）、`change`（`changed`、`added`、`removed`）、`file`、`lines`、只由删除的行查到时的 `oldLines`、`users` [`file`、`line`、`isTest`]、`undetermined`）、`notTraced`（`file`、`reason`、`lines`、`oldLines`、`detail`；`reason` 是 `unsupported-language`、`syntax-errors`、`unreadable`、`deleted-function`、`impl-block`、`unnamed-type` 其中之一）与 `search`（`filesSearched`、`unreadable` [`file`、`reason`]、`notIndexed` {`count`、`sample`}）。`users[].file` 是图里用的名称，和 `callers[].file` 相同；`entries[].file` 是相对于仓库的路径。

### `affected-tests <git-ref> [--depth N] [--list] [--json]`

工作树自 `<git-ref>` 以来的改动，**应该先跑**哪些测试文件（XSPEC-541；TypeScript 有 `vitest related` 按 import 关系做这件事，这里则按调用图、以函数为单位，egr 能建立索引的语言都适用）。它找改到的函数的方式与 `diff-impact` 完全相同（同样的规则、同样会拒绝的情况），从每个函数沿图的调用边往上走，最多 `--depth N` 层调用（默认 10，也是上限；超过 10 层的调用链会以 `walk-truncated` 退回 `narrowed: false`；`explore` 的 `impact` 仍用自己的默认值 3），留下位于测试文件里的函数。只读。升级后第一次若出现 `narrowed: false` 与 `call-sites-not-recorded`，跑一次 `egr index <dir>` 再问即可恢复。

```bash
egr index . --incremental          # 让图跟上你改过的文件
egr affected-tests origin/main
#  affected-tests vs origin/main (working tree), tests within 10 call(s) of a changed function: 1 test file(s)
#    a.test.ts
#      reaches g (src/b.ts) in 2 call(s) via testF
#
#  narrowed: true — every change the call graph can see is reached by a listed test
#  …（节选：输出结尾会说明这份清单的准确度尚未测量）
egr affected-tests origin/main --list    # a.test.ts（或恰为 ALL）
```

- **准确度还没测量过。** 请把清单当成先跑、获得快速反馈的测试，**不要据此跳过其他测试**。经由 HTTP 路由、动态 import、mock 或反射才走到代码的测试不在调用图里；写成匿名块、又不在 JavaScript／TypeScript 文件里的测试（RSpec 的 `it "..." do`）没有调用者节点，找不到。（JavaScript 与 TypeScript 的测试文件里，`it`、`test`、`describe` 与它们的 hook 的回调是图里的函数，找得到；回调若以引用传入、或被列表以外的包装函数包住则找不到，见 CHANGELOG 的 XSPEC-544 条目。）漏选一个测试就是放过一个 bug。测试文件是从路径判断的（`test/`、`tests/`、`__tests__/`、`*_test.*`、`*.test.*`、`*.spec.*`、`test_*.py` ……）。
- **每个测试文件**会写出它走到哪个被改的函数、要几层调用（最少的那条），以及经由它的哪些测试函数。本身就是改动文件的测试文件会直接列入（`changed: true`），不论它有没有走到被改的函数。
- **`narrowed: true|false`** 并附上全部理由。下列任一成立就是 `false`（应该全跑）：改到的非测试函数在深度内没有任何测试走到（`untested-function`）；改到 egr 不建立索引的非源代码文件，例如配置、依赖、文档、提示词（`non-source-file`，下一段说明的文档例外除外）；有改动行不属于任何函数，例如顶层代码、import、常量（`outside-function`）；有改动的源代码文件 `diff-impact` 分析不了（`not-analysed`）；走法上调用图没有边的调用点、或走到一半被截断（`ambiguous-call-sites`、`top-level-call-sites`、`walk-truncated`、`call-sites-not-recorded`：见下一段）。改到的函数若与同一文件里另一个函数同名（例如两个类各有一个 `run` 方法），一律算成没有测试走到：走法是用名称加文件去问，找到的测试可能走到的是另一个；这些测试照样列出。
- **调用图看不到的测试也是理由**（`ambiguous-call-sites`、`top-level-call-sites`、`walk-truncated`、`call-sites-not-recorded`）。从改动的函数往上走，只走得到索引画得出来的边；`narrowed: true` 的意思是“走得到的都找齐了”，所以索引画不出来的东西必须能拦下它。`egr index` 会把它连不起来的调用点按名称记在解析清单（parse manifest）里，`affected-tests` 对走法碰到的每个函数（改动的与找到的每个调用者）逐一检查：**`ambiguous-call-sites`**：项目里有好几个函数叫这个名字，所以定义都不在该文件里的调用被跳过了（项目里有两个 `ServeHTTP` 时的 `r.ServeHTTP(w, req)`；理由会写出有几个调用点）；对某个接收者调用、却连到调用方自己文件里的同名函数、而项目里其他函数也叫这个名字时，也算（测试文件有自己的假 `Run`、又调用真的 `a.Run()`：接收者的类型不知道）。**`top-level-call-sites`**：有调用点在任何函数之外（包级别的 `var x = sync.OnceValue(func() T { return New() })`、模块顶层代码、类体里方法之外），没有调用者节点可以连边。比对的是名称而不是函数，因为索引没有记下被跳过的调用指的是哪一个：同名的每个函数都会拦下，只会多退回全套、不会漏测试。**`walk-truncated`**：`--depth` 让走法停下时，最后一层的函数仍有调用者（调大 `--depth` 会走得更远；已在默认也是上限的 `--depth 10` 时，更长的链只有跑全套才涵盖得到）。**`call-sites-not-recorded`**：某个索引根目录没有这份记录（较旧的 egr 写的，或只通过 MCP 的 `index_code` 工具建的；用 CLI 重跑一次 `egr index <dir>`，加不加 `--incremental` 均可）。仍然看不到的，输出的备注已经写明：经由接口、存在别处的函数值、回调或反射才走到函数的测试。
- **改到的 import 或常量会被追踪，不一定是理由**（XSPEC-545 R1；只支持 JavaScript、TypeScript、TSX，其他语言仍列 `outside-function`）。改动行不在任何函数内、并且定义了一个名称（`import` 绑定，或顶层的 `const` / `let` / `var`）时，同一文件里用到这个名称的函数会被当成改到的函数，用同样的走法与深度去找测试。这些函数全部有测试走到（或本身就是测试代码）时，这一行不再有 `outside-function` 理由，那些测试文件会列出来。下列情况理由照旧：这一行是会执行的顶层代码（`init()`，或初始值含调用、`new`、`await`、函数）；名称有被导出（`export const`、`export { X }`、`export default X`、`module.exports` / `exports.`），因为别的文件可能用到而这里不追；没有函数用到这个名称，或有一处用在所有函数之外（另一个顶层初始值、顶层回调、类字段）；改动中有删除行；改的是注释、空白行、类或类型。名称用文本比对，所以有同名参数的函数也算使用者（只会多列测试，不会少列）。拿不准就挡。
- **没有任何测试与源代码文件提到的文档改动不是理由**（XSPEC-545 R2）。只有看得出是文档的文件才可能放行：`.md`、`.mdx`、`.markdown`、`.rst`、`.adoc`、`.txt`、图片（`.png`、`.jpg`、`.jpeg`、`.gif`、`.svg`、`.webp`、`.ico`），以及没有扩展名、文件名像 `LICENSE`、`NOTICE`、`AUTHORS`、`CODEOWNERS`、`README`、`CHANGELOG` 的文件。**其余 egr 不建立索引的文件一律照旧列 `non-source-file`**：`.sh`、`.sql`、`.css`、`.html`、`.json`、`.yml`，或 egr 不支持的语言的源代码（`.swift`、`.lua`），因为程序或测试可以不写出名称就读到它。文档在**没有任何测试文件、也没有任何程序源代码文件提到它的文件名或它所在文件夹的路径**（或上层文件夹的路径）时，不再列理由。扫描的范围读工作树现在的内容，文件列表取自 git（已跟踪，或未跟踪且未被忽略；跳过 `node_modules`）：所有源代码文件，也就是扩展名是 egr 会建立索引的文件（程序若写出文件名，例如 `readFileSync("src/prompts/x.txt")`，就是在运行时读它，所以程序的文本与测试的文本一样算数），以及不论扩展名的测试配置：`vitest.*`、`jest.*`、`playwright.*`、`cypress.*`、`karma.*`、`ava.*`、`.mocharc*`、`mocha.opts`、`pytest.ini`、`tox.ini`、`setup.cfg`、`pyproject.toml`、`conftest.py`、`phpunit.xml*`，还有 `package.json`（只看 `scripts`、`jest`、`vitest`、`mocha`、`ava`、`c8`、`nyc`、`lint-staged`、`husky` 这几个键，因为 `"files": ["CHANGELOG.md"]` 跟测试无关）。`test/` 下的其他文件（数据、大型 fixture）不扫，所以不会让这个功能整个失效。比对是不分大小写的纯子串，所以 `a.md` 会在 `data.md` 里找到；这只会多挡，不会少挡。单层的文件夹比对 `docs/`（只写 `docs` 这个词每个测试都有），两层以上的文件夹照写比对（`docs/guide`）；放在仓库根目录的文件只比文件名。**下列文件不论有没有被提到，理由照旧**：fixture（路径含 `fixture` 或 `testdata`、`__snapshots__`、`__mocks__`）、翻译（`locale`、`i18n`、`l10n` 文件夹）、各语言的配置与依赖、构建清单（`package.json`、lock 文件、`requirements*.txt`、`constraints*.txt`、`go.mod`、`Cargo.toml`、`pom.xml`、`*.csproj`、`tsconfig*`、`*.config.*`、`.env*`、`Dockerfile*`、`docker-compose*`、`Makefile`、`CMakeLists.txt`、任何以点开头的文件，或以点开头的文件夹如 `.github/` 下的文件），以及在测试目录下、或文件名像测试的文件。**任何一个要扫的文件读不到或大于 4 MiB，这一次所有文件的理由都照旧**；git 列出但工作树已删除的文件跳过；git 列不出文件时理由也照旧。**看不到的情况：**测试或程序用片段拼出路径、读整个文件夹而不写出名称，以及只在 egr 不建立索引的语言里被提到的文件。拿不准就挡。`--list` 在还有任何理由时仍只打印 `ALL`。
- **图自己的文件不算改动。** 图放在默认位置（`./.engram/graph.db`）时，数据库与它旁边的文件就在工作树里、未被跟踪。这些文件、图旁边以它命名的文件，以及任何 `.engram` 目录下的文件，都不算改动的文件；它们列在 `graphFilesIgnored`。
- **`--list`** 只打印测试文件路径，一行一个，给 CI 脚本用。`narrowed` 为 false 时 stdout 恰为 `ALL`，理由打印到 stderr，所以 `if [ "$(egr affected-tests origin/main --list)" = ALL ]` 就会全跑。不是 `ALL` 时，这份清单是先跑的，其余测试仍要跑；准确度测准之前不要把它当成可跳过的依据。与 `--json` 同用时以 `--list` 为准。**`--list` 下发生任何失败时，stdout 也恰为 `ALL`**（git 不认得的 ref、没给 `<git-ref>`、`--depth` 或选项错误、图被锁住、建立索引后又被改过的文件，以及其他任何失败）：错误信息打印到 stderr，退出码不是 0，所以只看 stdout 的脚本会全跑，而不是什么都不跑。**没有任何改动时 stdout 是空的，退出码为 0**：没有东西要测。
- **退出码。** 两种答案都是 `0`（`narrowed` 为 true 或 false 都不是错误）。有改动的源代码文件在建立索引之后又被改过时为 `1`：报告照样打印出（`narrowed: false`，`--list` 下为 `ALL`），stderr 写 `egr: affected-tests: INCOMPLETE — <file> [stale]: ... run "egr index <dir> --incremental"`。命令根本跑不起来时为 `1` 且没有报告：没给 `<git-ref>`、`--depth` 不是 1 到 10 的整数、git 不认得的 ref、目录不在 git 工作树内，或图被另一个进程锁住。在 `--list` 下，以上每一种情况 stdout 仍恰为 `ALL`。
- `--json` 带有 `ref`、`depth`、`narrowed`、`reasons`（`kind`、`file`、`untested-function` 与调用点理由才有的 `function`、`detail`）、`tests`（`file`、`changed`、`reaches` [`function`、`functionId`、`functionFile`、`hops`、`via`]）、`stale`、`graphFilesIgnored`、`note`、`testJudgment`，以及图的索引健康度在答案附近有话要说时的 `indexHealth`。
- 只有 CLI；目前还没有对应的 MCP 工具。

### `anchor <path> [--direction both|called-by] [--dry-run] [--json]` 与 `anchor --strip <path>`

把图谱已经知道的每个函数的信息，以注释块的形式直接写在该函数上方，让只会 grep 或读文件的助手不必开口问，就能看到谁调用谁（这个想法借自 CodeAnchor 论文，arXiv:2606.26979）。它读图谱，并且**会写入你的源代码文件**；`--strip` 会把所有块去掉，逐字节还原。

```bash
egr index . --incremental                 # 图谱必须是最新的：anchor 会拒绝落后的图谱
egr anchor proj/                          # 写入块；写完图谱就落后了（行号变了）
#  anchor: 3 block(s) for 3 definition(s) in 2 changed file(s) of 2 under proj/ (direction: both)
#    bytes: source 268, blocks add 379 (141.4%); both directions would add 379, called-by only 184
#    note: 2 file(s) changed, so the graph is now behind them (and its line numbers moved): run `egr index <dir> --incremental` before the next ...
egr anchor --strip proj/                  # 每个文件都回到原来的字节
#  strip: 3 block(s) removed from 2 file(s) of 2 scanned under proj/ (379 bytes)
```

块的样子（这是两个文件的 TypeScript 项目的真实输出；Python、Ruby 和 shell 改用 `#`）：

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

- **有哪几行。** `calls:` 和 `called-by:` 是这个函数向外、向内的 CALLS 边（另一个文件用括号标出；不写行号，所以行号移动时文本不会变）。函数的 id 是 `<Class>.<name>`、且文件里有同名的 Class 节点时，会写 `in-class:`。`file-defines:`、`file-imports:`、`file-imported-by:`（文件的 DEFINES 和 IMPORTS 边）每个文件只写一次，放在第一个定义的块里。每一行最多列 8 个名称，之后写 `+N more`，并且排序，所以再跑一次会得到相同的文本。
- **没写的内容，因为图谱里没有。** *继承*：schema 里没有继承边，`egr index` 也不读 `extends`，所以不会写继承那一行，也不会从源代码文本去猜。*类上方的块*：Class 表没有行号，所以只放在函数上方。*C/C++ 和 shell 以外的 imports*：IMPORTS 边只为 `#include` 和 `source` 绘出，所以其他语言不会出现两条 `file-imports` 行。测试块（`it`、`describe` 的回调）没有自己的块，但从测试发出的调用会出现在被测函数的 `called-by` 里。
- **写在哪里。** 在定义第一行（图谱给出的那一行）正上方，独立成行，缩进与定义相同，行尾字符沿用该文件自己的。Go 中，若函数已有文档注释组，块会落在该组之内。只对下一行有效的注释（`eslint-disable-next-line`、`@ts-ignore`、`@ts-expect-error`、`prettier-ignore` 等）会留在原行旁边：块放在那条注释的上面。定义所在的行若是 JSX 标签之间的文字，就不放块并列出来（`unsafe-position`），因为页面会把它显示出来。
- **语言。** TypeScript、TSX、JavaScript、C#、Go、Java、Kotlin、Rust、C、C++、Dart 和 Swift 用 `//`；Python、Ruby 和 shell 用 `#`。含有测试回调（`it`、`describe`、hook）的文件保持原样并列出（`test-blocks`）：图谱用行和列为这种回调命名（`file#test@12:3`），所以在该文件任何函数上方加块，下次索引时它们就会有别的 id，图谱就不只是行号不同。PHP 文件保持原样并列出（`unsupported-language`）：`.php` 文件是夹着代码岛的 HTML，无法证明按行号放下去的那一行落在代码岛之内。定义的第一行落在字符串、模板字符串、heredoc、注释或宏之内时，不动它并列出（`unsafe-position`）；该行不含它的名称时同样处理（`not-placed`）。没有任何东西是悄悄跳过的：每个跳过的项目都在输出里，`--json` 中放在 `skipped`。
- **拒绝的情况（退出码 1，什么都不写）。** 图谱落后于文件（与 `callers`、`explore`、`diff-impact` 使用的 `index is behind` 规则相同）、最后一次建索引失败或没有结束、读不到索引健康状态，或者没有解析健康 manifest。这条规则的盲点也相同：最后一次建索引之后才创建的文件不在图谱里，不会得到块。写入会让图谱再度落后（文件更新了、行号移动了），所以第二次 `egr anchor` 之前要先跑 `egr index <dir> --incremental`；之后它会先去掉旧块，把图谱给出的行号当作已加块的文件的行号，并在相同位置写下相同的块。
- **全写或全不写。** 先算出每个文件的新内容并逐一检查：再剥离一次，必须等于没有块的文件。接着才就地写入各文件（保留权限模式），逐一读回；若有一次写入失败、有文件在 egr 工作期间被改过、或有文件读回来和写入的不同，已写入的每个文件都会放回去（字节和时间），命令以退出码 1 结束，并指明文件和还原了什么。
- **精确移除。** 块由 `begin`、1 到 6 行 key 行、`end <hash>`（key 行的 SHA-256 前 8 个十六进制字符）组成，各自独立成行。`--strip` 只移除在这个意义上完整的块，不论缩进；只是长得像标记的行，或被人改过的块，会**保留并列出行号**（以剥离之后的文件为准），因为交付检查要知道的就是“我们的东西是否一点不剩”。无论有没有这种行，都以 0 结束。一整个完整块的逐字副本与我们写的无从区分，会被移除。字节就按字节处理：BOM、CRLF、没有结尾换行、tab，以及不是 UTF-8 的文件，都原封不动地回来。`--strip` 不需要图谱。
- **来自项目的文本。** 名称和路径会先转义再放进注释：控制字符、行分隔符（U+2028/U+2029，在 JavaScript 里会结束注释）、双向覆盖字符和反斜杠，写成 `\x1b`、`\u2028`、`\u202e`、`\x5c`；同时含有 `implements` 和规格 id 的路径会被拆开，让块无法使索引器画出 IMPLEMENTS 边。
- **重新索引会改变图谱吗？** 除了行号之外不会。已在 fixture 项目上测过，也在 EngramGraph 自己的源代码和测试的副本（322 个文件）上手动测过：图谱的完整转储（函数、类、模块、规格、CALLS、IMPORTS、DEFINES、IMPLEMENTS，连同置信度和 provider）在 `anchor` 之前、在 `anchor` 加 `egr index --incremental` 之后、在第二次 `anchor` 加索引之后完全相同，而且第二次 `anchor` 写下的字节与第一次相同。在 fixture 项目中：项目的节点和边（函数、类、模块、规格、CALLS、IMPORTS、DEFINES、IMPLEMENTS，连同置信度和 provider）在 `anchor` 和 `egr index --incremental` 之后与之前相同，只有 `start_line`、`end_line`、`definition_lines`、`definition_end_lines` 例外，它们计的是已加块的文件的行。`--strip` 之后它们需要再跑同样的索引。
- **`--direction called-by`** 只写 `called-by:` 那一行（没有 `calls:`、`in-class:` 或文件级的行）。**`--dry-run`** 什么都不写，并报告两种方向各会增加的字节（`--json` 里是 `bytesAddedBoth`、`bytesAddedCalledByOnly`）。
- **大型 repo。** 默认是两个方向。借鉴来源的论文发现，大型 repo 里只有“谁调用我”站得住，但这里没有照搬它的上限（3.5 万／12 万行），也没有自动切换。这里的测量（`--dry-run`，每行最多 8 个名称，范围是能放块的文件，不含带回调的测试文件）：EngramGraph 自己的源代码和测试，图谱中 323 个文件、其中 157 个能放块、882 个块，两个方向增加了这些文件字节的 **13.1%**，只用 `called-by` 是 **9.5%**；universal-dev-standards（commit 628063c3，图谱中 913 个文件、其中 472 个能放块、3,047 个块、5,065,222 字节）是 **15.9%** 和 **10.4%**。去掉 `calls:` 可省下新增字节的 27% 和 35%。两个 repo 只是两个点，不是一条线，而且两种模式的增幅都随规模上升，所以没有指明哪个大小是上限；字节也不是论文所归咎的对象（它归咎于枢纽函数把搜索结果推到最前面），这一点这里没有测。大型 repo 请用 `--direction called-by`，并用 `--dry-run` 看它的成本。
- **块可能错在哪。** 它只陈述图谱有的东西。索引解析不了的调用（`egr index` 会说有几个）不在其中，只靠名称解析出的调用，显示起来和通过 import 解析出的一样：CALLS 的 `confidence` 不写。
- **退出码。** 成功为 `0`（有些文件被保持原样并列出时也是）。上述每一种拒绝、写入失败（放回文件之后）、路径不存在或没有任何已索引的文件、错误的 `--direction`、以及没给 `<path>`，都是 `1`。
- 只有 CLI；没有对应的 MCP 工具。

### `setup <agent> [--scope project|user] [--remove] [--dir <dir>] [--hook-command <cmd>]`

一步把 egr 接入 AI 编程助手（XSPEC-542）。`<agent>` 目前只有 `claude-code`；`codex` **尚未提供**（`egr setup codex` 会打印 `尚未提供`、退出码为 1，且什么都不改）。它只读写下面三个文件，加上它改动的文件的备份原文件（位置见下面第二条），不打开图。

```bash
egr setup claude-code                 # 这个项目：.mcp.json、.claude/settings.local.json、CLAUDE.md
egr setup claude-code --scope user    # 这位用户的所有项目
egr setup claude-code --remove        # 只移除第一行加的东西
```

| 内容 | `--scope project`（默认；在 `--dir`，没给就是当前目录） | `--scope user` |
|------|------|------|
| MCP 服务器 `egr`（`npx -y -p engramgraph egr-mcp`） | `.mcp.json` | `~/.claude.json`；设了 `CLAUDE_CONFIG_DIR` 时是 `$CLAUDE_CONFIG_DIR/.claude.json` |
| PostToolUse hook，matcher `Edit\|Write\|MultiEdit`，命令 `egr hook post-edit`（超时 15 秒） | `.claude/settings.local.json` | `~/.claude/settings.json`，或 `$CLAUDE_CONFIG_DIR/settings.json` |
| `<!-- egr:begin -->` 与 `<!-- egr:end -->` 之间的一段 | `CLAUDE.md` | `~/.claude/CLAUDE.md`，或 `$CLAUDE_CONFIG_DIR/CLAUDE.md` |

- **已有的设置一律保留，egr 只追加。** 别人注册的 hook 留在原位，egr 的那一组加在它后面；`mcpServers` 下已经有名为 `egr` 的条目时不会被覆盖。项目层的 hook 写进 `settings.local.json`（Claude Code 的个人、不进版本控制的设置文件），所以没装 egr 的同事不会多出一个跑不动的 hook；`--scope user` 则写进你自己的设置。
- **改文件之前先备份**（项目层放 `.engram/setup-backups/`，用户层放 Claude 配置目录下的 `egr-setup-backups/`，权限 0600），而且**写完会读回验证**：JSON 文件写完不合法、或 `CLAUDE.md` 里不是恰好一个 egr 区块，这一次动过的文件全部还原（这次新建的就删掉），退出码为 1，原因打印到 stderr。本来就不合法的 JSON 文件会在写任何东西之前被拒绝。JSON 文件保留原有的缩进、换行符与结尾换行。
- **重复执行不会改变任何东西**（输出对每个文件写 `unchanged`）。旧版 egr 写的 `CLAUDE.md` 区块会就地换成新的。
- **`--remove` 只移除 egr 加的。** 文件若恰好就是 `setup` 用备份原文件做出来的样子（之后没人动过），会**逐字节还原**。之后被改过的文件，每一处改动都保留，只移除 egr 的 hook、MCP 条目与区块（和别人的 hook 同一组时，别人的 hook 留下；名为 `egr` 但不是 egr 写的条目也留下）。egr 自己创建、而且没有别的内容的文件会删掉；原本就存在、移除后没有别的内容的文件，JSON 文件留成 `{}`，`CLAUDE.md` 留成空文件。备份原文件会随移除一起消失；备份目录与其上的 `.engram/` 在空了的时候也会删掉（里面有任何别的东西就绝不删）。
- **`--hook-command <cmd>`** 改 hook 执行的命令（默认 `egr hook post-edit`，要求 `egr` 在 `PATH` 上；不在时输出会警告）。
- Claude Code 官方文档列出的文件编辑工具是 `Edit` 与 `Write`；`MultiEdit` 留在 matcher 里是给有这个工具的版本。
- `--scope user` 之前请先关掉 Claude Code：它自己也会改写 `~/.claude.json`。

### `hook post-edit`

`setup claude-code` 安装的 Claude Code PostToolUse hook（XSPEC-542）。Claude Code 每次编辑后执行它，并把该次调用以 JSON 从 stdin 送进来；不是给人手敲的。编辑的是源代码文件时，它以 `additionalContext` 打印给助手：被改到的函数的**直接调用者**（`name (file:line)`），以及紧接着的、这个文件在 git 历史中**最常一起改的前 3 个文件**（至少一起改过两次、而且还在 `HEAD` 里）。

```bash
echo '{"tool_name":"Edit","cwd":"/work/proj","tool_input":{"file_path":"/work/proj/src/b.ts","old_string":"x + 1","new_string":"x + 2"}}' | egr hook post-edit
# {"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"EngramGraph: direct callers of the function(s) you just edited, found by file and position (not by name):\n- g (src/b.ts:1) has 1 direct caller(s): f (src/a.ts:2)\nFiles that most often changed together with src/b.ts in git history: src/c.ts (4x). ..."}}
```

- **函数按文件与位置查找，不按名称。** 现在这份文件会以它在图里的 id 重新解析，所以即使图是在这次编辑之前建的，也知道函数与它当前的行号；编辑写下的行（`Write` 是整个文件）决定包住它们的最内层函数。调用者来自指向该函数 id 的 CALLS 边，因此不同文件或不同作用域里的同名函数不会被合并。调用者自己的行号是图里的（上次建立索引时的），文字里会写出索引的时间。
- **没有东西可说就不输出**：不是源代码文件、编辑不在任何函数内、文件不在索引里，或被改的函数没有直接调用者。常一起改的文件只会跟着调用者一起出现。
- **绝不挡住编辑，也绝不失败：任何错误都以退出码 0 结束，stdout 与 stderr 都没有输出**（没有图、图被另一个进程锁住、JSON 损坏、文件不见了、不认识的选项），**前提是 `egr` 在 `PATH` 上**：shell 找不到命令是 shell 的错误，egr 里没有任何代码接得住。它以只读方式打开图，也不会创建图，而且**没有图时什么都不写**（连 `.engram/` 目录也不建）。
- **使用记录**：有图时，每次处理源代码文件的编辑，就在图旁边的 `hook-usage.tsv`（`.engram/`）追加一行：时间、session、文件、函数、附上几行，以及没附东西的原因（或 `error: <种类>`）。
- 只看直接调用者；匿名回调内的调用在图里没有调用者，只有 JavaScript 与 TypeScript 测试文件例外：`it`、`test`、`describe` 与它们的 hook 的回调是图里的函数。上次建立索引之后新加的函数不在图里，所以没有调用者可显示。

### `lint <dir> [--exclude <glob>]... [--json]`

检查 `<dir>` 下规格／决策文档的“取代关系”有没有自相矛盾（DEC-140）。它用与 `egr index <dir> --docs` 相同的遍历、相同的 `--exclude` 规则、相同的 id 规则和同一个解析器读同一批 Markdown，全程在内存中：**不用模型、不联网、不打开也不写入图**（没有 `.engram/graph.db` 也能跑，别的进程握着图时也能跑），而且**发现本身不拦**（每份文档都判得出时退出码 0）。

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

- **状态从哪里读。** front matter 的 `status` 字段优先。front matter 没有时，读**开头区段的第一行状态行**：在第一个 `## ` 标题之前，第一个符合 `> **狀態**: X`、`**狀態**: X`、`- **狀態**: X` 的行（`Status`、`状态` 同样可以；半角 `:` 与全角 `：` 都可以），或表格行 `| **狀態** | X |`，或不加粗的 `| 狀態 | X |`／`| Status | X |`／`| 状态 | X |`（标签必须是整个第一格；句子里的 `狀態: X` 仍不算状态，只是包含这个字的格子如 `| 狀態說明 | X |` 也不算；表格的表头行、也就是下面紧接 `|---|---|` 那一行的，写的是列名，会被跳过）。代码块里的行、以及第一个 `## ` 之后的任何行都不算状态（正文常常引述别的状态）。开头的符号（`✅`、`⚠️`、`**`、反引号）会被去掉，限定词会保留：`Superseded（被 DEC-9 取代）` 读成已取代，`Draft（下一版）` 读成有效。每条发现都写明读的是哪一个（`statusSource`：`front-matter` 或 `body`）。这只有 `lint` 会读：`egr index` 与图仍然只存 front matter 的 `status`，所以状态只写在正文的 Spec，在图里仍是 `unknown`。
- **`superseded-without-declaration`。** 文档的状态以 `Superseded` 或 `Replaced`（或 `已取代`／`被取代`；不分大小写，且须在词边界，所以 `Superseded（DevAP 已退场）` 算、`supersededness` 不算；`Deprecated` **不在**列表内，因为废弃的文档不一定有后继者）开头，但**没有任何文档在 front matter 声明 `supersedes: <它的 id>`**。比对的是“声明”而不是图上的边：规格与规格之间没有 `SUPERSEDES` 边（Spec → Spec 一律是 `RELATES`），若比对边，每一份作废的规格都会被报。任何文档的声明都算，决策与规格相同。写在 `related`、`depends_on` 或正文里的提及不是声明。
- **`live-cites-superseded`。** 状态读得到、且不是已取代的文档，把某个决策当作依据引用（Spec 指向 Decision 的 `IMPACTS` 边，或 Decision 的 `DECISION_RELATES` 边；边就是 `egr index --docs` 会为该引用建的那条），而该决策已被取代：被扫描的文档中有人为它声明了 `supersedes`（`SUPERSEDES` 边），或它自己的状态就写已取代。决策自己用 `supersedes:` 取代另一个决策是“取代”，不算“引用”。没有任何被扫描文档定义的决策（只被引用）读不到状态，只在有人声明取代它时才算已取代。
- **读不到的状态不算通过。** front matter 与开头区段都没有状态、或写 `unknown` 的文档，两边都不判，计入 `无法判定 (cannot determine)`（`--json` 的 `undeterminable`，附文件清单），**只要有任何一份，结果就绝不是 `clean`**。文件夹里没有任何文档能解析出规格／决策 id（空文件夹，或只有 README）也是 `undetermined`，并打印分母：零份文档零个发现不是结论。
- **`--json`。** `{ status: "findings" | "undetermined" | "clean", undeterminedReason?（只要答案不完整就会有，不论有没有发现）, scanned: { documents, named, unnamed, setAside }, supersededStatuses, findings: [{ rule, file, id, status, statusSource, reason, cites?, edge?, supersededBecause? }], counts, undeterminable: { count, files } }`。`file` 相对于 `<dir>`。
- **退出码**，与 `cochange` 对齐：每份文档都判得出时为 `0`，不论有没有发现（只报告、不拦）；有文档判不出状态、或根本没有规格／决策文档时为 `1`，**stdout 打印完整报告、stderr 打印 `egr: lint: 无法判定 (cannot determine) — <原因>`**，不论有没有发现（有发现又有判不出的文档，也是 `1`，两者都打印）；跑不起来（没给 `<dir>`、`<dir>` 不是目录、文件读不了）为 `1` 且**没有报告**。单单“找到东西”永远不是失败的退出码。想让发现使构建失败的仓库，自己检查 `--json` 的 `.status`。

### `gc [--dry-run]`

回收已不存在分支的 per-branch 图谱。检查 `<git-common-dir>/engram/`；当没有任何现存
本地分支对应到 `<name>` 时，`<name>.db` 即为孤儿。`--dry-run` 只列不删。非 git repo 时为 no-op。

```bash
egr gc --dry-run
egr gc
```

### `doctor`

这份安装在这台机器上实际能做什么——当某个语言没有出现在你的图谱里时，第一个该运行的命令。

```bash
egr doctor
egr doctor --json
```

报告 egr／Node 版本与平台、图数据库路径、每个语言的原生模块是否加载成功（失败则附原因）、
这个平台有哪些原生依赖必须从源码编译、**这台机器上**是否有命令需要联网，以及 MCP 的注册命令。

**`problems`。** 语言表之后，`egr doctor` 会列出需要处理的事，每个语言一条：一种是这台机器没装该语言的语法（`language-unavailable`：索引时会跳过它的文件，图谱里没有这些文件），另一种是语法现在装好了、但图谱是在没有它的情况下建立的，所以图谱仍缺那些文件（`graph-needs-reindex`：再运行一次 `egr index <dir>`）。每一条都说明是什么情况与该运行什么（`fix`：安装 Python 3、make 与 C++ 编译器，然后重新安装 engramgraph）；图谱的 parse manifest 知道有多少文件被漏掉时，也会一并说出来（`filesNotInGraph`）。同一份清单是 `doctor --json` 与 MCP `doctor` 工具里的 `problems`，没有事要处理时是空的。**有 problems 时 `doctor` 仍以 0 退出**：它报告的是安装状况，脚本与 MCP 工具都依赖这一点，所以要看 `problems`，不要看退出码。在没有编译器的 Linux ARM64 上，九个语法包（`bash`、`c-sharp`、`cpp`、`go`、`java`、`javascript`、`python`、`ruby`、`typescript`）没有装，会出现在这里；Dart 在除了 `linux-x64` 以外的每个平台、没有 C/C++ 编译器时也一样：有 Python 3、`make` 与 C++ 编译器时，npm 会构建出 Dart 语法，它就可用。用旧规则连接调用的图也会列出来（`graph-older-call-rules`，目录写在 `roots`，没有语言字段）：0.19 或更早的 egr 建的、含有 TypeScript、JavaScript、Python 或一种以上语言的图。在你重跑 `egr index <dir>` 之前，它的调用可能连到同名但不可能是它的函数（别的类的方法、别的文件自用的函数、别种语言的函数）。每个会打开这张图的命令也会在 stderr 说同一件事（`[egr] warning: this graph was indexed by an older egr`），并附上要运行的命令。 在 Windows 上，数据库从当前文件夹算起的路径仍含 ASCII 以外的字符时，也会列出（`graph-path-non-ascii`，没有语言字段；见[图数据库位置](#图数据库位置)）。

联网那一行是看磁盘上实际有什么算出来的，不是一份固定清单。`god-nodes`、`communities`
需要 ryugraph 的 ALGO 扩展；它通常放在 `npm install` 随 `engramgraph` 一起装进来的 `ryugraph` 包里
（`extensions/<platform>-<arch>/libalgo.ryu_extension`），按路径加载，不下载。`doctor --json` 带有
`algo.source`（`bundled-package`｜`user-cache`｜`download`｜`undetermined`）、
`networkStatus`（`none`｜`needed`｜`undetermined`）与 `networkCommands`（除非需要下载，否则为空）。
判不出来的平台它会明说，不会猜。

它不会打开图谱，所以在图谱缺失或无法读取时仍然答得出来——而那正是人们会运行它的时候。

> **为什么这是一条命令而不是安装期消息。** 它本来是，而且到不了任何人：npm 默认隐藏
> lifecycle script 的输出，npm ≥ 11 更直接把这些脚本挡在批准提示之后，因此那条提示在
> 真实的 `npm install -g` 上出现了 0 次。**你亲手输入的命令，包管理器压不掉。**

### `serve [--port 3000]`

在图数据库上运行 REST server（Hono）。路由挂载于 `/graph/*` 加上 `GET /health`。
长时间运行——自行管理生命周期。路由接口见 [API.md](./API.md)。`serve` 以写入模式持有图库（`POST /graph/ingest` 会改置信度），运行期间其他写入者会被拒绝；收到 Ctrl-C 或 SIGTERM 时，会先把预写日志（WAL）并入 `graph.db`，再以 0 退出。

```bash
egr serve --port 3000
```

### `mcp`

以 stdio 运行 MCP server 供编程助手使用，与 `egr-mcp` bin 相同。长时间运行。
助手配置见 [MCP.md](./MCP.md)。

```bash
egr mcp
```

## 分支 / 项目隔离

默认所有命令共用同一个 `./.engram/graph.db`。由于 `.engram/` 被 gitignore 且待在工作树，
**`git checkout` 不会换掉它**——不同分支共用同一张图。三种隔离方式：

1. **`--isolation git-branch`**（或在 shell 设一次 `ENGRAM_ISOLATION=git-branch`）：每个分支
   各自 `<git-common-dir>/engram/<branch>.db`，切分支后仍在、不污染工作树。分支名会加 hash
   后缀消毒，故 `feature/x` 与 `feature-x` 永不冲突。用 `egr gc` 回收已删分支的图。
2. **`--graph <name>`**：显式、与 git 无关的项目图——适合 detached HEAD 或分支命名随意时。
3. **`git worktree`**：每个分支各自 checkout 到独立目录，天然各有 `./.engram/graph.db`——
   零旗标、最干净,当分支对应长期独立项目时最合适。

> **MCP 注意**：MCP server 在启动时绑定一张图的路径（记到 stderr），**不会**跟着之后的
> `git checkout`——要切换需重连/重启 server（或启动时带 `--graph` / `ENGRAM_ISOLATION`）。
> 它在查询之间不握着图，所以 server 运行时 `egr index` 与其他终端命令都能用（见 [MCP.md](./MCP.md)）。

## CI 示例

```bash
export ENGRAM_DB="$PWD/.engram/graph.db"
egr index ./src --docs
# 例如：当高风险符号出现新的调用者时让 job 失败，用 --json 查询等。
egr callers paymentGateway --depth 3 --json > callers.json
```

## 退出码

成功为 `0`；错误为 `1`（消息以 `egr: <message>` 写到 stderr）。错误包括：图被另一个进程锁住，以及
图里没有的输入——符号（`callers`、`callees`）、spec id（`impact`、`implementers`）、节点 id
（`feedback`、`related`）或模块路径（`implemented-by`）。到 0.12.0 为止，其中好几个会打印一行消息然后以 `0`
退出；依赖那个行为的脚本现在必须处理退出码 `1`。退出码 `0` 的 `(none)` 永远表示“它在图里，只是没有结果”。例外（0.20 起）：`类.方法`，以及唯一的相近名称符合 `callers` 一节所列条件的长名称，会回结果并以 `0` 结束；用相近名称回答时，第一行写明是谁。`cochange` 读的是 git 不是图：目录不在 git 工作树内、没有任何提交碰过该文件、或碰过它的提交全被跳过时，以退出码 `1` 与“无法判定 (cannot determine)”结束；它的 `(none)` 表示该文件有可用的历史，而且从来没有别的文件跟它一起改过。`diff-impact` 读的是图与 git：有改动的源代码文件分析不了（建立索引后又被改过、不在图里、已删除、解析失败）时退出码 `1` 并印出完整报告；git 不认得的 ref、目录不在 git 工作树内、图被锁住、或图是在 `Function.end_line` 出现之前写的，则退出码 `1` 且没有报告。`lint` 读的是文档不是图：每份文档都判得出时退出码 `0`，不论有没有发现（只报告、不拦）；有文档没有状态、或找不到任何规格／决策文档（无法判定）时退出码 `1` 并打印完整报告，不论有没有发现；`1` 且没有报告代表它跑不起来。`setup` 在要改的文件不是合法 JSON、或写出的文件读回不合法时退出码为 `1`（此时所有文件都会还原），对 `codex`（尚未提供）一律是 `1`；`hook post-edit` 遇到任何错误都是 `0`，且不输出任何东西。
