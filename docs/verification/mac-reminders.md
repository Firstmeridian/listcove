# macOS 运行期提醒

验收入口使用装好的 ListCove、正式 stdio MCP、本机时钟和 macOS 通知服务。每次运行使用临时空工作区。准备客户端授权和切换本机提醒时，桌面写入宿主已退出。计时器运行期间，观察器只读查询这份工作区的投递记录。

## 本机权限前置结果

2026-12-07 在 M4、macOS 26.1 arm64，从第八轮 CI 的分发候选 DMG（提交 `6d3e219767c67cf524907665da01825c0e62605b`）安装到仓库专用 Applications。专用副本的可执行文件摘要与 CI 安装及本机升级、全新恢复时一致。安装程序的 `--notification-status` 只读查询结果保存在 `artifacts/mac-reminders/preflight.json`。[安装与映像验签回执](macos-install.md)

| 项目 | 实测 |
| --- | --- |
| DMG | `artifacts/ci/47813753996/macos/ListCove_0.1.0_aarch64.dmg` |
| DMG SHA-256 | `74e42394f71bdea5dd34bf28eb30a87ce95bfa14d45f66c71e0eff37ae087eab` |
| 已安装应用 | `artifacts/mac-reminders/Applications/ListCove.app` |
| 已安装可执行文件 SHA-256 | `be1b9c32b4e99d6ae0103a51ad402d68de9740ad27c5f85ba1a2444df258b379` |
| 映像与应用签名 | DMG 本体未签名。内部 App 为 ad hoc，CDHash `a56e505f8070be14455f0ec0ce33e5bb37f19866`，无 Team ID。此分发未公证 |
| 系统返回 | `not-determined` |
| 验收结果 | `awaiting-permission`，退出码 3，投递场景执行数 0 |

## 前一候选的窗口控制回执

提交 `e824747` 的安装副本实际打开等待授权的原生窗口。WindowServer 记录 PID 34869、1152 × 782，AppKit 报告窗口在前台。限定等待两秒后权限仍为 `not-determined`，进程退出，回执为 `artifacts/mac-reminders/preflight-window.json`。

独立的空工作区也验证了窗口切换和正常退出。ListCove PID 34951 起初在前台。打开验收辅助窗口后，AppKit 的前台 PID 变为 34958，ListCove 报告 `isActive=false`。随后 AppKit 的正常退出请求成功，回执为 `artifacts/mac-reminders/window-controls.json`。此轮没有创建提醒。

## 一次授权后继续

在仓库根目录运行下列命令。已允许通知时会直接运行四个场景。尚未授权时，脚本打开安装应用的临时工作区，并等待最多三分钟。

```sh
cargo build --locked -p listcove-host --example form_driver
python3 scripts/platform/macos_reminders.py \
  --app artifacts/mac-reminders/Applications/ListCove.app \
  --driver target/debug/examples/form_driver \
  --receipt artifacts/mac-reminders/authorized.json \
  --wait-for-permission 180
```

在打开的 ListCove 窗口进入“设置”，勾选“启用此设备提醒”，在 macOS 的授权提示中点“允许”。如果已有拒绝记录，请在“系统设置 → 通知 → ListCove”开启通知。脚本继续运行后，若看到系统横幅，可记下其中的“打开状态”“后台状态”和同时包含“错过 A”“错过 B”的一条汇总。向验收人回传 `artifacts/mac-reminders/authorized.json`，并注明看到哪些横幅。系统启用专注模式时也可注明。

只查询当前状态可省略 `--wait-for-permission`。权限为 `not-determined` 或 `denied` 时退出码为 3。结果为 `passed-submission-checks` 时退出码为 0。出现其他错误时脚本返回失败并记录失败阶段。

## 四个场景与证据

| 场景 | 授权后自动判定条件 |
| --- | --- |
| 窗口打开 | WindowServer 返回实际窗口 PID 和尺寸。通过安装程序的 MCP 新建两秒后到期的任务，保持窗口可见，收到与任务 ID 相符的单次系统提交记录。 |
| 应用后台 | 打开独立的验收小窗口。AppKit 返回该窗口的前台进程 PID，并报告 ListCove 的 `isActive=false`。在此前提下通过 MCP 新建提醒，到期后核对单次提交，并再次核对 ListCove 仍在后台。 |
| 退出与重启 | MCP 一次创建两个有相同未来期限的提醒，等待进程在期限前退出。到期后确认两条记录都为零，重开已安装程序后核对两项一起出现在同一轮已提交记录中。生产计时器把该轮全部标题交给一次系统请求，并用同一事务登记回执。 |
| 关闭本机提醒 | 在一项提醒到期前退出，关闭本机提醒，等到期后启动应用，再通过 MCP 新建另一项定时提醒。分别核对重启时已错过、运行时刚到期的两项任务。第二项到期六秒后两项提交数仍为零，MCP 读取两项任务仍保留提醒意图。 |

本机系统提交回执在 `UNUserNotificationCenter.addNotificationRequest` 的完成回调返回成功后写入。macOS 提供给应用的通知中心查询只涵盖该应用自己的通知。独立观察器可以核对窗口状态与提交回执。用户看到横幅的结果单独记录。此命令不安排全机睡眠。[Apple 通知中心查询说明](https://developer.apple.com/documentation/usernotifications/unusernotificationcenter/getdeliverednotifications%28completionhandler%3A%29)
