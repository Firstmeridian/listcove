# ListCove · 当前任务表

更新于 2026-12-07

| 编号 | 工作包 | 状态 | 进度/子任务摘要 | 证据/链接 |
| --- | --- | --- | --- | --- |
| [T-001](implementation/01-implementation-guide.md#t-001) | M0 · 建立可运行的桌面应用与 Rust 核心骨架 | done | macOS 开发入口和打包资源均启动真实原生窗口，受权 MCP 从同一宿主读回；独立 Rust 核心检查通过。 | [开发窗口](verification/dev-window.md)、[原生窗口](verification/native.md)、[核心](verification/core.md) |
| [T-002](implementation/01-implementation-guide.md#t-002) | M1 · 保存任务、清单和标签，支持重启读取 | done | 工作区连接实测 bundled SQLite 3.54.1；重启、事务回滚、单写宿主、批量幂等及并发分支通过。本机存储 v2 对恢复目标执行一次性初始化。 | [核心](verification/core.md) |
| [T-003](implementation/01-implementation-guide.md#t-003) | M1 · 接通 UI 与 MCP，验证 JSON 往返和原生恢复 | done | 真实 WKWebView 与 stdio 双向写入并重启读回；草稿回滚、权限、幂等、五种范围及 JSON 往返通过，新安装恢复历史与关系。 | [原生双向](verification/native.md)、[界面](verification/ui.md)、[安装恢复](verification/macos-install.md) |
| [T-004](implementation/01-implementation-guide.md#t-004) | M2 · 验证离线合并、字段恢复和共享排序 | done | 不同到达顺序及重放收敛。恢复标题保留较新的备注与标签，共享重排保持任务版本和时间。 | [核心](verification/core.md)、[历史界面](verification/ui.md) |
| [T-005](implementation/01-implementation-guide.md#t-005) | M3 · 配对两台设备并完成局域网同步 | blocked | 同机两窗口自动切换到经验证的局域网地址，完成离线互改及重连，双方显示确认且 heads 一致。尚需两台实际设备在同一局域网配对并复核离线互改。 | [双窗口](verification/desktop-pair.md)、[协议](../crates/lan/README.md)、[两台设备操作](verification/device-handoff.md) |
| [T-006](implementation/01-implementation-guide.md#t-006) | M4 · 统一筛选、日历与主要任务交互 | done | 五种导出、统一筛选、日历改期、分类草稿、窄窗、双语和中文输入法通过。已修复立即重开详情显示旧备注，16 项界面回归通过。 | [真实界面](verification/ui.md)、[原生表单](verification/native.md) |
| [T-007](implementation/01-implementation-guide.md#t-007) | M4 · 实现运行期提醒、AI 检视与统计 | blocked | 提醒失效及恢复、统计和 AI 授权通过。Windows toast 与 Linux dunst 历史均出现唯一测试标题。macOS 通知许可仍为未决定，需设备持有人允许后核对投递。 | [宿主](verification/host.md)、[设置](verification/ui.md)、[macOS 授权与回执](verification/mac-reminders.md) |
| [T-008](implementation/01-implementation-guide.md#t-008) | M5 · 按范围开放重复规则、步骤和附件 | done | 两端同一重复实例独立生成和修改后唯一且保留双方编辑；步骤归属与真实附件在全新安装恢复，内容摘要一致。 | [重复与格式](verification/core.md)、[附件及新安装](verification/macos-install.md) |
| [T-009](implementation/01-implementation-guide.md#t-009) | M5 · 验证目标平台安装、升级和发布范围 | blocked | 三平台正式包完成旧库 v1→v2 升级及全新安装恢复；同轮 DEB 在 WSLg 打开真实窗口。发布范围内仍有两机局域网和 macOS 获准后的提醒两项待验。 | [安装包、摘要及四个环境的回执](verification/platforms.md)、[LC 索引](verification/coverage.md)、[实机交接](verification/device-handoff.md) |

## 当前交接

- **基线**　开发分支 `codex/listcove-desktop`，初始主分支 `146de0e`。分发包取自 `6d3e219767c67cf524907665da01825c0e62605b` 干净检出；旧版安装夹具固定在 `d341568`。[分发构建与 CI](https://github.com/Firstmeridian/listcove/actions/runs/47813753996)
- **本轮结果**　T-001～T-004、T-006、T-008 的退出条件已满足。本机 Rust 31/31、界面 16/16 通过。真实 macOS 窗口与 stdio 可交叉读写，两个同机宿主离线互改后重连收敛。Windows、macOS、普通 Ubuntu 在安装后实测旧库 v1→v2、全新恢复及附件摘要，WSLg 单列观察到窗口。三个安装包、SHA256SUMS、说明和回执位于 `artifacts/release/0.1.0/`。[平台验收](verification/platforms.md)
- **下一动作**　T-005 需两台实际设备处于同一局域网，T-007 需本机 macOS 用户在系统弹窗允许通知。回传两端编辑结果、设备状态、通知回执及横幅观察后，可复核两项并更新 T-009 的发布范围结论。[设备、安装位置、最少操作及回传](verification/device-handoff.md)

## 当前待明确项

两项实测均有确定的预期结果。公开发布 GitHub Release 和合并主分支由维护者决定。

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
