# ListCove · 当前任务表

更新于 2026-12-19

| 编号 | 工作包 | 状态 | 进度/子任务摘要 | 证据/链接 |
| --- | --- | --- | --- | --- |
| [T-001](implementation/01-implementation-guide.md#t-001) | M0 · 建立可运行的桌面应用与 Rust 核心骨架 | done | macOS 开发入口和打包资源均启动真实原生窗口，受权 MCP 从同一宿主读回；独立 Rust 核心检查通过。 | [开发窗口](verification/dev-window.md)、[原生窗口](verification/native.md)、[核心](verification/core.md)、[临时工作区](workflow.md#macos-ui) |
| [T-002](implementation/01-implementation-guide.md#t-002) | M1 · 保存任务、清单和标签，支持重启读取 | done | 工作区连接实测 bundled SQLite 3.54.1；重启、事务回滚、单写宿主、批量幂等及并发分支通过。本机存储 v2 对恢复目标执行一次性初始化。 | [核心](verification/core.md)、[分类版本](bugs.md#bug-0039) |
| [T-003](implementation/01-implementation-guide.md#t-003) | M1 · 接通 UI 与 MCP，验证 JSON 往返和原生恢复 | done | 真实 WKWebView 与 stdio 双向写入并重启读回；草稿回滚、权限、幂等、五种范围及 JSON 往返通过，新安装恢复历史与关系。旧版第 126 轮 JSON 和新工作区 140 轮复制通过。 | [原生双向](verification/native.md)、[界面](verification/ui.md)、[安装恢复](verification/macos-install.md)、[审查修复](bugs.md#bug-0010)、[MCP 输出](bugs.md#bug-0018)、[预览](bugs.md#bug-0021)、[多轮导入](bugs.md#bug-0024)、[范围与预览](bugs.md#bug-0027)、[失效授权](bugs.md#bug-0036)、[导入恢复](bugs.md#bug-0049) |
| [T-004](implementation/01-implementation-guide.md#t-004) | M2 · 验证离线合并、字段恢复和共享排序 | done | 不同到达顺序及重放收敛。恢复标题保留较新的备注与标签，共享重排保持任务版本和时间。 | [核心](verification/core.md)、[历史界面](verification/ui.md)、[旧确认失效](bugs.md#bug-0025)、[旧行与草稿](bugs.md#bug-0038)、[首次排序与拖动](bugs.md#bug-0050)、[历史与完成决定](bugs.md#bug-0058) |
| [T-005](implementation/01-implementation-guide.md#t-005) | M3 · 配对两台设备并完成局域网同步 | done | Mac 与 Windows 通过限时邀请自动配对。两端各自离线修改同一任务并重启，恢复网络后两端在手动同步前已读到新标题和新备注。手动同步后双方确认；Mac 移除配对后两端原数据仍可读。 | [真实双机](verification/physical-lan.md)、[脱敏回执](verification/receipts/physical-lan.json)、[同机隔离](verification/desktop-pair.md)、[协议回归](../crates/lan/README.md)、[审查修复](bugs.md#bug-0009)、[步骤合并](bugs.md#bug-0031)、[候选核对](verification/device-handoff.md) |
| [T-006](implementation/01-implementation-guide.md#t-006) | M4 · 统一筛选、日历与主要任务交互 | done | 五种导出、统一筛选、日历改期、分类草稿、窄窗、双语和中文输入法通过。界面测试覆盖城市选择、显式截止类型、失效筛选、连续切页、任务归属、保存重试及最终焦点。 | [交互与同步复审](verification/interaction-safety.md)、[详情与日历专项](verification/reliability.md)、[真实界面](verification/ui.md)、[原生表单](verification/native.md)、[审查修复](bugs.md#bug-0008)、[清单与保存时序](bugs.md#bug-0013)、[日历切换](bugs.md#bug-0019)、[闰秒](bugs.md#bug-0020)、[上轮回执](verification/receipts/pr1-review-fixes.json)、[历史回执](verification/receipts/pr1-final-review.json)、[草稿与键盘](bugs.md#bug-0046)、[读取重试](bugs.md#bug-0052)、[交互复验](verification/receipts/pr1-task-context.json) |
| [T-007](implementation/01-implementation-guide.md#t-007) | M4 · 实现运行期提醒、AI 检视与统计 | done | 提醒失效及恢复、统计和 AI 授权通过。Windows toast、Linux dunst 历史均出现唯一测试标题。授权后的 macOS 安装版通过窗口打开、后台、退出后重开与本机禁用四项系统受理检查，横幅肉眼观察单列。 | [宿主](verification/host.md)、[设置](verification/ui.md)、[macOS 授权与回执](verification/mac-reminders.md)、[审查修复](bugs.md#bug-0011)、[分页](bugs.md#bug-0017)、[批量请求](bugs.md#bug-0022)、[多字节键](bugs.md#bug-0023)、[时区切换](bugs.md#bug-0028)、[授权并发](bugs.md#bug-0037)、[时区校准](bugs.md#bug-0044)、[换区](bugs.md#bug-0051)、[配置归属](bugs.md#bug-0053)、[换算重试](bugs.md#bug-0060) |
| [T-008](implementation/01-implementation-guide.md#t-008) | M5 · 按范围开放重复规则、步骤和附件 | done | 两端同一重复实例独立生成和修改后唯一且保留双方编辑；步骤归属与真实附件在全新安装恢复，内容摘要一致。 | [重复与格式](verification/core.md)、[附件及新安装](verification/macos-install.md)、[附件归档](bugs.md#bug-0009)、[规则草稿](bugs.md#bug-0014)、[实例续建](bugs.md#bug-0016)、[延迟回读与实例生成](verification/receipts/pr1-boundary-fixes.json)、[连续编辑](bugs.md#bug-0035)、[规则冲突与备注](bugs.md#bug-0041)、[实例来源](bugs.md#bug-0055)、[清单失效](bugs.md#bug-0056)、[附件归属](bugs.md#bug-0062)、[七项独立操作与重试](verification/reliability.md#detail) |
| [T-009](implementation/01-implementation-guide.md#t-009) | M5 · 验证目标平台安装、升级和发布范围 | done | Windows、macOS、普通 Ubuntu 正式包完成旧库 v1→v2 升级和全新安装恢复；同一 DEB 在 WSLg 打开真实窗口。已实测三平台运行期提醒、两机通过局域网离线互改及重连。Mac App 为 ad hoc 签名，DMG 未签名，分发包未经公证。后续按阶段记录 [WebView 版本](verification/platforms.md#webview-runtime)。 | [安装包与平台回执](verification/platforms.md)、[LC-01～18](verification/coverage.md)、[实机同步](verification/physical-lan.md)、[Mac 提醒](verification/mac-reminders.md)、[审查修复](bugs.md#bug-0012)、[原生日历](bugs.md#bug-0029)、[实机验收入口](bugs.md#bug-0063) |

## 当前交接

- **2026-12-19 授权、设备与设置**　审查基线 `bfe1d29`，实现与测试 `c87550b`。处理 [BUG-0089～0099](bugs.md#bug-0089)，统一侧栏与关于图标，设置行显示运行版本。见[新旧对照及复跑](verification/reliability-decisions.md)和 [PR #1 的候选、CI 与安装包](https://github.com/Firstmeridian/listcove/pull/1)。

- **2026-12-19 签发、跨库与版本识别**　修复 [BUG-0087、0088](bugs.md#bug-0087)，PR 报告逐项检查六个关键场景。设置页和 macOS 应用菜单可核对当前构建。见[复验与边界](verification/reliability-follow-up.md)及 [PR #1 的候选、CI 和安装包](https://github.com/Firstmeridian/listcove/pull/1)。

- **2026-12-19 交互与同步复审**　基线 `cd2bdbf`，核心与宿主 `d2d2073`，产品与回归截至 `de4e3b1`。处理 [BUG-0078～0086](bugs.md#bug-0078)。同组反例和对照从 26/61 到 61/61，常规和扩展 Rust 合计 78 项、WKWebView 原生按键 9 项通过。详情与日历专项的历史范围不变。[本轮结果与复跑](verification/interaction-safety.md) · [提交、CI 与安装包](https://github.com/Firstmeridian/listcove/pull/1)

- **首轮基线**　原开发分支 `codex/listcove-desktop`，初始主分支 `146de0e`。分发包取自 `6d3e219767c67cf524907665da01825c0e62605b` 干净检出，当时的旧版安装夹具取自 `d341568`。[分发构建与 CI](https://github.com/Firstmeridian/listcove/actions/runs/47813753996)
- **首轮交付**　T-001～T-009 均达到约定的退出条件。本机 Rust 31/31、界面 16/16 通过。三个正式安装包、校验和、发布说明与验收凭证位于 `artifacts/release/0.1.0/`。[平台验收](verification/platforms.md) · [适用需求与证据](verification/coverage.md)
- **现场结果**　两台实机先验证了并发改标题的两个候选，再验证了并发改不同字段。Mac、Windows 在手动同步前都显示同一标题和备注，Mac 已提交的 heads 摘要与 Windows 确认值一致。两端均从 UI 回读，移除配对后数据保留。[双机回执](verification/physical-lan.md)
- **分支交接**　原分支 `codex/listcove-desktop` 保留在 `bc27d74`，其末轮 CI 四项均通过。审查分支 `dev/desktop-implementation` 保留 20 个原提交的顺序、作者与逐条文件树，英文历史末端为 `d4c163b`。最终 PR 从该分支指向 `main`。[逐条哈希映射与复验方法](verification/branch-history.md) · [原分支 CI](https://github.com/Firstmeridian/listcove/actions/runs/47877265191)
- **PR #1 修订**　截至产品提交 `2c33674`，本机 Rust 全项 40/40（含真实 TLS、组播及性能基线），Playwright 19/19，Clippy、类型、格式及生产构建均通过。覆盖快速新增归属、MCP 幂等和工作区定位、大附件完整恢复与双向同步。新构建采用审查分支中的等价升级夹具。每轮 CI 的安装包与回执按提交 SHA 命名，供核对具体修订。[五项缺陷记录](bugs.md#bug-0008) · [开发分支平台验收](https://github.com/Firstmeridian/listcove/actions/workflows/desktop.yml?query=branch%3Adev%2Fdesktop-implementation)
- **第二轮审查修复**　从 `14204ec` 复现的六项缺陷已修复。产品提交 `7eebf9a` 的本机 Rust 全项 45/45、Playwright 23/23，Clippy、类型、格式及生产构建通过。含两个窗口、延迟回执、长系列导入和最大合法备注的独立实测。[六项缺陷与回归](bugs.md#bug-0013) · [复验命令](workflow.md#development-entry)
- **2026-12-10 复验**　`1206f27` 修复[规则草稿的两项回归及误生成](bugs.md#bug-0014)、[日历误编辑](bugs.md#bug-0019)。`c51b959` 加入 110～170 毫秒的动效和减少动态效果支持，修复长清单名在窄窗溢出。Rust 与宿主未变，基线全项 45/45。新前端 26/26、类型、格式、生产构建和 macOS 原生窗口双向读写及重启通过。500 条任务下，Chromium 侧栏过渡的 250 毫秒采样帧间隔为 15.9～16.74 毫秒，减少动态效果时未记录到动效。此采样不代表其他平台原生帧率。[复验回执](verification/receipts/pr1-regression-audit.json)
- **界面复核**　`a75d418` 对齐日期控件和桌面导航，窄窗改为单关闭入口的侧边抽屉。保存提示移至顶栏。28/28 界面回归和原生双向写入、重启通过。[对照与测量](verification/ui.md#2026-12-10-排版和动效复验)
- **边界修复复验**　产品提交 `29a42b7` 已验证 [BUG-0020～0024](bugs.md#bug-0020)。Rust 全项 52/52、界面 32/32、生产前端的规则和日历时序 7/7 通过，原生窗口只改备注后重启保留两个闰秒时刻。旧版已清空的提醒须按历史或备份核对。[实测回执](verification/receipts/pr1-boundary-fixes.json) · [重跑命令](workflow.md#development-entry)
- **独立审查**　2026-12-10 在 `6f938c9` 重跑 Rust 52/52、界面 32/32 通过。与 `45aa1fc` 对照，新增的十项发现两版都能复现。当时建议暂缓合并。[BUG-0025～0034](bugs.md#2026-12-10-独立审查) · [独立回执](verification/receipts/pr1-independent-review.json)
- **审查修复**　2026-12-11 在产品提交 `f13056b` 复验 BUG-0025～0034 和修复过程中发现的 BUG-0035，均已结案。Rust 全项 57/57、生产前端 53/53、macOS 原生窗口与 MCP 重启读回通过。三副本六种到达顺序均收敛，本轮未重做双机现场测试。当时卡萨布兰卡仍有换算差异，后续结果见 [BUG-0044](bugs.md#bug-0044)。[实测回执](verification/receipts/pr1-review-fixes.json) · [局限与复盘](bugs.md#bug-0029)
- **2026-12-13 独立复核**　以 `589d5f7` 为基线，`ec77db9`、`60a38ce`、`8615cff` 修复 [BUG-0036～0045](bugs.md#bug-0036)。Rust 59/59、生产前端 72/72 通过。原生窗口与 MCP 双向读写、重启、597 个时区名称的旧库恢复、两副本合并及附件摘要核对通过。本轮 LAN 复验使用同机隔离工作区，物理双机结果仍见前述现场记录。[实测回执](verification/receipts/pr1-final-review.json) · [当前已知局限](bugs.md#当前已知局限)
- **2026-12-13 界面复验**　生产前端 77/77、macOS 原生窗口及 WKWebView 城市选择、跨月日历与提醒读回通过。[界面实测](verification/ui.md#2026-12-13-城市选择与栏目说明) · [WebView 运行时与排查](verification/platforms.md#webview-runtime)
- **2026-12-13 保存与恢复复验**　从 `8e9a034` 复现九项报告，另修复生成实例沿用未显示内容的问题。[BUG-0046～0055](bugs.md#bug-0046) 按实际场景登记。产品修复截至 `2113f16`，本机 Rust 67/67、生产前端 107/107、WKWebView 按键及 macOS 原生窗口与 MCP 读写重启通过。[本轮回执](verification/receipts/pr1-save-recovery.json) · [复跑命令](workflow.md#development-entry)
- **2026-12-13 关联对象与详情复验**　从 `43acd20` 复查并修复 [BUG-0056～0064](bugs.md#bug-0056)。产品提交 `47a2bf7` 在本机通过 Rust 73/73、生产前端 124/124、原生按键 5/5 和平台脚本 8/8。复核了清单删除、同名归属、完成候选、跨日筛选、文件选择中途变更及原生窗口与 MCP 重启回读。本轮同步使用同机隔离实例，双机与 macOS 通知现场证据仍对应首轮安装版。[实测范围](verification/receipts/pr1-task-context.json) · [实机复验入口](verification/device-handoff.md)
- **2026-12-19 可靠性专项**　`dev/desktop-implementation` 从 `a42c59a` 复现六个反例和一项相邻失败。产品修改截至 `e975d8b`，夹具截至 `43de4d5`。本机生产界面 206/206、详情 16/16、WKWebView 按键 5/5、原生窗口与 MCP 重启回读通过。两项错误变异均被检出。[五阶段复验](verification/reliability.md) · [BUG-0065～0077](bugs.md#bug-0065) · [PR 作业正反对照](verification/reliability.md#pr-checks)
- **合并核对**　按 [Draft PR #1](https://github.com/Firstmeridian/listcove/pull/1) 当前提交分别核对 [Linux PR 验证](https://github.com/Firstmeridian/listcove/actions/workflows/pr.yml)和[桌面 CI](https://github.com/Firstmeridian/listcove/actions/workflows/desktop.yml) 的 macOS、Windows、Ubuntu 安装升级及 WSLg 启动。候选安装包、归档摘要及对应提交以 PR 正文核对。首轮 `6d3e219` 归档仅作历史对照。

## 当前待明确项

最终 PR 的合并和发布 GitHub Release 由维护者决定。

## 填写约定

首版路线固定九行，每个工作包的状态只在对应行维护。编号链接负责定位依赖、关联需求与退出条件。工作包开工、阻塞、完成或交接时，更新对应行和日期。摘要只用一两句概括进展或下一动作。证据列优先链接能说明结果的 PR、验证记录、关键提交或关联缺陷。

工作包跨会话且有多步工作时，可在“当前交接”下用工作包编号列一份临时短清单，记录待办步骤和中间证据。完成后将结果摘要和可追溯的证据链接归入原行，再移除临时清单。路线外的工作如需在此交接，按任务主题或缺陷编号链接其记录即可。

| 状态 | 使用条件 |
| --- | --- |
| `planned` | 已排入路线，尚待开始。 |
| `in-progress` | 已开始实施或验证，仍有退出条件待满足。 |
| `blocked` | 工作受阻。写明原因、解除条件和可继续的工作。 |
| `done` | 已满足该工作包约定的退出条件，并能定位实际验证证据。 |
| `deferred` | 明确延期，写明原因和重新评估条件。 |

完成证据注明所测版本或本地文件、平台、实际检查和结果。尚未提交时标明文件范围，平台覆盖、合并与发布按实单列。每次交接更新下面三项，保留仍在使用的工作包短清单。

```md
- **基线**　〈日期、工作包或任务主题、分支/提交、本地未提交范围〉
- **本轮结果**　〈本轮验收和证据〉
- **下一动作**　〈第一步可执行操作、必要的阻塞或缺陷链接〉
```
