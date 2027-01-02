# 工作区范围、编辑与邀请的可靠性验收

2026-12-27 · 旧版 [`bfeeb24`](https://github.com/Firstmeridian/listcove/commit/bfeeb24142cdb2cbcbb75256395082eb78a7deea) · 代码与测试 [`9d366bd`](https://github.com/Firstmeridian/listcove/commit/9d366bd4c61f8d194ddd6479c90a7c453acbf3af) · [本机逐例回执](receipts/reliability-boundaries-macos.json) · [缺陷与复盘](../bugs.md#bug-0113) · [效果观察](reliability-observation.md)

本文记录上述代码版本的实测。最终审查提交、合并预览、平台结果和安装包摘要以 [PR #1](https://github.com/Firstmeridian/listcove/pull/1) 对应批次为准。没有操作日常工作区或替换日常安装。

后续 `f3a8ec5` 复审的 [20 项对照、二次合并和复跑说明](operation-continuity.md)沿用这里的 17 项与六个必跑标记，并另核对本轮的收集清单、执行结果及生产资源。

## 17 项原场景

原生产套件在旧版通过 457 项。独立检查另有 10 项失败、7 项正常。按原编号映射到正式测试，编号与测试运行顺序无关。表中的“旧版”采用旧版的生产前端及对应驱动，“修复后”采用同版新前端和新驱动。两者均使用合成数据和真实 Rust 宿主。

| 编号 | 正式入口与触发条件 | 旧版 | 修复后实测 |
| --- | --- | --- | --- |
| 1 | [C1](../../tests/ui/forms.spec.mjs) 同日只改备注 | 通过 | 同日原任务重获焦点 |
| 2 | [C2](../../tests/ui/time-zones.spec.mjs) 跨午夜只改备注 | 通过 | 原日和原任务焦点均保留 |
| 3 | [范围](../../tests/ui/calendar-scope.spec.mjs) single-window，恢复请求暂扣，返回日历才送达 | 显示 1，统计、预览、文件各 3 | 全部仅 29 日任务 |
| 4 | 恢复发生在日历已打开时，selected，手选 29 日 | 显示 1，统计、预览、文件各 3 | 仅 29 日任务 |
| 5 | 日历已打开，today，自动今天 | 显示 1，统计、预览、文件各 3 | 仅 30 日任务 |
| 6 | 日历已打开，undated，无日期 | 显示 1，统计、预览、文件各 3 | 仅无日期任务 |
| 7 | 同上，prior-search，切库前有搜索 | 通过 | 清空旧搜索，仍限 29 日 |
| 8 | 同上，after-switch，切库后再搜索 | 通过 | 搜索与 29 日取交集 |
| 9 | [首笔编辑](../../tests/ui/detail-first-draft.spec.mjs) 步骤 k，input 时收到同 ID 清单改名 | 未核对写 1 次 | 核对前 0，确认本身 0，随后写 1 次 |
| 10 | 同上，步骤 k，keyup | 通过 | 同上，重启读到 k |
| 11 | 同上，间隔 1 按 ↑，input | 未核对写 1 次 | 核对前 0，确认本身 0，随后写 1 次 |
| 12 | 同上，间隔 1 按 ↑，keyup | 通过 | 同上，重启读到 2 |
| 13 | [三端邀请](../../tests/ui/invitations.spec.mjs) A 确认 B，C 尝试原码，再移除 B | C 被拒，确认及移除后均保留四项展示 | 两次均撤下二维码、文本、有效期和复制按钮。B 可续配，C 被拒，移除后 B 直连被拒 |
| 14 | [冲突决定](../../tests/ui/conflict-activation.spec.mjs) 按住“确认移除”空格时清单改名 | 写 1 次，冲突消失 | 0 写，两个候选和历史不变，独立再按只处理一次 |
| 15 | 同上，换成“移除步骤” | 通过 | 0 写，重按只移除普通步骤，原冲突保留 |
| 16 | [保存重试](../../tests/ui/detail-retry.spec.mjs) 备注写入后丢回执，后来输入未确认标签名，收起再展开 | 重试关窗丢名称 | 名称仍在，重放零创建，另存才创建一次 |
| 17 | 同上，换成未确认清单名 | 同上 | 同上，重启后关联正确 |

历史对照只比较当时可以观察的共同业务结果。为排除新增请求字段本身造成的失败，在独立测试副本中让 3～8 的统计及导出请求只比对两版共有的字段。预览修订、实际写入参数、文件内容与其他断言保留。用相同副本复测 `bfeeb24` 与修订请求后的 `3919f84` 分别通过 7 和 17 项。仓内正式测试还核对新增版本前提，单跑和完整报告均按标题核对 17 项。捕获阶段放行、跨页恢复等是受控时序，不能推算自然发生率。

日历固定在香港时间 2026-11-30 23:59。三个同名任务各有不同的 ID、分组、清单、标签与附件。29 日任务完成后重开，当前未完成、历史完成一次。30 日任务完成两次、当前已完成且重要。无日期项未完成过。检查日历行身份、统计指标、范围与选项、预览数量和修订，读取实际 JSON，逐项比较唯一任务 ID、依赖、附件引用与字节。预览本身只返回数量和修订。历史前端对照中，3～6 在 `d2d2073` 四项通过，在 `800b0a0` 四项失败。其他四组在审查基线已存在，未据此推断首次引入提交。

## 跨入口与独立复审

每组换一条入口或时序。下表为实测，定向复验和完整套件有交集。工作区替换、归属核对和冲突解决分别遵循[数据契约](../implementation/02-data-sync-mcp.md)及[交互契约](../implementation/03-ui-ux.md)。

| 业务规则 | 入口与事件顺序 | 拒绝和放行的实际结果 | 正式证据 |
| --- | --- | --- | --- |
| 范围随本机工作区、选日和维度重建 | 恢复换成真实配对加入，计划换截止，先到新任务行后到目录，旧月查询迟到。分别从日历直接导出或先到统计 | 目录未定、无交集或分类失效时不能退到全部。手选日保持，换区后的自动今天按新日解析。明确全部、有效搜索与已计划列表正常 | [范围](../../tests/ui/calendar-scope.spec.mjs) · [加入](../../tests/ui/adoption.spec.mjs) |
| 预览只用于对应快照 | 暂扣统计请求或回复，另一目录恢复同一备份，选择路径期间跨月，新时钟回复迟到，旧选中核对成功或失败 | 旧统计不能带入新库，旧预览不创建或覆盖文件。相同 UUID 和修订但不同写入者也拒绝。可重新预览，原手选日仍能保存 | [范围](../../tests/ui/calendar-scope.spec.mjs) · [本机命令](../../crates/host/src/lib.rs) |
| 首笔输入保护适用于其他写入口 | 改为半填结束日时放行新详情，再从附件入口提交。另测组合输入、整段插入、日期、频率、规则时区和选择另一清单遮住当前归属 | 改本清单名时旧版能直接存附件，修复后核对前 0、核对后 1。改无关清单名直接写 1 次，重启附件 7 字节和关联相同。已有规则冲突仍拦截 | [原生输入时序](../../tests/ui/input-refresh.mjs) · [首笔](../../tests/ui/detail-first-draft.spec.mjs) · [详情](../../tests/ui/detail-writes.spec.mjs) |
| 一次激活只应用所见决定 | 改用鼠标按住“保留此版本”、键盘长按、两个非空候选、更新未选一项、移到同名清单、改名再改回。换成普通步骤、完成、重要、历史、附件、规则、实例及回收站 | 目标或候选改变取消，重启无多余写入。其他步骤和备注刷新仍能提交。请求已经派发后改名由宿主拒绝旧清单版本，重新生成不漏日期 | [按下与释放](../../tests/ui/conflict-activation.spec.mjs) · [生成](../../crates/core/tests/workspace.rs) |
| 合并保留各自独立的决定 | 先制造同一冲突，再分叉独立解决，交换选择顺序，重复合并并重开。扩至任务、恢复、规则、分类、排序与排列 | 五项 Rust 回归在旧核心均失败。独立宿主对照由 12/20 提高到 20/20。不同决定均在，相同选择归并，SQL 失败不留中间状态 | [并发解决](../../crates/core/tests/concurrent_resolutions.rs) |
| 短暂不可操作与业务变化分开 | 拖动中改名再改回，跨两帧保持空格，移焦或窗口失焦，换成选择、移动、重要。按住提醒时主动刷新，按住自动同步时复制有效邀请 | 有中间目标变化不能写。只改备注或另一行可写一次。仍在核对时松开写 0 次，核对完成且设置未变写 1 次。有效邀请均只复制一次，重启读回一致 | [列表](../../tests/ui/list-gestures.spec.mjs) · [提醒](../../tests/ui/modal-isolation.spec.mjs) · [同步](../../tests/ui/devices.spec.mjs) |
| 重放不夹带后来输入 | 截止日历打开同名任务的第二项，丢回执后改分类名，另一窗口追加标签和重要标记。另测命令未送达、迟到、关窗重开、快捷键、半填日期、规则原文、步骤、快速与日历新增 | 需明确重试时快捷键零派发，原内容、版本和幂等键不变，历史不重复。新名称与有效新关联均保留，另存只影响第二项。冲突不覆盖，切库旧草稿只可复制。无新输入时可直接结束 | [重试](../../tests/ui/detail-retry.spec.mjs) · [跨库草稿](../../tests/ui/workspace-draft.spec.mjs) |
| 邀请展示与实际可用性一致 | 三宿主双窗，换码正常、丢回执或未送达，截止瞬间复制、旧轮询倒序、读失败，核对中移除当前或无关设备 | 过期或已消费零复制。未送达且原码有效可继续。重读不重新签发。移除无关设备仍能复制一次，移除当前申请设备撤下。B 可中断后续配，C 不获信任 | [窗口](../../tests/ui/invitations.spec.mjs) · [宿主](../../crates/lan/src/protocol.rs) · [原生](../../tests/native/macos/invitations.py) |

## 首次失败与对照

- [`2666bbc` 的首次 Rust 全套](https://github.com/Firstmeridian/listcove/actions/runs/51985207414/job/160730582721)和本机均捕获生成契约的旧断言。已删清单返回 `recurrence_list_unavailable`，旧测试仍要求 `unknown_field`。在 [`3919f84`](https://github.com/Firstmeridian/listcove/commit/3919f849593ca77aa11166656c158f27d65cde63) 分开验证生成与删除，新增缺版本、旧版本、空版本、非法字段、重开后完整生成和重复生成的对照。
- [首次平台验收](https://github.com/Firstmeridian/listcove/actions/runs/51985202701)的 macOS、Ubuntu 在同一断言停止，WSLg 未取得 DEB。[Windows 作业](https://github.com/Firstmeridian/listcove/actions/runs/51985202701/job/160730568339)尽管显示成功，日志却有 Rust 失败。已[拆开测试与驱动构建](../../.github/workflows/desktop.yml)，后续检查每个作业的测试汇总。
- `3919f84` 的本机和 [PR 界面报告](https://github.com/Firstmeridian/listcove/actions/runs/51985585581/job/160731779922)均通过 558/559，失败的是原有的提醒按键用例。窗口核对完成后设置未变却不能切换。按下、临时核对、激活三者分开判断后，五项对照从旧版 5/5、中间版 2/5 回到 5/5，相关 110 项全部通过。测试通知只核对向宿主派发及其拒绝原因，测试驱动没有系统通知服务。
- 独立复审保留了修复中的反例。旧保存之后的独立输入五项从 0/5 到 4/5，补查半填和清空后为 5/5。复制期间移除无关设备曾误拦，移除当次申请设备仍须拒绝。名单未变的有效复制与较旧回执最后到达的拒绝对照均通过。详情见 [BUG-0121](../bugs.md#bug-0121) 至 [BUG-0124](../bugs.md#bug-0124)。
- 区分夹具和产品偏差。新工作区的任务行可能比目录先到，离开前看到任务行不能证明筛选已经确定。范围组一次 33/34 后保留两种顺序，目录未到即离开不查全部，等目录可见后可查原条件。原生列表的后台窗口缺少键窗口焦点，改用临时前台窗口，等待真实失焦后释放空格。未放宽生产环境的焦点约束。

## 本机验收和边界

- macOS 26.1 arm64，Command Line Tools，SDK 26.2。Node 24.23.0、npm 11.21.3、Rust 与 Cargo 1.100.1，Python 3.14.2。Playwright 1.65.2，Chromium 148.0.7778.96，WKWebView 21622.2.11.11.9。干净检出，锁定依赖，冻结驱动并与原生检查的 SHA-256 对账。未改变依赖、数据库结构或交换格式。
- 指定 17 项单跑全部通过，22.644 秒。生产界面全套 563/563，PR 报告器计时 605.483 秒。按文件、套件和用例标题逐项核对，旧版 457 项全部保留，新增 106 项。收集清单与实际执行的标题及 ID 完全一致。每项预期通过且首次执行通过，无跳过、重试或失败附件。六项必跑检查全部满足。
- 类型、格式、Clippy、Python 12 项、Rust 93 项含三项扩展、详情状态 17 项通过。638 个状态前缀和 45 个相邻对，两个局部变异均检出，还原后通过。工作区连接返回 SQLite 3.54.1。完整备份恢复核对 9 份不同内容、10 处引用。IPv4 组播发现、回环 TLS 与离线重连均在本机运行。
- [WKWebView](../../tests/native/macos/enter.py) 32 项通过。原生键盘和鼠标仅发送到隔离窗口，含冲突按下与释放、输入后改名、重试后恢复输入焦点、列表暂时不可用和七项邀请检查。核对重启后的实际保存内容。两项列表测试短暂成为前台窗口，其余可在后台执行。
- 原生检查与浏览器均使用生产资源和真实宿主，替代桌面传输或系统选择器。原生输入捕获点准时放行目录回执、跨月受控时钟、两窗口通知顺序及页面重载时序仅在 Chromium 精确编排。原生测试覆盖代表性动作，未遍历各平台输入法。应用事件发射与旧客户端处理另作源码核对。未重做物理双机、真实系统剪贴板授权或人工横幅验收。邀请报告只记结果和次数，关闭自动页面快照，未保留邀请或二维码。
- 核实成本。相对日期统计通常多一次读钟，跨分钟最多再核对一次，仍不确定时退出并刷新。三次普通列表搜索、手选日期统计及预览写出没有为此额外读钟。一次正常邀请复制增加一次状态核实，不额外签发。激活只为按住的控件重新取决定。生成前一次读取有效清单，冲突选择复用当前投影。保存草稿按字段和有序数组比较，最坏需遍历所选标签，不序列化全部输入或重放历史。Node 单函数交替采样 6 轮，每轮 200 次比较，8、128、1024 个标签的墙钟中位数分别从 1.430、3.892、20.376 ms 降为 0.235、1.157、3.524 ms。此测量不代表整次保存延迟。
- 主机调试构建的既有性能样本在 50、200、500 项任务下单次保存约 7、32、73 ms。回环传输在 25、100、250 项时的快照发送次数均为首次 1、数据不变 0、再次核对 0。并行运行其他验收，数据只能说明本次实测规模，不能外推生产容量。

## 干净检出复跑

从仓库根目录按[开发环境](../workflow.md#开发命令与环境)准备工具和[浏览器](ui.md#重现)。需要 IPv4 组播接口及 macOS 桌面会话。以下按同一终端顺序运行。临时目录只保存测试回执和单独的驱动副本。Windows 和 Linux 安装测试另按[专用平台说明](../../scripts/platform/README.md)执行。

```sh
npm ci
cargo fmt --all -- --check
npm run format:check
npm run build
npm exec -- prettier --check tests/native/macos/enter.js tests/native/macos/invitations.js
cargo clippy --locked --workspace --all-targets --features custom-protocol -- -D warnings
export CHECK_DIR="$(mktemp -d -t listcove-evidence)"
export PR_HEAD="$(git rev-parse HEAD)"
export PLAYWRIGHT_NO_COPY_PROMPT=1 LISTCOVE_TEST_PRODUCTION=1
python3 scripts/verification/pr_check.py python python3 -m unittest scripts.platform.test_candidate scripts.platform.test_webview_runtime scripts.verification.test_pr_check -v
python3 scripts/verification/pr_check.py rust cargo test --locked -p listcove-core -p listcove-host -p listcove-lan -- --include-ignored --test-threads=1 --nocapture
npm run test:mutations
python3 scripts/verification/pr_check.py detail npm run test:detail
cargo build --locked -p listcove-host --example form_driver
cp target/debug/examples/form_driver "$CHECK_DIR/form-driver"
export LISTCOVE_FORM_DRIVER="$CHECK_DIR/form-driver"
npm run test:ui -- --forbid-only --fail-on-flaky-tests -g '日历中(同日|跨午夜)只改备注|恢复工作区 ·|首次修改(步骤|重复间隔)时收到清单改名|确认后撤下单次邀请|(确认移除|移除步骤) · 按住空格期间清单改名|保存回执丢失后重试仍保留后来输入的未确认名称'
python3 scripts/verification/pr_check.py ui npm run test:ui -- --forbid-only --fail-on-flaky-tests --reporter=list,json
python3 tests/native/macos/enter.py --receipt "$CHECK_DIR/wk.json"
shasum -a 256 "$LISTCOVE_FORM_DRIVER" dist/assets/*
```

若自定义了 Cargo 产物目录，从对应的 `debug/examples` 复制驱动。对比历史时在单独检出中构建各版生产资源和驱动，固定浏览器、样本、时区和选项。只用旧版已经有的界面和请求字段判断当时的业务结果。旧版无法通过的新增请求前提须在新版本单独核对。无需本机历史目录、旧产物或外置脚本。

以下命令仅核对 `9d366bd` 批次的全套报告及实际执行。用完整标题路径区分同名测试，拒绝缺项、预期失败、跳过或重试。后续版本请使用[对应的回执与核对命令](operation-continuity.md#干净检出复跑)，不把本批总数当成长久门槛。

```sh
python3 - <<'PY'
import hashlib, json, os
from pathlib import Path

def cases(suites, prefix=()):
    for suite in suites:
        scope = (*prefix, suite["title"])
        yield from cases(suite.get("suites", []), scope)
        for spec in suite["specs"]:
            test, = spec["tests"]
            run, = test["results"]
            assert test["expectedStatus"] == run["status"] == "passed"
            assert test["status"] == "expected" and run["retry"] == 0
            yield " › ".join((*scope, spec["title"]))

root = Path(os.environ["CHECK_DIR"])
receipt = json.loads(Path("docs/verification/receipts/reliability-boundaries-macos.json").read_text())
report = json.loads((root / "playwright.json").read_text())
titles = sorted(cases(report["suites"]))
assert not report["errors"] and len(titles) == len(set(titles))
digest = hashlib.sha256(("\n".join(titles) + "\n").encode()).hexdigest()
assert digest == receipt["collection"]["all_titles_sha256"]
assert all(row["title"] in titles for row in receipt["seventeen"]["cases"])
print(len(titles), "passed once", digest)
PY
```
