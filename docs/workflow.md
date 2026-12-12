# ListCove 开发工作流

本手册适用于新功能、缺陷修复、重构和发布维护。首次接手可从[项目规格](specs/listcove-spec.md)了解用户目标和约束。续作从本次任务、缺陷记录或最近交接开始。首版路线的进度见[当前任务表](status.md)，缺陷的登记与验证方式见[缺陷台账](bugs.md)。

## 每次实施的最小循环

1. **明确结果。** 核对当前分支和未提交改动，确认这次要改变什么、怎样判断完成。修复缺陷时先确认触发现象和预期行为。属于首版路线时，从[实施指南](implementation/01-implementation-guide.md)查对应包的依赖和退出条件。
2. **复用历史经验。** 按需查阅[相关缺陷及复盘](bugs.md)，评估已知局限与剩余风险，复用适用的预防措施和测试思路。修复缺陷时，记录有复用价值的经验。
3. **完成改动。** 选取一项能从实际入口验证的改动。UI、MCP 和导入涉及同一业务规则时，复用 Rust 核心的实现。
4. **验证并审阅。** 按可能的失败方式选择检查，记录实测环境、结果和覆盖范围，按需说明已知局限、剩余风险及尚未验证的范围。把实现、验证证据及受影响的文档放在一起审阅。
5. **留下结果。** 将结论和证据写回承接这项工作的地方。首版工作包更新任务表原行，已登记缺陷更新缺陷记录，独立小改动可在提交、PR 或本地交付说明中写清结果。需要下次接手时，补上第一步可执行的动作。

## 变更应写在哪里

