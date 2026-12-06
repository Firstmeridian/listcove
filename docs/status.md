# ListCove · 当前任务表

更新于 2026-12-06

| 编号 | 工作包 | 状态 | 进度/子任务摘要 | 证据/链接 |
| --- | --- | --- | --- | --- |
| [T-001](implementation/01-implementation-guide.md#t-001) | M0 · 建立可运行的桌面应用与 Rust 核心骨架 | done | macOS 开发入口和打包资源均启动真实原生窗口，受权 MCP 从同一宿主读回；独立 Rust 核心检查通过。 | [开发窗口](verification/dev-window.md)、[原生窗口](verification/native.md)、[核心](verification/core.md) |
| [T-002](implementation/01-implementation-guide.md#t-002) | M1 · 保存任务、清单和标签，支持重启读取 | done | 工作区连接实测 bundled SQLite 3.54.1；重启、事务回滚、单写宿主、批量幂等及并发分支通过。 | [核心](verification/core.md) |
| [T-003](implementation/01-implementation-guide.md#t-003) | M1 · 接通 UI 与 MCP，验证 JSON 往返和原生恢复 | done | 真实 WKWebView 与 stdio 双向写入并重启读回；草稿回滚、权限、幂等、五种范围及 JSON 往返通过，新安装恢复历史与关系。 | [原生双向](verification/native.md)、[界面](verification/ui.md)、[安装恢复](verification/macos-install.md) |
| [T-004](implementation/01-implementation-guide.md#t-004) | M2 · 验证离线合并、字段恢复和共享排序 | done | 不同到达顺序及重放收敛。恢复标题保留较新的备注与标签，共享重排保持任务版本和时间。 | [核心](verification/core.md)、[历史界面](verification/ui.md) |
| [T-005](implementation/01-implementation-guide.md#t-005) | M3 · 配对两台设备并完成局域网同步 | blocked | 同机两窗口自动切换到经验证的局域网地址，完成离线互改及重连，双方显示确认且 heads 一致。尚需两台实际设备在同一局域网配对并复核离线互改。 | [双窗口](verification/desktop-pair.md)、[协议回执及两机操作](../crates/lan/README.md) |
| [T-006](implementation/01-implementation-guide.md#t-006) | M4 · 统一筛选、日历与主要任务交互 | done | 五种导出、统一筛选、日历改期、分类草稿、窄窗、双语和中文输入法通过。已修复立即重开详情显示旧备注，16 项界面回归通过。 | [真实界面](verification/ui.md)、[原生表单](verification/native.md) |
| [T-007](implementation/01-implementation-guide.md#t-007) | M4 · 实现运行期提醒、AI 检视与统计 | in-progress | 提醒失效及恢复、去重、错误显示、统计和 AI 授权通过。macOS 实际许可为未决定，待用户授权后核对横幅与运行期行为。其他系统随安装包验收。 | [宿主](verification/host.md)、[设置](verification/ui.md)、[macOS 系统结果](verification/macos-install.md) |
| [T-008](implementation/01-implementation-guide.md#t-008) | M5 · 按范围开放重复规则、步骤和附件 | done | 两端同一重复实例独立生成和修改后唯一且保留双方编辑；步骤归属与真实附件在全新安装恢复，内容摘要一致。 | [重复与格式](verification/core.md)、[附件及新安装](verification/macos-install.md) |
| [T-009](implementation/01-implementation-guide.md#t-009) | M5 · 验证目标平台安装、升级和发布范围 | in-progress | macOS 正式 DMG 构建、签名、安装、升级及全新恢复通过。首轮普通 Linux DEB 安装、升级、恢复和真实通知通过；Windows NSIS 安装及升级通过，通知投递失败，已单独取证复验；WSLg 正在探测。 | [macOS 安装](verification/macos-install.md)、[三平台 CI](https://github.com/Firstmeridian/listcove/actions/runs/47658813070)、[LC 索引](verification/coverage.md) |

## 当前交接

- **基线**　初始 `main@146de0e` 只有规格与实施参考。交付分支为 `codex/listcove-desktop`，已推送至 Firstmeridian/listcove。首次完整候选基于干净的 `b3537dc`。
- **本轮结果**　本机 Rust 全项 29/29、修复后的浏览器 16/16、双原生窗口配对及同步、真实原生表单与 stdio 往返、macOS 安装升级和全新恢复通过。用户可安装的 DMG 在 `artifacts/local/e824747/packages/candidate/`。
- **下一动作**　跟进[第二轮三平台 CI](https://github.com/Firstmeridian/listcove/actions/runs/47660395915) 的 Windows 通知诊断和 WSLg 环境；两台实机互连与 macOS 原生通知许可单列。

## 当前待明确项

产品范围与数据契约已确定。T-005 和 T-009 需已有的第二台实际设备及 WSLg 桌面会话。T-007 的 macOS 系统通知需设备持有人允许。是否合并主分支及发布 GitHub Release 由维护者决定。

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
