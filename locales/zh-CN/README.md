---
source: README.md
source_version: 0.8.0
translation_version: 0.8.0
last_synced: 2026-07-16
status: complete
---

# EngramGraph

> **语言：** [English](../../README.md) · [繁體中文](../zh-TW/README.md) · 简体中文

[![npm](https://img.shields.io/npm/v/engramgraph)](https://www.npmjs.com/package/engramgraph)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](../../LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen.svg)](https://nodejs.org)

> 开源的**代码 + 知识图谱记忆引擎**，结合 CodeGraph 结构化代码理解，
> 以及参照 [SAGE](https://arxiv.org/abs/2605.12061) 自演化图谱记忆设计的
> 置信度反馈层（在人工构建的测试图上，有反馈时排序更准；目前没有自动反馈来源）。

**许可：** MIT · **运行环境：** Node.js ≥ 22 · **图数据库：** [Kuzu](https://kuzudb.github.io/)（嵌入式、Cypher）· **无需 LLM**（确定性）· **可完全离线使用**——`god-nodes`／`communities` 所需的图算法扩展，在 Windows x64、Linux x64、Linux ARM64 与 macOS 上会随包一起安装

EngramGraph 是通用引擎。默认行为（“单一 repo + 通用 markdown”）对任何项目
开箱即用；项目专属行为则通过可插拔的 adapter 提供。SAGE 置信度反馈目前要手动输入：
终端的 `egr feedback`，或可写入（嵌入式）MCP 连接的 `ingest_feedback`——普通只读的
`egr mcp` 不提供这个工具。尚未内置自动信号来源。

## 为什么用图谱？

向量检索（“找出相似的记忆”）与图谱遍历（“找出结构相关的节点”）是互补的。
EngramGraph 补上图谱这一半：

> “我想改 `execute()` → 引擎会遍历：调用者 → 相关 spec → 背后的决策。”

## 安装

```bash
npm install -g engramgraph
```

全局安装会把 `egr` CLI 放上 `PATH`，下方快速上手的命令才能在任何目录运行。或不做全局安装、直接运行 CLI：

```bash
npx engramgraph index ./src
```

`npm install` 会打印几行关于 `tree-sitter` 的 `npm warn ERESOLVE overriding peer dependency`（有些语法包把较旧的 `tree-sitter` 列为 peer）；这是预期中的、无害的，因为 npm 装的是 `engramgraph` 锁定的那一个 `tree-sitter`，而 `egr` 用到的每个语法都能用它加载（`egr doctor` 会列出）。

### 接上你的 coding assistant（MCP）

`egr` 同时附带 MCP server，让助手可以查询图谱——也可以更新它——不必你手动运行任何东西。**它不会自动注册**，而且是刻意的：一个软件包若在 `npm install` 期间把自己写进你助手的工具配置，等于未经询问就自行获得了工具访问权。

Claude Code 只需一条命令：

```bash
claude mcp add egr -- npx -y -p engramgraph egr-mcp
```

一步完成（连同改文件 hook 与 `CLAUDE.md` 区块）：`egr setup claude-code`（`egr setup claude-code --remove` 可全部还原；细节见 [docs/CLI.md](./docs/CLI.md)）。

确认它真的生效——安装本身不是证据，这个才是：

```bash
claude mcp list   # egr … ✓ Connected
```

若希望整个团队都能拿到，改用 `--scope project`：它会写出一份可以进版本控制的 `.mcp.json`，每个人首次使用时被提示批准一次。**配置内容要保持可移植**——把某台机器的 Node 绝对路径写死，正是一份进了版本控制的 `.mcp.json` 在别人电脑上静静失效的常见原因。`ENGRAM_DB` 默认是 `./.engram/graph.db`，通常可以整个省略。

Codex／Cursor／Windsurf、13 个工具的完整清单与示例流程：**[docs/MCP.md](./docs/MCP.md)**。

> **建索引是终端的工作，不是助手的工作。** stdio server 是只读的，所以不提供会写入的工具——`index_code`、`index_docs`、`ingest_feedback`（见下方“MCP”）。请用 `egr index ./src`（加 `--docs` 索引规格与决策）建索引；它在 server 运行期间也能跑，server 下一次查询就看得到结果。

### 原生依赖与平台支持

EngramGraph 有**两个**互相独立的原生依赖，而它们的失败方式不同。分清楚你撞到的是哪一个，就知道是整个安装坏了、还是只少了一种语言：

| | 软件包 | 是否必需 | 该平台没有预构建二进制文件时 |
|---|---|---|---|
| **图数据库** | [`ryugraph`](https://github.com/predictable-labs/ryugraph) | **是** | 通过 `cmake-js` 从源码编译。编不出来就完全没有可用的 `egr`。 |
| **语言语法** | `tree-sitter` ＋ 15 个语法软件包 | 逐语言而定 | 通过 `node-gyp` 从源码编译。编不出来**只影响该语言**——`egr` 照样安装、照样索引其他语言。 |

截至 `engramgraph@0.18.0` 的预构建二进制文件覆盖情况：

| 平台 | 图数据库 | 语言语法 | 你会得到什么 |
|------|---------|---------|-------------|
| Linux x64，glibc ≥ 2.38（Ubuntu 24.04+、Debian 13+）| ✅ 已预构建 | ✅ 16 个全部已预构建 | 全部功能，完全不需要编译器 |
| macOS ARM64（Apple Silicon）| ✅ 已预构建 | ⚠️ Dart 需编译 | 有 C/C++ 工具链就是全部；没有的话是**除 Dart 以外**的所有语言 |
| macOS x64（Intel）| ✅ 已预构建 | ⚠️ Dart 需编译 | 同上 |
| Windows x64 | ✅ 已预构建 | ⚠️ Dart 需编译 | 同上——但请看 [Windows](#windows启用-dart-语法)，那里有两个让这件事比听起来难的陷阱 |
| Windows ARM64 | ❌ **无预构建** | ⚠️ Dart 需编译 | 连图数据库都需要工具链；未经测试 |
| Linux ARM64，glibc ≥ 2.38（Ubuntu 24.04+、Debian 13+）| ✅ 已预构建（0.17 起）| ⚠️ Dart 与另外 9 个需编译 | **没有编译器也装得上，但少十一种语言**（TypeScript、TSX、JavaScript、Python、Go、Java、C#、C++、Ruby、Bash、Dart，来自十个语法包，因为 TypeScript 与 TSX 共用一个；`egr doctor` 按语言计数，并把 C++ 打印成 `C / C++`）：`egr index` 与 `egr doctor` 会点名缺哪些（见[下方](#linux-arm64-缺少的语言)）。在 `npm install` **之前**先装好 Python 3、`make` 与 C++ 编译器，全部语言都能用。Rust、**C**（不是 C++：缺的是 C++）、PHP、Swift、Kotlin 有没有编译器都能用。已在 Debian 13 的 `linux/arm64` 容器实测：安装、`index`、`callers`、`doctor`，以及屏蔽下载站后的 `god-nodes`、`communities` |
| Linux x64 或 ARM64，glibc < 2.38（Ubuntu 22.04 LTS 为 2.35、Debian 12“bookworm”为 2.36）| ❌ **上游有问题** | x64：✅ 16 个全部已预构建；ARM64：同上一行 | `ryugraph` 的二进制文件需要 glibc **2.38 或更新**（实测：其 Linux x64 与 arm64 二进制文件中最高的 `GLIBC_` 符号版本都是 `GLIBC_2.38`；Debian 12 的 `linux/arm64` 容器加载不了 arm64 那个），比这些仍常见的 LTS 发行版更新。用 `ldd --version` 检查你的版本 |

**Linux x64 是唯一每种语言都不需要编译器就能安装的平台。** 其他每个平台上，`npm install` 至少会尝试编译 Dart 语法，因为 [`@vokturz/tree-sitter-dart`](https://www.npmjs.com/package/@vokturz/tree-sitter-dart) 只发布 `linux-x64` 的预构建二进制文件；在 Linux ARM64 上还会多尝试九个（见下方）。这些语法都是**可选依赖（optional dependency）**：编译失败时 npm 会继续、安装会成功，而 `egr` 会在你索引时告诉你哪个语言不可用。npm 默认不显示安装脚本的输出，所以普通的 `npm install` 过程中看不到提示（`preinstall` 脚本有打印，加 `npm install --foreground-scripts`、在 CI 日志里或设置 `npm_config_foreground_scripts=true` 时才看得到）。看得到的地方：`egr doctor` 会把每个缺少的语言列在 `problems:` 下，`egr index` 则会为项目里有文件的每个缺少语言打印一行 `skipped:`。

> **为什么偏偏是 Dart。** 本项目其他每个语法都提供六种平台/架构的二进制文件（Linux ARM64 那份常常是错的，见下一节）。Dart 是例外，因为它是 npm 上唯一与本项目锁定的 `tree-sitter` 核心 ABI 兼容的 Dart 语法——另外两个**确实**提供完整预构建文件的候选，加载时正常，接着在 `Parser.setLanguage` 里抛错。四个候选的比较记录在 `src/code-graph/grammars.d.ts`。这是一个已知不理想的取舍，之所以保留是因为其他选项更糟；若日后出现维护更好的软件包，值得重新评估。


#### Linux ARM64 缺少的语言

有 9 个语法包把 x86-64 的文件命名成 `linux-arm64` 发布：`bash`、`c-sharp`、`cpp`、`go`、`java`、`javascript`、`python`、`ruby`、`typescript`（2026-12-17 读取 egr 锁定版本的 ELF 文件头；`rust` 在 0.23.3 之前也一样，egr 从 0.18 起锁定 0.23.3）。这种文件加载不了，npm 会尝试从源码编译，需要 Python 3、`make` 与 C++ 编译器。

**从 0.18 起，这九个是可选依赖。** 没有编译工具时，npm 会把它们留在外面，`npm install` 仍然成功（实测：在没有编译器的 `linux/arm64` `node:22-trixie-slim` 容器里退出码为 0），egr 用剩下的语言照常工作：Rust、C、PHP、Swift、Kotlin。对缺少的语言它不会沉默：

- `egr index` 结尾会对项目里**有文件**的每个缺少的语言打印 `skipped: N TypeScript file(s) — … these files are NOT in the graph …`，并说明要装什么。项目里一个文件都没有的语言不会被提到。退出码（0）与 `--json` 输出格式不变。
- `egr doctor` 把每个缺少的语言列在 `problems:` 下并附修法。它仍然以 0 退出，请读那份清单。
- `egr blindspots` 会说明少了什么，而不是“全部解析干净”；答案落在被跳过的文件旁边的查询，会说 `possibly incomplete`（MCP 是 `indexHealth.possiblyIncomplete`）。

要补上这些语言：装好 Python 3、`make` 与 C++ 编译器，重新安装 `engramgraph`，再运行一次 `egr index <dir>`。在 `node:22-trixie-slim` 上要先执行 `apt-get update && apt-get install -y python3 make g++`（完整的 `node:22-trixie` 镜像已经有）。实测：先装好这些包再安装，`egr doctor` 报告 16 种语言全部可用，安装约一分钟。

上表的 Linux ARM64 那一行会影响 **Apple Silicon Mac 上的 Docker Desktop**（默认使用 `linux/arm64`）与
**AWS Graviton／其他 ARM64 Linux 主机**。在 ryugraph `25.9.1-asiaostrich.3`（engramgraph 自 0.17 起依赖的版本）之前，
arm64 引擎其实是用 arm64 文件名发布的 x86-64 二进制文件（[predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48)），
`egr` 在那里会失败；`.3` 改为发布真正的 aarch64 版本，在原生 arm64 runner 上构建。如果你仍看到
`built for x86-64, but this machine runs arm64`，说明你安装的 ryugraph 较旧：请升级 `engramgraph`。
强制 `--platform linux/amd64` 也能绕过旧的缺陷（代价是模拟运行）。无论哪种架构，镜像的 glibc 都必须是 2.38 或更新：
默认的 `node:22` 镜像是 Debian 12（glibc 2.36），在那里会遇到下方的 glibc 错误，所以请用 `node:22-trixie`
（实测：`docker run --platform linux/arm64 node:22-trixie` 能安装包、加载引擎，并让 `index`、`callers`、`doctor` 正常工作）。

另外请注意：npm ≥ 11 默认会把原生安装脚本（包括 `ryugraph` 的）挡在批准提示之后。如果 `npm install`
打印出 `npm warn allow-scripts`，请执行 `npm approve-scripts --all` 后重新安装——否则原生二进制文件永远不会被复制到位。

> **上表这些行是怎么查证的。** `ryugraph` 的部分来自 2026-07-10 的直接调查；Windows x64 那一行来自 2026-08-04 在一台 Windows 11 上的实际安装；语法覆盖范围来自实际读取已发布软件包所带的 `prebuilds/` 目录，并由 `test/language-support.test.ts` 在每次测试运行时重新断言。本表先前的版本引用 [`release-compat-check.yml`](../../.github/workflows/release-compat-check.yml) 作为自动化发布关卡——**那个引证是错的**：该 workflow 与发布 job 赛跑，在软件包上架 npm 之前就放弃，因此它的矩阵一次都没有执行过，没有任何一次发布真的通过该关卡验证。修复该关卡另案追踪；在它真的会运行之前，请把本表当成人工核查的结果，因为它就是。

#### Windows：启用 Dart 语法

在 Windows 上安装 C++ 工具链有两个陷阱，而它们会产生**同一句**错误信息 `gyp ERR! find VS - missing any VC++ toolset`：

1. **`node-gyp` 11.x 不认识 Visual Studio 2026（v18）**——而 11.x 正是 npm 11 内置的版本，所以这是常见情况。它的 Visual Studio 查找器把版本 15/16/17 硬编码对应到 2017/2019/2022，其余一律丢弃，因此会把一台装了完整 VS 2026 MSVC 的机器报告成 `unknown version "undefined"`。在该版本上 `VCINSTALLDIR` 与 `msvs_version` 都绕不过去。有两条出路：**把 C++ 工作负载装进 Build Tools 2022**（不受 node-gyp 版本影响），或**升级 node-gyp**——12.x 认识 VS 2026（CI 实测：它会打印 `checking VS2026 (18.8.x)` 并把 `2026` 列为有效的 `msvs_version`）。支持是在 11.x→12.x 的哪一版落地的尚未查证；用 `npx node-gyp --version` 确认你自己的版本。
2. **加入 `VCTools` 工作负载并不会装上编译器。** 在该工作负载底下，`Microsoft.VisualStudio.Component.VC.Tools.x86.x64` 是 *Recommended* 而非 *Required*——所以一台机器可以报告「有 Visual Studio C++ 核心功能」却根本没有编译器。请明确勾选它（以及一个 Windows SDK）。

用 Visual Studio Installer：选 **Visual Studio Build Tools 2022** → 修改 → 勾选**使用 C++ 的桌面开发** → 确认右侧的 **MSVC v143 … 生成工具**与 **Windows 11 SDK** 有被勾上。或在提升权限的 shell 执行（且不要在 installer 自己的目录下执行）：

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

**验收要看 `node-gyp` 打印什么，不是看安装程序的 exit code。** 安装程序返回 0 不代表编译器装上了——那正是陷阱 2 会造成的状态。重跑一次安装，找这一行：

```
gyp verb find VS - found VC++ toolset: v143
```

它出现就是通过，它缺席就是失败，无论成因是哪一个陷阱。

**为什么 macOS Intel 没有纳入自动化发布关卡。**（这一段讲的是该关卡的*设计*；至于该关卡根本没在运行，见上方的查证说明。）排除 Intel Mac 不是疏漏，是刻意的决定，有两个独立事实指向同一个方向：

- **GitHub 自家的 Intel Mac（`macos-13`）托管 runner 目前有严重的排队容量限制。** 2026-07-10 的一次实测运行在
  `queued` 状态卡了约 50 分钟都没开始运行。GitHub Actions 的 `timeout-minutes` 无法限制这种情况——它只在
  job 真正开始执行后才开始计时，排队期间不算——所以没有可靠的方式能限制一次发布卡在等待这个 runner 上的时长。
- **Apple 自家的支持生命周期正在收尾。** macOS 26「Tahoe」是最后一个支持 Intel Mac 的主要版本；
  macOS 27「Golden Gate」（预计 2026 年 9 月）会完全移除 Intel 支持，macOS 26 大约只到 2029 年前后还有
  纯安全更新。Intel Mac 在 Apple 与 GitHub 两边都是正在淡出的平台。

既然如此，让每次发布都卡在一个可能永远排不到、而且是正在淡出平台的 runner 上，并不合理。改为让
[`release-compat-check.yml`](../../.github/workflows/release-compat-check.yml) 里的 `macos-x64-intel-manual`
以**尽力而为、非阻断**的方式运行 Intel Mac 验证：可通过 `workflow_dispatch` 手动触发、`continue-on-error: true`
所以永远不会让发布失败，也不挂在 `release: published` 触发条件上，确保真正的发布不会被它卡住。如果你特别
需要确认 Intel Mac 支持情况，可手动触发该 job 查看结果——但发布流程本身不依赖它。

#### macOS：启用 Dart 语法

Dart 编译若在**链接**步骤失败、信息是
`ld: tapi error: malformed file … libSystem.B.tbd: unknown architecture arm64e…`，
语法本身没问题，是工具链新旧混用：`xcode-select` 指向较旧的 Xcode，它的 `ld` 读不懂
Command Line Tools 装的新版 SDK。用 Command Line Tools 的工具链跑一次安装即可：

```bash
DEVELOPER_DIR=/Library/Developer/CommandLineTools npm install -g engramgraph
```

这只影响这一条命令，不改系统设置。要永久生效可执行
`sudo xcode-select -s /Library/Developer/CommandLineTools`（或更新 Xcode 让 `ld` 跟上 SDK）。
2026-11-30 于 macOS 27.2（Apple Silicon）实测：不加前缀链接失败；加了 Dart 语法能编译并加载。

### 疑难排解：容易误导人的原生二进制文件错误

Linux 上的原生二进制文件加载失败，会通过 Node 的 `dlopen` 呈现，其错误文本不一定能反映真正的原因：

| 你看到的错误 | 通常代表的含义 |
|------|------|
| `ryujs.node: cannot open shared object file: No such file or directory`（用 `ls` 检查文件*确实存在*）| CPU 架构不对——该路径上的二进制文件是给另一个平台/架构用的。自 0.17 起 egr 会读该二进制文件的 ELF 头，若它是为另一种架构构建的，就打印出 `egr: could not load the graph database engine …`，后接 `the engine's binary (ryujs.node) is built for x86-64, but this machine runs arm64`。在 Linux ARM64 上，这是旧的上游打包错误（ryugraph `25.9.1-asiaostrich.3` 之前，见上方矩阵下的说明）：请升级 `engramgraph`，或改用 x86-64 运行（见上方绕过办法）|
| `.../libc.so.6: version 'GLIBC_2.38' not found` | 你的发行版 glibc 版本比预构建二进制文件要求的旧：需要 **2.38 或更新**（见上方矩阵；`ldd --version` 可查你的版本）。自 0.17 起 egr 会把它打印成 `egr: could not load the graph database engine …`，后接 `This usually means the system's glibc is too old …`；`egr --help` / `--version` 仍可使用 |
| `npm warn allow-scripts ... not yet covered by allowScripts` | npm ≥ 11 挡下了复制原生二进制文件的安装脚本——执行 `npm approve-scripts --all` 后重新安装/重建 |
| `gyp ERR! find VS - missing any VC++ toolset`（Windows）| 没有可用的 MSVC 编译器。两种不同成因会产生这一模一样的行——见 [Windows：启用 Dart 语法](#windows启用-dart-语法)。注意这**不是致命错误**：它只让你失去 Dart |
| `gyp ERR! find VS unknown version "undefined" found at ...\18\BuildTools` | **node-gyp 11.x** 不认识 Visual Studio 2026。请改把 C++ 工作负载装进 **Build Tools 2022**，或把 node-gyp 升到 12.x |
| Windows/macOS 上一整屏 `node-gyp` 输出、最后是 `npm error code 1` | Dart 语法编译失败。没有 C/C++ 工具链时这是预期结果，而且可以承受——其他语言全部照常运行 |
| 索引时出现 `<语言> support is not enabled in this installation`（例如 `Dart`，或没有编译器的 Linux ARM64 上的 `TypeScript`）| 同一件事的另一端。`egr` 是正常的，只是这台机器没有安装那个语言的语法，那些文件不在图里。`egr doctor` 会把它列在 `problems:` 并附修法 |
| `... the installed ryugraph has no ALGO extension at extensions/<platform>-<arch>/libalgo.ryu_extension ... fell back to downloading` | `god-nodes`、`communities` 需要 ryugraph 的 ALGO 扩展。它放在 `ryugraph` 包里，每个平台一个文件，在 `extensions/<platform>-<arch>/`，所以一般安装不需联网。出现这条消息代表装到的 `ryugraph` 比 `25.9.1-asiaostrich.4` 旧、没有那个文件——最常见的原因是公司内部 npm 镜像提供的是旧版本。请让镜像提供 `@asiaostrich/ryugraph@25.9.1-asiaostrich.4` 或更新的版本，再重新安装 `engramgraph`。只有你的平台没有预构建扩展时，egr 才会从 `extension.ryugraph.io` 下载，失败时会打印离线构建步骤。若写的是 `Could not reach extension.ryugraph.io`，代表该主机 5 秒内没有响应，egr 因此没有尝试下载（那会多等约 75 秒）；同一条消息里有离线构建步骤，而 `~/.ryu` 里已有的扩展会直接使用、不会先问该主机 |

如果你遇到的问题不在上表范围内，请先查看
[predictable-labs/ryugraph 的 issues](https://github.com/predictable-labs/ryugraph/issues)，
再判断是不是 EngramGraph 本身的问题——多数原生加载失败都源自 `ryugraph` 这个依赖包，而非本软件包。

### 依赖包安全警告（`npm audit`、已弃用软件包）

engramgraph 0.13.0 以前，普通的 `npm install` 会打印 `npm warn deprecated tar@6.2.1`，
并报告一个严重、数个高风险的公告。它们全部来自同一条链：内嵌图数据库引擎
`ryugraph@25.9.1` 声明 `cmake-js ^7.3.0`，而所有 cmake-js 7.x 都依赖 `tar ^6`。
cmake-js 8 修好了，但 ryugraph 的版本范围够不到它，而本软件包里的 `overrides`
也传不到你的安装（[predictable-labs/ryugraph#49](https://github.com/predictable-labs/ryugraph/issues/49)）。

engramgraph 现在改为依赖 [`@asiaostrich/ryugraph`](https://github.com/AsiaOstrich/ryugraph/tree/asiaostrich/v25.9.1)：
`ryugraph@25.9.1` 的安全重新打包版——上游自己的 tarball 与引擎二进制文件，一个字节都没改（Linux arm64 那个除外，见下），
只把 `cmake-js` 升到 `^8.0.0`。它以 npm 别名声明
（`"ryugraph": "npm:@asiaostrich/ryugraph@25.9.1-asiaostrich.4"`），所以仍安装在
`node_modules/ryugraph`。有一个引擎文件与上游不同：自 `.3` 起，Linux arm64 的二进制文件是原生构建的 aarch64 版本，
而不是上游那个用该文件名发布的 x86-64 文件（[predictable-labs/ryugraph#48](https://github.com/predictable-labs/ryugraph/issues/48)）。用户安装后不再带有 tar／cmake-js 的公告；发版闸门
（`npm run audit:ship`）会把打包好的 tarball 装进空目录来检查这一点，
`security/accepted-advisories.json` 也不再接受它们。上游发布修正版本范围的版本后，
engramgraph 就改回上游的 `ryugraph`。

如果你曾为了 engramgraph 在自己的项目加上旧的绕道（`"overrides": { "cmake-js": "^8.0.0" }`），
现在已不需要。

## 快速上手

```bash
# 1. 将 repo 索引进图谱（代码 + 可选文档）
egr index ./src --docs
#    用 glob 让某些路径不进索引（可重复）：备份、生成的代码、归档
egr index . --docs --exclude ".uds-backup-*" --exclude "docs/archive/**"
#    Windows Git Bash 会把开头的 "/" 改成 C:/Program Files/Git/——--exclude "/logs/" 请在命令前加
#    MSYS_NO_PATHCONV=1（或写成 "//logs/"）
#    大型 repo、常要重新索引？--incremental 只重新解析自上次索引后内容有变的文件
#    （全量索引也算，加 --scip 的除外），结束时的图谱
#    与 --clean 全量重建相同（没有状态、或 egr/grammar 版本变了，会全量索引并说明原因）。
#    全量 `egr index` 会移除上次索引后已被删除的文件的节点，以及仍存在的文件里不再有的函数、类与
#    调用／导入／implements 边。--scip 叠加写入的节点与边会保留，只有 --clean 清得掉
#    （见 docs/CLI.md 的 `--incremental`）
egr index ./src --incremental

# 2.“改这个函数会牵动什么？”
egr callers myFunction --depth 2

# 3.“这个 spec 背后有哪些决策？”
egr impact SPEC-001

# 4.“以前通常还会跟这个文件一起改哪些文件？”（读 git，不读图）
egr cochange src/model.ts --limit 5

# 5.“有没有文档写着 Superseded、却没有任何文档声明谁取代了它，或仍引用已被取代的决策？”
#    （读文档，不读图；单有发现不算失败）
egr lint docs/

# 6.“编辑的时候让图谱保持最新。”先补齐一次，之后每次源代码文件有变动就重跑增量索引；
#    两次之间，回答会说“index is behind”
egr watch .

# 7.“不用开口问，就让助手看到谁调用谁。”按图谱在每个函数上方写一段注释块，
#    也能逐字节去掉（需要最新的图谱；见 docs/CLI.md 的 `anchor`）
egr anchor src/ && egr anchor --strip src/

# 8. “哪些页面加载了这个脚本或样式表？”（读磁盘上的页面，不读图谱）
egr page-refs js/x.js
```

图数据库位于 `ENGRAM_DB`（默认 `./.engram/graph.db`）。
完整命令参考：**[docs/CLI.md](./docs/CLI.md)**。

### 嵌入式使用（同进程、零 HTTP）

> **库用途**（下方 Embedded / REST）需要的是本地依赖，而非全局 CLI——请用
> `npm install engramgraph`（不加 `-g`）安装，`import ... from "engramgraph"` 才能解析。

```ts
import { EmbeddedClient } from "engramgraph";

const client = new EmbeddedClient();   // 默认 SingleRepoIsolation
await client.init();                   // 打开 graph.db 并确保 schema 存在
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

或直接 `egr serve --port 3000`。API 参考：**[docs/API.md](./docs/API.md)**。

## 三种模式

| 模式 | 入口 | 使用场景 |
|------|------|----------|
| **嵌入式（Embedded）** | `EmbeddedClient` | 同进程、零 HTTP 开销（如同进程集成）|
| **REST** | `createServer()`（Hono）/ `egr serve` | 独立图谱服务；路由在 `/graph/*` 下 |
| **MCP** | `egr-mcp`（stdio）/ `egr mcp` | 编程助手即插即用（Claude Code、Codex、Cursor……）|

## MCP — 在编程助手中使用 EngramGraph

EngramGraph 内置一个 MCP server（stdio），让任何支持 MCP 的助手都能把它当成代码 + 知识图谱使用。
无 LLM、确定性、**免 Docker**。共有 16 个工具，分两组，而且**stdio server（`egr-mcp`、`egr mcp`）是只读的，
只列出会读取的 13 个**——图谱查询（`call_chain`、`impact_analysis`、`implementers`、`implemented_specs`，以及 `explore`：
输入「它怎么转发请求」这类白话问题，一次返回匹配的符号、调用路径、源代码，以及改了它们会影响谁（调用者与测试）；还没有符号名称时，先于 grep 调用它）、
诊断（`blindspots`、`signatures`、`doctor`）、一个 Markdown 引用查核员（`refs_check`，DEC-115，见下），
一个找出“一起改过的文件”的 git 历史查询（`cochange`，XSPEC-514——它读 git，不读图），
以及一个文档一致性检查（`lint`，DEC-140——它读 Markdown，不读图）。
另有 `related`：按节点 id 排出与它最有关的节点，只读不写；`page_refs` 查哪些页面（`.aspx`、`.cshtml`、`.html`……）引用某个脚本或样式表。其余 3 个会写入图——`index_code`、`index_docs`、`ingest_feedback`——所以 stdio 的
`tools/list` 不含它们，server 的 `instructions` 会写明各自对应的终端命令：`egr index <dir>`、
`egr index <dir> --docs`、`egr feedback <type> <node-id>`。它们只存在于以可写入连接创建的 server
（嵌入式使用 `createMcpServer(conn)`）。每个工具都声明了 MCP 标注（`readOnlyHint`／`destructiveHint`／
`idempotentHint`／`openWorldHint`），让客户端知道它即将执行的是什么。每个 server 的 `instructions` 也会写明“哪种问题先用哪个工具”（“X 怎么运作”用 `explore`、
“谁调用它”用 `call_chain`，依此类推）；`explore` 默认不列出测试代码（需要时在 MCP 传 `includeTests`、在 CLI 用 `--include-tests`），并把过于泛用的名称与构建配置文件排在后面。
从 0.17 起，`explore` 默认会要求 Claude Code 从第一轮就加载它，而不是需要时才加载（`_meta` 的 `anthropic/alwaysLoad`）：
延后加载时，在一个项目上 8 次里有 0 次调用它；从第一轮加载时，8 次全部调用。样本是一个项目、两题、一种模型与一个 Claude Code 版本，
只证明助手看得到 `explore` 时会用它，不证明答案更好。在第二个项目（gin，两道较简单的题）上，不论预先加载或延后加载都是 0 次调用：助手读文件就能答时，预先加载不会让它去用 `explore`。代价是它的定义（约 3,200 字符）会出现在每次对话里，且每次作答比延后加载多 0.10 美元（约 16%）与 0.02 美元（约 5%）；
设置 `ENGRAM_MCP_ALWAYS_LOAD=none` 可以关掉（证据、限制与关掉的代价见 **[docs/MCP.md](./docs/MCP.md)**）。

```bash
# Claude Code，使用已安装的包：
claude mcp add egr -- npx -y -p engramgraph egr-mcp
```

一步完成（连同改文件 hook 与 `CLAUDE.md` 区块）：`egr setup claude-code`（`egr setup claude-code --remove` 可全部还原；细节见 [docs/CLI.md](./docs/CLI.md)）。

server 只在查询进行的期间握着图，不是编辑器开多久就握多久——所以 `egr index`、`egr feedback`、
`egr god-nodes` 与其他终端命令能和它并行（Windows 也是），下一次查询就看得到它们写的结果。
查询中途碰到写入者时会稍等再说“图正忙”，不会拿一个没能查到的空结果回答。

完整配置（Claude Code / Codex / Cursor / Windsurf）、两种模式各提供哪些工具及其标注、与示例流程：
**[docs/MCP.md](./docs/MCP.md)**。

### 查核记忆笔记里的代码引用是否仍然正确（DEC-115）

AI 的记忆／笔记会用文件路径或符号名称引用代码，而代码搬家时引用不会自动更新。
`egr refs check` 读 Markdown（记忆文件、CLAUDE.md／AGENTS.md、一个笔记目录），
每个引用回报 `present`（仍存在）｜`moved`（附新位置，通过图与 `git` 查出）｜
`missing`（找不到）｜`unresolvable`（信息不足——例如引用的是这个图从未索引过的
另一个 repo；绝不会跟 `missing` 混为一谈）。只读——不会写入图，也不会修改被检查的
文件（见下方[「EngramGraph 不存储什么」](#engramgraph-不存储什么)）。只要有任何引用是
`missing`，命令就以 `1` 结束（报告仍会完整打印），让脚本能据此中止；`unresolvable` 不算失败。

```bash
egr refs check MEMORY.md
```

完整抽取规则与示例：**[docs/CLI.md](./docs/CLI.md)**。

## Core 与 Adapter 边界

| 层级 | 内容 | 对外可用性 |
|------|------|------------|
| **通用 Core** | CodeGraph（tree-sitter → 图谱）、SAGE 演化、Kuzu 抽象、REST/MCP/Embedded 模式、node-sdk | 零项目专属依赖 |
| **可插拔 Adapter（接口）** |（1）知识来源（2）隔离模型（3）SAGE 信号来源 | Core 提供接口；（1）（2）有默认，（3）内置的信号来源是不产生事件的占位实现 |

### 三个 adapter

1. **知识来源** — `KnowledgeSource → { nodes, edges }`。
   默认：`MarkdownKnowledgeSource`，将任何带 front-matter 的 markdown
   （`id` / `title` / `status` + `[[ref]]` 链接）解析为通用 `Doc` 节点。
2. **隔离模型** — `IsolationModel.dbPath(ctx) → string`。
   默认：`SingleRepoIsolation`（单一 `graph.db`，无 org 概念）。
   可选：`OrgProjectIsolation`（`org-{orgId}/project-{projectId}/graph.db`）。
3. **SAGE 信号来源** — `SignalSource → FeedbackEvent[]`。
   `GitHistorySignalSource` 与 `TestExitCodeSignalSource` 是占位实现，不会产生任何事件；
   请自行提供信号来源，或手动输入反馈：终端的 `egr feedback`，或可写入（嵌入式）MCP 连接的
   `ingest_feedback`——普通只读的 `egr mcp` 不提供这个工具。
   同一个来源不能一直把节点往上加：它加的减掉扣的，在每个节点上最多 0.25。
   用 `--source`（MCP 与 REST 是 `source`）写回报者名称；没写名称的回报全部算同一个来源。
   名称不验证，所以挡的是重复回报，不是冒名。

## 图谱 schema

6 个节点表——`Function`、`Class`、`Module`、`Spec`、`Decision`、`Doc`。
9 个关系表——`CALLS`、`IMPORTS`、`DEFINES`、`IMPLEMENTS`、`IMPACTS`、`SUPERSEDES`、
`RELATES`、`DECISION_RELATES`、`REFERENCES`。完整 DDL 与驱动知识导入的 front-matter schema 见 **[docs/API.md](./docs/API.md)**。

## EngramGraph 不存储什么

图是**推导出来的产物**。`rm -rf .engram/graph.db && egr index` 必须能无损重建
它——这就是那条界线。任何「唯一副本只存在于图里」的东西，都不属于这里。

因此 EngramGraph 不存储个人经验、环境或机器状态，也不存储关于人的事实。这里
没有 free-form 备注字段，将来也不会有。那些东西是真实且值得保存的——它们只是
属于你手写的笔记，而 EngramGraph 的定位是与那些笔记**并存**，不是取代它们。

它存储的，是解析器能从你的 repository 重新推导出来的东西：代码结构，以及你的
repository 里已经存在的 spec／decision 文档。

## 状态

这份清单是项目的构建顺序，记的是每个阶段完成当天加了什么，所以里面有些数字是当天的数字；数字后来变了的地方，现在的数字写在括号里。

- [x] **Phase 1** — 骨架（MIT、Node 22、ESM+CJS、tsup、vitest）、Kuzu 抽象 +
      幂等 schema（当时是 6 NODE / 7 REL 表；现在是 6 个节点表与 9 个关系表，见[图谱 schema](#图谱-schema)）、三个 adapter 接口 + 通用默认、Hono
      `GET /health`、`EmbeddedClient`
- [x] **Phase 2** — CodeGraph：tree-sitter 提取/索引、跨文件 `CALLS` 解析、
      作用域限定的函数 id
- [x] **Phase 3** — KnowledgeGraph：front-matter markdown → `Spec` / `Decision`
      + `IMPACTS` / `SUPERSEDES` 边
- [x] **Phase 4** — SAGE 演化层：置信度反馈（`STEP` 0.25、下限 0.1）、
      `topByConfidence`、`rankedImpact`
- [ ] **Phase 4b** — 自动信号来源，以及在真实项目上证明置信度排序胜过简单基准：
      排序的改善已在手工构建、附人工反馈的测试图上验证；两次在真实决策记录历史
      （2026 年 11 月）上的回放，找到的过时事件太少，无法公平检验，因此暂缓
- [x] **Phase 5** — REST 路由（`/graph/call-chain`、`/graph/impact-analysis`、
      `/graph/ingest`）、MCP server（当时 5 个工具；现在 16 个，其中 13 个在 stdio server 上，见 [MCP](#mcp--在编程助手中使用-engramgraph)）、独立 `egr` CLI

## 参与贡献

开发环境配置、build/test/health 循环，以及 kuzu + tree-sitter 销毁注意事项见
**[CONTRIBUTING.md](./CONTRIBUTING.md)**。变更记录于 **[CHANGELOG.md](../../CHANGELOG.md)**。

## 许可

MIT — 见 [LICENSE](../../LICENSE)。

此软件包另外重新分发 SCIP schema（`scip.proto`）与由它生成的代码，两者采用 Apache-2.0 许可；还有两个编进构建产物、采用 MIT 许可的组件：`zod` 与 tsup 的 CommonJS shim。许可全文与声明见 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)，该文件随软件包发布。