| 变化 | 持续维护的位置 |
| --- | --- |
| 用户可见的行为、跨层术语、兼容或信任承诺改变 | 在[规格](specs/listcove-spec.md)更新现行约定和受影响的 LC 验收，按需改对应专题。重要改选在规格的[设计变更小节](specs/listcove-spec.md#design-changes)保留日期、原选择、新选择、理由、影响和依据。 |
| 已规划工作的范围、依赖或验收条件改变 | 更新承载该项工作的计划或任务说明。首版路线的工作包定义在实施指南中，执行状态在任务表原行。 |
| 常规代码选择或内部重构 | 在代码、提交或 PR 中写清动机。现有授权范围内的实现选择由执行者处理。需要改变既定承诺时，向维护者说明具体冲突、可选方案和影响。 |
| 已观察到的偏差与修复 | 依据[缺陷台账](bugs.md)判断是否登记。修复影响既有用户数据时，连同数据修复与验证结果一起记录。 |

同一项工作的处理状态由一处维护，其他入口链接到该记录。多人并行时，各自提供验证证据，由整合者在该处汇总。首版路线和缺陷分别由仓库内的任务表、缺陷台账维护，离线时也能接手。GitHub Issues 用于外部报告与讨论，提交和 PR 可提供实现证据。将来更换跟踪工具时，注明迁移日期和新的维护位置。

## 根据风险安排验证

| 本次触及的边界 | 有辨别力的检查 |
| --- | --- |
| 保存与查询投影 | 提交前失败、提交后响应丢失、重启与投影重建。检查调用者收到成功时，对应数据已经持久化。 |
| 共享结构、历史或格式迁移 | 新增共享结构时即构造两个离线分支，检查并发次序、候选和最终状态。变更格式时验证旧样本、离线副本、恢复或停止写入的路径。 |
| 同步、MCP 和数据交换 | 按影响验证配对身份、缺失依赖补齐、断连重连、授权范围、幂等重试、部分导出和备份恢复。业务 JSON 往返和原生历史恢复各自使用相应样本。 |
| UI、提醒与桌面能力 | 实际操作受影响的用户路径。涉及输入、布局或系统接口时，按需检查中文输入法、键盘、窄窗、通知权限与退出/恢复。注明 WSLg、原生桌面或实际安装包环境。 |
| 多个草稿或异步操作 | 从每种焦点和退出方式检查已提交字段、剩余输入、实际命令次数及重启结果。分别在另一窗口首次创建、刷新前后和拖动中途插入写入。失败重试要覆盖版本未变、已选内容仍在及旧回执晚到。 |

具体场景由[项目规格](specs/listcove-spec.md)、[数据契约](implementation/02-data-sync-mcp.md)和[UI 契约](implementation/03-ui-ux.md)定义。选择能证明这次结果的检查即可。改动交互文案或文档路径时，可用实际入口、链接和术语一致性核验。

<a name="development-entry"></a>

## 开发命令与环境

各命令从仓库根执行。项目固定 Node.js 24.23.0、npm 11.21.3、Rust 1.100.1。macOS 26.1 arm64、SDK 26.2 和 Apple CLT 版本见[环境回执](verification/environment.md)。初次构建需要从 npm 与 crates.io 获取依赖。本机复验使用已填充的官方包缓存 `export CARGO_HOME="$PWD/.verify/resolver-cache"` 和 `export CARGO_NET_OFFLINE=true`。新检出可使用默认 Cargo 目录，先联网执行 `cargo fetch --locked`。

| 入口 | 命令 | 验证状态 |
| --- | --- | --- |
| 前端依赖 | `npm ci` | 锁文件为 `package-lock.json` |
| 类型、格式与静态构建 | `npm run check`、`npm run format:check`、`npm run build` | macOS 已通过，产物为 `dist/` |
| 独立 Rust 检查 | `cargo test --locked -p listcove-core -p listcove-host -p listcove-lan` | 实测结果随[当前任务表](status.md)记录 |
| SQLite 运行时版本 | `cargo test --locked -p listcove-core actual_sqlite_version_reopen_and_atomic_receipts -- --nocapture` | 使用真实临时工作区连接，断言 3.54.1 |
| 原生开发窗口 | `npm run tauri -- dev` | 可用[临时工作区](#macos-ui)试用界面。macOS 开发入口及握手见[窗口回执](verification/dev-window.md)。WSLg 另列。 |
| 真实宿主的界面验收 | `cargo build --locked -p listcove-host --example form_driver` 后执行 `npm run test:ui` | 浏览器安装、输入法和五类导出见[界面回执](verification/ui.md) |
| 核心与局域网全项 | `cargo test --locked -p listcove-core -p listcove-host -p listcove-lan -- --include-ignored --test-threads=1 --nocapture` | 包含性能、真实回环 TLS 和实际组播，需可用的 IPv4 网络接口 |
| Rust 格式与静态检查 | `cargo fmt --all -- --check`、`cargo clippy --locked --workspace --all-targets --features custom-protocol -- -D warnings` | 使用项目锁和固定工具链 |
| 安装包构建 | `python3 scripts/platform/build.py --out artifacts/packages` | 产出 fixture 和 candidate；平台与验收结果见[平台脚本](../scripts/platform/README.md) |

<a name="macos-ui"></a>

### 在 macOS 临时工作区试用界面

按上文准备好开发环境后，在仓库根目录、同一个终端执行以下两条命令。整段执行一次就会创建一个空工作区。

```sh
listcove_ui_dir="$(mktemp -d -t listcove-ui)" &&
CARGO_HOME="$PWD/.verify/resolver-cache" \
LISTCOVE_WORKSPACE="$listcove_ui_dir" \
npm run tauri -- dev
```

- `CARGO_HOME` 复用本机已准备好的 Rust 依赖缓存。使用默认 Cargo 缓存时，可省略这一行。`LISTCOVE_WORKSPACE` 指定临时目录，测试任务和附件保存在其中。可用 `printf '%s\n' "$listcove_ui_dir"` 查看路径。
- 测完按 ⌘Q 正常退出。若启动命令仍在运行，可在终端按 Ctrl+C。退出后目录会保留，系统可能定期清理临时文件。
- 要核对重启后数据是否仍在，在同一终端只重跑第二条命令，即从 `CARGO_HOME=` 到 `npm run tauri -- dev` 的三行。已换终端时先将 `listcove_ui_dir` 设为之前记录的目录，避免使用空变量。

### PR 回归验证

PR #1 修订用 macOS 26.1 arm64、Rust 1.100.1、Node 24.23.0、npm 11.21.3 复验。可独立运行下列回归，或使用上表的完整套件。

| 检查 | 命令 |
| --- | --- |
| 显示时区、快速新增、失效筛选、分类并发与栏目动画 | 构建 `form_driver` 后执行 `npm run test:ui -- time-zones revisions navigation`，另见[原生与生产构建实测](verification/receipts/pr1-final-review.json) |
| 完整备份超过 128 MiB、旧包恢复、失败后重试 | `cargo test --locked -p listcove-core --test archive -- --nocapture` |
| 两端离线各添附件后收敛、空设备接收超过 128 MiB 的实际载荷 | `cargo test --locked -p listcove-lan --test workspaces offline_attachment_union_syncs_and_pairs_above_legacy_capacity` |
| 混合版本的双向 TLS、小包与超限提示 | `cargo test --locked -p listcove-lan mixed_version_tls_preserves_v1_frames_and_remote_upgrade_message` |
| MCP 重放后再次授权、批量操作返回对象的范围 | `cargo test --locked -p listcove-host --test contract replay` |
| 快速新增归属及原样运行 AI 页生成的 stdio 配置 | 构建上述 `form_driver` 后运行 `npm run test:ui` |
| 切换清单、保存回执与双窗口规则编辑 | 构建 `form_driver` 后运行 `npm run test:ui`。可通过 `LISTCOVE_CHROMIUM` 指定本机 Chrome Headless Shell 的可执行文件路径。 |
| 长系列续建及部分导入后补齐实例 | `cargo test --locked -p listcove-core --test workspace series` |
| 各读取工具的分页、已保存长备注的输出与传输 | `cargo test --locked -p listcove-host --test contract mcp_` |
| 旧版多代来源、扩展字段、异常警告与作业重试 | `cargo test --locked -p listcove-core -p listcove-host --test exchange` |
| 大批次、坏帧后继续读取及多字节幂等键 | `cargo test --locked -p listcove-host stdio_` 和 `cargo test --locked -p listcove-host --test contract mcp_counts_unicode` |
| macOS 原生窗口写入、MCP 创建含闰秒的任务、只改备注并重启 | 先执行 `npm run build` 并构建 `form_driver`，再运行 `cargo build --locked -p listcove --features custom-protocol --bin listcove --example native_forms` 和 `python3 src-tauri/examples/native_forms.py --receipt .verify/native-window-last.json` |
| 组成员与 JSON 预览、步骤并发冲突、当地时间换算 | `cargo test --locked -p listcove-core --test scoped_exchange --test step_conflicts --test editor_time` |
| 旧版本操作、导入导出、连续编辑与时区切换 | 构建 `form_driver` 后运行 `npm run test:ui -- revisions.spec.mjs exchange.spec.mjs steps.spec.mjs time-zones.spec.mjs`。覆盖条件见[本轮回执](verification/receipts/pr1-review-fixes.json)。 |
| 初始字段、旧事件与首次共享排序 | `cargo test --locked -p listcove-core --test initial_history --test view_version` 和 `cargo test --locked -p listcove-core --lib history::tests` |
| 键盘、组合草稿、交错保存与读取失败 | 构建 `form_driver` 后运行 `npm run test:ui -- editor-drafts view-version read-recovery revisions time-zones exchange`。在 macOS 终端运行 `LISTCOVE_TEST_PRODUCTION=1 npm run test:ui` 会先构建生产资源，再从本机预览服务执行全套用例。[复验回执](verification/receipts/pr1-save-recovery.json) |

只复验闰秒、导入错误、规则及日历旧状态时，构建 `form_driver` 后运行 `npm run test:ui -- --grep '闰秒|预览.*警告|规则|日历维度'`。

[2026-12-10 边界复验回执](verification/receipts/pr1-boundary-fixes.json)记录旧版实物摘要、满批次编码长度、原生时间字段和延迟回读的重启结果。复验界面上下文时，使用同名任务，分别延迟旧数据和新结果，按任务 ID 核对等待中可用的操作和重启后实际修改的对象。

构建两份安装包时，需要本地 Git 对象包含旧版夹具提交 `c2d79009c6a3c2ff9e4cdc51ad568f799503625c`。旧夹具和候选程序各用独立的 Cargo 输出目录。只构建当前安装包可在上述构建命令末尾追加 `--candidate-only`。

安装升级和全新恢复使用 `python3 scripts/platform/install_smoke.py --packages artifacts/packages --driver target/debug/examples/form_driver --receipt artifacts/install.json`。macOS 安装后可执行 `/Applications/ListCove.app/Contents/MacOS/listcove --notification-status` 查询系统当前许可；此命令只读，不触发授权弹窗。

Apple M4、macOS 26.1 现场使用下列命令，初始许可从 `not-determined` 变更为 `authorized` 后，四项系统受理检查通过，退出码为 0。重跑时换用新的回执文件名可保留首轮原件。[四个场景与结构化回执](verification/mac-reminders.md)

```sh
python3 scripts/platform/macos_reminders.py \
  --app artifacts/mac-reminders/Applications/ListCove.app \
  --driver target/debug/examples/form_driver \
  --receipt artifacts/mac-reminders/authorized.json --wait-for-permission 900
```

macOS 已安装版执行 `open /Applications/ListCove.app`。WSLg 在 Ubuntu 发行版内执行 `/usr/bin/listcove`。如需复验 WSLg 窗口，在已安装 DEB 和 xdotool 的发行版运行 `python3 scripts/platform/wslg_smoke.py --binary /usr/bin/listcove --receipt wslg.json`。CI 使用 Windows Server 2025 的 WSL2 与真实 WSLg，另从 Windows 会话观察桌面投影。版本、PID、窗口尺寸和包摘要见[平台验收](verification/platforms.md)。

12 月 8 日的双机实测从仓库专用的 Applications 副本启动。以下为可重复的新工作区入口。在同一终端保留 `pair_workspace`，离线重启时只重跑 `open` 一行即可回到同一份数据库。Windows 的对应启动方式见[双机操作](verification/device-handoff.md)，两端实际字段、历史与确认结果见[物理设备回执](verification/physical-lan.md)。

```sh
pair_workspace=$(mktemp -d -t listcove-pair)
open -n -a "$PWD/artifacts/mac-reminders/Applications/ListCove.app" --env "LISTCOVE_WORKSPACE=$pair_workspace"
```

Windows 使用 MSVC、Windows SDK 和 WebView2。Ubuntu 桌面或 WSLg 需要 WebKitGTK 4.1、GTK 等 Tauri 系统依赖；CI 中的完整安装命令随[平台工作流](../.github/workflows)维护。WSLg 使用发行版内的 Linux 二进制，在 Windows 用户会话已开启 WSLg 且 DISPLAY 可用时启动。对原生能力应分别记录安装包、窗口系统和实收结果。

平台验收按安装、升级、全新恢复和 WSLg 启动分别保留操作系统版本、CPU 架构、应用版本及 [WebView 版本与取证方式](verification/platforms.md#webview-runtime)。无法确认运行时时保留 `unknown`。排查时间差异时还应记录时区、样例时刻和可确认的时区数据版本。

## 仓库维护与发布

现行文档、英文代理入口、依赖锁文件和必要的脱敏回归样本随代码进入 Git。文档版本由 Git 保存，交付 ZIP 留在仓库外。按真实布局忽略构建产物、依赖缓存和应用产生的本机数据库、密钥及日志，保留格式样本与配置所需的 JSON 文件。

使用项目实际采用的 Rust/TypeScript 格式与类型检查配置。新增依赖说明用途、版本及许可。一次提交聚焦一个可审查的行为或修复。提交标题和正文均用英文。标题以动词原形开头，用简短的祈使句具体说明实现、修复或验证的行为，例如 `Preserve task edits when reopening details`。简单改动只写标题。需要背景时，标题后空一行，在正文中说明原因、关键取舍或行为影响；直接涉及工作包时可在正文引用实际编号（例如 `T-002`）。短期分支或 worktree 可支持并行工作，已有更改应完整保留。

交付前读回 PR 正文。PR #1 曾只核对头提交、检查状态和产物，遗漏正文中固定到上一版的文档、CI 和安装包链接。以后将候选提交与正文引用、CI 运行及每份归档来源逐个比对。区分归档摘要和包内文件摘要，历史现场回执注明适用版本。更新后重新读取正文和头提交，若分支有新写入则重新核对。

先把本地可重复执行的核心检查接入 CI，再按平台增加构建、兼容和恢复检查。发布时按本次承诺的功能与平台核对安装、升级、数据迁移和备份恢复，用根 README 和 Release Notes 或 CHANGELOG 给用户可执行的说明。提交、远端合并和实际发布分别据实记录。

## 方法参考

- 仓库入口与按需阅读采用 OpenAI 的工程经验。[Harness engineering](https://openai.com/index/harness-engineering/)
- 架构取舍在相关设计章节说明理由和后果，统一领域语言。[arc42 设计决定](https://docs.arc42.org/section-9/) · [arc42 术语](https://docs.arc42.org/section-12/)
- 将变更拆成可以独立理解、验证和审阅的小步。[Google Engineering Practices](https://google.github.io/eng-practices/review/developer/small-cls.html)
- 外部报告和讨论可以链接到实现与验证记录。[GitHub Issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issues)
