# PR #1 后续复审与复验

2026-12-19，基线 `cd2bdbf`。核心与宿主 `d2d2073`，桌面及原生回归 `800b0a0`，导出复审修正 `bf6e66a`，日历新增保护 `de4e3b1`。[缺陷与复盘](../bugs.md#bug-0078) · [原专项及其边界](reliability.md) · [原生回执](receipts/interaction-macos.json)

## 反例与对照

使用生产界面和真实 Rust 宿主。夹具在命令送达前或提交后暂停，分叉独立的 Automerge 副本，合并后再继续原操作。逐例核对请求、最终任务、历史、文件或重启读回。表中数字按通过数统计。以相同的 61 个测试对照 `cd2bdbf` 和 `bf6e66a`，35 个失败转为通过，26 个两版均通过。[逐例记录](receipts/interaction-comparison.json)

| 同一组操作 | 基线 | 修复后 | 观察结果 |
| --- | --- | --- | --- |
| [按下到激活](../../tests/ui/activation.spec.mjs) | 13/25 | 25/25 | 原版误撤销已完成、重要或步骤，按周生成遇到按日更新生成 15 项。修复后决定变化时零写入，无关变化仍可操作，正常按周生成 3 项。排序需要新一次确认。 |
| [分类首次编辑和重试](../../tests/ui/catalog-sync.spec.mjs) | 5/10 | 10/10 | 首次改名与移组分别在两端完成，重启保留两项，无虚假冲突。提交后丢回执与发送前失败均只建一项，主动新建同名仍可行。 |
| [日历](../../tests/ui/return-calendar.spec.mjs)和[普通列表返回](../../tests/ui/return-list.spec.mjs) | 6/21 | 21/21 | 元数据失败后新月份可展示，原页重入不开放旧行。键盘保存找回同一 ID，主动移焦、移出范围和重试各自有对照。 |
| [详情重试与半填控件](../../tests/ui/detail-retry.spec.mjs) | 2/5 | 5/5 | 空字段只填一段后重放原备注，三类控件均保留。两个原有值删一段的对照不受影响。 |

上述组以外另查了四类边界。

- 独立审查在中间构建 `index-CHABySaN.js` 上复现删除和字段恢复关闭后的 7 项失败。覆盖正常关闭、按 Esc、先提交后回执、原回执晚于新详情。修复后新详情保留输入，重试不重复写入，重启内容符合预期。
- [授权](../../tests/ui/read-recovery.spec.mjs)与[导出](../../tests/ui/exchange.spec.mjs)从同名选择一直查到 MCP 和 JSON 的实际 ID。两端交换分组、选择后改名、预览后再写入分别检查。中间实现要求每次预览都匹配旧目录，导致计划、截止两项纯日期筛选也须重复预览。保留原[日历断言](../../tests/ui/revisions.spec.mjs)，按范围依赖修正后定向 17/17。
- [工作区切换](../../tests/ui/workspace-draft.spec.mjs)用真实备份在新目录恢复。另一窗口的旧请求不能新建任务、签发客户端、导入、备份或保存收集箱排序。恢复等待中新输入的草稿可复制，不能转存。半填的快速日期保留原清单，清空后恢复跟随导航。最后独立复审将相同场景换成日历新增，在 `bf6e66a` 上旧弹窗被关闭。修复后连续两次确认原输入只读、旧请求为零、明确关闭后新任务重启可读。
- 分类另测同字段冲突、只解决其中一个字段、分组在选择中改名、候选全部已删除、重放期间删除分组。按 ID 与版本核对，已有真实冲突保留到明确选择。

## 复跑

在[项目工具链](../workflow.md#development-entry)和[测试浏览器](ui.md#重现)准备好后，从仓库根目录执行。完整套件已包含上表及其他场景。

```sh
npm ci
npm run check && npm run format:check
cargo fmt --all -- --check
cargo test --locked -p listcove-core -p listcove-host -p listcove-lan
cargo test --locked -p listcove-core -p listcove-host -p listcove-lan -- --ignored --nocapture
cargo build --locked -p listcove-host --example form_driver
LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list
cargo clippy --locked --workspace --all-targets --features custom-protocol -- -D warnings
npm run test:detail && npm run test:mutations
python3 -B -m unittest scripts.platform.test_candidate scripts.platform.test_webview_runtime scripts.verification.test_pr_check
```

在有桌面会话的 Mac 上运行 `python3 -B tests/native/macos/enter.py`。原生窗口检查 5 个回车场景和 4 个空格键场景。两项有合并的操作均未写入，重启后步骤仍完成，未生成错误实例。无合并的两个对照各写一次。

只对照上表时，可在当前检出及独立的 `cd2bdbf` 源码目录中分别运行以下命令。旧目录只覆盖候选的这五个测试文件，保留旧版产品、驱动和依赖锁。取消其他运行遗留的 `LISTCOVE_FORM_DRIVER`，使用各自的本地构建。基线预期出现断言失败。

```sh
candidate="$PWD"
baseline="$(mktemp -d)"
git archive cd2bdbf | tar -xf - -C "$baseline"
for suite in activation catalog-sync return-calendar return-list detail-retry; do
  cp "tests/ui/$suite.spec.mjs" "$baseline/tests/ui/"
done
for tree in "$baseline" "$candidate"; do
  (
    cd "$tree" || exit 1
    unset LISTCOVE_FORM_DRIVER
    npm ci && cargo build --locked -p listcove-host --example form_driver &&
    LISTCOVE_TEST_PRODUCTION=1 npm run test:ui -- activation.spec catalog-sync return-calendar return-list detail-retry -g 'activation.spec|return-calendar|return-list|离线移组|离线改名|发送失败|后回执丢失|只填了一段|只删除一段' --grep-invert '列表 (delete_task|restore_field)|迟到的删除不能'
  )
done
```

## 实测范围

macOS 26.1 arm64，Node.js 24.23.0、npm 11.21.3、Rust 1.100.1。Chromium 使用锁定的 Playwright，原生按键使用 WKWebView `21622.2.11.11.9`。在 `bf6e66a` 上全套生产界面 297/297。加上最后的日历新增反例，`de4e3b1` 收集 298 项。原生按键 9/9 使用 `de4e3b1` 生产资源，摘要见回执。基线 JS SHA-256 为 `dee57c10c42177cae5aed051cb38ef7399a6b85b33a4be67048f0f51710ba119`。测试驱动在其他路径构建时摘要可能不同。

常规 Rust 75 项通过，另行执行 3 项默认忽略测试，包含组播、传输和性能样本。详情 16 项通过，覆盖 638 个状态前缀和 45 种相邻操作。两项局部变异均检出，复原对照通过。Python 11 项、类型、格式和 Clippy 通过。

本轮的同步结果来自本机隔离副本与局域网测试。物理双机和系统通知仍按[现场记录](physical-lan.md)和[提醒记录](mac-reminders.md)注明的版本解释。半填控件在 Chromium 复验，原生按键覆盖上述九项。[WebView 差异](../bugs.md#当前已知局限)和[未确认请求的生命周期](../bugs.md#bug-0081)分别记录。安装、升级及合并预览的最终运行与候选包摘要见 [PR #1](https://github.com/Firstmeridian/listcove/pull/1)。
