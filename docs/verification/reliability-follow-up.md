# 签发、工作区切换与版本识别

2026-12-19，基线 `c965f79`，代码与测试 `76f65c1`。macOS 26.1 arm64，Node 24.23.0、npm 11.21.3、Rust 1.100.1，Chromium 148。安装包的构建号会随文档提交变化，当前候选、合并预览、两条 CI 和各安装包摘要见 [PR #1](https://github.com/Firstmeridian/listcove/pull/1)。此前的[详情与日历](reliability.md)和[交互复审](interaction-safety.md)各按原范围保留。

常规 Rust 78 项与单独执行的 3 项扩展测试通过，Python 12 项、详情 16 项和两项定向变异通过。WKWebView 21622.2.11.11.9 的 [9 项原生按键](receipts/reliability-keys-macos.json)通过，生产资源摘要与宿主摘要可在回执中核对。

本页保留原专项验收范围。后续独立复审及对同库后续决定的保护见[生效授权、配对和设置](reliability-decisions.md)。

## 签发与撤销

下表为每个独立工作区重启后按 ID 统计的有效客户端数。旧版用各自的生产界面与 Rust 宿主，在发送前或宿主提交后分别中断一次。本次用[正式窗口用例](../../tests/ui/issuance.spec.mjs)复跑，配合[真实授权及事务测试](../../crates/host/tests/issuance.rs)。

| 操作 | `a42c59a` | `cd2bdbf` | `c965f79` | 修复后 |
| --- | ---: | ---: | ---: | ---: |
| 正常添加 | 1 | 1 | 1 | 1 |
| 首次未送达，再试 | 1 | 1 | 1 | 1 |
| 已提交但回执丢失，再试 | 2 | 2 | 2 | 1 |
| 明确结束后主动添加同名客户端 | 2 | 2 | 2 | 2 |

正常签发只发送一次。重试发送两次相同请求，宿主只创建一次。临时令重试更换请求 ID，第三行回到 2。令同名请求共用 ID，第四行降到 1。两次各自只破坏对应的断言，复原后两项均过。保留现有授权、明确替换、撤权后迟到、权限已改变、两窗口交错、失败回滚和重启分别核对。旧凭据失效，新配置只展示一次。未发现凭据外泄证据。

独立复审又中断撤销后的回执和补读，`b957a11` 中客户端已不存在，配置仍可见。现先隐藏目标配置，刷新后按 ID 判断。未送达时找回原配置，已撤销时清除，其他客户端不受影响。三组均只发一次撤销。[已知局限](../bugs.md#bug-0087)

## 恢复和加入

[设备页](../../tests/ui/adoption.spec.mjs)通过两个隔离的 Rust 宿主、回环 TLS 邀请与确认执行加入，并以[原生备份恢复](../../tests/ui/workspace-draft.spec.mjs)交叉检查。控制请求与变化通知先后，核对修订、历史、任务、授权、目标文件和重启结果。未发出的旧输入只读可复制，暂扣的写入不能作用于新库。主动放弃后可新建，同库无关合并后原输入能保存一次，已有本机任务时不能被配对覆盖。

- 将 `c965f79` 的生产界面接入回环夹具，7 项中 6 项通过。旧提醒查询在加入后送达，界面显示已启用，新库实际关闭。首次扩大到整个设置页重建时又打断时区搜索。现只重建提醒区域，保留搜索与焦点。
- 独立复审从测试通知与撤销客户端两处暂扣请求，先加入新库并创建同名客户端，暂不通知旧窗口。两项旧请求均被宿主拒绝。仅在同库新增任务时，两项均正常到达，重启核对客户端 ID，4 项通过。
- 写入正常启用、启用后丢回执、关闭后丢回执，再让状态查询失败。`b957a11` 三项均遗留旧开关。现仅可刷新，一次补读、无重复写入，重启一致。[权限等待测试](../../crates/host/tests/contract.rs)用可控回调模拟系统等待。

这里覆盖实际加入与恢复逻辑。变化通知由测试通道控制，未复做跨机发现、系统授权弹窗或横幅。应用无法撤回已发出的权限询问。

## 关键场景与失败证据

[报告器](../../scripts/verification/pr_check.py)在一次生产界面执行产生的 JSON 中核对待核对状态、未归属正常写入、原请求重试、主动同名、跨库拒绝、同库放行六项。清单独立于收集结果。临时 Playwright 样例中，正常和非关键跳过均退出 0。关键项缺失、重复、跳过、预期失败从 0 变为 1，重试才过或普通失败仍为 1。另有[报告单测](../../scripts/verification/test_pr_check.py)覆盖改名、移动与多个标记。标记证明场景执行，业务断言由正反向对照检验。

历史上同一合并预览的[首次运行](https://github.com/Firstmeridian/listcove/actions/runs/50489670569/job/155789321773)在快速新增后等列表超时，[重跑](https://github.com/Firstmeridian/listcove/actions/runs/50489670569/job/155791840823)通过。旧记录不能定位是否已写入，根因仍未确认。[新诊断](../../tests/ui/quick-diagnostics.spec.mjs)使用两个同名任务。未送达时派发和查询均为 0，错误在表单。已提交但查询失败时派发和失败查询各 1 次，按本次 ID 读回匹配，错误在页面。成功路径不加业务读取，失败时至多一次按 ID 核对，无法判断则保留未知。只记录次数、匹配与错误位置，不记录正文和凭据。

## 关于 ListCove

[原生回执](receipts/about-macos.json)记录 WKWebView 中从 macOS 应用菜单与设置打开的相同三行信息，与运行程序的 `--version` 输出一致。菜单打开时正在修改备注，关闭后仍可保存，冷启动读回正确。原生探针在首页尚未可交互时曾无法展开表单，现等待真实可聚焦的输入框与就绪列表，再输入一次。

另以 Tauri 配置覆盖版本为 `0.9.9-beta.4`，移除覆盖后回到 `0.1.0`。Git 号由构建时的 HEAD 提供，无 Git 元数据时明确显示不可用。开发树有未提交改动时仍显示其基准提交，正式包另核对干净检出、文件摘要和安装后输出。版本信息只含应用名、版本、构建号、操作系统与架构。

[浏览器测试](../../tests/ui/about.spec.mjs)替代系统剪贴板，覆盖复制、旧接口、拒绝后手动复制、读取重试、Esc 和焦点。未改动用户剪贴板。人工查看中文常规窗口及英文深色 340 × 360 布局。设置、菜单和弹窗未加入更新服务。

## 复跑

从仓库根目录按[项目环境](../workflow.md#development-entry)准备依赖和 Chromium。下面选取专项用例。完整检查使用 [PR 工作流](../../.github/workflows/pr.yml)的同一条生产界面命令，报告目录每次新建。

```sh
cargo test --locked -p listcove-host --test issuance --test contract
cargo build --locked -p listcove-host --example form_driver
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- issuance adoption workspace-draft about quick-diagnostics
python3 -m unittest scripts.verification.test_pr_check
mkdir -p .verify
CHECK_DIR="$(mktemp -d .verify/review.XXXXXXXX)" PR_HEAD="$(git rev-parse HEAD)" \
  LISTCOVE_FORM_DRIVER="$PWD/target/debug/examples/form_driver" LISTCOVE_TEST_PRODUCTION=1 \
  python3 scripts/verification/pr_check.py ui npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json
```

macOS 的[原生窗口与菜单](native.md#复验)使用同次构建的程序和示例。按键另用 `python3 tests/native/macos/enter.py`。安装后可从设置复制版本信息，或运行应用内可执行文件的 `--version`，与 [build.json](../../scripts/platform/build.py) 中的版本和提交前 12 位对照。
