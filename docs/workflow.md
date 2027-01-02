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
| 多个草稿或异步操作 | 按需核对已提交内容、未提交输入和实际生效结果。涉及并发或重试时，参考[相关历史缺陷](bugs.md)及[交错操作与结果核对方法](verification/reliability-decisions.md#复用第二轮的检查方法)，选择有代表性的操作顺序和失败场景。 |

涉及跨入口共享的业务规则、异步回执或工作区切换时，检查还有哪些入口依赖同一判断，能否共用判定逻辑。用户依靠多项信息区分目标时，核对各入口从选定到执行是否使用一致的识别依据，并验证无关变化仍可放行。至少换一个入口或一种事件顺序做独立对照，验证该拦截的操作未生效、合法操作仍可完成，并从实际界面、宿主读回或落盘文件核对最终结果。

如果后续操作依赖本次产生的状态，验收时至少选一个能区分正确状态与错误状态的后续操作，核对实际结果。已有用例覆盖时直接复用，无需给每条测试追加步骤。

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
| 真实宿主的界面验收 | `cargo build --locked -p listcove-host --example form_driver` 后执行 `npm run test:ui` | 可用 `LISTCOVE_CHROMIUM` 指定浏览器可执行文件，见[浏览器准备](verification/ui.md#重现) |
| 生产资源的界面验收 | 构建上述 `form_driver` 后，在 macOS 终端执行 `LISTCOVE_TEST_PRODUCTION=1 npm run test:ui` | 先构建生产资源，再通过本机预览服务执行全套界面测试 |
| 核心与局域网全项 | `cargo test --locked -p listcove-core -p listcove-host -p listcove-lan -- --include-ignored --test-threads=1 --nocapture` | 包含性能、真实回环 TLS 和实际组播，需可用的 IPv4 网络接口 |
| Rust 格式与静态检查 | `cargo fmt --all -- --check`、`cargo clippy --locked --workspace --all-targets --features custom-protocol -- -D warnings` | 使用项目锁和固定工具链 |
| 安装包构建 | `python3 scripts/platform/build.py --out artifacts/packages` | 默认构建升级夹具与候选包，需本地 Git 包含[平台脚本](../scripts/platform/README.md)指定的夹具提交。仅构建候选包可追加 `--candidate-only` |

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

### 按功能复验

按改动范围选择专项检查。先完成 Rust 测试，再构建 `form_driver` 并运行界面测试。其他 Cargo 命令可能替换同名驱动，并行复验时用 `LISTCOVE_FORM_DRIVER` 指定独立副本。[PR 验证](../.github/workflows/pr.yml)执行常规检查与生产界面全套，按[严格验收入口](verification/decision-continuity.md#干净检出复跑)核对独立收集和实际尝试。安装升级由[桌面工作流](../.github/workflows/desktop.yml)单独验证。

| 领域 | 专项命令与操作 |
| --- | --- |
| 任务编辑与界面交互 | 表单、草稿与键盘用 `npm run test:ui -- forms editor-drafts`。macOS 桌面会话用 `python3 tests/native/macos/enter.py` 复验 WKWebView 键盘、鼠标与焦点。布局、导航和分类用 `npm run test:ui -- layout navigation`。 |
| 并发与重试 | [详情与日历](verification/reliability.md)用 `npm run test:detail`、`npm run test:mutations` 和 `npm run test:ui -- detail calendar-focus steps`。[手势、返回与分类](verification/interaction-safety.md)用 `npm run test:ui -- activation return- catalog-sync workspace-draft`。共享排序与读取失败用 `npm run test:ui -- revisions view-version read-recovery`、`cargo test --locked -p listcove-core --test view_version`。 |
| 同步 | 离线合并与大附件传输用 `cargo test --locked -p listcove-lan --test workspaces`。混合版本用 `cargo test --locked -p listcove-lan --lib mixed_version_tls`。 |
| JSON 导入与导出 | [文件交付与预览对照](verification/file-delivery.md)、`npm run test:ui -- exchange`、`cargo test --locked -p listcove-core -p listcove-host --test exchange`、`cargo test --locked -p listcove-core --test scoped_exchange` |
| 备份与字段恢复 | 旧备份、大附件与初始字段用 `cargo test --locked -p listcove-core --test archive --test initial_history`。旧历史兼容性用 `cargo test --locked -p listcove-core --lib history::tests`。详情历史与恢复用 `npm run test:ui -- task-history`。 |
| MCP 与访问控制 | 授权、签发与分页用 `cargo test --locked -p listcove-host --test contract --test issuance`。传输与异常输入用 `cargo test --locked -p listcove-host --lib stdio_`。[签发重试与跨库](verification/reliability-follow-up.md) · [生效授权、配对和设置复验](verification/reliability-decisions.md#复跑) |
| 时区与提醒 | `npm run test:ui -- time-zones`、`cargo test --locked -p listcove-core --test editor_time`。系统通知见 [macOS 提醒复验](verification/mac-reminders.md#复验命令)。 |
| 重复任务与步骤 | 长系列和部分导入用 `cargo test --locked -p listcove-core --test workspace series`。步骤编辑与冲突用 `npm run test:ui -- steps` 和 `cargo test --locked -p listcove-core --test step_conflicts`。 |

### 桌面安装、升级与启动

安装、升级和全新恢复的命令及适用条件见[平台脚本说明](../scripts/platform/README.md)。macOS 验收脚本需要桌面会话，将应用安装到临时目录内的 `Applications`。Windows 和普通 Linux 会安装或替换系统注册的应用，须在专用测试环境中使用 `--allow-system-install`。Windows 的驱动文件名为 `form_driver.exe`。

- **macOS**　安装到 `/Applications` 后用 `open /Applications/ListCove.app` 启动。`/Applications/ListCove.app/Contents/MacOS/listcove --notification-status` 仅读取通知权限，不触发授权弹窗。窗口与 MCP 双向读写见[原生复验](verification/native.md#复验)。
- **Windows 与 Linux**　Windows 使用 MSVC、Windows SDK 和 WebView2。Ubuntu 桌面及 WSLg 使用 WebKitGTK 4.1、GTK 等系统依赖。各平台的 CI 命令见[桌面工作流](../.github/workflows/desktop.yml)。
- **WSLg**　在已启用 WSLg、`DISPLAY` 可用且安装了 DEB 的 Ubuntu 发行版内运行 `/usr/bin/listcove`。安装 xdotool 后可执行 `python3 scripts/platform/wslg_smoke.py --binary /usr/bin/listcove --receipt wslg.json`，见[窗口验收](verification/platforms.md#wslg)。
- **双机同步**　按[双机操作](verification/device-handoff.md#两台设备的局域网)启动本轮安装的应用。两端各用独立测试工作区，离线重启时复用各自的目录。

平台验收按安装、升级、全新恢复和 WSLg 启动分别保留操作系统版本、CPU 架构、应用版本及 [WebView 版本与取证方式](verification/platforms.md#webview-runtime)。无法确认运行时时保留 `unknown`。排查时间差异时还应记录时区、样例时刻和可确认的时区数据版本。

## 仓库维护与发布

现行文档、英文代理入口、依赖锁文件和必要的脱敏回归样本随代码进入 Git。文档版本由 Git 保存，交付 ZIP 留在仓库外。按真实布局忽略构建产物、依赖缓存和应用产生的本机数据库、密钥及日志，保留格式样本与配置所需的 JSON 文件。

使用项目实际采用的 Rust/TypeScript 格式与类型检查配置。新增依赖说明用途、版本及许可。一次提交聚焦一个可审查的行为或修复。提交标题和正文均用英文。标题以动词原形开头，用简短的祈使句具体说明实现、修复或验证的行为，例如 `Preserve task edits when reopening details`。简单改动只写标题。需要背景时，标题后空一行，在正文中说明原因、关键取舍或行为影响；直接涉及工作包时可在正文引用实际编号（例如 `T-002`）。短期分支或 worktree 可支持并行工作，已有更改应完整保留。

交付前核对 PR 正文及其引用、候选提交、CI 结果和安装包来源的一致性。区分归档摘要与安装包摘要，历史验收记录注明适用版本。分支更新后重新核对受影响的内容。

先把本地可重复执行的核心检查接入 CI，再按平台增加构建、兼容和恢复检查。发布时按本次承诺的功能与平台核对安装、升级、数据迁移和备份恢复，用根 README 和 Release Notes 或 CHANGELOG 给用户可执行的说明。提交、远端合并和实际发布分别据实记录。

## 方法参考

- 仓库入口与按需阅读采用 OpenAI 的工程经验。[Harness engineering](https://openai.com/index/harness-engineering/)
- 架构取舍在相关设计章节说明理由和后果，统一领域语言。[arc42 设计决定](https://docs.arc42.org/section-9/) · [arc42 术语](https://docs.arc42.org/section-12/)
- 将变更拆成可以独立理解、验证和审阅的小步。[Google Engineering Practices](https://google.github.io/eng-practices/review/developer/small-cls.html)
- 外部报告和讨论可以链接到实现与验证记录。[GitHub Issues](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issues)
