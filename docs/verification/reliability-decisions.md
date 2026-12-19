# 生效授权、配对和设置的独立复审

2026-12-19，macOS 26.1 arm64，Node 24.23.0、npm 11.21.3、Rust 1.100.1、Chromium 148、WKWebView 21622.2.11.11.9。[第二轮专项](reliability-follow-up.md)后的复审从 `bfe1d29` 开始，实现和测试固定在 `c87550b`。后续候选的提交、安装包和 CI 按 [PR #1](https://github.com/Firstmeridian/listcove/pull/1) 分别核对。[缺陷详情](../bugs.md#bug-0089)记录原因、先前漏检点和边界。

## 如何定位和区分回归

先在两个版本的生产界面上重放相同操作，配合同一个 `bfe1d29` Rust 宿主。对照版 `c965f79` 的设备页、LAN 与核心代码和审查基线相同。未重新构建整套旧版安装包。界面请求经过[测试通道](../../tests/ui/transport.mjs)，可在送达前暂停、提交后丢回执，或在另一操作完成后才交付旧查询。用实际宿主、重启读回、同一凭据的 stdio 查询和对端收到的任务交叉判定。测试全部使用独立临时工作区和合成数据。

| 发现 | 修复前观察 | 修复后和正常对照 |
| --- | --- | --- |
| [0089](../bugs.md#bug-0089) 生效范围 | 清单改名导致收窄授权失败，刷新后只看到草稿范围，MCP 仍读到收集箱 | 配置旁显示真实权限，保留待保存输入。只改无关任务时收窄成功，重启仍读不到收集箱 |
| [0090](../bugs.md#bug-0090) 同源恢复 | 放行旧完成请求后本机由 0 配对变为 1，双方从各 2 项变成各 3 项 | 返回 `workspace_changed`。放行和不放行均观察 12.4 秒，对端未收到恢复后新增的任务。另主动尝试双向连接、重启和重新配对 |
| [0091](../bugs.md#bug-0091) 旧轮询 | 旧查询使开关回退，实际仍自动传输 | 两个方向都核对开关、重启和实际传输。旧回执处理后立即断言，防止下一次轮询掩盖问题 |
| [0092](../bugs.md#bug-0092) 按住撤销 | 一次按下加自动重复造成 1 次撤销 | 短按和长按均 0 次，两个独立按键仍撤销 1 次 |
| [0093](../bugs.md#bug-0093) 撤销后的旧查询 | 另一窗口已撤销，迟到的签发后查询还显示失效配置 | 签发回执与后续读取分别暂扣，配置都不会重现。同名且不同 ID 的有效配置仍可用 |
| [0094](../bugs.md#bug-0094) 上层弹窗 | `b957a11` 新增原生入口，使外层监听器能误收弹窗事件。点关闭清空未确认的标签，单纯调用 click 未重现 | 鼠标和 Esc 都能继续原输入，普通同层点击仍可收起 |
| [0095](../bugs.md#bug-0095) 提醒焦点 | `68e64ac` 将读取期间也纳入禁用整个表单的条件，刷新时开关失焦。旧版及语言选择对照保留焦点 | 重新聚焦触发读取时不失焦，等待期间无法写入，主动移焦不被抢回 |
| [0096](../bugs.md#bug-0096) 迟到的授权 | 暂扣放宽请求，另行放宽再收窄后放行，MCP 可读收集箱任务由 0 变为 1 | 拒绝旧写入和旧替换。重启后仍为 0。修改其他客户端不拦截 |
| [0097](../bugs.md#bug-0097) 迟到的配对 | 同库重新配对又移除，旧请求使配对从 0 变 1，对端实际读到新任务 | 旧操作被拒，移除保持有效。只修改无关设备时仍可继续 |
| [0098](../bugs.md#bug-0098) 与 [0099](../bugs.md#bug-0099) 迟到的开关 | 切页后启用再关闭，旧开启请求使宿主为开、界面为关，自动同步已发出任务 | 两项均保持关闭。另测系统权限等待、过期测试通知、只改任务和重新进入页面后正常送达 |

前五项在专项前已有。第六、七项分别为新增入口暴露的缺陷和直接回归。后四项来自修复时的独立复审，均在两个旧版本复现。两次主动选择即使回到相同值，也要保护后一次决定。这个约束针对保存授权、配对和设置，未改变任务详情对未观察到的中间变化的处理。

## 复用第二轮的检查方法

- **跨入口应用同一规则。** [排序与按键](../../src/activation.tsx)已有的独立激活判定用于撤销。把恢复和加入互换顺序，把自动轮询与写后核对交错。区分下层表单和上层弹窗的事件。
- **把显示值与实际结果分开核对。** [授权](../../tests/ui/grant-effective.spec.mjs)使用生成的真实配置启动 stdio，比较内容和有效身份。[设备页](../../tests/ui/devices.spec.mjs)同时读两端数据和冷启动后的配对。界面提示仅是证据的一部分。
- **分别暂扣写入和读取。** 先变更再恢复原值，在同一窗口切页重进，并行改变同一目标或无关目标。[提醒](../../tests/ui/reminder-order.spec.mjs)与[授权](../../crates/host/tests/issuance.rs)分别验证权限等待和重启边界。[协议测试](../../crates/lan/tests/workspaces.rs)在接收快照时切换工作区。
- **保留正常对照。** [弹窗与焦点](../../tests/ui/modal-isolation.spec.mjs)还覆盖正常关菜单、主动 Tab 和无状态变化的 Space。[关于](../../tests/ui/about.spec.mjs)核对相同图标、整行宽度、键盘、共享一次读取以及失败重试。继续使用原有 PR 全量入口和六个关键执行标记。
- **从第一段输入检查到实际生效。** 对照逐键与整段输入、半填与清空、正常结束与中断。需要时在原生变更和应用读取之间[放行查询回执](../../tests/ui/input-refresh.mjs)，分别变更当前目标和无关项。比较原生值、草稿及其依据的版本、命令和重启结果。[输入与回执的对照](reliability-observation.md#输入与回执的对照)

## 证据与适用范围

[本机回执](receipts/reliability-decisions-macos.json)含生产资源和宿主摘要、原生事件、窗口往返、升级与各套检查汇总。

- 四组新增专项用例在旧版通过 5/36，失败 31/36，修复后同名用例通过 36/36。部分断言依赖新的界面元素，缺陷数按上表的独立反例统计。中间一轮修改界面与宿主期间的混合版本有 6 项失败，已弃用该结果。固定同一提交的生产资源和宿主后，完整界面 369/369，零跳过、零重试。
- Rust 常规 83 项通过，默认忽略的 3 项另跑均通过。详情状态序列 16/16，两个局部变异均检出且还原后通过。Python 12/12，WKWebView 14/14。类型、格式和 Clippy 检查通过。
- 独立复审另外执行 12 项交错操作，逐项核对结果。变更后又改回原值的授权和替换均被拒，同名新客户端保留，无关操作正常。独立复审与最终验收的生产 JS、Rust 驱动摘要一致。
- 用旧宿主保存仅收集箱和 `update_task` 权限，并启用本机提醒。新宿主原地打开，授权与开关保留。新授权修订从 0 变为 1，重启后拒绝旧请求，撤销后 0 个客户端。修订按客户端存于本机，随撤销清理。开关和配对检查仅需当前宿主生命周期。
- WKWebView 内用 AppKit 送入可信按键和鼠标事件，菜单唤起在该夹具中以同名事件替代。隐藏窗口跳过页面快照动效，避免 WebKit 拒绝不可见过场。另在真实 Tauri 窗口从菜单和设置打开关于，入口版本与程序输出相符。用不同调用来源核对真实授权通知。双页面交错顺序由浏览器夹具控制。
- 双宿主使用本机 TLS 回环。没有重做物理双机、系统文件选择、权限弹窗、通知横幅或人工剪贴板验收。关闭自动同步不会撤回已经开始的传输。配对修订超过最近 64 次变更时需要重新核对。

## 复跑

按[工具链说明](../workflow.md#development-entry)安装锁定依赖和 Chromium。从仓库根目录运行，测试自行创建临时库。全量界面可省略最后一条命令中的文件名筛选。macOS 桌面会话另跑[原生窗口](native.md#复验)与 `python3 tests/native/macos/enter.py`。

```sh
cargo test --locked -p listcove-host --test contract --test issuance
cargo test --locked -p listcove-lan
cargo build --locked -p listcove-host --example form_driver
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- --forbid-only --fail-on-flaky-tests grant-effective devices.spec reminder-order modal-isolation about.spec
```

旧版辨别力可在单独的 `bfe1d29` 检出中先运行 `npm ci`、`npm run build` 和 `cargo build --locked -p listcove-host --example form_driver`。在该目录用 `npm exec -- vite preview --host 127.0.0.1 --port 1436 --strictPort` 启动旧界面。回到当前检出，把 `old_checkout` 设为旧检出绝对路径，使用如下临时配置复用旧预览。测试仍取自当前检出，预期存在失败。结束后停止旧预览。

```sh
mkdir -p .verify
probe="$(mktemp -d "$PWD/.verify/probe.XXXXXX")"
printf '%s\n' 'import config from "../../playwright.config";' \
  'export default {...config, webServer: undefined, testDir:"../../tests/ui", outputDir:"./results"};' > "$probe/old.config.ts"
LISTCOVE_FORM_DRIVER="${old_checkout:?}/target/debug/examples/form_driver" \
  npm run test:ui -- -c "$probe/old.config.ts" grant-effective devices.spec reminder-order modal-isolation
```

核对原地升级时，两个版本的 `form_driver` 依次以同一空目录为唯一参数，标准输入每行一个 `{"op":"ai_state","input":{}}` 形式的请求。旧版依次读取 `workspace_meta`、`ai_create`、`ai_grant`（仅 `inbox` 和 `update_task`）、`reminder_set`（开启）和 `ai_state`。新版比较 `ai_state` 和 `reminder_state`，以刚读回的客户端为 `expected`、工作区 ID 为 `expected_workspace_id` 保存空清单和工具数组，重启后重发同一请求，预期 `stale_permissions`。最后撤销并复查无客户端。勿保存签发响应中的凭据。

后续相近改动中，已有检查发现了什么、还漏掉了什么以及检查成本如何变化，见[可靠性改进效果观察](reliability-observation.md)。
